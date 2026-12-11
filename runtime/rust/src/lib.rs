//! `mal_rust` — the Maligator runtime's Rust FFI shim. One staticlib for all the
//! runtime's Rust-backed primitives: ICU4X (Intl) below, regress (RegExp) in
//! `regexp`, and later temporal_rs (Temporal). It is a single crate because two
//! Rust staticlibs cannot link into one binary (duplicate std panic-runtime
//! symbols); each domain gets its own C header (mal_i18n.h, mal_regexp.h).
//!
//! Design contract (per domain):
//!   * The C runtime owns ALL JavaScript-spec glue: option-bag parsing, ToXxx
//!     coercions, and the ECMA-402 / Date / RegExp abstract operations.
//!   * This crate exposes only flat, pure primitives over the C ABI.
//!   * Locale tags cross as UTF-8. Parts-capable formatters use UTF-16 spans
//!     to preserve JS code units; text-only formatters use UTF-8 probe/fill.
//!     Regexp patterns/subjects cross as UTF-16 (see src/regexp.rs).

#![deny(unsafe_op_in_unsafe_fn)]
#![cfg_attr(not(any(feature = "std", test)), no_std)]

extern crate alloc;

#[cfg(not(any(feature = "std", test)))]
mod native_alloc;
#[cfg(not(any(feature = "std", test)))]
mod native_thread_local;
mod native_timezone;
#[cfg(not(any(feature = "std", test)))]
pub(crate) use native_thread_local::tls_slot as thread_local;
#[cfg(any(feature = "std", test))]
pub(crate) use std::thread_local;

mod ffi;
mod number_format;

// temporal_rs's official C ABI. Keeping it in this crate preserves the one-
// staticlib rule while exporting the generated `temporal_rs_*` symbols to C.
#[cfg(feature = "temporal")]
extern crate temporal_capi;

// The RegExp FFI (regress engine). Gated behind the `regexp` Cargo feature
// (engine.regexp) so a non-regex build drops the engine + its Unicode tables. See
// src/regexp.rs.
#[cfg(feature = "regexp")]
pub mod regexp;

// The WHATWG URL FFI (ada-url crate). Both the web and Node surfaces select the
// `url` feature; a build with neither drops the C++ parser and its runtime link.
#[cfg(feature = "url")]
pub mod url;
#[cfg(feature = "url")]
mod url_pattern;

// Portable compression primitives for node:zlib, compression streams and fetch. This module owns codec state
// only; it never retains input/output pointers supplied by the C caller.
#[cfg(feature = "zlib")]
pub mod zlib;

#[cfg(feature = "tls")]
pub mod tls;
#[cfg(any(feature = "tls", feature = "node-crypto"))]
pub mod x509;
#[cfg(feature = "node-crypto")]
pub mod crypto_x509;

// Argon2 derivation primitives for node:crypto. Pure computation over borrowed
// byte slices: no retained pointers, no shared state, no message strings across
// the ABI. See src/argon2.rs + include/mal_argon2.h.
#[cfg(feature = "node-argon2")]
pub mod argon2;

// Streaming AES-CBC/CTR/GCM and ChaCha20-Poly1305 for node:crypto's Cipheriv.
// See src/crypto_cipher.rs + include/mal_crypto_cipher.h.
#[cfg(feature = "node-crypto")]
pub mod crypto_cipher;
#[cfg(feature = "node-crypto")]
pub mod crypto_dh;
#[cfg(feature = "node-crypto")]
pub mod crypto_digest;
#[cfg(feature = "node-crypto")]
mod crypto_key_encryption;
#[cfg(feature = "node-crypto")]
pub mod crypto_pkey;
#[cfg(feature = "node-crypto")]
pub mod crypto_random;

/// Identifies the flat transport contract shared with `mal_i18n.h`.
pub const MAL_I18N_ABI_VERSION: u32 = 18;

/// Returns the ABI version baked into this archive.
#[no_mangle]
pub extern "C" fn mal_i18n_abi_version() -> u32 {
    MAL_I18N_ABI_VERSION
}

// The Intl (ICU4X) surface. Gated behind the `intl` Cargo feature so an
// `engine.intl: false` build compiles the ICU crates away entirely — dropping the
// ~9 MB of baked CLDR data. The Date timezone reader is always built; regexp is gated by
// `regexp` and URL by `url` (above). The
// `#[no_mangle]` symbols export from inside this module regardless of Rust
// visibility, so the C side links them exactly as before when the feature is on.
#[cfg(feature = "intl-relative-time-format")]
mod intl_relative_time;
#[cfg(feature = "intl-duration-format")]
mod intl_duration;
#[cfg(any(feature = "intl-number-format", feature = "intl-plural-rules"))]
mod intl_rounding;
#[cfg(feature = "intl-plural-rules")]
mod intl_plural;
#[cfg(feature = "intl-number-format")]
mod intl_number;
#[cfg(feature = "intl-date-time-format")]
mod intl_datetime;
#[cfg(any(feature = "intl-number-format", feature = "intl-duration-format", feature = "intl-date-time-format"))]
mod intl_parts;
#[cfg(any(feature = "intl-number-format", feature = "intl-duration-format"))]
mod intl_unit;
#[cfg(any(feature = "intl-relative-time-format", feature = "intl-duration-format", feature = "intl-number-format"))]
mod intl_decimal;

#[cfg(feature = "intl")]
mod intl_hour_cycles;
#[cfg(feature = "intl")]
mod intl_calendars;
#[cfg(feature = "intl")]
mod intl_locale_aliases;
#[cfg(feature = "intl")]
mod intl_locale_preferences;
#[cfg(feature = "intl")]
mod intl_subdivisions;
#[cfg(feature = "intl")]
mod intl_week_data;

#[cfg(feature = "intl")]
mod intl {
use alloc::boxed::Box;
use alloc::string::{String, ToString};
#[cfg(feature = "intl-segmenter")]
use alloc::vec::Vec;
use crate::ffi::{nullable_slice, nullable_u16_slice, write_utf8};

// ICU4X stores only 2-3 letter languages. Longer UTS 35 languages have no
// CLDR language data. Use a reserved private-use language for ICU lookups and
// retain both original spellings (primary and transformed language) for output.
struct LocaleTag {
    locale: icu_locale::Locale,
    language: Option<String>,
    transformed_language: Option<String>,
}

impl LocaleTag {
    fn parse(bytes: &[u8]) -> Option<Self> {
        let text = core::str::from_utf8(bytes).ok()?;
        if let Ok(locale) = text.parse() {
            return Some(Self { locale, language: None, transformed_language: None });
        }
        let mut language = None;
        let mut transformed_language = None;
        let mut tag = String::new();
        let mut after_transform = false;
        let mut private = false;
        for (index, subtag) in text.split('-').enumerate() {
            if index != 0 { tag.push('-'); }
            if (index == 0 || after_transform) && (5..=8).contains(&subtag.len())
                && subtag.bytes().all(|c| c.is_ascii_alphabetic()) {
                let slot = if index == 0 { &mut language } else { &mut transformed_language };
                *slot = Some(subtag.to_ascii_lowercase());
                tag.push_str("qaa");
            } else {
                tag.push_str(subtag);
            }
            private |= subtag.eq_ignore_ascii_case("x");
            after_transform = !private && subtag.eq_ignore_ascii_case("t");
        }
        if language.is_none() && transformed_language.is_none() { return None; }
        Some(Self { locale: tag.parse().ok()?, language, transformed_language })
    }

    fn base_name(&self) -> String {
        let mut id = self.locale.id.to_string();
        if let Some(language) = &self.language { id.replace_range(..3, language); }
        id
    }

    fn identifier(&self) -> String {
        let mut tag = self.locale.to_string();
        if let Some(language) = &self.language { tag.replace_range(..3, language); }
        if let Some(language) = &self.transformed_language {
            if let Some(start) = tag.find("-t-qaa") {
                tag.replace_range(start + 3..start + 6, language);
            }
        }
        tag
    }
}

pub(super) fn parse_locale(tag_ptr: *const u8, tag_len: usize) -> Option<icu_locale::Locale> {
    LocaleTag::parse(unsafe { nullable_slice(tag_ptr, tag_len) }).map(|tag| tag.locale)
}

// Cheap to construct over baked compiled_data (zero-copy refs to static data),
// and LocaleExpander is not Sync, so we build one per call rather than caching.
fn locale_expander() -> icu_locale::LocaleExpander {
    icu_locale::LocaleExpander::new_extended()
}

fn maximize_locale(expander: &icu_locale::LocaleExpander, id: &mut icu_locale::LanguageIdentifier) {
    expander.maximize(id);
    // ICU leaves unresolved `und` unchanged; Intl retains the CLDR default fallback.
    if id.language.is_unknown() {
        let (language, script, region) =
            icu_locale::fallback::provider::Baked::SINGLETON_LOCALE_LIKELY_SUBTAGS_LANGUAGE_V1.und;
        id.language = language;
        id.script.get_or_insert(script);
        id.region.get_or_insert(region);
    }
}

fn canonicalize_locale_extension_types(locale: &mut icu_locale::Locale) {
    use crate::intl_locale_aliases::{TRANSFORM_TYPES, UNICODE_TYPES};
    let keywords = &mut locale.extensions.unicode.keywords;
    if !keywords.is_empty() {
        for &(key, aliases) in UNICODE_TYPES {
            let Some(value) = keywords.get_mut(&key) else { continue };
            if let Some((_, canonical)) = aliases.iter().find(|(alias, _)| *value == *alias) {
                *value = canonical.parse().expect("CLDR Unicode type");
            }
        }
    }

    let fields = &mut locale.extensions.transform.fields;
    if !fields.is_empty() {
        for &(key, aliases) in TRANSFORM_TYPES {
            let Some(value) = fields.get(&key) else { continue };
            let value = value.to_string();
            if let Some((_, canonical)) = aliases.iter().find(|(alias, _)| value == *alias) {
                fields.set(key, canonical.parse().expect("CLDR transform type"));
            }
        }
    }
}

/// Parse + canonicalize a BCP-47 locale tag into `out`; returns the full length,
/// or -1 if the tag is structurally invalid (RangeError on the C side).
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_canonicalize_locale(tag_ptr: *const u8, tag_len: usize, out: *mut u8, out_cap: i32) -> i32 {
    match LocaleTag::parse(unsafe { nullable_slice(tag_ptr, tag_len) }) {
        Some(mut tag) => {
            let locale = &mut tag.locale;
            icu_locale::LocaleCanonicalizer::new_extended().canonicalize(locale);
            canonicalize_locale_extension_types(locale);
            unsafe { write_utf8(&tag.identifier(), out, out_cap) }
        },
        None => -1,
    }
}

/// The script direction for Intl.Locale.prototype.getTextInfo: 1 for right to
/// left, 0 for left to right, or -1 when the script or its direction is unknown.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_locale_direction(tag_ptr: *const u8, tag_len: usize) -> i32 {
    let Some(mut locale) = parse_locale(tag_ptr, tag_len) else {
        return -1;
    };
    if locale.id.script.is_none() { maximize_locale(&locale_expander(), &mut locale.id); }
    let Some(script) = locale.id.script else { return -1; };
    let code = script.to_tinystr().to_unvalidated();
    let data = icu_locale::provider::Baked::SINGLETON_LOCALE_SCRIPT_DIRECTION_V1;
    if data.rtl.binary_search(&code).is_ok() { 1 }
    else if data.ltr.binary_search(&code).is_ok() { 0 }
    else { -1 }
}

fn subdivision_region(
    locale: &icu_locale::Locale,
    key: icu_locale::extensions::unicode::Key,
) -> Option<icu_locale::subtags::Region> {
    let value = locale.extensions.unicode.keywords.get(&key)?.as_single_subtag()?;
    let subdivision = icu_locale::extensions::unicode::SubdivisionId::try_from_str(value.as_str()).ok()?;
    if crate::intl_subdivisions::valid(value.as_str()) {
        return Some(subdivision.region);
    }
    let mut region_locale = icu_locale::Locale::from(icu_locale::LanguageIdentifier::from(Some(subdivision.region)));
    icu_locale::LocaleCanonicalizer::new_extended().canonicalize(&mut region_locale);
    let region = region_locale.id.region?;
    let canonical = icu_locale::extensions::unicode::SubdivisionId::new(region, subdivision.suffix);
    (region != subdivision.region && crate::intl_subdivisions::valid(&canonical.to_string())).then_some(region)
}

fn locale_hour_cycle(mut locale: icu_locale::Locale) -> String {
    use icu_locale::extensions::unicode::key;
    if let Some(value) = locale.extensions.unicode.keywords.get(&key!("hc")) {
        return value.to_string();
    }
    let language = locale.id.language;
    let lookup = |region: icu_locale::subtags::Region| {
        crate::intl_hour_cycles::preferred(language.as_str(), region.as_str())
    };
    if let Some(cycle) = subdivision_region(&locale, key!("rg")).and_then(lookup) {
        return cycle.to_string();
    }
    lookup(preference_region(&mut locale)).unwrap_or("h23").to_string()
}

fn preference_region(locale: &mut icu_locale::Locale) -> icu_locale::subtags::Region {
    locale.id.region
        .or_else(|| subdivision_region(locale, icu_locale::extensions::unicode::key!("sd")))
        .or_else(|| {
            maximize_locale(&locale_expander(), &mut locale.id);
            locale.id.region
        })
        .unwrap_or(icu_locale::subtags::region!("001"))
}

fn locale_preferred_calendars(mut locale: icu_locale::Locale) -> &'static str {
    let region = subdivision_region(&locale, icu_locale::extensions::unicode::key!("rg"))
        .unwrap_or_else(|| preference_region(&mut locale));
    crate::intl_calendars::preferred(region.as_str()).unwrap_or("gregory")
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_locale_week_info(tag: *const u8, len: usize) -> crate::intl_week_data::WeekInfo {
    use crate::intl_week_data::{for_region, WeekInfo};
    use icu_locale::extensions::unicode::key;
    let Some(mut locale) = parse_locale(tag, len) else {
        return WeekInfo { first_day: 0, weekend: 0 };
    };
    let override_region = subdivision_region(&locale, key!("rg"));
    let region = override_region.unwrap_or_else(|| preference_region(&mut locale));
    let mut week = for_region(region.as_str())
        .unwrap_or_else(|| for_region("001").expect("CLDR world week data"));
    let keyword = |key| locale.extensions.unicode.keywords.get(&key)
        .and_then(|v| v.as_single_subtag());
    let first = keyword(key!("fw"));
    week.first_day = match first.as_ref().map(|s| s.as_str()) {
        Some("mon") => 1,
        Some("tue") => 2,
        Some("wed") => 3,
        Some("thu") => 4,
        Some("fri") => 5,
        Some("sat") => 6,
        Some("sun") => 7,
        _ if override_region.is_none() && keyword(key!("ca")).is_some_and(|s| s.as_str() == "iso8601") => 1,
        _ => week.first_day,
    };
    week
}

/// Add likely subtags (Intl.Locale.prototype.maximize) and write the result.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_locale_maximize(tag_ptr: *const u8, tag_len: usize, out: *mut u8, out_cap: i32) -> i32 {
    let Some(mut tag) = LocaleTag::parse(unsafe { nullable_slice(tag_ptr, tag_len) }) else {
        return -1;
    };
    maximize_locale(&locale_expander(), &mut tag.locale.id);
    unsafe { write_utf8(&tag.identifier(), out, out_cap) }
}

/// Remove likely subtags (Intl.Locale.prototype.minimize) and write the result.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_locale_minimize(tag_ptr: *const u8, tag_len: usize, out: *mut u8, out_cap: i32) -> i32 {
    let Some(mut tag) = LocaleTag::parse(unsafe { nullable_slice(tag_ptr, tag_len) }) else {
        return -1;
    };
    let expander = locale_expander();
    maximize_locale(&expander, &mut tag.locale.id);
    expander.minimize(&mut tag.locale.id);
    unsafe { write_utf8(&tag.identifier(), out, out_cap) }
}

fn locale_preference(id: &icu_locale::LanguageIdentifier, lookup: fn(&str) -> Option<&'static str>, fallback: &'static str) -> &'static str {
    let name = id.to_string();
    let mut tag = name.as_str();
    loop {
        if let Some(value) = lookup(tag) { return value; }
        let Some((parent, _)) = tag.rsplit_once('-') else { return fallback; };
        tag = parent;
    }
}

/// Locale subtag selector for mal_i18n_locale_field.
pub const MAL_LOCALE_FIELD_BASE_NAME: i32 = 0;
pub const MAL_LOCALE_FIELD_LANGUAGE: i32 = 1;
pub const MAL_LOCALE_FIELD_SCRIPT: i32 = 2;
pub const MAL_LOCALE_FIELD_REGION: i32 = 3;
// Unicode extension keyword values (calendar/collation/hourCycle/caseFirst/
// numeric/numberingSystem, and firstDayOfWeek below the variants subtags).
pub const MAL_LOCALE_FIELD_CALENDAR: i32 = 4;
pub const MAL_LOCALE_FIELD_COLLATION: i32 = 5;
pub const MAL_LOCALE_FIELD_HOUR_CYCLE: i32 = 6;
pub const MAL_LOCALE_FIELD_CASE_FIRST: i32 = 7;
pub const MAL_LOCALE_FIELD_NUMERIC: i32 = 8;
pub const MAL_LOCALE_FIELD_NUMBERING_SYSTEM: i32 = 9;
pub const MAL_LOCALE_FIELD_VARIANTS: i32 = 10;
pub const MAL_LOCALE_FIELD_FIRST_DAY_OF_WEEK: i32 = 11;
pub const MAL_LOCALE_FIELD_PREFERRED_HOUR_CYCLE: i32 = 12;
pub const MAL_LOCALE_FIELD_PREFERRED_CALENDARS: i32 = 13;
pub const MAL_LOCALE_FIELD_PREFERRED_COLLATIONS: i32 = 14;
pub const MAL_LOCALE_FIELD_PREFERRED_NUMBERING: i32 = 15;
pub const MAL_LOCALE_FIELD_ABSENT: i32 = -2;

/// Extract a subtag or Unicode-extension keyword (the Intl.Locale getters).
/// Writes the value (UTF-8, empty when absent) into `out`; returns -1 for an
/// invalid tag or unknown field. String keyword fields distinguish an absent keyword
/// (`MAL_LOCALE_FIELD_ABSENT`) from a present empty value.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_locale_field(tag_ptr: *const u8, tag_len: usize, field: i32, out: *mut u8, out_cap: i32) -> i32 {
    use icu_locale::extensions::unicode::key;
    let Some(tag) = LocaleTag::parse(unsafe { nullable_slice(tag_ptr, tag_len) }) else {
        return -1;
    };
    if field == MAL_LOCALE_FIELD_BASE_NAME {
        return unsafe { write_utf8(&tag.base_name(), out, out_cap) };
    }
    let locale = tag.locale;
    let value = match field {
        MAL_LOCALE_FIELD_PREFERRED_HOUR_CYCLE => locale_hour_cycle(locale),
        MAL_LOCALE_FIELD_PREFERRED_CALENDARS => locale_preferred_calendars(locale).into(),
        MAL_LOCALE_FIELD_PREFERRED_COLLATIONS => locale_preference(&locale.id, crate::intl_locale_preferences::collations, "emoji eor").into(),
        MAL_LOCALE_FIELD_PREFERRED_NUMBERING => locale_preference(&locale.id, crate::intl_locale_preferences::numbering_system, "latn").into(),
        MAL_LOCALE_FIELD_LANGUAGE => tag.language.unwrap_or_else(|| locale.id.language.to_string()),
        MAL_LOCALE_FIELD_SCRIPT => locale.id.script.map(|s| s.to_string()).unwrap_or_default(),
        MAL_LOCALE_FIELD_REGION => locale.id.region.map(|r| r.to_string()).unwrap_or_default(),
        MAL_LOCALE_FIELD_CALENDAR
        | MAL_LOCALE_FIELD_COLLATION
        | MAL_LOCALE_FIELD_NUMBERING_SYSTEM
        | MAL_LOCALE_FIELD_HOUR_CYCLE
        | MAL_LOCALE_FIELD_CASE_FIRST
        | MAL_LOCALE_FIELD_FIRST_DAY_OF_WEEK => {
            let key = match field {
                MAL_LOCALE_FIELD_COLLATION => key!("co"),
                MAL_LOCALE_FIELD_NUMBERING_SYSTEM => key!("nu"),
                MAL_LOCALE_FIELD_HOUR_CYCLE => key!("hc"),
                MAL_LOCALE_FIELD_CASE_FIRST => key!("kf"),
                MAL_LOCALE_FIELD_FIRST_DAY_OF_WEEK => key!("fw"),
                _ => key!("ca"),
            };
            let Some(value) = locale.extensions.unicode.keywords.get(&key) else {
                return MAL_LOCALE_FIELD_ABSENT;
            };
            value.to_string()
        }
        MAL_LOCALE_FIELD_NUMERIC => {
            if locale.extensions.unicode.keywords.get(&key!("kn")).is_some_and(|v| v.is_empty()) {
                "true".into()
            } else {
                "false".into()
            }
        }
        MAL_LOCALE_FIELD_VARIANTS => locale.id.variants.to_string(),
        _ => return -1,
    };
    unsafe { write_utf8(&value, out, out_cap) }
}

// ---------------------------------------------------------------------------
// Intl.Collator — an opaque, leaked ICU4X Collator + a UTF-16 compare entry.
// ---------------------------------------------------------------------------

#[cfg(feature = "intl-collator")]
fn compare_utf16_with_collator(
    collator: &icu_collator::CollatorBorrowed<'static>,
    a_ptr: *const u16,
    a_len: usize,
    b_ptr: *const u16,
    b_len: usize,
) -> i32 {
    // ICU accepts the VM's UTF-16 view directly and compares each unpaired
    // surrogate as U+FFFD, matching the previous lossy conversion without its
    // two temporary Rust String allocations.
    let a = unsafe { nullable_u16_slice(a_ptr, a_len) };
    let b = unsafe { nullable_u16_slice(b_ptr, b_len) };
    match collator.compare_utf16(a, b) {
        core::cmp::Ordering::Less => -1,
        core::cmp::Ordering::Equal => 0,
        core::cmp::Ordering::Greater => 1,
    }
}

#[cfg(feature = "intl-collator")]
fn new_default_collator() -> Option<icu_collator::CollatorBorrowed<'static>> {
    use icu_collator::options::{CollatorOptions, Strength};
    use icu_collator::preferences::{CollationCaseFirst, CollationNumericOrdering};
    use icu_collator::{Collator, CollatorPreferences};

    let locale = "en-US".parse::<icu_locale::Locale>().ok()?;
    let mut prefs = CollatorPreferences::from(&locale);
    prefs.case_first = Some(CollationCaseFirst::False);
    prefs.numeric_ordering = Some(CollationNumericOrdering::False);
    let mut options = CollatorOptions::default();
    options.strength = Some(Strength::Tertiary);
    Collator::try_new(prefs, options).ok()
}

#[cfg(feature = "intl-collator")]
crate::thread_local! {
    /// String#localeCompare with omitted locales/options uses this exact immutable
    /// default plan. ICU4X's borrowed collator is not Sync, while each VM mutator
    /// stays on one thread, so TLS avoids both synchronization and per-call setup.
    static DEFAULT_COLLATOR: core::cell::OnceCell<Option<icu_collator::CollatorBorrowed<'static>>> =
        const { core::cell::OnceCell::new() };
}

/// Build a Collator for `locale` with ECMA-402-mapped options. Returns an opaque
/// (leaked) pointer, or null on failure. strength: 0 primary, 1 secondary, 2
/// tertiary; case_first: 0 off, 1 upper, 2 lower.
#[cfg(feature = "intl-collator")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_collator_new(
    locale_ptr: *const u8,
    locale_len: usize,
    strength: i32,
    case_level: i32,
    numeric: i32,
    case_first: i32,
) -> *mut core::ffi::c_void {
    let Some(locale) = parse_locale(locale_ptr, locale_len) else {
        return core::ptr::null_mut();
    };
    match new_collator(locale, strength, case_level, numeric, case_first) {
        Some(collator) => Box::into_raw(Box::new(collator)) as *mut core::ffi::c_void,
        None => core::ptr::null_mut(),
    }
}

#[cfg(feature = "intl-collator")]
fn new_collator(locale: icu_locale::Locale, strength: i32, case_level: i32, numeric: i32, case_first: i32) -> Option<icu_collator::CollatorBorrowed<'static>> {
    use icu_collator::options::{CaseLevel, CollatorOptions, Strength};
    use icu_collator::preferences::{CollationCaseFirst, CollationNumericOrdering};
    use icu_collator::{Collator, CollatorPreferences};

    // case-first and numeric are locale preferences in ICU4X 2.x, not options.
    let mut prefs = CollatorPreferences::from(&locale);
    prefs.case_first = Some(match case_first {
        1 => CollationCaseFirst::Upper,
        2 => CollationCaseFirst::Lower,
        _ => CollationCaseFirst::False,
    });
    prefs.numeric_ordering = Some(if numeric != 0 {
        CollationNumericOrdering::True
    } else {
        CollationNumericOrdering::False
    });

    let mut options = CollatorOptions::default();
    options.strength = Some(match strength {
        0 => Strength::Primary,
        1 => Strength::Secondary,
        _ => Strength::Tertiary,
    });
    if case_level != 0 {
        options.case_level = Some(CaseLevel::On);
    }

    Collator::try_new(prefs, options).ok()
}

#[cfg(feature = "intl-collator")]
type CachedCollation = (Vec<u8>, i32, icu_collator::CollatorBorrowed<'static>);

#[cfg(feature = "intl-collator")]
crate::thread_local! {
    // Borrowed ICU plans are not Sync; bounded TLS owns no VM or JavaScript references.
    static PREPARED_COLLATORS: core::cell::RefCell<alloc::collections::VecDeque<CachedCollation>> =
        const { core::cell::RefCell::new(alloc::collections::VecDeque::new()) };
}

#[cfg(feature = "intl-collator")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_prepared_collator_compare_utf16(
    locale_ptr: *const u8, locale_len: usize, options: i32,
    a_ptr: *const u16, a_len: usize, b_ptr: *const u16, b_len: usize,
    cache_hit: *mut u8,
) -> i32 {
    if !cache_hit.is_null() { unsafe { *cache_hit = 0; } }
    if locale_len > 128 || options < 0 || options >= 48 || options & 3 == 3 ||
        (options & 4 != 0 && options & 3 != 0) { return 2; }
    let key = unsafe { nullable_slice(locale_ptr, locale_len) };
    PREPARED_COLLATORS.with(|slot| {
        let mut cache = slot.borrow_mut();
        if let Some(index) = cache.iter().position(|(locale, flags, _)| locale == key && *flags == options) {
            let entry = cache.remove(index).unwrap();
            let result = compare_utf16_with_collator(&entry.2, a_ptr, a_len, b_ptr, b_len);
            cache.push_back(entry);
            if !cache_hit.is_null() { unsafe { *cache_hit = 1; } }
            return result;
        }
        let Some(mut locale) = parse_locale(locale_ptr, locale_len) else { return 2; };
        icu_locale::LocaleCanonicalizer::new_extended().canonicalize(&mut locale);
        // Match the C constructor's canonical tag capacity before preparing its plan.
        if locale.to_string().len() >= 160 { return 2; }
        let Some(collator) = new_collator(locale, options & 3, (options >> 2) & 1, (options >> 3) & 1, options >> 4) else { return 2; };
        let result = compare_utf16_with_collator(&collator, a_ptr, a_len, b_ptr, b_len);
        if cache.len() == 16 { cache.pop_front(); }
        cache.push_back((key.to_vec(), options, collator));
        result
    })
}

#[cfg(all(test, feature = "intl-collator"))]
mod collation_tests {
    use super::*;

    #[test]
    fn prepared_collation_preserves_options_and_bounds_cache_retention() {
        PREPARED_COLLATORS.with(|slot| slot.borrow_mut().clear());
        let locale = b"en-US";
        let a = [0x0032, 0x00e4];
        let b = [0x0031, 0x0030, 0x0061];
        for flags in 0..48 {
            if flags & 3 == 3 || (flags & 4 != 0 && flags & 3 != 0) { continue; }
            let mut hit = 255;
            unsafe {
                let fresh = mal_i18n_collator_new(locale.as_ptr(), locale.len(), flags & 3, (flags >> 2) & 1, (flags >> 3) & 1, flags >> 4);
                assert!(!fresh.is_null());
                let expected = mal_i18n_collator_compare_utf16(fresh, a.as_ptr(), a.len(), b.as_ptr(), b.len());
                mal_i18n_collator_free(fresh);
                assert_eq!(mal_i18n_prepared_collator_compare_utf16(locale.as_ptr(), locale.len(), flags, a.as_ptr(), a.len(), b.as_ptr(), b.len(), &mut hit), expected);
                assert_eq!(hit, 0);
                assert_eq!(mal_i18n_prepared_collator_compare_utf16(locale.as_ptr(), locale.len(), flags, a.as_ptr(), a.len(), b.as_ptr(), b.len(), &mut hit), expected);
                assert_eq!(hit, 1);
            }
            PREPARED_COLLATORS.with(|slot| assert!(slot.borrow().len() <= 16));
        }
        let mut hit = 255;
        unsafe { mal_i18n_prepared_collator_compare_utf16(locale.as_ptr(), locale.len(), 0, a.as_ptr(), a.len(), b.as_ptr(), b.len(), &mut hit); }
        assert_eq!(hit, 0);
    }
}

/// Compare two UTF-16 strings with a collator handle: -1 / 0 / 1.
#[cfg(feature = "intl-collator")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_collator_compare_utf16(
    handle: *mut core::ffi::c_void,
    a_ptr: *const u16,
    a_len: usize,
    b_ptr: *const u16,
    b_len: usize,
) -> i32 {
    let collator = unsafe { &*(handle as *const icu_collator::CollatorBorrowed<'static>) };
    compare_utf16_with_collator(collator, a_ptr, a_len, b_ptr, b_len)
}

/// Compare with the thread-local default en-US Collator. Returns 2 only if the
/// baked default plan could not be constructed; ordinary results are -1 / 0 / 1.
#[cfg(feature = "intl-collator")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_default_collator_compare_utf16(
    a_ptr: *const u16,
    a_len: usize,
    b_ptr: *const u16,
    b_len: usize,
) -> i32 {
    DEFAULT_COLLATOR.with(|slot| match slot.get_or_init(new_default_collator) {
        Some(collator) => compare_utf16_with_collator(collator, a_ptr, a_len, b_ptr, b_len),
        None => 2,
    })
}

/// Free a collator handle from `mal_i18n_collator_new`. Null-tolerant (idempotent
/// GC finalizer). Must box-drop the exact `CollatorBorrowed<'static>` that
/// `mal_i18n_collator_new` leaked.
#[cfg(feature = "intl-collator")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_collator_free(handle: *mut core::ffi::c_void) {
    if handle.is_null() {
        return;
    }
    drop(unsafe { Box::from_raw(handle as *mut icu_collator::CollatorBorrowed<'static>) });
}

// ---------------------------------------------------------------------------
// Intl.NumberFormat — decimal + percent (style currency/unit/compact are TODO).
// ---------------------------------------------------------------------------

/// Rounds `decimal` at `position` using ECMA-402's default rounding mode,
/// halfExpand (round to nearest, ties away from zero). The icu_decimal re-export
/// does not expose fixed_decimal's rounding-mode enum, so dispatch by hand.
#[cfg(feature = "intl-number-format")]
fn round_half_expand(decimal: &mut icu_decimal::input::Decimal, position: i16) {
    if decimal.digit_at(position - 1) >= 5 {
        decimal.expand(position);
    } else {
        decimal.trunc(position);
    }
}

/// Maps the C-side sign_display code to `icu_decimal::input::SignDisplay`: 0
/// auto, 1 never, 2 always, 3 exceptZero, 4 negative (mirrors ECMA-402's
/// signDisplay values and fixed_decimal's SignDisplay variant order).
#[cfg(feature = "intl-number-format")]
pub(super) fn sign_display_from_code(code: i32) -> icu_decimal::input::SignDisplay {
    use icu_decimal::input::SignDisplay;
    match code {
        1 => SignDisplay::Never,
        2 => SignDisplay::Always,
        3 => SignDisplay::ExceptZero,
        4 => SignDisplay::Negative,
        _ => SignDisplay::Auto,
    }
}

#[cfg(feature = "intl-number-format")]
crate::thread_local! {
    static DEFAULT_EN_US_NUMBER_FORMATTER: core::cell::OnceCell<icu_decimal::DecimalFormatter> =
        const { core::cell::OnceCell::new() };
}

#[cfg(feature = "intl-number-format")]
fn default_en_us_number_formatter() -> Option<icu_decimal::DecimalFormatter> {
    use icu_decimal::options::{DecimalFormatterOptions, GroupingStrategy};
    use icu_decimal::DecimalFormatter;

    let locale = "en-US".parse::<icu_locale::Locale>().ok()?;
    let mut options = DecimalFormatterOptions::default();
    options.grouping_strategy = Some(GroupingStrategy::Auto);
    DecimalFormatter::try_new((&locale).into(), options).ok()
}

/// The option-free Number.prototype.toLocaleString plan: en-US decimal style,
/// grouping on, 1 integer digit, and 0..3 fraction digits. Keeping this narrow
/// makes the cached formatter independent of observable locale/options parsing.
#[cfg(feature = "intl-number-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_number_format_default_en_us(
    text: *const u8,
    length: usize,
    out: *mut u8,
    out_cap: i32,
) -> i32 {
    use icu_decimal::input::SignDisplay;

    let bytes = unsafe { crate::ffi::nullable_slice(text, length) };
    let Ok(mut decimal) = fixed_decimal::Decimal::try_from_utf8(bytes) else {
        return -1;
    };
    round_half_expand(&mut decimal, -3);
    decimal.pad_end(0);
    decimal.apply_sign_display(SignDisplay::Auto);

    DEFAULT_EN_US_NUMBER_FORMATTER.with(|cache| {
        if cache.get().is_none() {
            let Some(formatter) = default_en_us_number_formatter() else {
                return -1;
            };
            let _ = cache.set(formatter);
        }
        let Some(formatter) = cache.get() else {
            return -1;
        };
        let text = formatter.format_to_string(&decimal);
        unsafe { write_utf8(&text, out, out_cap) }
    })
}


#[cfg(feature = "intl-date-time-format")]
crate::thread_local! {
    static DEFAULT_EN_US_DATE_TIME_FORMATTER: core::cell::OnceCell<
        Option<icu_datetime::DateTimeFormatter<icu_datetime::fieldsets::YMDT>>,
    > = const { core::cell::OnceCell::new() };
    static DEFAULT_EN_US_DATE_FORMATTER: core::cell::OnceCell<
        Option<icu_datetime::DateTimeFormatter<icu_datetime::fieldsets::YMD>>,
    > = const { core::cell::OnceCell::new() };
    static DEFAULT_EN_US_TIME_FORMATTER: core::cell::OnceCell<
        Option<icu_datetime::DateTimeFormatter<icu_datetime::fieldsets::T>>,
    > = const { core::cell::OnceCell::new() };
}

#[cfg(feature = "intl-date-time-format")]
enum MalDateTimeFormatter {
    DateTime(icu_datetime::DateTimeFormatter<icu_datetime::fieldsets::YMDT>),
    Date(icu_datetime::DateTimeFormatter<icu_datetime::fieldsets::YMD>),
    Time(icu_datetime::DateTimeFormatter<icu_datetime::fieldsets::T>),
}

#[cfg(feature = "intl-date-time-format")]
struct DatePlan {
    formatter: MalDateTimeFormatter,
    related: Option<Box<icu_decimal::DecimalFormatter>>,
    zone: Option<Box<crate::intl_datetime::DateZone>>,
}
#[cfg(feature = "intl-date-time-format")]
impl DatePlan {
    fn calendar(&self) -> icu_calendar::Ref<'_, icu_calendar::AnyCalendar> {
        match &self.formatter {
            MalDateTimeFormatter::DateTime(formatter) => formatter.calendar(),
            MalDateTimeFormatter::Date(formatter) => formatter.calendar(),
            MalDateTimeFormatter::Time(formatter) => formatter.calendar(),
        }
    }
    fn new(
        locale: &icu_locale::Locale,
        calendar: &[u8],
        numbering: &[u8],
        date_style: i32,
        time_style: i32,
    ) -> Option<(Self, Box<icu_provider::DataMarkerAttributes>)> {
        use icu_calendar::Calendar;
        use icu_datetime::fieldsets;
        use icu_datetime::options::{Length, TimePrecision, YearStyle};
        use icu_datetime::DateTimeFormatter;
        let to_length = |style: i32| match style {
            0 | 1 => Length::Long,
            3 => Length::Short,
            _ => Length::Medium,
        };
        let ymd = |style: i32| {
            fieldsets::YMD::medium()
                .with_length(to_length(style))
                .with_year_style(YearStyle::NoEra)
        };
        let precision = |style: i32| {
            if style == 3 {
                TimePrecision::Minute
            } else {
                TimePrecision::Second
            }
        };
        let t = |style: i32| {
            fieldsets::T::medium()
                .with_length(to_length(style))
                .with_time_precision(precision(style))
        };

        let mut prefs = icu_datetime::DateTimeFormatterPreferences::from(locale);
        let option_value = |bytes: &[u8]| {
            core::str::from_utf8(bytes)
                .ok()
                .and_then(|text| icu_locale::extensions::unicode::Value::try_from_str(text).ok())
        };
        if !calendar.is_empty() {
            if let Some(value) = option_value(calendar) {
                if let Ok(algorithm) = (&value).try_into() {
                    prefs.calendar_algorithm = Some(algorithm);
                }
            }
        }
        if !numbering.is_empty() {
            if let Some(value) = option_value(numbering) {
                if crate::intl_decimal::supports_digits(&value.to_string()) {
                    if let Ok(numbering) = (&value).try_into() {
                        prefs.numbering_system = Some(numbering);
                    }
                }
            }
        }
        let provider = crate::intl_datetime::DateProvider::default();
        let formatter = if date_style >= 0 && time_style >= 0 {
            let fields = ymd(date_style).with_time(precision(time_style));
            match DateTimeFormatter::try_new_unstable(&provider, prefs, fields) {
                Ok(formatter) => MalDateTimeFormatter::DateTime(formatter),
                Err(_) => return None,
            }
        } else if date_style >= 0 {
            match DateTimeFormatter::try_new_unstable(&provider, prefs, ymd(date_style)) {
                Ok(formatter) => MalDateTimeFormatter::Date(formatter),
                Err(_) => return None,
            }
        } else if time_style >= 0 {
            match DateTimeFormatter::try_new_unstable(&provider, prefs, t(time_style)) {
                Ok(formatter) => MalDateTimeFormatter::Time(formatter),
                Err(_) => return None,
            }
        } else {
            match DateTimeFormatter::try_new_unstable(&provider, prefs, ymd(2)) {
                Ok(formatter) => MalDateTimeFormatter::Date(formatter),
                Err(_) => return None,
            }
        };
        let mut plan = DatePlan {
            formatter,
            related: None,
            zone: None,
        };
        let Some(algorithm) = plan.calendar().calendar_algorithm() else {
            return None;
        };
        let calendar = algorithm.as_str();
        if date_style >= 0 && matches!(calendar, "chinese" | "dangi") {
            let mut options = icu_decimal::options::DecimalFormatterOptions::default();
            options.grouping_strategy = Some(icu_decimal::options::GroupingStrategy::Never);
            match icu_decimal::DecimalFormatter::try_new_unstable(
                &provider.decimal,
                (&prefs).into(),
                options,
            ) {
                Ok(formatter) => plan.related = Some(Box::new(formatter)),
                Err(_) => return None,
            }
        }
        Some((plan, provider.decimal.numbering_system.into_inner()?))
    }

    fn formatted(
        &self,
        input: &icu_time::DateTime<icu_calendar::cal::Iso>,
    ) -> Option<(
        icu_datetime::FormattedDateTime<'_>,
        Option<fixed_decimal::Decimal>,
    )> {
        let converted = self.related.as_ref().map(|_| icu_time::DateTime {
            date: input.date.to_calendar(self.calendar()),
            time: input.time,
        });
        let related = converted.as_ref().and_then(|value| {
            value
                .date
                .year()
                .cyclic()
                .map(|year| fixed_decimal::Decimal::from(year.related_iso))
        });
        macro_rules! formatted {
            ($formatter:expr) => {
                if let Some(value) = &converted {
                    $formatter.format_same_calendar(value).ok()?
                } else {
                    $formatter.format(input)
                }
            };
        }
        let formatted = match &self.formatter {
            MalDateTimeFormatter::DateTime(formatter) => formatted!(formatter),
            MalDateTimeFormatter::Date(formatter) => formatted!(formatter),
            MalDateTimeFormatter::Time(formatter) => formatted!(formatter),
        };
        Some((formatted, related))
    }
    fn heap_bytes(&self) -> usize {
        core::mem::size_of::<Self>()
            + self.zone.as_deref().map_or(0, crate::intl_datetime::DateZone::heap_bytes)
            + if self.related.is_some() {
                core::mem::size_of::<icu_decimal::DecimalFormatter>()
            } else {
                0
            }
    }
}

/// Build the immutable ICU formatter once per Intl.DateTimeFormat instance.
#[cfg(feature = "intl-date-time-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_formatter_new(
    locale_ptr: *const u8,
    locale_len: usize,
    calendar_ptr: *const u8,
    calendar_len: usize,
    numbering_ptr: *const u8,
    numbering_len: usize,
    date_style: i32,
    time_style: i32,
    zone: *mut core::ffi::c_void,
    resolved: *mut crate::intl_datetime::MalI18nDateTimeResolved,
) -> *mut core::ffi::c_void {
    use icu_calendar::Calendar;
    let zone = (!zone.is_null())
        .then(|| unsafe { Box::from_raw(zone.cast::<crate::intl_datetime::DateZone>()) });
    let Some(locale) = parse_locale(locale_ptr, locale_len) else {
        return core::ptr::null_mut();
    };
    let Some((mut plan, numbering)) = DatePlan::new(
        &locale,
        unsafe { nullable_slice(calendar_ptr, calendar_len) },
        unsafe { nullable_slice(numbering_ptr, numbering_len) },
        date_style,
        time_style,
    ) else {
        return core::ptr::null_mut();
    };
    plan.zone = zone;
    let Some(algorithm) = plan.calendar().calendar_algorithm() else {
        return core::ptr::null_mut();
    };
    let calendar = algorithm.as_str();
    if !resolved.is_null() {
        let numbering = numbering.as_str().as_bytes();
        if numbering.len() > 8 {
            return core::ptr::null_mut();
        }
        let mut result = crate::intl_datetime::MalI18nDateTimeResolved {
            calendar: calendar.as_ptr(),
            calendar_len: calendar.len(),
            numbering: [0; 8],
            numbering_len: numbering.len(),
            heap_bytes: plan.heap_bytes(),
        };
        result.numbering[..numbering.len()].copy_from_slice(numbering);
        unsafe {
            *resolved = result;
        }
    }
    Box::into_raw(Box::new(plan)) as *mut core::ffi::c_void
}

#[cfg(feature = "intl-date-time-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_formatter_offset_ms(
    handle: *const core::ffi::c_void, epoch: f64,
) -> i64 {
    let plan = unsafe { &*handle.cast::<DatePlan>() };
    crate::intl_datetime::DateZone::offset_ms(plan.zone.as_deref(), epoch)
}

// Field construction covers the full JavaScript date range; convenience constructors cap years.
#[cfg(feature = "intl-date-time-format")]
fn datetime_input(
    year: i32,
    month: i32,
    day: i32,
    hour: i32,
    minute: i32,
    second: i32,
) -> Option<icu_time::DateTime<icu_calendar::cal::Iso>> {
    let mut fields = icu_calendar::types::DateFields::default();
    fields.extended_year = Some(year);
    fields.ordinal_month = Some(u8::try_from(month).ok()?);
    fields.day = Some(u8::try_from(day).ok()?);
    let date = icu_calendar::Date::try_new_iso(year, fields.ordinal_month?, fields.day?)
        .or_else(|_| {
            icu_calendar::Date::try_from_fields(fields, Default::default(), icu_calendar::cal::Iso)
        })
        .ok()?;
    let time = icu_time::Time::try_new(
        u8::try_from(hour).ok()?,
        u8::try_from(minute).ok()?,
        u8::try_from(second).ok()?,
        0,
    )
    .ok()?;
    Some(icu_time::DateTime { date, time })
}

/// Format local civil fields after the caller applies TimeClip and zone conversion.
/// Optional field spans index UTF-16 code units in the same output.
#[cfg(feature = "intl-date-time-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_formatter_format(
    handle: *mut core::ffi::c_void,
    year: i32,
    month: i32,
    day: i32,
    hour: i32,
    minute: i32,
    second: i32,
    out: *mut u16,
    out_cap: usize,
    spans: *mut crate::intl_parts::MalI18nFormattedPart,
    spans_cap: usize,
    spans_needed: *mut usize,
) -> i32 {
    if (out_cap != 0 && out.is_null()) || (spans_cap != 0 && spans.is_null()) {
        return -1;
    }
    let Some(plan) = (unsafe { (handle as *const DatePlan).as_ref() }) else {
        return -1;
    };
    let Some(input) = datetime_input(year, month, day, hour, minute, second) else {
        return -1;
    };
    let Some((formatted, related_year)) = plan.formatted(&input) else {
        return -1;
    };
    let Ok((written, count)) = crate::intl_datetime::write(
        &formatted,
        if out_cap == 0 {
            &mut []
        } else {
            unsafe { core::slice::from_raw_parts_mut(out, out_cap) }
        },
        if spans_cap == 0 {
            &mut []
        } else {
            unsafe { core::slice::from_raw_parts_mut(spans, spans_cap) }
        },
        !spans_needed.is_null(),
        plan.related.as_deref().zip(related_year.as_ref()),
    ) else {
        return -1;
    };
    if !spans_needed.is_null() {
        unsafe {
            *spans_needed = count;
        }
    }
    i32::try_from(written).unwrap_or(-1)
}

/// Release the native plan and return its charged bytes; null releases zero.
#[cfg(feature = "intl-date-time-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_formatter_free(handle: *mut core::ffi::c_void) -> usize {
    if handle.is_null() {
        return 0;
    }
    let plan = unsafe { Box::from_raw(handle as *mut DatePlan) };
    let bytes = plan.heap_bytes();
    drop(plan);
    bytes
}

/// Format civil date/time components for `locale`. date_style / time_style:
/// -1 none, 0 full, 1 long, 2 medium, 3 short. Writes UTF-16 into `out`; returns
/// the full length, or -1 on failure.
#[cfg(feature = "intl-date-time-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_format(
    locale_ptr: *const u8,
    locale_len: usize,
    calendar_ptr: *const u8,
    calendar_len: usize,
    numbering_ptr: *const u8,
    numbering_len: usize,
    year: i32,
    month: i32,
    day: i32,
    hour: i32,
    minute: i32,
    second: i32,
    date_style: i32,
    time_style: i32,
    out: *mut u16,
    out_cap: usize,
) -> i32 {
    use icu_datetime::fieldsets;
    use icu_datetime::options::{Length, TimePrecision, YearStyle};
    use icu_datetime::DateTimeFormatter;

    if out_cap != 0 && out.is_null() {
        return -1;
    }
    let Some(input) = datetime_input(year, month, day, hour, minute, second) else {
        return -1;
    };
    let output = if out_cap == 0 {
        &mut []
    } else {
        unsafe { core::slice::from_raw_parts_mut(out, out_cap) }
    };

    let to_length = |style: i32| match style {
        0 | 1 => Length::Long, // "full" maps to the closest available, "long"
        3 => Length::Short,
        _ => Length::Medium,
    };
    let ymd = |style: i32| {
        fieldsets::YMD::medium()
            .with_length(to_length(style))
            .with_year_style(YearStyle::NoEra)
    };
    let precision = |style: i32| {
        if style == 3 {
            TimePrecision::Minute
        } else {
            TimePrecision::Second
        }
    };
    let t = |style: i32| {
        fieldsets::T::medium()
            .with_length(to_length(style))
            .with_time_precision(precision(style))
    };

    let default_result = if calendar_len == 0
        && numbering_len == 0
        && unsafe { nullable_slice(locale_ptr, locale_len) } == b"en-US"
    {
        match (date_style, time_style) {
            (2, 2) => DEFAULT_EN_US_DATE_TIME_FORMATTER.with(|cache| {
                cache
                    .get_or_init(|| {
                        let locale = "en-US".parse::<icu_locale::Locale>().ok()?;
                        DateTimeFormatter::try_new(
                            (&locale).into(),
                            ymd(2).with_time(TimePrecision::Second),
                        )
                        .ok()
                    })
                    .as_ref()
                    .map(|formatter| {
                        crate::intl_datetime::write(
                            &formatter.format(&input),
                            output,
                            &mut [],
                            false,
                            None,
                        )
                    })
            }),
            (2, -1) => DEFAULT_EN_US_DATE_FORMATTER.with(|cache| {
                cache
                    .get_or_init(|| {
                        let locale = "en-US".parse::<icu_locale::Locale>().ok()?;
                        DateTimeFormatter::try_new((&locale).into(), ymd(2)).ok()
                    })
                    .as_ref()
                    .map(|formatter| {
                        crate::intl_datetime::write(
                            &formatter.format(&input),
                            output,
                            &mut [],
                            false,
                            None,
                        )
                    })
            }),
            (-1, 2) => DEFAULT_EN_US_TIME_FORMATTER.with(|cache| {
                cache
                    .get_or_init(|| {
                        let locale = "en-US".parse::<icu_locale::Locale>().ok()?;
                        DateTimeFormatter::try_new((&locale).into(), t(2)).ok()
                    })
                    .as_ref()
                    .map(|formatter| {
                        crate::intl_datetime::write(
                            &formatter.format(&input),
                            output,
                            &mut [],
                            false,
                            None,
                        )
                    })
            }),
            _ => None,
        }
    } else {
        None
    };
    if let Some(result) = default_result {
        return result
            .ok()
            .and_then(|(written, _)| i32::try_from(written).ok())
            .unwrap_or(-1);
    }

    let Some(locale) = parse_locale(locale_ptr, locale_len) else {
        return -1;
    };
    let Some((plan, _)) = DatePlan::new(
        &locale,
        unsafe { nullable_slice(calendar_ptr, calendar_len) },
        unsafe { nullable_slice(numbering_ptr, numbering_len) },
        date_style,
        time_style,
    ) else {
        return -1;
    };
    let Some((formatted, related_year)) = plan.formatted(&input) else {
        return -1;
    };
    crate::intl_datetime::write(
        &formatted,
        output,
        &mut [],
        false,
        plan.related.as_deref().zip(related_year.as_ref()),
    )
    .ok()
    .and_then(|(written, _)| i32::try_from(written).ok())
    .unwrap_or(-1)
}
// ---------------------------------------------------------------------------
// Intl.ListFormat — icu_list::ListFormatter (and/or/unit, wide/short/narrow).
// ---------------------------------------------------------------------------

/// A borrowed UTF-16 string, matching the C-side `MalU16Str`. Used to pass a JS
/// String array across the ABI without a UTF-8 round-trip in C.
#[repr(C)]
pub struct MalU16Str {
    pub ptr: *const u16,
    pub len: usize,
}

/// Literal spans alternate with the original UTF-16 inputs. Elements never
/// round-trip through scalar-value text, preserving lone surrogates and empties.
#[repr(C)]
pub struct MalI18nListLiteral {
    pub start: usize,
    pub len: usize,
}

#[cfg(feature = "intl-list-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_list_formatter_new(
    locale_ptr: *const u8,
    locale_len: usize,
    list_type: i32,
    length: i32,
) -> *mut core::ffi::c_void {
    use icu_list::options::{ListFormatterOptions, ListLength};
    use icu_list::ListFormatter;

    let Some(locale) = parse_locale(locale_ptr, locale_len) else {
        return core::ptr::null_mut();
    };
    let prefs = (&locale).into();
    let options = ListFormatterOptions::default().with_length(match length {
        1 => ListLength::Short,
        2 => ListLength::Narrow,
        _ => ListLength::Wide,
    });
    let formatter = match list_type {
        1 => ListFormatter::try_new_or(prefs, options),
        2 => ListFormatter::try_new_unit(prefs, options),
        _ => ListFormatter::try_new_and(prefs, options),
    };
    match formatter {
        Ok(formatter) => Box::into_raw(Box::new(formatter)).cast(),
        Err(_) => core::ptr::null_mut(),
    }
}

#[cfg(feature = "intl-list-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_list_formatter_free(handle: *mut core::ffi::c_void) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle.cast::<icu_list::ListFormatter>()) });
    }
}

#[cfg(feature = "intl-list-format")]
struct ListElement<'a>(&'a [u16]);

#[cfg(feature = "intl-list-format")]
impl writeable::Writeable for ListElement<'_> {
    fn write_to<W: core::fmt::Write + ?Sized>(&self, sink: &mut W) -> core::fmt::Result {
        // ICU inspects a scalar prefix for conditional conjunctions. Rendering
        // skips this adapter entirely and uses the original JS strings instead.
        for scalar in char::decode_utf16(self.0.iter().copied()) {
            sink.write_char(scalar.unwrap_or(char::REPLACEMENT_CHARACTER))?;
        }
        Ok(())
    }
}

#[cfg(feature = "intl-list-format")]
struct ListLiterals<'a> {
    out: &'a mut [u16],
    spans: &'a mut [MalI18nListLiteral],
    written: usize,
    start: usize,
    element: usize,
}

#[cfg(feature = "intl-list-format")]
impl core::fmt::Write for ListLiterals<'_> {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        for unit in text.encode_utf16() {
            if self.written >= i32::MAX as usize {
                return Err(core::fmt::Error);
            }
            if let Some(slot) = self.out.get_mut(self.written) {
                *slot = unit;
            }
            self.written += 1;
        }
        Ok(())
    }
}

#[cfg(feature = "intl-list-format")]
impl ListLiterals<'_> {
    fn close_span(&mut self) -> core::fmt::Result {
        let span = self.spans.get_mut(self.element).ok_or(core::fmt::Error)?;
        *span = MalI18nListLiteral { start: self.start, len: self.written - self.start };
        self.start = self.written;
        Ok(())
    }
}

#[cfg(feature = "intl-list-format")]
impl writeable::PartsWrite for ListLiterals<'_> {
    type SubPartsWrite = Self;

    fn with_part(
        &mut self,
        part: writeable::Part,
        mut f: impl FnMut(&mut Self) -> core::fmt::Result,
    ) -> core::fmt::Result {
        if part == icu_list::parts::ELEMENT {
            // ICU emits each input once, in order, even when it is empty.
            // Skipping the closure removes conversion and copying of elements.
            self.close_span()?;
            self.element += 1;
            Ok(())
        } else if part == icu_list::parts::LITERAL {
            f(self)
        } else {
            Err(core::fmt::Error)
        }
    }
}

/// Write UTF-16 literals and items_count + 1 spans into caller-owned buffers.
/// Returns the required literal capacity, or -1. No input or output is retained.
#[cfg(feature = "intl-list-format")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_list_formatter_literals(
    handle: *const core::ffi::c_void,
    items: *const MalU16Str,
    items_count: usize,
    out: *mut u16,
    out_cap: usize,
    spans: *mut MalI18nListLiteral,
    spans_cap: usize,
) -> i32 {
    use writeable::Writeable;

    if handle.is_null() || spans.is_null() || items_count >= spans_cap
        || (items_count != 0 && items.is_null()) || (out_cap != 0 && out.is_null()) {
        return -1;
    }
    let formatter = unsafe { &*handle.cast::<icu_list::ListFormatter>() };
    let items = unsafe { nullable_slice(items, items_count) };
    if items.iter().any(|item| item.len != 0 && item.ptr.is_null()) {
        return -1;
    }
    let values = items.iter().map(|item| ListElement(unsafe { nullable_u16_slice(item.ptr, item.len) }));
    let out = if out_cap == 0 { &mut [] } else { unsafe { core::slice::from_raw_parts_mut(out, out_cap) } };
    let spans = unsafe { core::slice::from_raw_parts_mut(spans, items_count + 1) };
    let mut sink = ListLiterals { out, spans, written: 0, start: 0, element: 0 };
    if formatter.format(values).write_to_parts(&mut sink).is_err()
        || sink.element != items_count || sink.close_span().is_err() {
        return -1;
    }
    sink.written as i32
}

// ---------------------------------------------------------------------------
// Intl.Segmenter — icu_segmenter (grapheme / word / sentence).
// ---------------------------------------------------------------------------

/// Segment `text` (UTF-16) at the given granularity (0 grapheme, 1 word, 2
/// sentence). Writes the segment boundary positions as UTF-16 indices into
/// `bounds_out` (including 0 and the end, so segment count = returned-1), and a
/// per-segment isWordLike flag (0/1) into `wordlike_out` (meaningful only for
/// word granularity). `cap` is the capacity of `bounds_out` in i32 elements.
/// Returns the number of boundaries written.
#[cfg(feature = "intl-segmenter")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_segment(
    granularity: i32,
    text_ptr: *const u16,
    text_len: usize,
    bounds_out: *mut i32,
    wordlike_out: *mut u8,
    cap: usize,
) -> usize {
    use icu_segmenter::options::{SentenceBreakInvariantOptions, WordBreakInvariantOptions};
    use icu_segmenter::{GraphemeClusterSegmenter, SentenceSegmenter, WordSegmenter};

    // ICU segmentation consumes scalar values, so malformed UTF-16 is lossy.
    let u = unsafe { nullable_u16_slice(text_ptr, text_len) };
    let s = String::from_utf16_lossy(u);

    // Map each UTF-8 byte offset (on a char boundary) to a UTF-16 index in `s`.
    #[cfg(any(feature = "std", test))]
    use std::collections::HashMap;
    #[cfg(not(any(feature = "std", test)))]
    use hashbrown::HashMap;
    let mut byte_to_utf16: HashMap<usize, i32> = HashMap::new();
    let mut utf16: i32 = 0;
    for (b, c) in s.char_indices() {
        byte_to_utf16.insert(b, utf16);
        utf16 += c.len_utf16() as i32;
    }
    byte_to_utf16.insert(s.len(), utf16);

    let map = |b: usize| -> i32 { *byte_to_utf16.get(&b).unwrap_or(&0) };

    let mut bounds: Vec<i32> = Vec::new();
    let mut word_like: Vec<u8> = Vec::new();

    if granularity == 1 {
        let segmenter = WordSegmenter::new_auto(WordBreakInvariantOptions::default());
        let mut it = segmenter.segment_str(&s);
        let mut prev = it.next();
        if let Some(p) = prev {
            bounds.push(map(p));
        }
        while let Some(b) = it.next() {
            bounds.push(map(b));
            word_like.push(if it.is_word_like() { 1 } else { 0 });
            prev = Some(b);
        }
        let _ = prev;
    } else if granularity == 2 {
        let segmenter = SentenceSegmenter::new(SentenceBreakInvariantOptions::default());
        for b in segmenter.segment_str(&s) {
            bounds.push(map(b));
        }
    } else {
        let segmenter = GraphemeClusterSegmenter::new();
        for b in segmenter.segment_str(&s) {
            bounds.push(map(b));
        }
    }

    let n = bounds.len().min(cap);
    if !bounds_out.is_null() {
        for (i, v) in bounds.iter().take(n).enumerate() {
            unsafe { *bounds_out.add(i) = *v };
        }
    }
    if !wordlike_out.is_null() {
        for (i, v) in word_like.iter().take(n.saturating_sub(1)).enumerate() {
            unsafe { *wordlike_out.add(i) = *v };
        }
    }
    bounds.len()
}

// ---------------------------------------------------------------------------
// Intl.DisplayNames — icu_experimental::displaynames (region/script/language).
// ---------------------------------------------------------------------------

/// Display name for a code. kind: 0 region, 1 script, 2 language. style: 0 long,
/// 1 short, 2 narrow. Writes UTF-8 into `out`; returns the length, -1 when there
/// is no name (C decides Fallback), or -2 when the code is structurally invalid.
#[cfg(feature = "intl-display-names")]
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_display_name(
    locale_ptr: *const u8,
    locale_len: usize,
    kind: i32,
    style: i32,
    code_ptr: *const u8,
    code_len: usize,
    out: *mut u8,
    out_cap: i32,
) -> i32 {
    use icu_experimental::displaynames::multi::{
        LanguageDisplayNames, RegionDisplayNames, ScriptDisplayNames,
    };
    use icu_experimental::displaynames::{DisplayNamesOptions, Style};
    use icu_locale::subtags::{Language, Region, Script};

    let Some(locale) = parse_locale(locale_ptr, locale_len) else {
        return -1;
    };
    let code_bytes = unsafe { core::slice::from_raw_parts(code_ptr, code_len) };
    let Ok(code) = core::str::from_utf8(code_bytes) else {
        return -2;
    };
    let prefs = (&locale).into();
    let mut options = DisplayNamesOptions::default();
    options.style = Some(match style {
        1 => Style::Short,
        2 => Style::Narrow,
        _ => Style::Long,
    });

    let name: Option<String> = match kind {
        0 => {
            let Ok(region) = code.parse::<Region>() else {
                return -2;
            };
            RegionDisplayNames::try_new(prefs, options)
                .ok()
                .and_then(|d| d.of(region).map(|s| s.to_string()))
        }
        1 => {
            let Ok(script) = code.parse::<Script>() else {
                return -2;
            };
            ScriptDisplayNames::try_new(prefs, options)
                .ok()
                .and_then(|d| d.of(script).map(|s| s.to_string()))
        }
        2 => {
            let Ok(language) = code.parse::<Language>() else {
                return -2;
            };
            LanguageDisplayNames::try_new(prefs, options)
                .ok()
                .and_then(|d| d.of(language).map(|s| s.to_string()))
        }
        _ => return -1,
    };
    match name {
        Some(text) => unsafe { write_utf8(&text, out, out_cap) },
        None => -1,
    }
}

} // mod intl

/// Status codes returned by fallible FFI entry points. The C side maps these to
/// the appropriate JS exception (e.g. `Range` -> RangeError). Mirrors the enum in
/// mal_i18n.h; kept at crate root (not in `mod intl`) as the FFI return-code
/// contract, independent of the `intl` feature.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum MalI18nStatus {
    Ok = 0,
    /// A value was outside the spec-permitted range (-> RangeError).
    Range = 1,
    /// A locale / option / argument was structurally invalid (-> RangeError).
    Invalid = 2,
    /// An internal i18n-library error with no direct JS mapping (-> RangeError).
    Internal = 3,
    /// The caller-provided output buffer was too small; retry with the
    /// `needed` length reported via the out-pointer (probe-then-fill).
    BufferTooSmall = 4,
}

/// Spike-only smoke entry point: confirms argument marshaling across the ABI.
/// Removed once a real primitive exists.
#[no_mangle]
pub extern "C" fn mal_i18n_spike_roundtrip(x: u32) -> u32 {
    x.wrapping_mul(2).wrapping_add(1)
}

// ---------------------------------------------------------------------------
// Timezone — Date's LocalTZA. Backed by jiff's bundled tzdb so offsets are
// deterministic and historically/future correct, while the chosen zone is the
// host's (TZ env, then the /etc/localtime symlink). Cached once per process.
// ---------------------------------------------------------------------------

fn system_time_zone() -> &'static native_timezone::TimeZone {
    static TZ: once_cell::race::OnceBox<native_timezone::TimeZone> = once_cell::race::OnceBox::new();
    TZ.get_or_init(|| alloc::boxed::Box::new(native_timezone::system()))
}

/// Project an ECMAScript Date instant into Jiff's supported span. Gregorian
/// calendars repeat every 400 years, including the weekday of each date, so
/// this preserves recurring TZif/POSIX rules outside Jiff's year range.
const DATE_GREGORIAN_CYCLE_MS: i64 = 146_097 * 86_400_000;

fn date_offset_timestamp(epoch_ms: i64) -> jiff_core::Timestamp {
    use jiff_core::Timestamp;

    if let Ok(timestamp) = Timestamp::from_millisecond(epoch_ms) {
        return timestamp;
    }

    const GREGORIAN_CYCLE_MS: i128 = DATE_GREGORIAN_CYCLE_MS as i128;
    let epoch_ms = epoch_ms as i128;
    let boundary_ms = if epoch_ms < 0 {
        Timestamp::MIN.as_millisecond() as i128
    } else {
        Timestamp::MAX.as_millisecond() as i128
    };
    let distance = (epoch_ms - boundary_ms).abs();
    let cycles = (distance + GREGORIAN_CYCLE_MS - 1) / GREGORIAN_CYCLE_MS;
    let mapped_ms = if epoch_ms < boundary_ms {
        epoch_ms + cycles * GREGORIAN_CYCLE_MS
    } else {
        epoch_ms - cycles * GREGORIAN_CYCLE_MS
    };
    let Ok(mapped) = Timestamp::from_millisecond(mapped_ms as i64) else {
        unreachable!("400-year projection must fit the timezone reader's timestamp range")
    };
    mapped
}

/// Offset east-of-UTC, in milliseconds, of the system zone at the UTC instant
/// `epoch_ms` across the full ECMAScript Date range.
fn offset_ms_at(tz: &native_timezone::TimeZone, epoch_ms: i64) -> i64 {
    tz.to_offset(date_offset_timestamp(epoch_ms)).seconds() as i64 * 1000
}

/// LocalTZA(epoch_ms): the system zone's offset (ms east of UTC) at that UTC
/// instant. The C side computes LocalTime(t) = t + this.
#[no_mangle]
pub extern "C" fn mal_i18n_local_offset_ms(epoch_ms: i64) -> i64 {
    offset_ms_at(system_time_zone(), epoch_ms)
}

fn utc_from_local_ms_at(tz: &native_timezone::TimeZone, local_ms: i64) -> i64 {
    let local = date_offset_timestamp(local_ms).to_datetime(jiff_core::tz::Offset::UTC);
    let offset_ms = tz.local_offset(local).seconds() as i64 * 1000;
    // ECMAScript Date's local intermediates are at most one day beyond TimeClip
    // and cannot overflow. Keep the flat FFI total for arbitrary i64 callers too.
    local_ms.saturating_sub(offset_ms)
}

/// UTC(local_ms): map a local wall-clock (expressed as ms-since-epoch as if it
/// were UTC) back to the UTC instant. Compatible disambiguation selects
/// the earlier instant in a fold and advances by the gap for a nonexistent time.
#[no_mangle]
pub extern "C" fn mal_i18n_utc_from_local_ms(local_ms: i64) -> i64 {
    utc_from_local_ms_at(system_time_zone(), local_ms)
}

/// Write the system zone's IANA name (e.g. "Europe/Amsterdam", "UTC") into `buf`
/// as UTF-8, up to `cap` bytes. Returns the full byte length (probe with cap=0).
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_local_tz_name(buf: *mut u8, cap: i32) -> i32 {
    unsafe { ffi::write_utf8(system_time_zone().name(), buf, cap) }
}

#[cfg(test)]
mod date_timezone_tests {
    use super::{date_offset_timestamp, native_timezone::TimeZone, offset_ms_at, utc_from_local_ms_at};

    fn bundled(name: &str) -> TimeZone {
        let (name, bytes) = jiff_tzdb::get(name).unwrap();
        TimeZone::from_tzif(Some(name), bytes).unwrap()
    }

    fn utc_ms(dt: jiff::civil::DateTime) -> i64 {
        jiff::tz::TimeZone::UTC
            .to_timestamp(dt)
            .unwrap()
            .as_millisecond()
    }

    #[test]
    fn named_zone_offsets_cover_ecmascript_date_extremes() {
        let tz = bundled("Europe/Amsterdam");

        assert_ne!(offset_ms_at(&tz, -8_640_000_000_000_000), 0);
        assert_ne!(offset_ms_at(&tz, 8_640_000_000_000_000), 0);
    }

    #[test]
    fn local_to_utc_uses_compatible_dst_disambiguation() {
        use jiff::civil::date;

        let tz = bundled("Europe/Amsterdam");

        let fold = utc_ms(date(2024, 10, 27).at(2, 30, 0, 0));
        let fold_expected = utc_ms(date(2024, 10, 27).at(0, 30, 0, 0));
        assert_eq!(utc_from_local_ms_at(&tz, fold), fold_expected);

        let gap = utc_ms(date(2024, 3, 31).at(2, 30, 0, 0));
        let gap_expected = utc_ms(date(2024, 3, 31).at(1, 30, 0, 0));
        assert_eq!(utc_from_local_ms_at(&tz, gap), gap_expected);
    }

    #[test]
    fn date_offsets_and_local_conversion_match_jiff_across_bundled_zones() {
        use jiff::{civil::date, tz, Timestamp};

        for name in jiff_tzdb::available() {
            let zone = bundled(name);
            let (_, bytes) = jiff_tzdb::get(name).unwrap();
            let oracle = tz::TimeZone::tzif(name, bytes).unwrap();
            let compare = |milliseconds: i64| {
                let projected_ms = date_offset_timestamp(milliseconds).as_millisecond();
                let instant = Timestamp::from_millisecond(projected_ms).unwrap();
                let local = tz::Offset::UTC.to_datetime(instant);
                let offset = oracle.to_offset(instant).seconds() as i64 * 1000;
                let utc = oracle.to_ambiguous_timestamp(local).compatible().unwrap().as_millisecond();
                assert_eq!(offset_ms_at(&zone, milliseconds), offset, "{name} UTC at {milliseconds}");
                assert_eq!(
                    utc_from_local_ms_at(&zone, milliseconds),
                    milliseconds.saturating_sub(projected_ms - utc),
                    "{name} local at {milliseconds}",
                );
            };
            for ms in [i64::MIN, -8_640_000_000_000_000, 0, 8_640_000_000_000_000, i64::MAX] {
                compare(ms);
            }
            let start = Timestamp::from_millisecond(utc_ms(date(1800, 1, 1).at(0, 0, 0, 0))).unwrap();
            let end = utc_ms(date(2100, 1, 1).at(0, 0, 0, 0));
            for transition in oracle.following(start) {
                let instant = transition.timestamp().as_millisecond();
                if instant >= end {
                    break;
                }
                let prior = Timestamp::from_millisecond(instant - 1).unwrap();
                let before = instant + oracle.to_offset(prior).seconds() as i64 * 1000;
                let after = instant + transition.offset().seconds() as i64 * 1000;
                for edge in [instant, before, after] {
                    for delta in [-1, 0, 1] {
                        compare(edge + delta);
                    }
                }
            }
        }
    }
}
