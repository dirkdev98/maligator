//! The digits, symbols and names of a currency.

use super::NUMBERS;
use crate::intl_data_markers::CurrencyNamesV1;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use icu_experimental::dimension::currency::CurrencyType;
use icu_experimental::dimension::provider::currency::fractions::CurrencyFractionsV1;
use icu_provider::prelude::*;

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_currency_digits(code: &[u8; 3]) -> i32 {
    let Ok(currency) = CurrencyType::try_from_utf8(code) else {
        return 2;
    };
    let fractions: DataResponse<CurrencyFractionsV1> =
        NUMBERS.load(Default::default()).expect("linked currency fractions");
    i32::from(fractions.payload.get().resolve(currency).digits)
}

/// ECMA-402's `currencyDisplay`, by its index.
pub(super) const CODE: i32 = 0;
pub(super) const NARROW_SYMBOL: i32 = 2;
pub(super) const NAME: i32 = 3;

/// What CLDR has of one currency in a locale.
pub(super) struct CurrencyNames {
    records: Vec<DataPayload<CurrencyNamesV1>>,
    code: String,
}

impl CurrencyNames {
    pub(super) fn new(locale: DataLocale, code: &[u8; 3]) -> Option<Self> {
        Some(Self {
            records: NUMBERS.load_chain(Default::default(), locale).ok()?,
            code: core::str::from_utf8(code).ok()?.to_string(),
        })
    }

    /// The record with `suffix`, such as `/symbol`.
    pub(super) fn get(&self, suffix: &str) -> Option<&str> {
        let key = self.code.clone() + suffix;
        let text = self.records.iter().find_map(|records| records.get().get(&key))?;
        (!text.is_empty()).then_some(text)
    }

    /// What a pattern has for the currency. ICU writes the symbol there next to a name.
    pub(super) fn symbol(&self, display: i32) -> &str {
        let narrow = if display == NARROW_SYMBOL { self.get("/narrow") } else { None };
        match display {
            CODE => &self.code,
            _ => narrow.or_else(|| self.get("/symbol")).unwrap_or(&self.code),
        }
    }

    /// The name next to an amount of a plural category.
    pub(super) fn name(&self, category: &str) -> &str {
        self.get(category)
            .or_else(|| self.get("/other"))
            .or_else(|| self.get(""))
            .unwrap_or(&self.code)
    }
}
