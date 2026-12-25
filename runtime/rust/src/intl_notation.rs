//! The power of ten that a notation leaves out of a number.

use fixed_decimal::{CompactDecimal, Decimal};
use icu_plurals::PluralOperands;

pub(crate) const SCIENTIFIC: i32 = 1;
pub(crate) const ENGINEERING: i32 = 2;
pub(crate) const COMPACT: i32 = 3;

/// The magnitudes that CLDR has compact patterns for.
const MAGNITUDES: usize = 20;

pub(crate) struct Notation {
    kind: i32,
    /// How many digits stay before the text of a compact number, or 0 where it is written
    /// in full.
    digits: [u8; MAGNITUDES],
    /// The last magnitude with a pattern, which larger numbers have too.
    largest: usize,
}

impl Notation {
    /// `pattern` gives the compact pattern of a magnitude.
    pub(crate) fn new<'a>(kind: i32, pattern: impl Fn(usize) -> Option<&'a str>) -> Self {
        let mut largest = 0;
        let digits = core::array::from_fn(|magnitude| {
            let pattern = if kind == COMPACT { pattern(magnitude) } else { None };
            if pattern.is_some() {
                largest = magnitude;
            }
            // Swahili has a second pattern after a semicolon, for negative numbers.
            let positive = pattern.unwrap_or_default().split(';').next();
            // CLDR has a lone zero where a language has no short form.
            match positive.unwrap_or_default() {
                "0" => 0,
                pattern => pattern.matches('0').count() as u8,
            }
        });
        Self { kind, digits, largest }
    }

    /// The magnitude whose compact pattern a number has, if it has one.
    pub(crate) fn compact(&self, magnitude: i16) -> Option<usize> {
        let index = usize::try_from(magnitude).unwrap_or(0).min(self.largest);
        (self.digits[index] > 0).then_some(index)
    }

    pub(crate) fn exponent(&self, magnitude: i16) -> i16 {
        match self.kind {
            SCIENTIFIC => magnitude,
            ENGINEERING => magnitude.div_euclid(3) * 3,
            _ => self
                .compact(magnitude)
                .map_or(0, |index| index as i16 + 1 - i16::from(self.digits[index])),
        }
    }
}

/// What the plural rules look at in a number that is written with an exponent.
pub(crate) fn plural_operands(value: &Decimal, exponent: i16) -> PluralOperands {
    if let Ok(exponent) = u8::try_from(exponent) {
        let significand = value.clone();
        return (&CompactDecimal::from_significand_and_exponent(significand, exponent)).into();
    }
    let mut value = value.clone();
    value.multiply_pow10(exponent);
    (&value).into()
}
