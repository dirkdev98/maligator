use alloc::{
    string::{String, ToString},
    vec,
};
use core::fmt;
use fixed_decimal::{Decimal, RoundingIncrement, Sign, SignedRoundingMode, UnsignedRoundingMode};

/// The kind of an operand that may exceed the range of a double, unlike all others.
const BIGINT: i32 = 6;

pub(crate) struct NumberRounding {
    pub(crate) min_integer: i32,
    pub(crate) min_fraction: i32,
    pub(crate) max_fraction: i32,
    pub(crate) min_significant: i32,
    pub(crate) max_significant: i32,
    pub(crate) rounding_mode: SignedRoundingMode,
    pub(crate) rounding_increment: RoundingIncrement,
    pub(crate) increment_shift: i16,
    pub(crate) priority: i32,
    pub(crate) strip_zero: bool,
}

impl NumberRounding {
    pub(crate) fn new(
        min_integer: i32,
        min_fraction: i32,
        max_fraction: i32,
        min_significant: i32,
        max_significant: i32,
        rounding_mode: i32,
        mut increment: i32,
        priority: i32,
        strip_zero: bool,
    ) -> Option<Self> {
        let mode = match rounding_mode {
            1 => SignedRoundingMode::Ceil,
            2 => SignedRoundingMode::Floor,
            3 => SignedRoundingMode::Unsigned(UnsignedRoundingMode::Expand),
            4 => SignedRoundingMode::Unsigned(UnsignedRoundingMode::Trunc),
            5 => SignedRoundingMode::HalfCeil,
            6 => SignedRoundingMode::HalfFloor,
            7 => SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfTrunc),
            8 => SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfEven),
            _ => SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfExpand),
        };
        let mut increment_shift = 0;
        while increment > 1 && increment % 10 == 0 {
            increment /= 10;
            increment_shift += 1;
        }
        let rounding_increment = match increment {
            1 => RoundingIncrement::MultiplesOf1,
            2 => RoundingIncrement::MultiplesOf2,
            5 => RoundingIncrement::MultiplesOf5,
            25 => RoundingIncrement::MultiplesOf25,
            _ => return None,
        };
        Some(Self {
            min_integer,
            min_fraction,
            max_fraction,
            min_significant,
            max_significant,
            rounding_mode: mode,
            rounding_increment,
            increment_shift,
            priority,
            strip_zero,
        })
    }

    pub(crate) fn operand(
        &self,
        text: &[u8],
        kind: i32,
        radix: u32,
        percent: bool,
        exponent_for: impl Fn(i16) -> i16,
    ) -> Result<(Decimal, i16, i16), i32> {
        let converted;
        let token = match kind {
            0 | BIGINT => text,
            1 if matches!(radix, 2 | 8 | 16) => {
                converted = radix_decimal(text, radix).ok_or(4)?;
                converted.as_bytes()
            }
            2 => b"-0",
            _ => return Err(kind),
        };
        let (mut value, mut magnitude, mut exponent) =
            self.decimal(token, kind == BIGINT, percent, &exponent_for)?;
        // ComputeExponent probes the absolute value. Directed rounding of a negative
        // operand can therefore choose a different coefficient from this probe.
        if !value.is_zero() && exponent_for(magnitude + 1) != exponent {
            let mut probe = value.clone();
            probe.set_sign(Sign::None);
            self.round(&mut probe);
            if !probe.is_zero() && probe.nonzero_magnitude_start() != magnitude - exponent {
                magnitude += 1;
                let next = exponent_for(magnitude);
                value.multiply_pow10(exponent - next);
                exponent = next;
            }
        }
        self.round(&mut value);
        Ok((value, magnitude, exponent))
    }

    fn decimal(
        &self,
        text: &[u8],
        unbounded: bool,
        percent: bool,
        exponent_for: impl Fn(i16) -> i16,
    ) -> Result<(Decimal, i16, i16), i32> {
        let negative = text.first() == Some(&b'-');
        let unsigned = if matches!(text.first(), Some(b'-' | b'+')) {
            &text[1..]
        } else {
            text
        };
        let exp_at = unsigned
            .iter()
            .position(|&c| c == b'e' || c == b'E')
            .unwrap_or(unsigned.len());
        let coefficient = &unsigned[..exp_at];
        let exponent = if exp_at == unsigned.len() {
            0
        } else {
            let token = &unsigned[exp_at + 1..];
            let minus = token.first() == Some(&b'-');
            let digits = if matches!(token.first(), Some(b'-' | b'+')) {
                &token[1..]
            } else {
                token
            };
            let magnitude = digits.iter().fold(0i64, |value, digit| {
                value
                    .saturating_mul(10)
                    .saturating_add((digit - b'0') as i64)
            });
            if minus {
                -magnitude
            } else {
                magnitude
            }
        };
        let integer_digits = coefficient
            .iter()
            .position(|&c| c == b'.')
            .unwrap_or(coefficient.len());
        let first = coefficient.iter().position(|&c| c != b'0' && c != b'.');
        let Some(first) = first else {
            let mut zero = Decimal::from(0);
            if negative {
                zero.set_sign(Sign::Negative);
            }
            return Ok((zero, 0, 0));
        };
        let leading_digits = coefficient[..first].iter().filter(|&&c| c != b'.').count();
        let magnitude = (integer_digits as i64)
            .saturating_sub(leading_digits as i64)
            .saturating_sub(1)
            .saturating_add(exponent);
        if unbounded && magnitude > i64::from(i16::MAX) - 2 {
            return Err(-1);
        }
        let boundary = if !unbounded && (magnitude == 308 || magnitude == -324) {
            core::str::from_utf8(text)
                .ok()
                .and_then(|value| value.parse::<f64>().ok())
        } else {
            None
        };
        if !unbounded && magnitude > 308 || boundary.is_some_and(|value| value.is_infinite()) {
            return Err(if negative { 5 } else { 4 });
        }
        if magnitude < -324 || boundary.is_some_and(|value| value == 0.0) {
            let mut zero = Decimal::from(0);
            if negative {
                zero.set_sign(Sign::Negative);
            }
            return Ok((zero, 0, 0));
        }
        let original_magnitude = magnitude as i16 + if percent { 2 } else { 0 };
        let notation_exponent = exponent_for(original_magnitude);
        let magnitude = i64::from(original_magnitude - notation_exponent);
        let significant_position = magnitude - i64::from(self.max_significant) + 1;
        let fraction_position = -i64::from(self.max_fraction);
        let position = if self.priority != 0 {
            significant_position.min(fraction_position)
        } else if self.max_significant > 0 {
            significant_position
        } else {
            fraction_position
        };
        // On the scaled coefficient, two guard
        // positions and a sticky tail preserve grid equality and every midpoint,
        // even when a long significand is cancelled by its source exponent.
        let cut = magnitude.min(position - 2);
        let horizon = usize::try_from(magnitude - cut + 1).map_err(|_| -1)?;
        let mut short = [0u8; 415];
        let mut long;
        let digits = if horizon < short.len() {
            &mut short[..]
        } else {
            long = vec![0; horizon + 1];
            &mut long[..]
        };
        let mut length = 0;
        let mut sticky = false;
        for &digit in &coefficient[first..] {
            if digit == b'.' {
                continue;
            }
            if length < horizon {
                digits[length] = digit;
                length += 1;
            } else {
                sticky |= digit != b'0';
            }
        }
        if sticky {
            digits[length] = b'1';
            length += 1;
        }
        let scale = i16::try_from(magnitude - length as i64 + 1).map_err(|_| -1)?;
        let mut decimal = Decimal::try_from_utf8(&digits[..length]).map_err(|_| -1)?;
        decimal.multiply_pow10(scale);
        if negative {
            decimal.set_sign(Sign::Negative);
        }
        Ok((decimal, original_magnitude, notation_exponent))
    }

    fn fraction(&self, value: &mut Decimal) {
        value.round_with_mode_and_increment(
            -(self.max_fraction as i16) + self.increment_shift,
            self.rounding_mode,
            self.rounding_increment,
        );
        value.absolute.pad_end(-(self.min_fraction as i16));
    }

    fn precision(&self, value: &mut Decimal) {
        value.round_with_mode(
            value.nonzero_magnitude_start() - self.max_significant as i16 + 1,
            self.rounding_mode,
        );
        value.absolute.trim_end();
        value
            .absolute
            .pad_end(value.nonzero_magnitude_start() - self.min_significant as i16 + 1);
    }

    fn round(&self, decimal: &mut Decimal) {
        if self.priority != 0 {
            let mut precision = decimal.clone();
            self.precision(&mut precision);
            self.fraction(decimal);
            let p = precision.nonzero_magnitude_start() - self.max_significant as i16 + 1;
            let f = -(self.max_fraction as i16);
            if (self.priority == 1 && p <= f) || (self.priority == 2 && p > f) {
                *decimal = precision;
            }
        } else if self.max_significant > 0 {
            self.precision(decimal);
        } else {
            self.fraction(decimal);
        }
        decimal.absolute.pad_start(self.min_integer as i16);
        if self.strip_zero && decimal.nonzero_magnitude_end() >= 0 {
            decimal.absolute.trim_end();
        }
    }
}

fn radix_decimal(text: &[u8], radix: u32) -> Option<String> {
    let raw = text.get(2..)?;
    let digits = &raw[raw.iter().position(|&c| c != b'0').unwrap_or(raw.len())..];
    if digits.is_empty() {
        return Some("0".into());
    }
    let first = (digits[0] as char).to_digit(radix)?;
    let bits = (32 - first.leading_zeros()) as usize
        + (digits.len() - 1) * radix.trailing_zeros() as usize;
    if bits > 1024 {
        return None;
    }
    let mut limbs = vec![0u32];
    for &byte in digits {
        let mut carry = (byte as char).to_digit(radix)?;
        for limb in &mut limbs {
            let value = *limb as u64 * radix as u64 + carry as u64;
            *limb = (value % 1_000_000_000) as u32;
            carry = (value / 1_000_000_000) as u32;
        }
        if carry != 0 {
            limbs.push(carry);
        }
    }
    use fmt::Write;
    let mut result = limbs.pop()?.to_string();
    for limb in limbs.iter().rev() {
        let _ = write!(result, "{limb:09}");
    }
    Some(result)
}
