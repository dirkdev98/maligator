//! Names the codes of languages, regions, scripts, currencies, calendars and the fields of
//! a date out of CLDR's, as ICU's `LocaleDisplayNames` does.

use crate::ffi::{nullable_slice, write_utf8};
use crate::intl_data::{locale_data, service, Linked};
use crate::intl_data_markers::{CurrencyNamesV1, DisplayNamesV1};
use crate::intl::LocaleTag;
use alloc::borrow::Cow;
use alloc::boxed::Box;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use icu_locale::subtags::{Region, Script};
use icu_locale::Locale;
use icu_provider::prelude::*;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Language,
    Region,
    Script,
    Currency,
    Calendar,
    DateTimeField,
}

/// What a code asks for besides a name.
#[derive(Debug, PartialEq, Eq)]
enum Unnamed {
    /// The code is not one of its kind.
    Invalid,
    Missing,
}

type Names = Vec<DataPayload<DisplayNamesV1>>;

struct DisplayNames {
    kind: Kind,
    /// What follows a code in the key of the names of the style.
    suffix: &'static str,
    /// Whether the name of a language may include its script and region.
    dialect: bool,
    /// Whether a code stands in for a part of a language that has no name.
    substitute: bool,
    names: Names,
    regions: Names,
    scripts: Names,
    variants: Names,
    patterns: Names,
    currencies: Vec<DataPayload<CurrencyNamesV1>>,
}

fn load(table: &'static str, locale: DataLocale) -> Option<Names> {
    let table = DataMarkerAttributes::from_str_or_panic(table);
    Linked::<service::DisplayNames>::new().load_chain(table, locale).ok()
}

fn find<'a>(names: &'a [DataPayload<DisplayNamesV1>], key: &str) -> Option<&'a str> {
    let name = names.iter().find_map(|records| records.get().get(key))?;
    (!name.is_empty()).then_some(name)
}

/// The region that replaced one, whose name ICU gives when the former one has none.
fn successor(region: &str) -> Option<&'static str> {
    Some(match region {
        "AN" => "CW",
        "BU" => "MM",
        "CS" => "RS",
        "DD" => "DE",
        "DY" => "BJ",
        "FX" => "FR",
        "HV" => "BF",
        "NH" => "VU",
        "RH" => "ZW",
        "SU" => "RU",
        "TP" => "TL",
        "UK" => "GB",
        "VD" => "VN",
        "YD" => "YE",
        "YU" => "RS",
        "ZR" => "CD",
        _ => return None,
    })
}

impl DisplayNames {
    fn new(locale: Locale, kind: Kind, style: i32, dialect: bool, substitute: bool) -> Option<Self> {
        let locale = DataLocale::from(locale);
        let mut names = Self {
            kind,
            suffix: match (style, kind) {
                (0, _) => "",
                (2, Kind::DateTimeField) => "/n",
                // CLDR has no narrow names of the others.
                _ => "/s",
            },
            dialect,
            substitute,
            names: Vec::new(),
            regions: Vec::new(),
            scripts: Vec::new(),
            variants: Vec::new(),
            patterns: Vec::new(),
            currencies: Vec::new(),
        };
        match kind {
            Kind::Language => {
                names.names = load("language", locale)?;
                names.regions = load("region", locale)?;
                names.scripts = load("script", locale)?;
                names.variants = load("variant", locale)?;
                names.patterns = load("pattern", locale)?;
            }
            Kind::Region => names.regions = load("region", locale)?,
            Kind::Script => names.scripts = load("script", locale)?,
            Kind::Calendar => names.names = load("calendar", locale)?,
            Kind::DateTimeField => names.names = load("dateTimeField", locale)?,
            Kind::Currency => {
                names.currencies = Linked::<service::DisplayNames>::new()
                    .load_chain(Default::default(), locale)
                    .ok()?;
            }
        }
        Some(names)
    }

    fn named<'a>(&self, names: &'a [DataPayload<DisplayNamesV1>], code: &str) -> Option<&'a str> {
        if self.suffix.is_empty() {
            return find(names, code);
        }
        find(names, &(code.to_string() + self.suffix)).or_else(|| find(names, code))
    }

    fn region(&self, code: &str) -> Option<&str> {
        self.named(&self.regions, code).or_else(|| find(&self.regions, successor(code)?))
    }

    fn language(&self, code: &str) -> Result<String, Unnamed> {
        let mut tag = LocaleTag::parse(code.as_bytes()).ok_or(Unnamed::Invalid)?;
        if !tag.locale.extensions.is_empty() {
            return Err(Unnamed::Invalid);
        }
        locale_data().canonicalizer.canonicalize(&mut tag.locale);
        let id = &tag.locale.id;
        let language = tag.language.as_deref().unwrap_or(id.language.as_str());
        let (mut script, mut region) = (id.script, id.region);
        let joined = |script: Option<Script>, region: Option<Region>| {
            let mut key = language.to_string();
            for subtag in [script.as_ref().map(Script::as_str), region.as_ref().map(Region::as_str)]
                .into_iter()
                .flatten()
            {
                key.push('-');
                key.push_str(subtag);
            }
            self.named(&self.names, &key)
        };
        let mut name = None;
        // As in ICU, a code with a script and a region doesn't get the name of the language
        // with only one of them: `zh-Hans-SG` isn't "Simplified Chinese (Singapore)".
        if self.dialect && (script.is_some() || region.is_some()) {
            name = joined(script, region);
            if name.is_some() {
                (script, region) = (None, None);
            }
        }
        let substitute = |code| self.substitute.then_some(code);
        let name = name
            .or_else(|| joined(None, None))
            .or_else(|| {
                substitute(if id.language.is_unknown() { "root" } else { language })
            })
            .ok_or(Unnamed::Missing)?;
        let variants = {
            let codes: Vec<String> =
                id.variants.iter().map(|variant| variant.as_str().to_ascii_uppercase()).collect();
            codes.join("_")
        };
        let mut details = String::new();
        for (code, name) in [
            script.as_ref().map(|code| (code.as_str(), self.named(&self.scripts, code.as_str()))),
            region.as_ref().map(|code| (code.as_str(), self.region(code.as_str()))),
            (!variants.is_empty()).then(|| (&*variants, find(&self.variants, &variants))),
        ]
        .into_iter()
        .flatten()
        {
            let name = name.or_else(|| substitute(code)).ok_or(Unnamed::Missing)?;
            if details.is_empty() {
                details.push_str(name);
            } else {
                let separator = find(&self.patterns, "separator").unwrap_or("{0}, {1}");
                details = separator.replacen("{0}", &details, 1).replacen("{1}", name, 1);
            }
        }
        if details.is_empty() {
            return Ok(name.to_string());
        }
        let pattern = find(&self.patterns, "locale").unwrap_or("{0} ({1})");
        let details: String = details
            .chars()
            .map(|character| match (character, pattern.contains('（')) {
                ('(', false) => '[',
                (')', false) => ']',
                ('（', true) => '［',
                ('）', true) => '］',
                _ => character,
            })
            .collect();
        Ok(pattern.replacen("{0}", name, 1).replacen("{1}", &details, 1))
    }

    fn of(&self, code: &str) -> Result<String, Unnamed> {
        // ECMA-402's CanonicalCodeForDisplayNames, and then the name.
        let (code, name): (Cow<str>, _) = match self.kind {
            Kind::Language => return self.language(code),
            Kind::Region => {
                let region: Region = code.parse().map_err(|_| Unnamed::Invalid)?;
                (region.to_string().into(), self.region(region.as_str()))
            }
            Kind::Script => {
                let script: Script = code.parse().map_err(|_| Unnamed::Invalid)?;
                (script.to_string().into(), self.named(&self.scripts, script.as_str()))
            }
            Kind::Currency => {
                if code.len() != 3 || !code.bytes().all(|byte| byte.is_ascii_alphabetic()) {
                    return Err(Unnamed::Invalid);
                }
                let code = code.to_ascii_uppercase();
                let mut records = self.currencies.iter();
                let name = records.find_map(|records| records.get().get(&code));
                (code.into(), name.filter(|name| !name.is_empty()))
            }
            Kind::Calendar => {
                let valid = code.split('-').all(|part| {
                    (3..=8).contains(&part.len())
                        && part.bytes().all(|byte| byte.is_ascii_alphanumeric())
                });
                if !valid {
                    return Err(Unnamed::Invalid);
                }
                let code = code.to_ascii_lowercase();
                let name = match &*code {
                    "gregory" => "gregorian",
                    "ethioaa" => "ethiopic-amete-alem",
                    code => code,
                };
                let name = self.named(&self.names, name);
                (code.into(), name)
            }
            Kind::DateTimeField => {
                const FIELDS: [&str; 12] = [
                    "era", "year", "quarter", "month", "weekOfYear", "weekday", "day", "dayPeriod",
                    "hour", "minute", "second", "timeZoneName",
                ];
                if !FIELDS.contains(&code) {
                    return Err(Unnamed::Invalid);
                }
                (code.into(), self.named(&self.names, code))
            }
        };
        match name {
            Some(name) => Ok(name.to_string()),
            None if self.substitute => Ok(code.into_owned()),
            None => Err(Unnamed::Missing),
        }
    }
}

/// The names of a locale. `kind` is an index of `Kind`, `style` 0 for long, 1 for short and
/// 2 for narrow. Null when the locale is invalid.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_display_names_new(
    locale: *const u8,
    locale_len: usize,
    kind: i32,
    style: i32,
    dialect: bool,
    substitute: bool,
) -> *mut core::ffi::c_void {
    let kind = match kind {
        0 => Kind::Language,
        1 => Kind::Region,
        2 => Kind::Script,
        3 => Kind::Currency,
        4 => Kind::Calendar,
        _ => Kind::DateTimeField,
    };
    crate::intl::parse_locale(locale, locale_len)
        .and_then(|locale| DisplayNames::new(locale, kind, style, dialect, substitute))
        .map_or(core::ptr::null_mut(), |names| Box::into_raw(Box::new(names)).cast())
}

/// Write the name of `code` and return its length, or -1 when it has none and -2 when the
/// code is not one of the kind.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_display_names_of(
    names: *const core::ffi::c_void,
    code: *const u8,
    code_len: usize,
    out: *mut u8,
    out_cap: i32,
) -> i32 {
    let names = unsafe { &*names.cast::<DisplayNames>() };
    let code = core::str::from_utf8(unsafe { nullable_slice(code, code_len) });
    match code.map_err(|_| Unnamed::Invalid).and_then(|code| names.of(code)) {
        Ok(name) => unsafe { write_utf8(&name, out, out_cap) },
        Err(Unnamed::Missing) => -1,
        Err(Unnamed::Invalid) => -2,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_display_names_free(names: *mut core::ffi::c_void) {
    if !names.is_null() {
        drop(unsafe { Box::from_raw(names.cast::<DisplayNames>()) });
    }
}
