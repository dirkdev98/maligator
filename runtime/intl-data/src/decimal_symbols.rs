//! The symbols that ICU4X's own formatters write numbers with, out of the records that
//! `NumberFormat` reads, so that every service writes a number the same way.

use crate::intl_data_markers::NumberPatternsV1;
use crate::source::{Source, FALLBACKER};
use icu_decimal::provider::{DecimalSymbolStrsBuilder, DecimalSymbols, DecimalSymbolsV1, GroupingSizes};
use icu_locale::DataLocale;
use icu_provider::prelude::*;
use std::collections::{BTreeMap, BTreeSet};
use zerovec::VarZeroCow;

/// A locale and what it falls back to, with the root locale last.
fn chain(locale: DataLocale) -> impl Iterator<Item = DataLocale> {
    let mut chain = FALLBACKER.for_config(Default::default()).fallback_for(locale);
    let mut done = false;
    std::iter::from_fn(move || {
        if done {
            return None;
        }
        let current = *chain.get();
        done = current.is_unknown();
        chain.step();
        Some(current)
    })
}

fn load(system: &str, locale: DataLocale) -> Option<DataPayload<NumberPatternsV1>> {
    let system = DataMarkerAttributes::from_str_or_panic(system);
    let id = DataIdentifierBorrowed::for_marker_attributes_and_locale(system, &locale);
    let response: Result<DataResponse<NumberPatternsV1>, _> =
        Source.load(DataRequest { id, ..Default::default() });
    response.ok().map(|response| response.payload)
}

/// The text of a key in a system, or else in `latn`.
fn text(system: &str, locale: DataLocale, key: &str) -> String {
    [system, "latn"]
        .into_iter()
        .flat_map(|system| chain(locale).filter_map(move |locale| load(system, locale)))
        .find_map(|records| records.get().get(key).map(str::to_string))
        .unwrap_or_default()
}

fn symbols(system: &str, locale: DataLocale) -> DecimalSymbols<'static> {
    let text = |key| text(system, locale, key);
    let pattern = text("decimalPattern");
    let number = pattern.find(['#', '0']).expect("the digits of a number");
    let (prefix, number) = pattern.split_at(number);
    let (integer, fraction) = number.split_once('.').expect("a decimal separator");
    assert_eq!(fraction, "###", "text after a number");
    let groups: Vec<_> = integer.split(',').skip(1).map(str::len).collect();
    let size = |group: Option<&usize>| u8::try_from(*group.unwrap_or(&0)).expect("a group");
    let signed = |key| VarZeroCow::new_owned((text(key) + prefix).into_boxed_str());
    let strings = DecimalSymbolStrsBuilder {
        minus_sign_prefix: signed("minus"),
        minus_sign_suffix: VarZeroCow::new_borrowed(""),
        plus_sign_prefix: signed("plus"),
        plus_sign_suffix: VarZeroCow::new_borrowed(""),
        decimal_separator: VarZeroCow::new_owned(text("decimal").into_boxed_str()),
        grouping_separator: VarZeroCow::new_owned(text("group").into_boxed_str()),
        numsys: VarZeroCow::new_owned(system.to_string().into_boxed_str()),
    };
    DecimalSymbols {
        strings: strings.build(),
        grouping_sizes: GroupingSizes {
            primary: size(groups.last()),
            secondary: size(groups.first()),
            min_grouping: text("minimumGrouping").parse().expect("a number of digits"),
        },
    }
}

impl DataProvider<DecimalSymbolsV1> for Source {
    fn load(&self, request: DataRequest) -> Result<DataResponse<DecimalSymbolsV1>, DataError> {
        let locale = *request.id.locale;
        let own = text("latn", locale, "system");
        let system = match request.id.marker_attributes.as_str() {
            "" => own.as_str(),
            system => system,
        };
        Ok(DataResponse {
            metadata: Default::default(),
            payload: DataPayload::from_owned(symbols(system, locale)),
        })
    }
}

impl IterableDataProvider<DecimalSymbolsV1> for Source {
    /// Without an attribute the symbols are those of the locale's own system. The runtime
    /// asks for `latn` where a system has none.
    fn iter_ids(&self) -> Result<BTreeSet<DataIdentifierCow<'_>>, DataError> {
        let ids = IterableDataProvider::<NumberPatternsV1>::iter_ids(self)?;
        let locales: BTreeMap<_, _> =
            ids.iter().map(|id| (id.locale.to_string(), id.locale)).collect();
        let mut result = BTreeSet::new();
        for locale in locales.into_values() {
            result.insert(DataIdentifierCow::from_locale(locale));
            let parents: Vec<_> = chain(locale).collect();
            result.extend(
                ids.iter()
                    .filter(|id| parents.contains(&id.locale))
                    .map(|id| {
                        let system = id.marker_attributes.clone().into_owned();
                        DataIdentifierCow::from_owned(system, locale)
                    }),
            );
        }
        Ok(result)
    }
}
