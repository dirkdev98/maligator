// The locale data each Intl service may read, shared by the runtime, whose providers
// implement exactly these markers, and the `runtime/intl-data` generator, which writes
// a file per group and language and fails for a marker without data. A service that
// asks for a marker outside its groups does not compile, so a runtime pack cannot
// lack data that a formatter requests.

use alloc::borrow::Cow;
use zerovec::{VarZeroVec, ZeroVec};

/// Calls `$callback!` with each data group, the services that read it and its markers. Services that share data share a group, so
/// a program links that data once.
macro_rules! intl_data_groups {
    ($callback:ident) => {
        $callback! {
            Locale "locale" [
                Locale, Collator, NumberFormat, DateTimeFormat, PluralRules, ListFormat,
                Segmenter, DisplayNames, RelativeTimeFormat, DurationFormat,
            ] {
                icu_locale::provider::LocaleAliasesV1,
                icu_locale::provider::LocaleLikelySubtagsExtendedV1,
                icu_locale::fallback::provider::LocaleLikelySubtagsLanguageV1,
                icu_locale::provider::LocaleLikelySubtagsScriptRegionV1,
                icu_locale::fallback::provider::LocaleParentsV1,
                icu_locale::provider::LocaleScriptDirectionV1,
            }
            Collation "collation" [Collator] {
                icu_collator::provider::CollationDiacriticsV1,
                icu_collator::provider::CollationJamoV1,
                icu_collator::provider::CollationMetadataV1,
                icu_collator::provider::CollationReorderingV1,
                icu_collator::provider::CollationRootV1,
                icu_collator::provider::CollationSpecialPrimariesV1,
                icu_collator::provider::CollationTailoringV1,
                icu_normalizer::provider::NormalizerNfdDataV1,
                icu_normalizer::provider::NormalizerNfdTablesV1,
            }
            Plurals "plurals" [
                NumberFormat, PluralRules, RelativeTimeFormat, DurationFormat,
            ] {
                icu_plurals::provider::PluralsCardinalV1,
                icu_plurals::provider::PluralsOrdinalV1,
            }
            Decimal "decimal" [
                NumberFormat, DateTimeFormat, RelativeTimeFormat, DurationFormat,
            ] {
                icu_decimal::provider::DecimalDigitsV1,
                icu_decimal::provider::DecimalSymbolsV1,
            }
            Number "number" [NumberFormat] {
                crate::intl_data_markers::NumberSpecialSymbolsV1,
                icu_decimal::provider::DecimalCompactLongV1,
                icu_decimal::provider::DecimalCompactShortV1,
                icu_experimental::dimension::provider::currency::essentials::CurrencyEssentialsV1,
                icu_experimental::dimension::provider::currency::extended::CurrencyExtendedDataV1,
                icu_experimental::dimension::provider::currency::fractions::CurrencyFractionsV1,
                icu_experimental::dimension::provider::currency::no_currency::CurrencyPatternsNoCurrencyV1,
                icu_experimental::dimension::provider::currency::patterns::CurrencyPatternsDataV1,
                icu_experimental::dimension::provider::currency::symbols::CurrencyDecimalSymbolsV1,
                icu_experimental::dimension::provider::currency::symbols::CurrencySymbolsV1,
            }
            Unit "unit" [NumberFormat, DurationFormat] {
                crate::intl_data_markers::UnitPatternsV1,
            }
            List "list" [ListFormat, DurationFormat] {
                icu_list::provider::ListAndV1,
                icu_list::provider::ListOrV1,
                icu_list::provider::ListUnitV1,
            }
            Date "date" [DateTimeFormat] {
                crate::intl_data_markers::DatePatternsV1,
                icu_calendar::provider::CalendarJapaneseModernV1,
                icu_calendar::provider::CalendarPreferredV1,
                icu_datetime::provider::names::DatetimeNamesDayperiodV1,
                icu_datetime::provider::names::DatetimeNamesMonthBuddhistV1,
                icu_datetime::provider::names::DatetimeNamesMonthChineseV1,
                icu_datetime::provider::names::DatetimeNamesMonthCopticV1,
                icu_datetime::provider::names::DatetimeNamesMonthDangiV1,
                icu_datetime::provider::names::DatetimeNamesMonthEthiopianV1,
                icu_datetime::provider::names::DatetimeNamesMonthGregorianV1,
                icu_datetime::provider::names::DatetimeNamesMonthHebrewV1,
                icu_datetime::provider::names::DatetimeNamesMonthHijriV1,
                icu_datetime::provider::names::DatetimeNamesMonthIndianV1,
                icu_datetime::provider::names::DatetimeNamesMonthJapaneseV1,
                icu_datetime::provider::names::DatetimeNamesMonthPersianV1,
                icu_datetime::provider::names::DatetimeNamesMonthRocV1,
                icu_datetime::provider::names::DatetimeNamesWeekdayV1,
                icu_datetime::provider::names::DatetimeNamesYearBuddhistV1,
                icu_datetime::provider::names::DatetimeNamesYearChineseV1,
                icu_datetime::provider::names::DatetimeNamesYearCopticV1,
                icu_datetime::provider::names::DatetimeNamesYearDangiV1,
                icu_datetime::provider::names::DatetimeNamesYearEthiopianV1,
                icu_datetime::provider::names::DatetimeNamesYearGregorianV1,
                icu_datetime::provider::names::DatetimeNamesYearHebrewV1,
                icu_datetime::provider::names::DatetimeNamesYearHijriV1,
                icu_datetime::provider::names::DatetimeNamesYearIndianV1,
                icu_datetime::provider::names::DatetimeNamesYearJapaneseV1,
                icu_datetime::provider::names::DatetimeNamesYearPersianV1,
                icu_datetime::provider::names::DatetimeNamesYearRocV1,
                icu_datetime::provider::time_zones::TimezoneNamesEssentialsV1,
                icu_datetime::provider::time_zones::TimezoneNamesGenericLongV1,
                icu_datetime::provider::time_zones::TimezoneNamesGenericShortV1,
                icu_datetime::provider::time_zones::TimezoneNamesLocationsOverrideV1,
                icu_datetime::provider::time_zones::TimezoneNamesLocationsRootV1,
                icu_datetime::provider::time_zones::TimezoneNamesSpecificLongV1,
                icu_datetime::provider::time_zones::TimezoneNamesSpecificShortV1,
                icu_datetime::provider::time_zones::TimezoneNamesStandardLongV1,
                icu_time::provider::iana::TimezoneIdentifiersIanaCoreV1,
                icu_time::provider::TimezonePeriodsV1,
            }
            RelativeTime "relative-time" [RelativeTimeFormat] {
                icu_experimental::relativetime::provider::DatetimeRelativeDayLongV1,
                icu_experimental::relativetime::provider::DatetimeRelativeDayNarrowV1,
                icu_experimental::relativetime::provider::DatetimeRelativeDayShortV1,
                icu_experimental::relativetime::provider::DatetimeRelativeHourLongV1,
                icu_experimental::relativetime::provider::DatetimeRelativeHourNarrowV1,
                icu_experimental::relativetime::provider::DatetimeRelativeHourShortV1,
                icu_experimental::relativetime::provider::DatetimeRelativeMinuteLongV1,
                icu_experimental::relativetime::provider::DatetimeRelativeMinuteNarrowV1,
                icu_experimental::relativetime::provider::DatetimeRelativeMinuteShortV1,
                icu_experimental::relativetime::provider::DatetimeRelativeMonthLongV1,
                icu_experimental::relativetime::provider::DatetimeRelativeMonthNarrowV1,
                icu_experimental::relativetime::provider::DatetimeRelativeMonthShortV1,
                icu_experimental::relativetime::provider::DatetimeRelativeQuarterLongV1,
                icu_experimental::relativetime::provider::DatetimeRelativeQuarterNarrowV1,
                icu_experimental::relativetime::provider::DatetimeRelativeQuarterShortV1,
                icu_experimental::relativetime::provider::DatetimeRelativeSecondLongV1,
                icu_experimental::relativetime::provider::DatetimeRelativeSecondNarrowV1,
                icu_experimental::relativetime::provider::DatetimeRelativeSecondShortV1,
                icu_experimental::relativetime::provider::DatetimeRelativeWeekLongV1,
                icu_experimental::relativetime::provider::DatetimeRelativeWeekNarrowV1,
                icu_experimental::relativetime::provider::DatetimeRelativeWeekShortV1,
                icu_experimental::relativetime::provider::DatetimeRelativeYearLongV1,
                icu_experimental::relativetime::provider::DatetimeRelativeYearNarrowV1,
                icu_experimental::relativetime::provider::DatetimeRelativeYearShortV1,
            }
            Duration "duration" [DurationFormat] {
                icu_experimental::duration::provider::UnitsDurationDigitalV1,
            }
            DisplayNames "display-names" [DisplayNames] {
                icu_experimental::displaynames::provider::LocaleNamesLanguageV0,
                icu_experimental::displaynames::provider::LocaleNamesRegionV0,
                icu_experimental::displaynames::provider::LocaleNamesScriptV0,
            }
            Segmentation "segmentation" [Segmenter] {
                icu_segmenter::provider::SegmenterBreakGraphemeClusterV1,
                icu_segmenter::provider::SegmenterBreakSentenceV1,
                icu_segmenter::provider::SegmenterBreakWordV1,
                icu_segmenter::provider::SegmenterDictionaryAutoV2,
                icu_segmenter::provider::SegmenterLstmAutoV1,
            }
        }
    };
}
pub(crate) use intl_data_groups;

/// Derives what a data struct of ours needs: reading it in the runtime, writing it in
/// the generator, whose crate alone has the `datagen` feature.
macro_rules! data_struct {
    ($(#[$doc:meta])* $name:ident { $($(#[$field_doc:meta])* $field:ident: $type:ty,)* }) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, yoke::Yokeable, zerofrom::ZeroFrom, serde::Deserialize)]
        #[cfg_attr(feature = "datagen", derive(serde::Serialize, databake::Bake))]
        #[cfg_attr(feature = "datagen", databake(path = crate::intl_data_markers))]
        pub struct $name<'data> {
            $($(#[$field_doc])* #[serde(borrow)] pub $field: $type,)*
        }
        icu_provider::data_struct!($name<'_>, #[cfg(feature = "datagen")]);
    };
}

data_struct! {
    /// The measurement-unit patterns of a locale at one width.
    UnitPatterns {
        /// Eight indexes into `text` for each simple unit and then each compound one:
        /// the pattern of every plural category, where 0 stands for `other`, the
        /// pattern that divides by the unit, where 0 stands for `per`, and its name.
        forms: ZeroVec<'data, u16>,
        /// The pattern that joins two units: `{0}/{1}`.
        per: Cow<'data, str>,
        text: VarZeroVec<'data, str>,
    }
}

data_struct! {
    /// The number symbols ICU4X has no marker for.
    NumberSpecialSymbols {
        /// The numbering systems with symbols of their own. The first is empty and
        /// stands for every other system.
        systems: VarZeroVec<'data, str>,
        /// NaN, infinity and the exponent separator of each system.
        symbols: VarZeroVec<'data, str>,
    }
}

data_struct! {
    /// The date and time patterns of a calendar that its parents don't have, see
    /// `scripts/generate-intl-date-patterns.ts`.
    DatePatterns {
        /// Lines of a key, a tab and a pattern. A style's pattern can have a second tab
        /// and the numbering system of its numbers. An empty pattern hides a parent's.
        records: Cow<'data, str>,
    }
}

icu_provider::data_marker!(
    /// `DatePatterns` by locale, with the calendar as the attribute.
    DatePatternsV1,
    DatePatterns<'static>
);
icu_provider::data_marker!(
    /// `UnitPatterns` by locale, with the width as the attribute.
    UnitPatternsV1,
    UnitPatterns<'static>
);
icu_provider::data_marker!(NumberSpecialSymbolsV1, NumberSpecialSymbols<'static>);
