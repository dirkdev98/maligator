//! Everything the files are written from: ICU4X's data crates and our own CLDR tables.

use crate::intl_data_markers::{
    intl_data_groups, DatePatterns, DatePatternsV1, NumberSpecialSymbols, NumberSpecialSymbolsV1,
    UnitPatterns, UnitPatternsV1,
};
use crate::{date_patterns, digits::DIGITS, number_symbols::SYMBOLS, units};
use icu_decimal::provider::DecimalDigitsV1;
use icu_locale::fallback::LocaleFallbacker;
use icu_locale::DataLocale;
use icu_provider::prelude::*;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;
use zerovec::{VarZeroVec, ZeroVec};

// An `ITER` macro calls its crate's other macros without their path.
#[allow(unused_imports)]
use {icu_calendar_data::*, icu_collator_data::*, icu_datetime_data::*, icu_decimal_data::*, icu_experimental_data::*, icu_list_data::*, icu_locale_data::*, icu_locale_fallback_data::*, icu_normalizer_data::*, icu_plurals_data::*, icu_segmenter_data::*, icu_time_data::*};

/// The module paths the data crates' macros expect at their call site.
mod icu {
    pub use icu_calendar as calendar;
    pub use icu_collator as collator;
    pub use icu_collections as collections;
    pub use icu_datetime as datetime;
    pub use icu_decimal as decimal;
    pub use icu_experimental as experimental;
    pub use icu_list as list;
    pub use icu_locale as locale;
    pub use icu_normalizer as normalizer;
    pub use icu_plurals as plurals;
    pub use icu_segmenter as segmenter;
    pub use icu_time as time;
}

/// The data of every marker in `intl_data_groups!`, mostly from the ICU4X data crates.
pub struct Source;

/// The numbering systems ICU4X has the digits of. CLDR has more, see `Source`.
struct CrateDigits;

const _: () = {
    icu_decimal_data::make_provider!(CrateDigits);
    icu_decimal_data::impl_decimal_digits_v1!(CrateDigits, ITER);
};

const _: () = {
    icu_decimal_data::make_provider!(Source);
    icu_calendar_data::impl_calendar_preferred_v1!(Source, ITER);
    icu_collator_data::impl_collation_diacritics_v1!(Source, ITER);
    icu_collator_data::impl_collation_metadata_v1!(Source, ITER);
    icu_collator_data::impl_collation_reordering_v1!(Source, ITER);
    icu_collator_data::impl_collation_tailoring_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_dayperiod_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_buddhist_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_chinese_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_coptic_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_dangi_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_ethiopian_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_gregorian_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_hebrew_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_hijri_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_indian_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_japanese_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_persian_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_month_roc_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_weekday_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_buddhist_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_chinese_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_coptic_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_dangi_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_ethiopian_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_gregorian_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_hebrew_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_hijri_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_indian_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_japanese_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_persian_v1!(Source, ITER);
    icu_datetime_data::impl_datetime_names_year_roc_v1!(Source, ITER);
    icu_datetime_data::impl_timezone_names_essentials_v1!(Source, ITER);
    icu_datetime_data::impl_timezone_names_generic_long_v1!(Source, ITER);
    icu_datetime_data::impl_timezone_names_generic_short_v1!(Source, ITER);
    icu_datetime_data::impl_timezone_names_locations_override_v1!(Source, ITER);
    icu_datetime_data::impl_timezone_names_locations_root_v1!(Source, ITER);
    icu_datetime_data::impl_timezone_names_specific_long_v1!(Source, ITER);
    icu_datetime_data::impl_timezone_names_specific_short_v1!(Source, ITER);
    icu_datetime_data::impl_timezone_names_standard_long_v1!(Source, ITER);
    icu_decimal_data::impl_decimal_compact_long_v1!(Source, ITER);
    icu_decimal_data::impl_decimal_compact_short_v1!(Source, ITER);
    icu_decimal_data::impl_decimal_symbols_v1!(Source, ITER);
    icu_experimental_data::impl_currency_decimal_symbols_v1!(Source, ITER);
    icu_experimental_data::impl_currency_essentials_v1!(Source, ITER);
    icu_experimental_data::impl_currency_extended_data_v1!(Source, ITER);
    icu_experimental_data::impl_currency_patterns_data_v1!(Source, ITER);
    icu_experimental_data::impl_currency_patterns_no_currency_v1!(Source, ITER);
    icu_experimental_data::impl_currency_symbols_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_day_long_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_day_narrow_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_day_short_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_hour_long_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_hour_narrow_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_hour_short_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_minute_long_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_minute_narrow_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_minute_short_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_month_long_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_month_narrow_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_month_short_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_quarter_long_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_quarter_narrow_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_quarter_short_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_second_long_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_second_narrow_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_second_short_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_week_long_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_week_narrow_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_week_short_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_year_long_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_year_narrow_v1!(Source, ITER);
    icu_experimental_data::impl_datetime_relative_year_short_v1!(Source, ITER);
    icu_experimental_data::impl_locale_names_language_v0!(Source, ITER);
    icu_experimental_data::impl_locale_names_region_v0!(Source, ITER);
    icu_experimental_data::impl_locale_names_script_v0!(Source, ITER);
    icu_experimental_data::impl_units_duration_digital_v1!(Source, ITER);
    icu_list_data::impl_list_and_v1!(Source, ITER);
    icu_list_data::impl_list_or_v1!(Source, ITER);
    icu_list_data::impl_list_unit_v1!(Source, ITER);
    icu_plurals_data::impl_plurals_cardinal_v1!(Source, ITER);
    icu_plurals_data::impl_plurals_ordinal_v1!(Source, ITER);
    icu_segmenter_data::impl_segmenter_dictionary_auto_v2!(Source, ITER);
    icu_segmenter_data::impl_segmenter_lstm_auto_v1!(Source, ITER);
    icu_calendar_data::impl_calendar_japanese_modern_v1!(Source);
    icu_collator_data::impl_collation_jamo_v1!(Source);
    icu_collator_data::impl_collation_root_v1!(Source);
    icu_collator_data::impl_collation_special_primaries_v1!(Source);
    icu_experimental_data::impl_currency_fractions_v1!(Source);
    icu_locale_data::impl_locale_aliases_v1!(Source);
    icu_locale_data::impl_locale_likely_subtags_extended_v1!(Source);
    icu_locale_data::impl_locale_likely_subtags_script_region_v1!(Source);
    icu_locale_data::impl_locale_script_direction_v1!(Source);
    icu_locale_fallback_data::impl_locale_likely_subtags_language_v1!(Source);
    icu_locale_fallback_data::impl_locale_parents_v1!(Source);
    icu_normalizer_data::impl_normalizer_nfd_data_v1!(Source);
    icu_normalizer_data::impl_normalizer_nfd_tables_v1!(Source);
    icu_segmenter_data::impl_segmenter_break_grapheme_cluster_v1!(Source);
    icu_segmenter_data::impl_segmenter_break_sentence_v1!(Source);
    icu_segmenter_data::impl_segmenter_break_word_v1!(Source);
    icu_time_data::impl_timezone_identifiers_iana_core_v1!(Source);
    icu_time_data::impl_timezone_periods_v1!(Source);
};

/// The data crates leave out the identifier of a marker without languages.
macro_rules! singletons {
    ($($marker:path,)*) => {
        $(impl IterableDataProvider<$marker> for Source {
            fn iter_ids(&self) -> Result<BTreeSet<DataIdentifierCow<'_>>, DataError> {
                Ok(BTreeSet::from([Default::default()]))
            }
        })*
    };
}
singletons!(
    icu_calendar::provider::CalendarJapaneseModernV1,
    icu_collator::provider::CollationJamoV1,
    icu_collator::provider::CollationRootV1,
    icu_collator::provider::CollationSpecialPrimariesV1,
    icu_experimental::dimension::provider::currency::fractions::CurrencyFractionsV1,
    icu_locale::provider::LocaleAliasesV1,
    icu_locale::provider::LocaleLikelySubtagsExtendedV1,
    icu_locale::provider::LocaleLikelySubtagsScriptRegionV1,
    icu_locale::provider::LocaleScriptDirectionV1,
    icu_locale::fallback::provider::LocaleLikelySubtagsLanguageV1,
    icu_locale::fallback::provider::LocaleParentsV1,
    icu_normalizer::provider::NormalizerNfdDataV1,
    icu_normalizer::provider::NormalizerNfdTablesV1,
    icu_segmenter::provider::SegmenterBreakGraphemeClusterV1,
    icu_segmenter::provider::SegmenterBreakSentenceV1,
    icu_segmenter::provider::SegmenterBreakWordV1,
    icu_time::provider::iana::TimezoneIdentifiersIanaCoreV1,
    icu_time::provider::TimezonePeriodsV1,
);

macro_rules! define_source {
    ($($group:ident $name:literal $services:tt { $($marker:path,)* })*) => {
        icu_provider::export::make_exportable_provider!(Source, [$($($marker),*),*,]);
    };
}
intl_data_groups!(define_source);

/// The identifier ICU4X's fallback starts from for `tag`, which leaves out a script
/// that the rest of the tag implies.
pub fn locale(tag: &str) -> DataLocale {
    let locale: DataLocale = tag.parse().expect("a CLDR locale");
    LocaleFallbacker::new().for_config(Default::default()).fallback_for(locale).take()
}

fn not_found<M: DataMarker>(request: DataRequest) -> DataError {
    DataErrorKind::IdentifierNotFound.with_req(M::INFO, request)
}

impl DataProvider<DecimalDigitsV1> for Source {
    fn load(&self, request: DataRequest) -> Result<DataResponse<DecimalDigitsV1>, DataError> {
        let system = request.id.marker_attributes.as_str();
        match DIGITS.binary_search_by_key(&system, |(name, _)| name) {
            Ok(index) if request.id.locale.is_unknown() => Ok(DataResponse {
                metadata: Default::default(),
                payload: DataPayload::from_static_ref(&DIGITS[index].1),
            }),
            _ => CrateDigits.load(request),
        }
    }
}

impl IterableDataProvider<DecimalDigitsV1> for Source {
    fn iter_ids(&self) -> Result<BTreeSet<DataIdentifierCow<'_>>, DataError> {
        let mut ids: BTreeSet<_> = IterableDataProvider::<DecimalDigitsV1>::iter_ids(&CrateDigits)?;
        ids.extend(DIGITS.iter().map(|(system, _)| {
            DataIdentifierCow::from_marker_attributes(DataMarkerAttributes::from_str_or_panic(system))
        }));
        Ok(ids)
    }
}

fn calendar_locale(calendar: &str, locale: DataLocale) -> DataIdentifierCow<'static> {
    DataIdentifierCow::from_owned(
        DataMarkerAttributes::from_str_or_panic(calendar).to_owned(),
        locale,
    )
}

/// The parent and the records of each row of `date_patterns`.
static DATE_PATTERNS: LazyLock<BTreeMap<DataIdentifierCow<'static>, (&str, &str)>> =
    LazyLock::new(|| {
        let rows: BTreeMap<_, _> = date_patterns::ROWS
            .iter()
            .map(|(calendar, tag, parent, records)| {
                (calendar_locale(calendar, locale(tag)), (*parent, *records))
            })
            .collect();
        assert_eq!(rows.len(), date_patterns::ROWS.len(), "a locale has one row per calendar");
        rows
    });

impl DataProvider<DatePatternsV1> for Source {
    /// A row leaves out what its parent has. The runtime finds that parent with ICU4X's
    /// fallback, which follows another CLDR release than the patterns, so both have to
    /// name the same one.
    fn load(&self, request: DataRequest) -> Result<DataResponse<DatePatternsV1>, DataError> {
        let calendar = request.id.marker_attributes.as_str();
        let (parent, records) = DATE_PATTERNS
            .get(&calendar_locale(calendar, *request.id.locale))
            .ok_or_else(|| not_found::<DatePatternsV1>(request))?;
        let mut chain = LocaleFallbacker::new()
            .for_config(Default::default())
            .fallback_for(*request.id.locale);
        let mut found = None;
        while found.is_none() && !chain.get().is_unknown() {
            chain.step();
            found = DATE_PATTERNS
                .contains_key(&calendar_locale(calendar, *chain.get()))
                .then(|| *chain.get());
        }
        let expected = (!parent.is_empty()).then(|| locale(parent));
        assert_eq!(found, expected, "the {calendar} parent of {}", request.id.locale);
        Ok(DataResponse {
            metadata: Default::default(),
            payload: DataPayload::from_owned(DatePatterns { records: Cow::Borrowed(records) }),
        })
    }
}

impl IterableDataProvider<DatePatternsV1> for Source {
    fn iter_ids(&self) -> Result<BTreeSet<DataIdentifierCow<'_>>, DataError> {
        Ok(DATE_PATTERNS.keys().cloned().collect())
    }
}

/// In the order `units::LOCALES` lists a locale's tables.
const WIDTHS: [&DataMarkerAttributes; 3] = [
    DataMarkerAttributes::from_str_or_panic("long"),
    DataMarkerAttributes::from_str_or_panic("short"),
    DataMarkerAttributes::from_str_or_panic("narrow"),
];

fn unit_text(index: u16) -> &'static str {
    let index = usize::from(index);
    &units::TEXT[units::OFFSETS[index] as usize..units::OFFSETS[index + 1] as usize]
}

/// The table of one locale and width out of `units`, whose indexes span every locale.
fn unit_patterns(table: &[u16; 51]) -> UnitPatterns<'static> {
    let (&per, rows) = table.split_last().expect("a table row");
    let mut text = vec![""];
    let forms = rows
        .iter()
        .flat_map(|&row| units::FORMS[usize::from(row)])
        .map(|index| {
            let value = unit_text(index);
            let position = text.iter().position(|known| *known == value).unwrap_or_else(|| {
                text.push(value);
                text.len() - 1
            });
            u16::try_from(position).expect("a unit text index")
        })
        .collect::<Vec<_>>();
    UnitPatterns {
        forms: ZeroVec::alloc_from_slice(&forms),
        per: Cow::Borrowed(unit_text(per)),
        text: VarZeroVec::from(&text),
    }
}

impl DataProvider<UnitPatternsV1> for Source {
    fn load(&self, request: DataRequest) -> Result<DataResponse<UnitPatternsV1>, DataError> {
        let width = WIDTHS.iter().position(|width| *width == request.id.marker_attributes);
        let tables = units::LOCALES.iter().find(|(tag, _)| locale(tag) == *request.id.locale);
        let (Some(width), Some((_, tables))) = (width, tables) else {
            return Err(not_found::<UnitPatternsV1>(request));
        };
        Ok(DataResponse {
            metadata: Default::default(),
            payload: DataPayload::from_owned(unit_patterns(
                &units::TABLES[usize::from(tables[width])],
            )),
        })
    }
}

impl IterableDataProvider<UnitPatternsV1> for Source {
    fn iter_ids(&self) -> Result<BTreeSet<DataIdentifierCow<'_>>, DataError> {
        Ok(units::LOCALES
            .iter()
            .flat_map(|(tag, _)| {
                WIDTHS.map(|width| {
                    DataIdentifierCow::from_owned(width.to_owned(), locale(tag))
                })
            })
            .collect())
    }
}

/// ICU4X's fallback ends here, for a locale without symbols of its own.
const ROOT_SYMBOLS: [&str; 3] = ["NaN", "\u{221e}", "E"];

impl DataProvider<NumberSpecialSymbolsV1> for Source {
    fn load(
        &self,
        request: DataRequest,
    ) -> Result<DataResponse<NumberSpecialSymbolsV1>, DataError> {
        let mut entries: Vec<(&str, [&str; 3])> = if request.id.locale.is_unknown() {
            vec![("", ROOT_SYMBOLS)]
        } else {
            SYMBOLS
                .iter()
                .filter(|(tag, _, _)| locale(tag) == *request.id.locale)
                .map(|(_, system, symbols)| (*system, *symbols))
                .collect()
        };
        entries.sort();
        if entries.first().map(|(system, _)| *system) != Some("") {
            return Err(not_found::<NumberSpecialSymbolsV1>(request));
        }
        let systems: Vec<_> = entries.iter().map(|(system, _)| *system).collect();
        let symbols: Vec<_> = entries.iter().flat_map(|(_, symbols)| *symbols).collect();
        Ok(DataResponse {
            metadata: Default::default(),
            payload: DataPayload::from_owned(NumberSpecialSymbols {
                systems: VarZeroVec::from(&systems),
                symbols: VarZeroVec::from(&symbols),
            }),
        })
    }
}

impl IterableDataProvider<NumberSpecialSymbolsV1> for Source {
    fn iter_ids(&self) -> Result<BTreeSet<DataIdentifierCow<'_>>, DataError> {
        Ok(SYMBOLS
            .iter()
            .map(|(tag, _, _)| locale(tag))
            .chain([DataLocale::default()])
            .map(DataIdentifierCow::from_locale)
            .collect())
    }
}
