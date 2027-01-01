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
pub const MAL_I18N_ABI_VERSION: u32 = 21;

/// Returns the ABI version baked into this archive.
#[no_mangle]
pub extern "C" fn mal_i18n_abi_version() -> u32 {
    MAL_I18N_ABI_VERSION
}

// The Intl (ICU4X) surface. The Date timezone reader is always built. The
// `#[no_mangle]` symbols export from inside this module regardless of Rust visibility.
mod intl_data;
mod intl_data_markers;
mod intl_recent;
mod intl_relative_time;
mod intl_duration;
mod intl_rounding;
mod intl_plural;
mod intl_number;
mod intl_datetime;
mod intl_display_names;
mod intl_date_format;
mod intl_date_names;
mod intl_date_numbers;
mod intl_date_patterns;
mod intl_notation;
mod intl_parts;
mod intl_unit;
mod intl_decimal;

mod intl_hour_cycles;
mod intl_calendars;
mod intl_locale_aliases;
mod intl_locale_preferences;
mod intl_subdivisions;
mod intl_week_data;

mod intl {
use alloc::boxed::Box;
use alloc::rc::Rc;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use crate::ffi::{nullable_slice, nullable_u16_slice, write_utf8};
use crate::intl_data::{available_locale, best_available_locale, locale_data, service, Linked};
use crate::intl_recent::Recent;

// ICU4X stores only 2-3 letter languages. Longer UTS 35 languages have no
// CLDR language data. Use a reserved private-use language for ICU lookups and
// retain both original spellings (primary and transformed language) for output.
pub(super) struct LocaleTag {
    pub(super) locale: icu_locale::Locale,
    pub(super) language: Option<String>,
    transformed_language: Option<String>,
}

impl LocaleTag {
    pub(super) fn parse(bytes: &[u8]) -> Option<Self> {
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

fn maximize_locale(id: &mut icu_locale::LanguageIdentifier) {
    locale_data().expander.maximize(id);
    // ICU leaves unresolved `und` unchanged; Intl retains the CLDR default fallback.
    if id.language.is_unknown() {
        let (language, script, region) = locale_data().likely_subtags.get().und;
        id.language = language;
        id.script.get_or_insert(script);
        id.region.get_or_insert(region);
    }
}

pub(super) fn canonicalize_locale_extension_types(locale: &mut icu_locale::Locale) {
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
            locale_data().canonicalizer.canonicalize(locale);
            canonicalize_locale_extension_types(locale);
            unsafe { write_utf8(&tag.identifier(), out, out_cap) }
        },
        None => -1,
    }
}

/// The default locale: that of the environment when the application selected it, read
/// from the variables Node reads, and otherwise `en-US`, which every application has.
pub(super) fn default_locale() -> &'static str {
    static DEFAULT: once_cell::race::OnceBox<&'static str> = once_cell::race::OnceBox::new();
    *DEFAULT.get_or_init(|| {
        let value = [c"LC_ALL", c"LC_MESSAGES", c"LANG"].into_iter().find_map(|name| {
            let value = unsafe { libc::getenv(name.as_ptr()) };
            // SAFETY: `process.env` writes to a copy, so these C strings never change.
            let value = (!value.is_null()).then(|| unsafe { core::ffi::CStr::from_ptr(value) })?;
            (!value.is_empty()).then_some(value)
        });
        let locale = value.and_then(|value| {
            // POSIX: language_TERRITORY.codeset@modifier.
            let name = value.to_bytes().split(|byte| matches!(byte, b'.' | b'@')).next()?;
            let mut tag = LocaleTag::parse(core::str::from_utf8(name).ok()?.replace('_', "-").as_bytes())?;
            locale_data().canonicalizer.canonicalize(&mut tag.locale);
            best_available_locale(&tag.base_name())
        });
        Box::new(locale.unwrap_or("en-US"))
    })
}

/// Write the default locale into `out` and return its length.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_default_locale(out: *mut u8, out_cap: i32) -> i32 {
    unsafe { write_utf8(default_locale(), out, out_cap) }
}

/// Write the application's locale that best fits a canonical tag, with the tag's
/// extensions, and return its length, or -1 when the application has none.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_available_locale(tag_ptr: *const u8, tag_len: usize, out: *mut u8, out_cap: i32) -> i32 {
    let tag = core::str::from_utf8(unsafe { nullable_slice(tag_ptr, tag_len) }).ok();
    match tag.and_then(available_locale) {
        Some(locale) => unsafe { write_utf8(&locale, out, out_cap) },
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
    if locale.id.script.is_none() { maximize_locale(&mut locale.id); }
    let Some(script) = locale.id.script else { return -1; };
    let code = script.to_tinystr().to_unvalidated();
    let data = locale_data().directions.get();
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
    locale_data().canonicalizer.canonicalize(&mut region_locale);
    let region = region_locale.id.region?;
    let canonical = icu_locale::extensions::unicode::SubdivisionId::new(region, subdivision.suffix);
    (region != subdivision.region && crate::intl_subdivisions::valid(&canonical.to_string())).then_some(region)
}

pub(super) fn locale_hour_cycle(mut locale: icu_locale::Locale) -> String {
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
            maximize_locale(&mut locale.id);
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
    maximize_locale(&mut tag.locale.id);
    unsafe { write_utf8(&tag.identifier(), out, out_cap) }
}

/// Remove likely subtags (Intl.Locale.prototype.minimize) and write the result.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_locale_minimize(tag_ptr: *const u8, tag_len: usize, out: *mut u8, out_cap: i32) -> i32 {
    let Some(mut tag) = LocaleTag::parse(unsafe { nullable_slice(tag_ptr, tag_len) }) else {
        return -1;
    };
    maximize_locale(&mut tag.locale.id);
    locale_data().expander.minimize(&mut tag.locale.id);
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

fn compare_utf16_with_collator(
    collator: &icu_collator::Collator,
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
    match collator.as_borrowed().compare_utf16(a, b) {
        core::cmp::Ordering::Less => -1,
        core::cmp::Ordering::Equal => 0,
        core::cmp::Ordering::Greater => 1,
    }
}

crate::thread_local! {
    /// String#localeCompare with omitted locales/options uses this exact immutable
    /// default plan. Each VM mutator stays on one thread, so TLS avoids both
    /// synchronization and per-call setup.
    static DEFAULT_COLLATOR: core::cell::OnceCell<Option<CollatorPlan>> =
        const { core::cell::OnceCell::new() };
}

/// What a program asks a collator for besides the locale's own.
struct CollatorRequest<'a> {
    collation: &'a [u8],
    /// The collations for searching differ, but ICU4X has no data of them.
    search: bool,
    /// 0 primary, 1 secondary, 2 tertiary.
    strength: i32,
    case_level: bool,
    /// 0 leaves it to the locale, 1 is on and 2 is off, also for the punctuation.
    numeric: i32,
    ignore_punctuation: i32,
    /// 0 leaves it to the locale, 1 is upper, 2 is lower and 3 is neither.
    case_first: i32,
}

struct CollatorPlan {
    collator: icu_collator::Collator,
    /// With the extension keywords that decided something.
    locale: String,
    collation: &'static str,
}

#[repr(C)]
pub struct MalI18nCollatorResolved {
    locale: *const u8,
    locale_len: usize,
    collation: *const u8,
    collation_len: usize,
    ignore_punctuation: i32,
    numeric: i32,
    case_first: i32,
}

/// Build a Collator for `locale` with ECMA-402-mapped options, see `CollatorRequest`.
/// Returns a handle, whose data `resolved` points into, or null on failure.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_collator_new(
    locale_ptr: *const u8,
    locale_len: usize,
    collation_ptr: *const u8,
    collation_len: usize,
    search: i32,
    strength: i32,
    case_level: i32,
    numeric: i32,
    case_first: i32,
    ignore_punctuation: i32,
    resolved: *mut MalI18nCollatorResolved,
) -> *mut core::ffi::c_void {
    use icu_collator::options::AlternateHandling;
    use icu_collator::preferences::{CollationCaseFirst, CollationNumericOrdering};

    let key = unsafe { nullable_slice(locale_ptr, locale_len) };
    let collation = unsafe { nullable_slice(collation_ptr, collation_len) };
    let options = [search, strength, case_level, numeric, case_first, ignore_punctuation];
    let plan = COLLATORS.with(|collators| {
        collators.find_or_build(&[key, collation], &options, || {
            let locale = parse_locale(locale_ptr, locale_len)?;
            let request = CollatorRequest {
                collation,
                search: search != 0,
                strength,
                case_level: case_level != 0,
                numeric,
                ignore_punctuation,
                case_first,
            };
            new_collator(locale, &request)
        })
    });
    let Some(plan) = plan else {
        return core::ptr::null_mut();
    };
    if let Some(resolved) = unsafe { resolved.as_mut() } {
        let options = plan.collator.as_borrowed().resolved_options();
        *resolved = MalI18nCollatorResolved {
            locale: plan.locale.as_ptr(),
            locale_len: plan.locale.len(),
            collation: plan.collation.as_ptr(),
            collation_len: plan.collation.len(),
            ignore_punctuation: i32::from(options.alternate_handling == AlternateHandling::Shifted),
            numeric: i32::from(options.numeric == CollationNumericOrdering::True),
            case_first: match options.case_first {
                CollationCaseFirst::Upper => 1,
                CollationCaseFirst::Lower => 2,
                _ => 0,
            },
        };
    }
    Rc::into_raw(plan).cast_mut().cast()
}

fn new_collator(
    mut locale: icu_locale::Locale,
    request: &CollatorRequest<'_>,
) -> Option<CollatorPlan> {
    use icu_collator::options::{AlternateHandling, CaseLevel, CollatorOptions, Strength};
    use icu_collator::preferences::{
        CollationCaseFirst, CollationNumericOrdering, CollationType,
    };
    use icu_collator::provider::CollationMetadataV1;
    use icu_collator::{Collator, CollatorPreferences};
    use icu_locale::extensions::unicode::{key, Value};
    use icu_provider::prelude::*;

    const DATA: Linked<service::Collator> = Linked::new();
    let mut prefs = CollatorPreferences::from(&locale);
    let data_locale = CollationMetadataV1::make_locale(prefs.locale_preferences);
    let supported = |collation: &CollationType| {
        let attributes = DataMarkerAttributes::from_str_or_panic(collation.as_str());
        let mut data_request = DataRequest::default();
        data_request.id =
            DataIdentifierBorrowed::for_marker_attributes_and_locale(attributes, &data_locale);
        data_request.metadata.silent = true;
        let metadata: Result<DataResponse<CollationMetadataV1>, _> = DATA.load(data_request);
        // These are no choices, but what a locale and a search come down to.
        !matches!(collation, CollationType::Standard | CollationType::Search)
            && !request.search
            && metadata.is_ok()
    };
    let from_locale = prefs.collation_type.take().filter(supported);
    let from_option = Value::try_from_utf8(request.collation)
        .ok()
        .and_then(|value| CollationType::try_from(&value).ok())
        .filter(supported);
    prefs.collation_type = from_option.or(from_locale);

    let keywords = &mut locale.extensions.unicode.keywords;
    let mut retain = |key, kept: bool| {
        if !kept {
            keywords.remove(key);
        }
    };
    retain(key!("co"), from_locale.is_some() && prefs.collation_type == from_locale);
    let numeric = match request.numeric {
        1 => Some(CollationNumericOrdering::True),
        2 => Some(CollationNumericOrdering::False),
        _ => prefs.numeric_ordering,
    };
    retain(key!("kn"), prefs.numeric_ordering.is_some() && numeric == prefs.numeric_ordering);
    prefs.numeric_ordering = numeric;
    let case_first = match request.case_first {
        1 => Some(CollationCaseFirst::Upper),
        2 => Some(CollationCaseFirst::Lower),
        3 => Some(CollationCaseFirst::False),
        _ => prefs.case_first,
    };
    retain(key!("kf"), prefs.case_first.is_some() && case_first == prefs.case_first);
    prefs.case_first = case_first;
    let relevant = [key!("co"), key!("kf"), key!("kn")];
    keywords.retain_by_key(|key| relevant.contains(key));
    let kept = core::mem::take(keywords);
    locale.extensions = Default::default();
    locale.extensions.unicode.keywords = kept;

    let mut options = CollatorOptions::default();
    options.strength = Some(match request.strength {
        0 => Strength::Primary,
        1 => Strength::Secondary,
        _ => Strength::Tertiary,
    });
    if request.case_level {
        options.case_level = Some(CaseLevel::On);
    }
    options.alternate_handling = match request.ignore_punctuation {
        1 => Some(AlternateHandling::Shifted),
        2 => Some(AlternateHandling::NonIgnorable),
        _ => None,
    };
    let collation = prefs.collation_type.as_ref().map_or("default", CollationType::as_str);
    let collator = Collator::try_new_unstable(&DATA, prefs, options).ok()?;
    Some(CollatorPlan { collator, locale: locale.to_string(), collation })
}

/// What `mal_i18n_prepared_collator_compare_utf16` has in `options`.
fn prepared_request(options: i32) -> CollatorRequest<'static> {
    CollatorRequest {
        collation: &[],
        search: false,
        strength: options & 3,
        case_level: options & 4 != 0,
        numeric: (options >> 3) & 1,
        ignore_punctuation: 0,
        case_first: options >> 4,
    }
}

crate::thread_local! {
    static COLLATORS: Recent<CollatorPlan> = const { Recent::new() };
    /// By the locale as the program wrote it, so that a hit canonicalizes nothing.
    static PREPARED_COLLATORS: Recent<CollatorPlan> = const { Recent::new() };
}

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
    PREPARED_COLLATORS.with(|collators| {
        let known = collators.find(&[key], &[options]);
        if known.is_some() && !cache_hit.is_null() { unsafe { *cache_hit = 1; } }
        let collator = known.or_else(|| collators.find_or_build(&[key], &[options], || {
            let mut locale = parse_locale(locale_ptr, locale_len)?;
            locale_data().canonicalizer.canonicalize(&mut locale);
            // Match the C constructor's canonical tag capacity before preparing its plan.
            let tag = locale.to_string();
            if tag.len() >= 160 { return None; }
            let tag = available_locale(&tag).unwrap_or_else(|| default_locale().to_string());
            let locale = parse_locale(tag.as_ptr(), tag.len())?;
            new_collator(locale, &prepared_request(options))
        }));
        collator.map_or(2, |collator| compare_utf16_with_collator(&collator.collator, a_ptr, a_len, b_ptr, b_len))
    })
}

#[cfg(test)]
mod collation_tests {
    use super::*;

    #[test]
    fn prepared_collation_preserves_options_and_bounds_cache_retention() {
        let locale = b"en-US";
        let a = [0x0032, 0x00e4];
        let b = [0x0031, 0x0030, 0x0061];
        for flags in 0..48 {
            if flags & 3 == 3 || (flags & 4 != 0 && flags & 3 != 0) { continue; }
            let mut hit = 255;
            unsafe {
                let fresh = mal_i18n_collator_new(locale.as_ptr(), locale.len(), core::ptr::null(), 0, 0, flags & 3, (flags >> 2) & 1, (flags >> 3) & 1, flags >> 4, 0, core::ptr::null_mut());
                assert!(!fresh.is_null());
                let expected = mal_i18n_collator_compare_utf16(fresh, a.as_ptr(), a.len(), b.as_ptr(), b.len());
                mal_i18n_collator_free(fresh);
                assert_eq!(mal_i18n_prepared_collator_compare_utf16(locale.as_ptr(), locale.len(), flags, a.as_ptr(), a.len(), b.as_ptr(), b.len(), &mut hit), expected);
                assert_eq!(hit, 0);
                assert_eq!(mal_i18n_prepared_collator_compare_utf16(locale.as_ptr(), locale.len(), flags, a.as_ptr(), a.len(), b.as_ptr(), b.len(), &mut hit), expected);
                assert_eq!(hit, 1);
            }
        }
        let mut hit = 255;
        unsafe { mal_i18n_prepared_collator_compare_utf16(locale.as_ptr(), locale.len(), 0, a.as_ptr(), a.len(), b.as_ptr(), b.len(), &mut hit); }
        assert_eq!(hit, 0);
    }
}

/// Compare two UTF-16 strings with a collator handle: -1 / 0 / 1.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_collator_compare_utf16(
    handle: *mut core::ffi::c_void,
    a_ptr: *const u16,
    a_len: usize,
    b_ptr: *const u16,
    b_len: usize,
) -> i32 {
    let plan = unsafe { &*handle.cast::<CollatorPlan>() };
    compare_utf16_with_collator(&plan.collator, a_ptr, a_len, b_ptr, b_len)
}

/// Compare with the thread-local Collator of the default locale. Returns 2 only if the
/// default plan could not be constructed; ordinary results are -1 / 0 / 1.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_default_collator_compare_utf16(
    a_ptr: *const u16,
    a_len: usize,
    b_ptr: *const u16,
    b_len: usize,
) -> i32 {
    let default = || new_collator(default_locale().parse().ok()?, &prepared_request(2));
    DEFAULT_COLLATOR.with(|slot| match slot.get_or_init(default) {
        Some(plan) => compare_utf16_with_collator(&plan.collator, a_ptr, a_len, b_ptr, b_len),
        None => 2,
    })
}

/// Free a collator handle from `mal_i18n_collator_new`. Null-tolerant (idempotent
/// GC finalizer).
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_collator_free(handle: *mut core::ffi::c_void) {
    if handle.is_null() {
        return;
    }
    drop(unsafe { Rc::from_raw(handle.cast::<CollatorPlan>()) });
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
    let provider = Linked::<service::ListFormat>::new();
    let formatter = match list_type {
        1 => ListFormatter::try_new_or_unstable(&provider, prefs, options),
        2 => ListFormatter::try_new_unit_unstable(&provider, prefs, options),
        _ => ListFormatter::try_new_and_unstable(&provider, prefs, options),
    };
    match formatter {
        Ok(formatter) => Box::into_raw(Box::new(formatter)).cast(),
        Err(_) => core::ptr::null_mut(),
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_list_formatter_free(handle: *mut core::ffi::c_void) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle.cast::<icu_list::ListFormatter>()) });
    }
}

struct ListElement<'a>(&'a [u16]);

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

struct ListLiterals<'a> {
    out: &'a mut [u16],
    spans: &'a mut [MalI18nListLiteral],
    written: usize,
    start: usize,
    element: usize,
}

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

impl ListLiterals<'_> {
    fn close_span(&mut self) -> core::fmt::Result {
        let span = self.spans.get_mut(self.element).ok_or(core::fmt::Error)?;
        *span = MalI18nListLiteral { start: self.start, len: self.written - self.start };
        self.start = self.written;
        Ok(())
    }
}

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

/// The segmenters, each loaded on its first use: a segmenter depends on no option, and
/// loading the word segmenter reads the models of every linked language.
struct Segmenters {
    grapheme: once_cell::race::OnceBox<icu_segmenter::GraphemeClusterSegmenter>,
    word: once_cell::race::OnceBox<icu_segmenter::WordSegmenter>,
    sentence: once_cell::race::OnceBox<icu_segmenter::SentenceSegmenter>,
}

fn segmenters() -> &'static Segmenters {
    static SEGMENTERS: Segmenters = Segmenters {
        grapheme: once_cell::race::OnceBox::new(),
        word: once_cell::race::OnceBox::new(),
        sentence: once_cell::race::OnceBox::new(),
    };
    &SEGMENTERS
}

impl Segmenters {
    const DATA: Linked<service::Segmenter> = Linked::new();

    fn grapheme(&self) -> Option<&icu_segmenter::GraphemeClusterSegmenter> {
        let load = || icu_segmenter::GraphemeClusterSegmenter::try_new_unstable(&Self::DATA).map(Box::new);
        self.grapheme.get_or_try_init(load).ok()
    }

    /// Text in a script whose words only a model can find splits by the rules that need
    /// none when the application selected no language with that model.
    fn word(&self) -> Option<&icu_segmenter::WordSegmenter> {
        let load = || icu_segmenter::WordSegmenter::try_new_auto_unstable(&Self::DATA, Default::default()).map(Box::new);
        self.word.get_or_try_init(load).ok()
    }

    fn sentence(&self) -> Option<&icu_segmenter::SentenceSegmenter> {
        let load = || icu_segmenter::SentenceSegmenter::try_new_unstable(&Self::DATA, Default::default()).map(Box::new);
        self.sentence.get_or_try_init(load).ok()
    }
}

/// Segment `text` (UTF-16) at the given granularity (0 grapheme, 1 word, 2
/// sentence). Writes the segment boundary positions as UTF-16 indices into
/// `bounds_out` (including 0 and the end, so segment count = returned-1), and a
/// per-segment isWordLike flag (0/1) into `wordlike_out` (meaningful only for
/// word granularity). `cap` is the capacity of `bounds_out` in i32 elements.
/// Returns the number of boundaries written.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_segment(
    granularity: i32,
    text_ptr: *const u16,
    text_len: usize,
    bounds_out: *mut i32,
    wordlike_out: *mut u8,
    cap: usize,
) -> usize {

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
        let Some(segmenter) = segmenters().word() else { return 0 };
        let segmenter = segmenter.as_borrowed();
        // ICU4X forgets that a segment is a word at a combining mark. Such a mark belongs
        // to the character before it, so the first character decides.
        let starts_word = |segment: &str| {
            let first = segment.chars().next().map_or(0, char::len_utf8);
            let mut it = segmenter.segment_str(&segment[..first]);
            first < segment.len() && it.by_ref().nth(1).is_some() && it.is_word_like()
        };
        let mut it = segmenter.segment_str(&s);
        let mut start = 0;
        while let Some(end) = it.next() {
            bounds.push(map(end));
            if end > 0 {
                word_like.push(u8::from(it.is_word_like() || starts_word(&s[start..end])));
            }
            start = end;
        }
    } else if granularity == 2 {
        let Some(segmenter) = segmenters().sentence() else { return 0 };
        for b in segmenter.as_borrowed().segment_str(&s) {
            bounds.push(map(b));
        }
    } else {
        let Some(segmenter) = segmenters().grapheme() else { return 0 };
        for b in segmenter.as_borrowed().segment_str(&s) {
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

/// The last whole millisecond that Jiff reads, where its maximum has a fraction of a second.
const DATE_LAST_INSTANT_MS: i64 = jiff_core::Timestamp::MAX.as_second() * 1000;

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
        DATE_LAST_INSTANT_MS as i128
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

/// The instants around `epoch_ms`, from the first up to the second, that all have its offset.
/// Those before `since` are left out.
fn offset_span_at(tz: &native_timezone::TimeZone, epoch_ms: i64, since: i64) -> (i64, i64) {
    use jiff_core::Timestamp;

    let instant = match Timestamp::from_millisecond(epoch_ms) {
        Ok(instant) if epoch_ms < DATE_LAST_INSTANT_MS => instant,
        // Only this instant has the projection that its offset comes from.
        _ => return (epoch_ms, epoch_ms.saturating_add(1)),
    };
    let mut from = Timestamp::from_millisecond(since).unwrap_or(Timestamp::MIN);
    loop {
        match tz.next_transition(from) {
            Some(next) if next <= instant => from = next,
            next => {
                let to = next.map_or(DATE_LAST_INSTANT_MS, |next| next.as_millisecond());
                return (from.as_millisecond(), to);
            }
        }
    }
}

/// The offset of `mal_i18n_local_offset_ms`, with the span of instants that share it, from
/// `from` up to `to`. It doesn't begin before `since`, which should be close to `epoch_ms`.
///
/// # Safety
/// `from` and `to` must be writable.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_local_offset_span(
    epoch_ms: i64,
    since: i64,
    from: *mut i64,
    to: *mut i64,
) -> i64 {
    let tz = system_time_zone();
    let span = offset_span_at(tz, epoch_ms, since);
    unsafe {
        *from = span.0;
        *to = span.1;
    }
    offset_ms_at(tz, epoch_ms)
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
    use super::{
        date_offset_timestamp, native_timezone::TimeZone, offset_ms_at, offset_span_at,
        utc_from_local_ms_at, DATE_LAST_INSTANT_MS,
    };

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
    fn offset_spans_end_where_the_offset_of_any_bundled_zone_changes() {
        use jiff::{civil::date, tz, Timestamp};

        const DAY: i64 = 86_400_000;
        for name in jiff_tzdb::available() {
            let zone = bundled(name);
            let (_, bytes) = jiff_tzdb::get(name).unwrap();
            let oracle = tz::TimeZone::tzif(name, bytes).unwrap();
            let start = utc_ms(date(1800, 1, 1).at(0, 0, 0, 0));
            let end = utc_ms(date(2100, 1, 1).at(0, 0, 0, 0));
            let changes: Vec<i64> = oracle
                .following(Timestamp::from_millisecond(start).unwrap())
                .map(|transition| transition.timestamp().as_millisecond())
                .take_while(|&instant| instant < end)
                .collect();
            let mut instants = vec![-8_640_000_000_000_000, start, 0, 8_640_000_000_000_000];
            instants.extend([DATE_LAST_INSTANT_MS, DATE_LAST_INSTANT_MS + 1]);
            for &change in &changes {
                instants.extend([change - 30 * DAY, change - 1, change, change + 1, change + 999]);
            }
            let spans = instants.iter().flat_map(|&instant| [(instant, 0), (instant, 400 * DAY)]);
            for (instant, before) in spans {
                let (from, to) = offset_span_at(&zone, instant, instant - before);
                let offset = offset_ms_at(&zone, instant);
                assert!(from <= instant && instant < to, "{name} at {instant}: {from} to {to}");
                assert_eq!(offset_ms_at(&zone, from), offset, "{name} at {instant} from {from}");
                assert_eq!(offset_ms_at(&zone, to - 1), offset, "{name} at {instant} to {to}");
                for &change in changes.iter().filter(|&&change| from < change && change < to) {
                    assert_eq!(offset_ms_at(&zone, change), offset, "{name} changes at {change}");
                }
            }
        }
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
