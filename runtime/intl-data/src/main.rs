//! Writes the locale data files of a runtime pack: for each group of markers that
//! services read together, one ICU4X blob per language, plus `und` with what every
//! program with the service needs.
//!
//! The data comes out of the pinned ICU4X data crates, which hold the complete output
//! of ICU4X's own generator. Exporting it needs no CLDR download, and `"all"`
//! languages is exactly the data those crates would compile into the runtime.

extern crate alloc;

mod currency_names;
mod date_patterns;
mod decimal_symbols;
mod digits;
mod display_names;
#[path = "../../rust/src/intl_data_markers.rs"]
mod intl_data_markers;
mod number_patterns;
mod source;
mod units;

use icu_datetime::provider::names::DatetimeNamesMonthGregorianV1;
use icu_locale::{LanguageIdentifier, LocaleExpander};
use icu_provider::export::{DataExporter, FlushMetadata};
use icu_provider::prelude::*;
use icu_provider_blob::export::BlobExporter;
use icu_segmenter::provider::{SegmenterDictionaryAutoV2, SegmenterLstmAutoV1};
use source::{locale, FALLBACKER, Source};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use std::path::Path;

/// Data that ICU4X files under a script or a model instead of a language, too large for
/// `und`, and the languages that need it.
const SHARED: [(&str, &[&str]); 6] = [
    ("und-burmese", &["my"]),
    ("und-cjdict", &["ja", "yue", "zh"]),
    ("und-hani", &["yue", "zh"]),
    ("und-khmer", &["km"]),
    ("und-lao", &["lo"]),
    ("und-thai", &["th"]),
];

struct Group {
    name: &'static str,
    services: &'static [&'static str],
    markers: Vec<DataMarkerInfo>,
}

macro_rules! define_groups {
    ($($group:ident $name:literal [$($service:ident),* $(,)?] { $($marker:path,)* })*) => {
        fn groups() -> Vec<Group> {
            vec![$(Group {
                name: $name,
                services: &[$(stringify!($service)),*],
                markers: vec![$(<$marker as DataMarker>::INFO),*],
            }),*]
        }
    };
}
intl_data_markers::intl_data_groups!(define_groups);

/// The name of the file that holds `id`: its language, `und`, or one of `SHARED`.
fn file_name(marker: DataMarkerInfo, id: &DataIdentifierCow) -> String {
    let shared = if marker == SegmenterDictionaryAutoV2::INFO || marker == SegmenterLstmAutoV1::INFO
    {
        // An LSTM model is named `<Language>_<variant>`.
        id.marker_attributes.split('_').next()
    } else if id.locale.language.is_unknown() {
        id.locale.script.map(|_| "Hani")
    } else {
        None
    };
    let Some(shared) = shared else {
        return id.locale.language.to_string();
    };
    let name = format!("und-{}", shared.to_ascii_lowercase());
    assert!(SHARED.iter().any(|(known, _)| *known == name), "no language needs {name}");
    name
}

/// The languages in the fallback chains of `tags`, whose data the runtime reads after
/// the language's own.
fn chain_languages(tags: &[&str]) -> BTreeSet<String> {
    let mut languages = BTreeSet::new();
    for tag in tags {
        let mut chain =
            FALLBACKER.for_config(Default::default()).fallback_for(locale(tag));
        while !chain.get().is_unknown() {
            languages.insert(chain.get().language.to_string());
            chain.step();
        }
    }
    languages
}

/// The tags an application can request for a language: CLDR's and the forms CLDR leaves
/// out, which are a tag with its default region, such as `nl-NL`, and one without the
/// script that its region implies, such as `zh-TW`.
fn requested_tags(tags: &[&str]) -> BTreeSet<String> {
    let expander = LocaleExpander::new_extended();
    let mut requested = BTreeSet::new();
    for tag in tags {
        requested.insert(tag.to_string());
        let mut id: LanguageIdentifier = tag.parse().expect("a CLDR locale");
        if !id.variants.is_empty() {
            continue;
        }
        let script = id.script;
        expander.maximize(&mut id);
        id.script = script;
        let full = id.to_string();
        id.script = None;
        if locale(&id.to_string()) == locale(&full) {
            requested.insert(id.to_string());
        }
        requested.insert(full);
    }
    requested
}

/// The tag with the script that a tag without one implies, such as `zh-Hant-TW` for
/// `zh-TW`, where both are among `tags`. Truncating `zh-TW` leads to the wrong script.
fn implied_scripts(tags: &BTreeSet<String>) -> BTreeMap<String, String> {
    let expander = LocaleExpander::new_extended();
    let mut implied = BTreeMap::new();
    for tag in tags {
        let mut id: LanguageIdentifier = tag.parse().expect("a CLDR locale");
        if id.script.is_none() && id.region.is_some() {
            expander.maximize(&mut id);
            let full = id.to_string();
            if tags.contains(&full) {
                implied.insert(tag.clone(), full);
            }
        }
    }
    implied
}

/// What the index says about a language.
struct Language {
    tags: BTreeSet<String>,
    /// Languages whose data the runtime reads after the language's own.
    parents: BTreeSet<String>,
}

/// The languages an application can select. CLDR lists more than ICU4X has data for, and
/// formatting in one of the others would silently produce language-independent text.
fn languages() -> Result<BTreeMap<String, Language>, DataError> {
    let formatted: BTreeSet<_> = Source
        .iter_ids_for_marker(DatetimeNamesMonthGregorianV1::INFO)?
        .into_iter()
        .filter(|id| !id.locale.language.is_unknown())
        .map(|id| id.locale.language.to_string())
        .collect();
    let mut cldr: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (tag, _) in units::LOCALES {
        cldr.entry(tag.split('-').next().unwrap_or(tag)).or_default().push(tag);
    }
    let mut languages = BTreeMap::new();
    for (language, tags) in cldr {
        let mut parents = chain_languages(&tags);
        if parents.is_disjoint(&formatted) {
            continue;
        }
        parents.remove(language);
        languages.insert(language.to_string(), Language { tags: requested_tags(&tags), parents });
    }
    Ok(languages)
}

/// Writes the files of `group` for `languages` and returns their names.
fn export(
    group: &Group,
    languages: &BTreeMap<String, Language>,
    output: &Path,
) -> Result<BTreeSet<String>, DataError> {
    let mut files: BTreeMap<String, BTreeMap<_, _>> = BTreeMap::new();
    for marker in &group.markers {
        let ids = Source.iter_ids_for_marker(*marker)?;
        if ids.is_empty() {
            return Err(DataErrorKind::IdentifierNotFound.with_marker(*marker));
        }
        for id in ids {
            let language = id.locale.language;
            if !language.is_unknown() && !languages.contains_key(language.as_str()) {
                continue;
            }
            let request = DataRequest { id: id.as_borrowed(), ..Default::default() };
            let response = Source.load_data(*marker, request)?;
            files
                .entry(file_name(*marker, &id))
                .or_default()
                .insert((*marker, id), response);
        }
    }
    let directory = output.join(group.name);
    std::fs::create_dir_all(&directory).expect("create the output directory");
    for (name, payloads) in &files {
        let file = std::fs::File::create(directory.join(format!("{name}.postcard")))
            .expect("create a data file");
        let mut exporter = BlobExporter::new_with_sink(Box::new(file));
        let mut checksums = BTreeMap::new();
        for ((marker, id), response) in payloads {
            exporter.put_payload(*marker, id.as_borrowed(), &response.payload)?;
            checksums.insert(*marker, response.metadata.checksum);
        }
        for (marker, checksum) in checksums {
            let mut metadata = FlushMetadata::default();
            metadata.checksum = checksum;
            exporter.flush(marker, metadata)?;
        }
        exporter.close()?;
    }
    Ok(files.into_keys().collect())
}

/// One `"name": value` line per entry, as a JSON object.
fn object(indent: &str, entries: impl IntoIterator<Item = (String, String)>) -> String {
    let lines: Vec<_> = entries
        .into_iter()
        .map(|(name, value)| format!("\n{indent}\t{name:?}: {value}"))
        .collect();
    format!("{{{}\n{indent}}}", lines.join(","))
}

fn array<T: AsRef<str>>(items: impl IntoIterator<Item = T>) -> String {
    let quoted: Vec<_> = items.into_iter().map(|item| format!("{:?}", item.as_ref())).collect();
    format!("[{}]", quoted.join(", "))
}

fn main() {
    let output = std::env::args_os().nth(1).expect("usage: mal_intl_data <output directory>");
    let output = Path::new(&output);
    let languages = languages().unwrap_or_else(|error| panic!("the languages: {error}"));
    let files: Vec<_> = groups()
        .into_iter()
        .map(|group| {
            let files = export(&group, &languages, output)
                .unwrap_or_else(|error| panic!("the {} data: {error}", group.name));
            (group, files)
        })
        .collect();
    let languages = languages.into_iter().map(|(name, Language { tags, parents })| {
        let mut value = String::new();
        write!(value, "{{ \"tags\": {}", array(&tags)).unwrap();
        let implied: Vec<_> = implied_scripts(&tags)
            .into_iter()
            .map(|(tag, full)| format!("{tag:?}: {full:?}"))
            .collect();
        if !implied.is_empty() {
            write!(value, ", \"implied\": {{ {} }}", implied.join(", ")).unwrap();
        }
        if !parents.is_empty() {
            write!(value, ", \"parents\": {}", array(parents)).unwrap();
        }
        value.push_str(" }");
        (name, value)
    });
    let index = object(
        "",
        [
            (
                "groups".to_string(),
                object(
                    "\t",
                    files.iter().map(|(group, files)| {
                        let value = format!(
                            "{{ \"services\": {}, \"files\": {} }}",
                            array(group.services),
                            array(files),
                        );
                        (group.name.to_string(), value)
                    }),
                ),
            ),
            (
                "shared".to_string(),
                object("\t", SHARED.map(|(name, languages)| (name.to_string(), array(languages)))),
            ),
            ("languages".to_string(), object("\t", languages)),
        ],
    );
    std::fs::write(output.join("index.json"), index + "\n").expect("write the index");
}
