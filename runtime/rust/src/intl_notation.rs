use super::NUMBERS;
use crate::intl_parts::Sink;
use core::fmt::{self, Write};
use fixed_decimal::Decimal;
use icu_decimal::{
    provider::{DecimalCompactLongV1, DecimalCompactShortV1},
    DecimalFormatterPreferences,
};
use icu_pattern::{PatternItem, SinglePlaceholderPattern};
use icu_plurals::{PluralOperands, PluralRules, PluralRulesPreferences};
use icu_provider::prelude::*;

pub(super) struct Compact {
    data: DataPayload<DecimalCompactShortV1>,
    rules: PluralRules,
}

impl Compact {
    pub(super) fn new(prefs: DecimalFormatterPreferences, long: bool) -> Result<Self, DataError> {
        let data = if long {
            super::localized::<DecimalCompactLongV1>(&NUMBERS, prefs)?.cast()
        } else {
            super::localized(&NUMBERS, prefs)?
        };
        let mut plural = PluralRulesPreferences::default();
        plural.locale_preferences = prefs.locale_preferences;
        Ok(Self {
            data,
            rules: PluralRules::try_new_cardinal_unstable(&NUMBERS, plural)?,
        })
    }

    fn pattern(
        &self,
        magnitude: i16,
        operands: PluralOperands,
    ) -> (i16, &SinglePlaceholderPattern) {
        self.data
            .get()
            .0
            .iter()
            .take_while(|entry| i16::from(entry.sized) <= magnitude)
            .last()
            .map_or((0, SinglePlaceholderPattern::PASS_THROUGH), |entry| {
                (
                    i16::from(entry.sized - entry.variable.get_default().0.get()),
                    entry.variable.get(operands, &self.rules).1,
                )
            })
    }

    pub(super) fn exponent(&self, magnitude: i16) -> i16 {
        self.pattern(magnitude, 0.into()).0
    }

    pub(super) fn write(
        &self,
        value: &Decimal,
        magnitude: i16,
        sink: &mut Sink<'_>,
        digits: impl Fn(&mut Sink<'_>) -> fmt::Result,
    ) -> fmt::Result {
        let (_, pattern) = self.pattern(magnitude, value.into());
        for item in pattern.iter() {
            match item {
                PatternItem::Placeholder(_) => digits(sink)?,
                PatternItem::Literal(text) => {
                    let label = text.trim();
                    if label.is_empty() {
                        sink.write_str(text)?;
                        continue;
                    }
                    let leading = text.len() - text.trim_start().len();
                    sink.write_str(&text[..leading])?;
                    sink.tagged(25, |s| s.write_str(label))?;
                    sink.write_str(&text[leading + label.len()..])?;
                }
            }
        }
        Ok(())
    }
}
