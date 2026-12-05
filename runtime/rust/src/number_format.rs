//! Allocation-free formatting primitives for ECMAScript Number.
//!
//! Rust's `LowerExp` formatter supplies the proven shortest round-tripping f64
//! digit sequence. The explicit-precision methods cannot use its rounding
//! directly because Rust rounds ties to even while ECMAScript chooses the
//! larger decimal integer. For those methods, the f64 is scaled by a power of
//! ten in 128-bit integers when the product fits, and otherwise a small
//! fixed-capacity bigint expands it exactly. Both apply the spec's
//! round-half-expand rule to the exact binary value.

use core::cmp::Ordering;
use core::fmt::{self, Write as _};

const BIG_BASE: u64 = 1_000_000_000;
const BIG_LIMBS: usize = 128;
// Retain a rounding digit beyond every fixed result admitted by its renderer;
// exponential and precision results fit within the same bound.
const ROUNDING_DIGITS: usize = 128;
const RESULT_BYTES: usize = 256;
// A binary64 rounding interval is at least 2^-54 of its magnitude on either
// side. After 64 radix digits even base 2 has a grid spacing below 2^-63 of the
// normalized value, so a candidate must already be strictly inside. The long
// base-2 subnormal spelling comes from point placement, not significant digits.
const RADIX_DIGITS: usize = 64;
// The smallest binary64 has n = -1073 in base 2, so sign + "0." + leading
// zeroes + every significant digit still needs fewer than 1,200 bytes.
const RADIX_BYTES: usize = 1200;

struct ByteWriter<const N: usize> {
    bytes: [u8; N],
    len: usize,
}

impl<const N: usize> ByteWriter<N> {
    const fn new() -> Self {
        Self {
            bytes: [0; N],
            len: 0,
        }
    }

    fn push(&mut self, byte: u8) -> bool {
        if self.len == N {
            return false;
        }
        self.bytes[self.len] = byte;
        self.len += 1;
        true
    }

    fn extend(&mut self, bytes: &[u8]) -> bool {
        if bytes.len() > N - self.len {
            return false;
        }
        self.bytes[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
        true
    }

    fn as_bytes(&self) -> &[u8] {
        &self.bytes[..self.len]
    }
}

impl<const N: usize> fmt::Write for ByteWriter<N> {
    fn write_str(&mut self, value: &str) -> fmt::Result {
        if self.extend(value.as_bytes()) {
            Ok(())
        } else {
            Err(fmt::Error)
        }
    }
}

fn push_u32<const N: usize>(out: &mut ByteWriter<N>, mut value: u32) -> bool {
    let mut reversed = [0u8; 10];
    let mut len = 0;
    loop {
        reversed[len] = b'0' + (value % 10) as u8;
        len += 1;
        value /= 10;
        if value == 0 {
            break;
        }
    }
    for index in (0..len).rev() {
        if !out.push(reversed[index]) {
            return false;
        }
    }
    true
}

fn push_signed_exponent<const N: usize>(out: &mut ByteWriter<N>, exponent: i32) -> bool {
    if !out.push(b'e') || !out.push(if exponent < 0 { b'-' } else { b'+' }) {
        return false;
    }
    push_u32(out, exponent.unsigned_abs())
}

struct ScientificDigits {
    digits: [u8; 24],
    len: usize,
    exponent: i32,
}

fn checked_power_of_five(exponent: i32) -> Option<u64> {
    if exponent < 0 {
        return None;
    }
    let mut result = 1u64;
    for _ in 0..exponent {
        result = result.checked_mul(5)?;
    }
    Some(result)
}

/// Rust's shortest formatter and ECMAScript agree except when the exact binary
/// value is halfway between two shortest decimal integers: Rust may choose the
/// odd one, while Number::toString recommends the even one. Detect that rare
/// case from the normalized binary exponent and correct only its integer.
fn correct_shortest_even_tie(value: f64, scientific: &mut ScientificDigits) {
    if scientific.len == 0 || scientific.digits[scientific.len - 1] & 1 == 0 {
        return;
    }

    let bits = value.to_bits();
    let raw_exponent = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & ((1u64 << 52) - 1);
    let (significand, exponent2) = if raw_exponent == 0 {
        (fraction, -1074)
    } else {
        (fraction | (1u64 << 52), raw_exponent - 1023 - 52)
    };
    if significand == 0 {
        return;
    }
    let trailing_binary_zeros = significand.trailing_zeros() as i32;
    let odd_significand = significand >> trailing_binary_zeros;
    let normalized_exponent2 = exponent2 + trailing_binary_zeros;
    let unit_exponent10 = scientific.exponent - scientific.len as i32 + 1;

    // 2*x/10^q is an odd integer exactly at a halfway point. After removing
    // powers of two from x, this requires q == e2+1; the remaining factor is a
    // power of five, multiplied for q<0 and divided for q>0.
    if unit_exponent10 != normalized_exponent2 + 1 {
        return;
    }
    let odd_twice = if unit_exponent10 < 0 {
        let Some(power) = checked_power_of_five(-unit_exponent10) else {
            return;
        };
        let Some(value) = odd_significand.checked_mul(power) else {
            return;
        };
        value
    } else {
        let Some(power) = checked_power_of_five(unit_exponent10) else {
            return;
        };
        if odd_significand % power != 0 {
            return;
        }
        odd_significand / power
    };
    if odd_twice & 1 == 0 {
        return;
    }

    let lower = odd_twice / 2;
    let upper = lower + 1;
    let mut current = 0u64;
    for &digit in &scientific.digits[..scientific.len] {
        let Some(next) = current
            .checked_mul(10)
            .and_then(|value| value.checked_add((digit - b'0') as u64))
        else {
            return;
        };
        current = next;
    }
    if current != lower && current != upper {
        return;
    }
    let mut chosen = if lower & 1 == 0 { lower } else { upper };
    if chosen == current {
        return;
    }

    // At a normal binade boundary above MIN_POSITIVE, the lower rounding
    // margin is x / 2^54. The lower decimal is x / odd_twice away, so it
    // can round to the predecessor even when the upper decimal rounds to x.
    if raw_exponent > 1 && fraction == 0 && chosen == lower && odd_twice < (1u64 << 54) {
        return;
    }

    let mut corrected_unit_exponent = unit_exponent10;
    while chosen % 10 == 0 {
        chosen /= 10;
        corrected_unit_exponent += 1;
    }
    let mut reversed = [0u8; 20];
    let mut len = 0;
    while chosen != 0 {
        reversed[len] = b'0' + (chosen % 10) as u8;
        chosen /= 10;
        len += 1;
    }
    for index in 0..len {
        scientific.digits[index] = reversed[len - index - 1];
    }
    scientific.len = len;
    scientific.exponent = corrected_unit_exponent + len as i32 - 1;
}

fn shortest_scientific(value: f64) -> Option<ScientificDigits> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }

    let mut formatted = ByteWriter::<32>::new();
    write!(&mut formatted, "{:e}", value).ok()?;
    let bytes = formatted.as_bytes();
    let exponent_at = bytes.iter().position(|byte| *byte == b'e')?;

    let mut digits = [0u8; 24];
    let mut len = 0;
    for &byte in &bytes[..exponent_at] {
        if byte != b'.' {
            digits[len] = byte;
            len += 1;
        }
    }

    let mut index = exponent_at + 1;
    let negative = bytes.get(index) == Some(&b'-');
    if negative || bytes.get(index) == Some(&b'+') {
        index += 1;
    }
    let mut exponent = 0i32;
    while index < bytes.len() {
        let digit = bytes[index].checked_sub(b'0')?;
        if digit > 9 {
            return None;
        }
        exponent = exponent.checked_mul(10)?.checked_add(digit as i32)?;
        index += 1;
    }
    if negative {
        exponent = -exponent;
    }

    let mut result = ScientificDigits {
        digits,
        len,
        exponent,
    };
    correct_shortest_even_tie(value, &mut result);
    Some(result)
}

fn format_shortest(value: f64, exponential: bool) -> Option<ByteWriter<64>> {
    if !value.is_finite() {
        return None;
    }

    let mut out = ByteWriter::<64>::new();
    if value == 0.0 {
        out.push(b'0');
        if exponential {
            push_signed_exponent(&mut out, 0);
        }
        return Some(out);
    }

    let negative = value.is_sign_negative();
    let scientific = shortest_scientific(value.abs())?;
    if negative && !out.push(b'-') {
        return None;
    }

    if exponential {
        if !out.push(scientific.digits[0]) {
            return None;
        }
        if scientific.len > 1
            && (!out.push(b'.') || !out.extend(&scientific.digits[1..scientific.len]))
        {
            return None;
        }
        if !push_signed_exponent(&mut out, scientific.exponent) {
            return None;
        }
        return Some(out);
    }

    let decimal_position = scientific.exponent + 1;
    let digit_count = scientific.len as i32;
    if digit_count <= decimal_position && decimal_position <= 21 {
        if !out.extend(&scientific.digits[..scientific.len]) {
            return None;
        }
        for _ in 0..decimal_position - digit_count {
            if !out.push(b'0') {
                return None;
            }
        }
    } else if 0 < decimal_position && decimal_position <= 21 {
        let split = decimal_position as usize;
        if !out.extend(&scientific.digits[..split])
            || !out.push(b'.')
            || !out.extend(&scientific.digits[split..scientific.len])
        {
            return None;
        }
    } else if -6 < decimal_position && decimal_position <= 0 {
        if !out.extend(b"0.") {
            return None;
        }
        for _ in 0..-decimal_position {
            if !out.push(b'0') {
                return None;
            }
        }
        if !out.extend(&scientific.digits[..scientific.len]) {
            return None;
        }
    } else {
        if !out.push(scientific.digits[0]) {
            return None;
        }
        if scientific.len > 1
            && (!out.push(b'.') || !out.extend(&scientific.digits[1..scientific.len]))
        {
            return None;
        }
        if !push_signed_exponent(&mut out, scientific.exponent) {
            return None;
        }
    }
    Some(out)
}

#[derive(Clone)]
struct BigNat {
    limbs: [u32; BIG_LIMBS],
    len: usize,
}

impl BigNat {
    fn from_u64(mut value: u64) -> Self {
        let mut result = Self {
            limbs: [0; BIG_LIMBS],
            len: 0,
        };
        while value != 0 {
            result.limbs[result.len] = (value % BIG_BASE) as u32;
            result.len += 1;
            value /= BIG_BASE;
        }
        result
    }

    fn multiply_small(&mut self, factor: u32) -> Option<()> {
        let mut carry = 0u64;
        for limb in &mut self.limbs[..self.len] {
            let product = *limb as u64 * factor as u64 + carry;
            *limb = (product % BIG_BASE) as u32;
            carry = product / BIG_BASE;
        }
        while carry != 0 {
            if self.len == BIG_LIMBS {
                return None;
            }
            self.limbs[self.len] = (carry % BIG_BASE) as u32;
            self.len += 1;
            carry /= BIG_BASE;
        }
        Some(())
    }

    fn multiply_power_small(&mut self, factor: u32, mut exponent: i32) -> Option<()> {
        if exponent < 0 || factor < 2 {
            return None;
        }

        let mut chunk = factor;
        let mut chunk_exponent = 1;
        while let Some(next) = chunk.checked_mul(factor) {
            chunk = next;
            chunk_exponent += 1;
        }
        while exponent >= chunk_exponent {
            self.multiply_small(chunk)?;
            exponent -= chunk_exponent;
        }
        for _ in 0..exponent {
            self.multiply_small(factor)?;
        }
        Some(())
    }

    fn compare(&self, other: &Self) -> core::cmp::Ordering {
        match self.len.cmp(&other.len) {
            core::cmp::Ordering::Equal => {
                for index in (0..self.len).rev() {
                    match self.limbs[index].cmp(&other.limbs[index]) {
                        core::cmp::Ordering::Equal => {}
                        ordering => return ordering,
                    }
                }
                core::cmp::Ordering::Equal
            }
            ordering => ordering,
        }
    }

    fn subtract(&mut self, other: &Self) -> Option<()> {
        if self.compare(other).is_lt() {
            return None;
        }
        let mut borrow = 0i64;
        for index in 0..self.len {
            let right = if index < other.len {
                other.limbs[index] as i64
            } else {
                0
            };
            let difference = self.limbs[index] as i64 - right - borrow;
            if difference < 0 {
                self.limbs[index] = (difference + BIG_BASE as i64) as u32;
                borrow = 1;
            } else {
                self.limbs[index] = difference as u32;
                borrow = 0;
            }
        }
        if borrow != 0 {
            return None;
        }
        while self.len != 0 && self.limbs[self.len - 1] == 0 {
            self.len -= 1;
        }
        Some(())
    }

    fn compare_sum(&self, addend: &Self, other: &Self) -> core::cmp::Ordering {
        let max_len = self.len.max(addend.len).max(other.len);
        let mut carry = 0u64;
        let mut ordering = core::cmp::Ordering::Equal;
        for index in 0..max_len {
            let left = if index < self.len {
                self.limbs[index] as u64
            } else {
                0
            } + if index < addend.len {
                addend.limbs[index] as u64
            } else {
                0
            } + carry;
            let limb = (left % BIG_BASE) as u32;
            carry = left / BIG_BASE;
            let right = if index < other.len {
                other.limbs[index]
            } else {
                0
            };
            match limb.cmp(&right) {
                core::cmp::Ordering::Equal => {}
                current => ordering = current,
            }
        }
        if carry != 0 {
            core::cmp::Ordering::Greater
        } else {
            ordering
        }
    }

    fn compare_twice(&self, other: &Self) -> core::cmp::Ordering {
        let max_len = self.len.max(other.len);
        let mut carry = 0u64;
        let mut ordering = core::cmp::Ordering::Equal;
        for index in 0..max_len {
            let left = if index < self.len {
                self.limbs[index] as u64 * 2
            } else {
                0
            } + carry;
            let limb = (left % BIG_BASE) as u32;
            carry = left / BIG_BASE;
            let right = if index < other.len {
                other.limbs[index]
            } else {
                0
            };
            match limb.cmp(&right) {
                core::cmp::Ordering::Equal => {}
                current => ordering = current,
            }
        }
        if carry != 0 {
            core::cmp::Ordering::Greater
        } else {
            ordering
        }
    }

    /// Returns the full decimal length while writing only the leading prefix, so
    /// the decimal point remains independent of the retained precision.
    fn write_decimal_prefix(&self, out: &mut [u8]) -> Option<usize> {
        if self.len == 0 {
            out[0] = b'0';
            return Some(1);
        }

        let mut leading = ByteWriter::<10>::new();
        if !push_u32(&mut leading, self.limbs[self.len - 1]) {
            return None;
        }
        let len = leading.len + 9 * (self.len - 1);
        let mut cursor = leading.len.min(out.len());
        out[..cursor].copy_from_slice(&leading.as_bytes()[..cursor]);
        for index in (0..self.len - 1).rev() {
            let limb = self.limbs[index];
            let mut divisor = 100_000_000u32;
            while divisor != 0 {
                if cursor == out.len() {
                    return Some(len);
                }
                out[cursor] = b'0' + ((limb / divisor) % 10) as u8;
                cursor += 1;
                divisor /= 10;
            }
        }
        Some(len)
    }
}

/// Splits a finite positive binary64 into an odd significand and a binary
/// exponent with `value == significand * 2^exponent` exactly.
fn odd_binary_parts(value: f64) -> Option<(u64, i32)> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    let bits = value.to_bits();
    let raw_exponent = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & ((1u64 << 52) - 1);
    let (significand, exponent) = if raw_exponent == 0 {
        (fraction, -1074)
    } else {
        (fraction | (1u64 << 52), raw_exponent - 1023 - 52)
    };
    if significand == 0 {
        return None;
    }
    let shift = significand.trailing_zeros();
    Some((significand >> shift, exponent + shift as i32))
}

const POWERS_OF_FIVE: [u128; 56] = {
    let mut table = [1u128; 56];
    let mut index = 1;
    while index < table.len() {
        table[index] = table[index - 1] * 5;
        index += 1;
    }
    table
};

// 10^38 is the largest power of ten below 2^128, which bounds the significant
// digits the 128-bit path can produce.
const POWERS_OF_TEN: [u128; 39] = {
    let mut table = [1u128; 39];
    let mut index = 1;
    while index < table.len() {
        table[index] = table[index - 1] * 10;
        index += 1;
    }
    table
};

/// Returns `floor(significand * 2^exponent * 10^scale)` and how the discarded
/// fraction compares with one half, or `None` when a step would leave 128-bit
/// integers. Every accepted result is exact, so callers can apply the spec's
/// round-half-up rule to it without a fallback check.
fn scaled_floor(significand: u64, exponent: i32, scale: i32) -> Option<(u128, Ordering)> {
    let significand = significand as u128;
    if scale >= 0 {
        // x * 10^s = significand * 5^s * 2^(exponent + s).
        let power = *POWERS_OF_FIVE.get(scale as usize)?;
        if significand.leading_zeros() + power.leading_zeros() < 128 {
            return None;
        }
        let product = significand * power;
        let shift = exponent + scale;
        if shift >= 0 {
            if shift >= 128 || product.leading_zeros() < shift as u32 {
                return None;
            }
            return Some((product << shift, Ordering::Less));
        }
        let drop = shift.unsigned_abs();
        if drop >= 128 {
            return None;
        }
        let half = 1u128 << (drop - 1);
        return Some((product >> drop, (product & ((half << 1) - 1)).cmp(&half)));
    }

    // x / 10^t = significand * 2^(exponent - t) / 5^t.
    let divisor = *POWERS_OF_FIVE.get(scale.unsigned_abs() as usize)?;
    let shift = exponent + scale;
    let (numerator, denominator) = if shift >= 0 {
        if shift >= 128 || significand.leading_zeros() < shift as u32 {
            return None;
        }
        (significand << shift, divisor)
    } else {
        let shift = shift.unsigned_abs();
        if shift >= 128 || divisor.leading_zeros() < shift {
            return None;
        }
        (significand, divisor << shift)
    };
    let quotient = numerator / denominator;
    let remainder = numerator - quotient * denominator;
    Some((quotient, remainder.cmp(&(denominator - remainder))))
}

/// Writes every decimal digit of `value` and returns how many there are.
fn write_u128_digits(mut value: u128, out: &mut [u8]) -> Option<usize> {
    const CHUNK: u128 = 10_000_000_000_000_000_000;
    let mut reversed = [0u8; 39];
    let mut len = 0;
    while value > u64::MAX as u128 {
        let mut chunk = (value % CHUNK) as u64;
        value /= CHUNK;
        for _ in 0..19 {
            reversed[len] = b'0' + (chunk % 10) as u8;
            chunk /= 10;
            len += 1;
        }
    }
    let mut rest = value as u64;
    loop {
        reversed[len] = b'0' + (rest % 10) as u8;
        rest /= 10;
        len += 1;
        if rest == 0 {
            break;
        }
    }
    if len > out.len() {
        return None;
    }
    for (slot, digit) in out.iter_mut().zip(reversed[..len].iter().rev()) {
        *slot = *digit;
    }
    Some(len)
}

struct DecimalPrefix {
    digits: [u8; ROUNDING_DIGITS],
    len: usize,
    exponent: i32,
}

impl DecimalPrefix {
    /// The first `keep` significant digits of a finite positive value, rounded
    /// half up on its exact binary value as toExponential and toPrecision
    /// require.
    fn rounded(value: f64, keep: usize) -> Option<Self> {
        Self::rounded_in_u128(value, keep).or_else(|| Self::rounded_exact(value, keep))
    }

    fn rounded_exact(value: f64, keep: usize) -> Option<Self> {
        let mut exact = Self::from_f64(value, keep + 1)?;
        exact.round_significant(keep)?;
        Some(exact)
    }

    /// Scales the value so `keep` digits sit before the decimal point and rounds
    /// that exact product, which covers common magnitudes and precisions without
    /// expanding the whole binary fraction.
    fn rounded_in_u128(value: f64, keep: usize) -> Option<Self> {
        if keep == 0 || keep >= POWERS_OF_TEN.len() {
            return None;
        }
        let (significand, exponent) = odd_binary_parts(value)?;
        let lower = POWERS_OF_TEN[keep - 1];
        let upper = POWERS_OF_TEN[keep];
        // A normal binary64's bits, read as an integer with 52 fraction bits,
        // are a piecewise-linear log2 that is never above the true one, so this
        // estimate of floor(log10(x)) is almost always exact. The bounds check
        // below corrects the remaining near-misses either way.
        let log2_estimate = ((value.to_bits() as i64 - (1023 << 52)) >> 32) * 78_913;
        let mut decimal_exponent = (log2_estimate >> 38) as i32;
        for _ in 0..3 {
            let scale = keep as i32 - 1 - decimal_exponent;
            let (floor, fraction) = scaled_floor(significand, exponent, scale)?;
            if floor >= upper {
                decimal_exponent += 1;
                continue;
            }
            if floor < lower {
                decimal_exponent -= 1;
                continue;
            }
            let mut rounded = floor + u128::from(fraction != Ordering::Less);
            if rounded == upper {
                rounded = lower;
                decimal_exponent += 1;
            }
            let mut digits = [0u8; ROUNDING_DIGITS];
            let len = write_u128_digits(rounded, &mut digits)?;
            debug_assert_eq!(len, keep);
            return Some(Self {
                digits,
                len,
                exponent: decimal_exponent,
            });
        }
        None
    }

    fn from_f64(value: f64, prefix_len: usize) -> Option<Self> {
        // Removing powers of two avoids manufacturing trailing decimal zeroes;
        // the explicit-precision formatters pad them when needed.
        let (significand, exponent2) = odd_binary_parts(value)?;
        let mut integer = BigNat::from_u64(significand);
        let decimal_scale;
        if exponent2 >= 0 {
            decimal_scale = 0;
            let mut remaining = exponent2;
            while remaining >= 31 {
                integer.multiply_small(1u32 << 31)?;
                remaining -= 31;
            }
            if remaining != 0 {
                integer.multiply_small(1u32 << remaining)?;
            }
        } else {
            decimal_scale = -exponent2;
            let mut remaining = decimal_scale;
            while remaining >= 13 {
                // 5^13 fits in u32, while a base-1e9 limb product still fits
                // in u64. Chunking avoids ~1,000 limb walks for subnormals.
                integer.multiply_small(1_220_703_125)?;
                remaining -= 13;
            }
            if remaining != 0 {
                integer.multiply_small(5u32.pow(remaining as u32))?;
            }
        }

        let mut digits = [0u8; ROUNDING_DIGITS];
        let full_len = integer.write_decimal_prefix(&mut digits[..prefix_len])?;
        Some(Self {
            digits,
            len: full_len.min(prefix_len),
            exponent: full_len as i32 - decimal_scale - 1,
        })
    }

    fn round_significant(&mut self, keep: usize) -> Option<()> {
        if keep == 0 || keep >= ROUNDING_DIGITS {
            return None;
        }
        if keep >= self.len {
            self.digits[self.len..keep].fill(b'0');
            self.len = keep;
            return Some(());
        }

        let round_up = self.digits[keep] >= b'5';
        self.len = keep;
        if !round_up {
            return Some(());
        }

        for index in (0..keep).rev() {
            if self.digits[index] != b'9' {
                self.digits[index] += 1;
                return Some(());
            }
            self.digits[index] = b'0';
        }
        self.digits[0] = b'1';
        self.digits[1..keep].fill(b'0');
        self.exponent += 1;
        Some(())
    }
}

struct BinaryInterval {
    value: BigNat,
    denominator: BigNat,
    lower_margin: BigNat,
    upper_margin: BigNat,
    inclusive: bool,
}

impl BinaryInterval {
    fn from_f64(value: f64) -> Option<Self> {
        if !value.is_finite() || value <= 0.0 {
            return None;
        }

        let bits = value.to_bits();
        let raw_exponent = ((bits >> 52) & 0x7ff) as i32;
        let fraction = bits & ((1u64 << 52) - 1);
        let (significand, exponent2) = if raw_exponent == 0 {
            (fraction, -1074)
        } else {
            (fraction | (1u64 << 52), raw_exponent - 1023 - 52)
        };
        if significand == 0 {
            return None;
        }

        // At an exact normal power of two (except the minimum normal), the
        // predecessor is half as far away as the successor. Express x and both
        // midpoint margins in units of the smaller half-ULP. Everywhere else
        // the two margins are equal. A midpoint belongs to x exactly when x's
        // significand is even, matching IEEE roundTiesToEven.
        let asymmetric = raw_exponent > 1 && fraction == 0;
        let coefficient_shift = if asymmetric { 2 } else { 1 };
        let binary_scale = exponent2 - coefficient_shift;
        let mut interval = Self {
            value: BigNat::from_u64(significand << coefficient_shift),
            denominator: BigNat::from_u64(1),
            lower_margin: BigNat::from_u64(1),
            upper_margin: BigNat::from_u64(if asymmetric { 2 } else { 1 }),
            inclusive: significand & 1 == 0,
        };
        if binary_scale >= 0 {
            interval.value.multiply_power_small(2, binary_scale)?;
            interval
                .lower_margin
                .multiply_power_small(2, binary_scale)?;
            interval
                .upper_margin
                .multiply_power_small(2, binary_scale)?;
        } else {
            interval
                .denominator
                .multiply_power_small(2, -binary_scale)?;
        }
        Some(interval)
    }
}

fn increment_radix_digits(
    digits: &mut [u8; RADIX_DIGITS],
    len: &mut usize,
    exponent: &mut i32,
    radix: u8,
) -> Option<()> {
    for index in (0..*len).rev() {
        if digits[index] + 1 < radix {
            digits[index] += 1;
            return Some(());
        }
        digits[index] = 0;
    }
    if *len == RADIX_DIGITS {
        return None;
    }
    digits.copy_within(0..*len, 1);
    digits[0] = 1;
    *len += 1;
    *exponent += 1;
    Some(())
}

fn radix_digit(value: u8) -> u8 {
    if value < 10 {
        b'0' + value
    } else {
        b'a' + value - 10
    }
}

fn append_radix_parity(parity: u8, digit: u8, radix: u8) -> u8 {
    (parity * (radix & 1) + (digit & 1)) & 1
}

/// Dragon-style shortest formatting for a non-decimal radix. The exact binary
/// value and its two round-to-nearest boundaries are scaled into [1, radix),
/// then digits are emitted until either adjacent radix integer lies inside the
/// rounding interval. This directly enforces Number::toString's minimal-k rule;
/// no digit cap or floating-point multiply loop participates in the result.
fn format_radix(value: f64, radix: i32) -> Option<ByteWriter<RADIX_BYTES>> {
    if !value.is_finite() || !(2..=36).contains(&radix) {
        return None;
    }

    let mut out = ByteWriter::<RADIX_BYTES>::new();
    if value == 0.0 {
        out.push(b'0');
        return Some(out);
    }

    let negative = value.is_sign_negative();
    let magnitude = value.abs();
    let radix_u32 = radix as u32;
    let radix_u8 = radix as u8;
    let mut interval = BinaryInterval::from_f64(magnitude)?;

    // The logarithm only selects a near starting scale. Exact bigint
    // comparisons below correct either adjacent-power rounding direction.
    #[cfg(any(feature = "std", test))]
    let scale = magnitude.log(radix as f64).floor();
    #[cfg(not(any(feature = "std", test)))]
    let scale = {
        extern "C" {
            fn log(value: f64) -> f64;
            fn floor(value: f64) -> f64;
        }
        unsafe { floor(log(magnitude) / log(radix as f64)) }
    };
    let mut exponent = scale as i32 + 1;
    if exponent > 1 {
        interval
            .denominator
            .multiply_power_small(radix_u32, exponent - 1)?;
    } else if exponent < 1 {
        let scale = 1 - exponent;
        interval.value.multiply_power_small(radix_u32, scale)?;
        interval
            .lower_margin
            .multiply_power_small(radix_u32, scale)?;
        interval
            .upper_margin
            .multiply_power_small(radix_u32, scale)?;
    }

    loop {
        let mut next_denominator = interval.denominator.clone();
        next_denominator.multiply_small(radix_u32)?;
        if interval.value.compare(&next_denominator).is_lt() {
            break;
        }
        interval.denominator = next_denominator;
        exponent += 1;
    }
    while interval.value.compare(&interval.denominator).is_lt() {
        interval.value.multiply_small(radix_u32)?;
        interval.lower_margin.multiply_small(radix_u32)?;
        interval.upper_margin.multiply_small(radix_u32)?;
        exponent -= 1;
    }

    let mut digits = [0u8; RADIX_DIGITS];
    let mut len = 0usize;
    let mut candidate_parity = 0u8;
    loop {
        if len == digits.len() {
            return None;
        }
        let mut digit = 0u8;
        while !interval.value.compare(&interval.denominator).is_lt() {
            interval.value.subtract(&interval.denominator)?;
            digit += 1;
        }
        if digit >= radix_u8 {
            return None;
        }
        digits[len] = digit;
        len += 1;
        candidate_parity = append_radix_parity(candidate_parity, digit, radix_u8);

        let lower_ordering = interval.value.compare(&interval.lower_margin);
        let low =
            lower_ordering.is_lt() || (interval.inclusive && lower_ordering == Ordering::Equal);
        let upper_ordering = interval
            .value
            .compare_sum(&interval.upper_margin, &interval.denominator);
        let high =
            upper_ordering.is_gt() || (interval.inclusive && upper_ordering == Ordering::Equal);
        if low || high {
            let round_up = if low && high {
                match interval.value.compare_twice(&interval.denominator) {
                    Ordering::Less => false,
                    Ordering::Greater => true,
                    Ordering::Equal => candidate_parity != 0,
                }
            } else {
                high
            };
            if round_up {
                increment_radix_digits(&mut digits, &mut len, &mut exponent, radix_u8)?;
            }
            while len > 1 && digits[len - 1] == 0 {
                len -= 1;
            }
            break;
        }

        interval.value.multiply_small(radix_u32)?;
        interval.lower_margin.multiply_small(radix_u32)?;
        interval.upper_margin.multiply_small(radix_u32)?;
    }

    if negative && !out.push(b'-') {
        return None;
    }
    if exponent >= len as i32 {
        for &digit in &digits[..len] {
            if !out.push(radix_digit(digit)) {
                return None;
            }
        }
        for _ in 0..exponent - len as i32 {
            if !out.push(b'0') {
                return None;
            }
        }
    } else if exponent > 0 {
        let split = exponent as usize;
        for &digit in &digits[..split] {
            if !out.push(radix_digit(digit)) {
                return None;
            }
        }
        if !out.push(b'.') {
            return None;
        }
        for &digit in &digits[split..len] {
            if !out.push(radix_digit(digit)) {
                return None;
            }
        }
    } else {
        if !out.extend(b"0.") {
            return None;
        }
        for _ in 0..-exponent {
            if !out.push(b'0') {
                return None;
            }
        }
        for &digit in &digits[..len] {
            if !out.push(radix_digit(digit)) {
                return None;
            }
        }
    }
    Some(out)
}

fn write_sign<const N: usize>(out: &mut ByteWriter<N>, value: f64) -> bool {
    value >= 0.0 || value == 0.0 || out.push(b'-')
}

/// The digits of the integer nearest `value * 10^fraction_digits`, the larger
/// on a tie, when 128-bit integers hold that product exactly.
fn fixed_digits_in_u128(value: f64, fraction_digits: i32, out: &mut [u8]) -> Option<usize> {
    let (significand, exponent) = odd_binary_parts(value)?;
    let (floor, fraction) = scaled_floor(significand, exponent, fraction_digits)?;
    write_u128_digits(
        floor.checked_add(u128::from(fraction != Ordering::Less))?,
        out,
    )
}

/// The digits of the integer nearest `value * 10^fraction_digits`, the larger
/// on a tie, from the value's exact decimal expansion.
fn fixed_digits_exact(
    value: f64,
    fraction_digits: i32,
    out: &mut [u8; ROUNDING_DIGITS],
) -> Option<usize> {
    let exact = DecimalPrefix::from_f64(value, ROUNDING_DIGITS)?;
    let retain = exact.exponent + 1 + fraction_digits;
    if retain < 0 {
        out[0] = b'0';
        return Some(1);
    }
    if retain == 0 {
        out[0] = if exact.digits[0] >= b'5' { b'1' } else { b'0' };
        return Some(1);
    }
    let retain = retain as usize;
    if retain >= out.len() {
        return None;
    }
    let copied = retain.min(exact.len);
    out[..copied].copy_from_slice(&exact.digits[..copied]);
    out[copied..retain].fill(b'0');
    if retain >= exact.len || exact.digits[retain] < b'5' {
        return Some(retain);
    }
    for index in (0..retain).rev() {
        if out[index] != b'9' {
            out[index] += 1;
            return Some(retain);
        }
        out[index] = b'0';
    }
    out.copy_within(0..retain, 1);
    out[0] = b'1';
    Some(retain + 1)
}

fn format_fixed(value: f64, fraction_digits: i32) -> Option<ByteWriter<RESULT_BYTES>> {
    if !value.is_finite() || !(0..=100).contains(&fraction_digits) {
        return None;
    }

    let mut out = ByteWriter::<RESULT_BYTES>::new();
    if !write_sign(&mut out, value) {
        return None;
    }

    let f = fraction_digits as usize;
    let mut rounded = [0u8; ROUNDING_DIGITS];
    let rounded_len = if value == 0.0 || value.abs() < 1e-101 {
        // Even at the maximum accepted 100 fraction digits, every magnitude
        // below 1e-101 is strictly below the 5e-101 half-expand threshold.
        // This covers all subnormals (and other guaranteed-zero tiny values)
        // without constructing their ~1,000-digit exact decimal expansion.
        rounded[0] = b'0';
        1
    } else if let Some(len) = fixed_digits_in_u128(value.abs(), fraction_digits, &mut rounded) {
        len
    } else {
        fixed_digits_exact(value.abs(), fraction_digits, &mut rounded)?
    };

    if f == 0 {
        if !out.extend(&rounded[..rounded_len]) {
            return None;
        }
    } else if rounded_len <= f {
        if !out.extend(b"0.") {
            return None;
        }
        for _ in 0..f - rounded_len {
            if !out.push(b'0') {
                return None;
            }
        }
        if !out.extend(&rounded[..rounded_len]) {
            return None;
        }
    } else {
        let split = rounded_len - f;
        if !out.extend(&rounded[..split])
            || !out.push(b'.')
            || !out.extend(&rounded[split..rounded_len])
        {
            return None;
        }
    }
    Some(out)
}

fn format_exponential(value: f64, fraction_digits: i32) -> Option<ByteWriter<RESULT_BYTES>> {
    if !value.is_finite() || !(0..=100).contains(&fraction_digits) {
        return None;
    }
    let keep = fraction_digits as usize + 1;
    let mut exact = if value == 0.0 {
        let mut zero = DecimalPrefix {
            digits: [0; ROUNDING_DIGITS],
            len: keep,
            exponent: 0,
        };
        zero.digits[..keep].fill(b'0');
        zero
    } else {
        DecimalPrefix::rounded(value.abs(), keep)?
    };
    if exact.len < keep {
        exact.digits[exact.len..keep].fill(b'0');
        exact.len = keep;
    }

    let mut out = ByteWriter::<RESULT_BYTES>::new();
    if !write_sign(&mut out, value) || !out.push(exact.digits[0]) {
        return None;
    }
    if fraction_digits > 0 && (!out.push(b'.') || !out.extend(&exact.digits[1..keep])) {
        return None;
    }
    if !push_signed_exponent(&mut out, exact.exponent) {
        return None;
    }
    Some(out)
}

fn format_precision(value: f64, precision: i32) -> Option<ByteWriter<RESULT_BYTES>> {
    if !value.is_finite() || !(1..=100).contains(&precision) {
        return None;
    }
    let keep = precision as usize;
    let mut exact = if value == 0.0 {
        let mut zero = DecimalPrefix {
            digits: [0; ROUNDING_DIGITS],
            len: keep,
            exponent: 0,
        };
        zero.digits[..keep].fill(b'0');
        zero
    } else {
        DecimalPrefix::rounded(value.abs(), keep)?
    };
    if exact.len < keep {
        exact.digits[exact.len..keep].fill(b'0');
        exact.len = keep;
    }

    let mut out = ByteWriter::<RESULT_BYTES>::new();
    if !write_sign(&mut out, value) {
        return None;
    }
    if exact.exponent < -6 || exact.exponent >= precision {
        if !out.push(exact.digits[0]) {
            return None;
        }
        if precision > 1 && (!out.push(b'.') || !out.extend(&exact.digits[1..keep])) {
            return None;
        }
        if !push_signed_exponent(&mut out, exact.exponent) {
            return None;
        }
    } else if exact.exponent >= 0 {
        let integer_digits = exact.exponent as usize + 1;
        if !out.extend(&exact.digits[..integer_digits]) {
            return None;
        }
        if keep > integer_digits
            && (!out.push(b'.') || !out.extend(&exact.digits[integer_digits..keep]))
        {
            return None;
        }
    } else {
        if !out.extend(b"0.") {
            return None;
        }
        for _ in 0..(-exact.exponent - 1) {
            if !out.push(b'0') {
                return None;
            }
        }
        if !out.extend(&exact.digits[..keep]) {
            return None;
        }
    }
    Some(out)
}

unsafe fn copy_result(bytes: &[u8], out: *mut u8, out_cap: i32) -> i32 {
    if !out.is_null() && out_cap > 0 {
        let written = bytes.len().min(out_cap as usize);
        unsafe { core::ptr::copy_nonoverlapping(bytes.as_ptr(), out, written) };
    }
    bytes.len() as i32
}

#[no_mangle]
pub unsafe extern "C" fn mal_number_format_shortest(value: f64, out: *mut u8, out_cap: i32) -> i32 {
    match format_shortest(value, false) {
        Some(value) => unsafe { copy_result(value.as_bytes(), out, out_cap) },
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_number_format_shortest_exponential(
    value: f64,
    out: *mut u8,
    out_cap: i32,
) -> i32 {
    match format_shortest(value, true) {
        Some(value) => unsafe { copy_result(value.as_bytes(), out, out_cap) },
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_number_format_radix(
    value: f64,
    radix: i32,
    out: *mut u8,
    out_cap: i32,
) -> i32 {
    match format_radix(value, radix) {
        Some(value) => unsafe { copy_result(value.as_bytes(), out, out_cap) },
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_number_format_fixed(
    value: f64,
    fraction_digits: i32,
    out: *mut u8,
    out_cap: i32,
) -> i32 {
    match format_fixed(value, fraction_digits) {
        Some(value) => unsafe { copy_result(value.as_bytes(), out, out_cap) },
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_number_format_exponential(
    value: f64,
    fraction_digits: i32,
    out: *mut u8,
    out_cap: i32,
) -> i32 {
    match format_exponential(value, fraction_digits) {
        Some(value) => unsafe { copy_result(value.as_bytes(), out, out_cap) },
        None => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_number_format_precision(
    value: f64,
    precision: i32,
    out: *mut u8,
    out_cap: i32,
) -> i32 {
    match format_precision(value, precision) {
        Some(value) => unsafe { copy_result(value.as_bytes(), out, out_cap) },
        None => -1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text<const N: usize>(value: ByteWriter<N>) -> String {
        String::from_utf8(value.as_bytes().to_vec()).unwrap()
    }

    #[test]
    fn shortest_uses_ecmascript_decimal_thresholds() {
        assert_eq!(text(format_shortest(1.2, false).unwrap()), "1.2");
        assert_eq!(
            text(format_shortest(1e20, false).unwrap()),
            "100000000000000000000"
        );
        assert_eq!(text(format_shortest(1e21, false).unwrap()), "1e+21");
        assert_eq!(text(format_shortest(1e-6, false).unwrap()), "0.000001");
        assert_eq!(text(format_shortest(1e-7, false).unwrap()), "1e-7");
        assert_eq!(text(format_shortest(-0.0, false).unwrap()), "0");
        assert_eq!(
            text(format_shortest(f64::MAX, false).unwrap()),
            "1.7976931348623157e+308"
        );
        assert_eq!(
            text(format_shortest(f64::MIN_POSITIVE, false).unwrap()),
            "2.2250738585072014e-308"
        );
        assert_eq!(
            text(format_shortest(-(553_675_004_028_197.0 / 16.0), false).unwrap()),
            "-34604687751762.312"
        );
        assert_eq!(
            text(format_shortest(553_675_004_028_199.0 / 16.0, false).unwrap()),
            "34604687751762.438"
        );
    }

    #[test]
    fn shortest_decimals_round_trip_at_normal_binade_boundaries() {
        for exponent in 1u64..0x7ff {
            let value = f64::from_bits(exponent << 52);
            let written = text(format_shortest(value, false).unwrap());
            assert_eq!(written.parse::<f64>().unwrap(), value, "{written}");
        }
    }

    #[test]
    fn shortest_exponential_has_a_mandatory_exponent_sign() {
        assert_eq!(text(format_shortest(77.0, true).unwrap()), "7.7e+1");
        assert_eq!(text(format_shortest(0.0, true).unwrap()), "0e+0");
        assert_eq!(text(format_shortest(0.001, true).unwrap()), "1e-3");
    }

    #[test]
    fn arbitrary_radix_uses_the_shortest_round_tripping_interval() {
        assert_eq!(
            text(format_radix(0.1, 3).unwrap()),
            "0.0022002200220022002200220022002201"
        );
        assert_eq!(
            text(format_radix(core::f64::consts::PI, 16).unwrap()),
            "3.243f6a8885a3"
        );
        assert_eq!(
            text(format_radix(-0.1, 7).unwrap()),
            "-0.04620462046204620463"
        );
        assert_eq!(
            text(format_radix(9_007_199_254_740_992.0, 16).unwrap()),
            "20000000000000"
        );
        assert_eq!(
            text(format_radix(1.0000000000000002, 2).unwrap()),
            "1.0000000000000000000000000000000000000000000000000001"
        );
        for radix in 2..=36 {
            assert_eq!(text(format_radix(1.0, radix).unwrap()), "1");
            assert_eq!(text(format_radix(radix as f64, radix).unwrap()), "10");
            assert_eq!(text(format_radix(-(radix as f64), radix).unwrap()), "-10");
        }
    }

    #[test]
    fn arbitrary_radix_handles_binary_range_boundaries() {
        let minimum_binary = text(format_radix(f64::from_bits(1), 2).unwrap());
        assert_eq!(minimum_binary.len(), 1076);
        assert!(minimum_binary.starts_with("0."));
        assert!(minimum_binary[2..minimum_binary.len() - 1]
            .bytes()
            .all(|byte| byte == b'0'));
        assert!(minimum_binary.ends_with('1'));

        let maximum_binary = text(format_radix(f64::MAX, 2).unwrap());
        assert_eq!(maximum_binary.len(), 1024);
        assert!(maximum_binary[..53].bytes().all(|byte| byte == b'1'));
        assert!(maximum_binary[53..].bytes().all(|byte| byte == b'0'));
    }

    #[test]
    fn arbitrary_radix_tracks_whole_integer_parity_and_reports_full_length() {
        // In odd radices the last digit alone does not determine whether the
        // candidate integer is even: base-3 "12" is five, while "20" is six.
        assert_eq!(append_radix_parity(append_radix_parity(0, 1, 3), 2, 3), 1);
        assert_eq!(append_radix_parity(append_radix_parity(0, 2, 3), 0, 3), 0);

        let expected = "0.0022002200220022002200220022002201";
        let mut prefix = [0u8; 4];
        let length =
            unsafe { mal_number_format_radix(0.1, 3, prefix.as_mut_ptr(), prefix.len() as i32) };
        assert_eq!(length as usize, expected.len());
        assert_eq!(&prefix, &expected.as_bytes()[..prefix.len()]);
    }

    #[test]
    fn bigint_power_scaling_crosses_chunk_boundaries_exactly() {
        let mut power_of_two = BigNat::from_u64(1);
        power_of_two.multiply_power_small(2, 63).unwrap();
        assert_eq!(
            power_of_two.compare(&BigNat::from_u64(1u64 << 63)),
            Ordering::Equal
        );

        let mut power_of_five = BigNat::from_u64(1);
        power_of_five.multiply_power_small(5, 20).unwrap();
        assert_eq!(
            power_of_five.compare(&BigNat::from_u64(95_367_431_640_625)),
            Ordering::Equal
        );
    }

    #[test]
    fn fixed_uses_exact_half_expand_rounding() {
        assert_eq!(text(format_fixed(2.5, 0).unwrap()), "3");
        assert_eq!(text(format_fixed(-2.5, 0).unwrap()), "-3");
        assert_eq!(text(format_fixed(1.25, 1).unwrap()), "1.3");
        assert_eq!(text(format_fixed(1.005, 2).unwrap()), "1.00");
        assert_eq!(text(format_fixed(0.0001, 2).unwrap()), "0.00");
        assert_eq!(text(format_fixed(999.5, 0).unwrap()), "1000");
        assert_eq!(text(format_fixed(-0.0, 2).unwrap()), "0.00");
        assert_eq!(
            text(format_fixed(f64::from_bits(1), 100).unwrap()),
            format!("0.{}", "0".repeat(100))
        );
        assert_eq!(
            text(format_fixed(-f64::from_bits(1), 100).unwrap()),
            format!("-0.{}", "0".repeat(100))
        );
    }

    #[test]
    fn fixed_ffi_preserves_padding_at_its_largest_fractional_output() {
        let integer = 1u128 << 87;
        for sign in [1.0, -1.0] {
            let expected = format!(
                "{}{}.{}",
                if sign < 0.0 { "-" } else { "" },
                integer,
                "0".repeat(100)
            );
            let mut out = [0u8; RESULT_BYTES];
            let len = unsafe {
                mal_number_format_fixed(
                    integer as f64 * sign,
                    100,
                    out.as_mut_ptr(),
                    out.len() as i32,
                )
            };
            assert_eq!(len, expected.len() as i32);
            assert_eq!(&out[..len as usize], expected.as_bytes());
        }
    }

    #[test]
    fn fixed_ffi_rejects_fractional_output_beyond_its_digit_capacity() {
        let mut out = [0u8; RESULT_BYTES];
        assert_eq!(
            unsafe {
                mal_number_format_fixed(
                    (1u128 << 90) as f64,
                    100,
                    out.as_mut_ptr(),
                    out.len() as i32,
                )
            },
            -1
        );
    }

    #[test]
    fn explicit_exponential_uses_exact_half_expand_rounding() {
        assert_eq!(text(format_exponential(25.0, 0).unwrap()), "3e+1");
        assert_eq!(text(format_exponential(1.25, 1).unwrap()), "1.3e+0");
        assert_eq!(text(format_exponential(0.0, 3).unwrap()), "0.000e+0");
        assert_eq!(text(format_exponential(-0.0, 0).unwrap()), "0e+0");
    }

    fn next_down(value: f64) -> f64 {
        f64::from_bits(value.to_bits() - 1)
    }

    fn next_up(value: f64) -> f64 {
        f64::from_bits(value.to_bits() + 1)
    }

    /// Positive finite values across every binade, decimal-looking values just
    /// off their ties, exact ties at the last decimal digit, and the binary64
    /// neighbours of each tie.
    fn explicit_precision_sample() -> Vec<f64> {
        let mut values = vec![
            1.005,
            9.995,
            9.9951,
            99.5,
            0.5,
            1.25,
            12.0,
            123.456,
            9_007_199_254_740_992.0,
            1e20,
            1e21,
            1e-7,
            f64::MIN_POSITIVE,
            next_down(f64::MIN_POSITIVE),
            f64::from_bits(1),
            f64::MAX,
            next_down(f64::MAX),
        ];
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for _ in 0..1500 {
            let value = f64::from_bits(next() >> 1);
            if value.is_finite() && value > 0.0 {
                values.push(value);
            }
        }
        for _ in 0..1000 {
            let integer = next() % 10u64.pow(1 + (next() % 15) as u32);
            let value = integer as f64 / 10f64.powi((next() % 24) as i32);
            if value > 0.0 {
                values.push(value);
            }
        }
        // An odd multiple of 2^-j ends in the decimal digit 5, so rounding away
        // its last digit is an exact tie.
        for _ in 0..1000 {
            let odd = (next() % (1 << 24)) | 1;
            let tie = odd as f64 * 2f64.powi(-1 - (next() % 70) as i32);
            values.extend([next_down(tie), tie, next_up(tie)]);
        }
        // (2a + 1) * 5^r * 2^(r - 1) is an integer whose last r digits are 50...0.
        for _ in 0..300 {
            let odd = (next() % (1 << 16)) | 1;
            let r = 1 + (next() % 12) as i32;
            let tie = odd as f64 * 5f64.powi(r) * 2f64.powi(r - 1);
            values.extend([next_down(tie), tie, next_up(tie)]);
        }
        values
    }

    #[test]
    fn u128_significant_digits_match_the_exact_expansion() {
        let mut accepted = 0;
        let mut checked = 0;
        for value in explicit_precision_sample() {
            for keep in 1..=POWERS_OF_TEN.len() {
                checked += 1;
                let Some(fast) = DecimalPrefix::rounded_in_u128(value, keep) else {
                    continue;
                };
                accepted += 1;
                let exact = DecimalPrefix::rounded_exact(value, keep).unwrap();
                assert_eq!(
                    (&fast.digits[..keep], fast.exponent),
                    (&exact.digits[..keep], exact.exponent),
                    "{value:e} with {keep} significant digits"
                );
            }
        }
        // The comparison only proves something if the 128-bit path takes most
        // ordinary magnitudes and precisions.
        assert!(accepted * 3 > checked, "{accepted} of {checked}");
    }

    #[test]
    fn u128_fixed_digits_match_the_exact_expansion() {
        let mut accepted = 0;
        let mut checked = 0;
        for value in explicit_precision_sample() {
            if value >= 1e21 {
                continue;
            }
            for fraction_digits in 0..=100 {
                checked += 1;
                let mut fast = [0u8; ROUNDING_DIGITS];
                let Some(fast_len) = fixed_digits_in_u128(value, fraction_digits, &mut fast) else {
                    continue;
                };
                accepted += 1;
                let mut exact = [0u8; ROUNDING_DIGITS];
                let exact_len = fixed_digits_exact(value, fraction_digits, &mut exact).unwrap();
                assert_eq!(
                    &fast[..fast_len],
                    &exact[..exact_len],
                    "{value:e} with {fraction_digits} fraction digits"
                );
            }
        }
        assert!(accepted * 5 > checked, "{accepted} of {checked}");
    }

    #[test]
    fn explicit_exponential_carries_into_the_exponent_after_rounding() {
        assert_eq!(text(format_exponential(9.9951, 2).unwrap()), "1.00e+1");
        assert_eq!(text(format_exponential(-999.5, 2).unwrap()), "-1.00e+3");
        assert_eq!(text(format_exponential(9.995, 2).unwrap()), "9.99e+0");
        assert_eq!(text(format_exponential(1.005, 2).unwrap()), "1.00e+0");
    }

    #[test]
    fn precision_selects_fixed_or_exponential_after_rounding() {
        assert_eq!(text(format_precision(25.0, 1).unwrap()), "3e+1");
        assert_eq!(text(format_precision(123.0, 5).unwrap()), "123.00");
        assert_eq!(text(format_precision(0.00000123, 2).unwrap()), "0.0000012");
        assert_eq!(text(format_precision(0.000000123, 2).unwrap()), "1.2e-7");
        assert_eq!(text(format_precision(0.0, 4).unwrap()), "0.000");
        assert_eq!(text(format_precision(-0.0, 2).unwrap()), "0.0");
    }
}
