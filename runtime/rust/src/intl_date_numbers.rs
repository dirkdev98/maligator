//! The numbers of a date: in the digits of a numbering system, or in one of the systems
//! without digits that CLDR prescribes for some calendars.

use crate::intl_data::service;
use crate::intl_decimal::DecimalProvider;
use alloc::string::{String, ToString};
use core::fmt::{self, Write};
use icu_decimal::options::{DecimalFormatterOptions, GroupingStrategy};
use icu_decimal::{DecimalFormatter, DecimalFormatterPreferences};
use writeable::Writeable;

pub(crate) struct Digits {
    formatter: DecimalFormatter,
    /// Those from 0 to 9, because a date has a number in nearly every field.
    digits: [char; 10],
    /// What separates seconds from their fraction.
    pub decimal: String,
    pub numbering_system: String,
}

impl Digits {
    pub(crate) fn new(prefs: DecimalFormatterPreferences) -> Option<Self> {
        let provider = DecimalProvider::<service::DateTimeFormat>::new();
        let mut options = DecimalFormatterOptions::default();
        options.grouping_strategy = Some(GroupingStrategy::Never);
        let formatter = DecimalFormatter::try_new_unstable(&provider, prefs, options).ok()?;
        let digits = formatter.format_to_string(&9_876_543_210_u64.into());
        let mut digits = digits.chars().rev();
        let digits = [(); 10].map(|()| digits.next().unwrap_or('0'));
        let mut zeros = fixed_decimal::Decimal::from(0);
        zeros.pad_end(-1);
        let decimal = formatter.format_to_string(&zeros);
        Some(Self {
            digits,
            decimal: decimal.trim_matches(digits[0]).to_string(),
            numbering_system: provider.numbering_system.into_inner()?.to_string(),
            formatter,
        })
    }

    /// Writes `value` with at least `width` digits.
    pub(crate) fn write(&self, sink: &mut impl Write, value: i32, width: u8) -> fmt::Result {
        let Ok(value) = u32::try_from(value) else {
            let mut value = fixed_decimal::Decimal::from(value);
            value.pad_start(width.into());
            return self.formatter.format(&value).write_to(sink);
        };
        let mut place = 10_u32.saturating_pow(u32::from(width.max(1)) - 1);
        while value / place >= 10 {
            place *= 10;
        }
        while place > 0 {
            sink.write_char(self.digits[(value / place % 10) as usize])?;
            place /= 10;
        }
        Ok(())
    }
}

/// How CLDR prescribes that a pattern counts, for all of its numbers or for one letter:
/// `hebr`, or `d=hanidays`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Counting {
    Digits,
    ChineseDigits,
    ChineseDays,
    Hebrew,
    JapaneseYears,
    RomanLower,
}

impl Counting {
    pub(crate) fn of(prescribed: &str, letter: u8) -> Self {
        let system = match prescribed.split_once('=') {
            Some((field, system)) if field.as_bytes() == [letter] => system,
            Some(_) => return Self::Digits,
            None => prescribed,
        };
        match system {
            "hanidec" => Self::ChineseDigits,
            "hanidays" => Self::ChineseDays,
            "hebr" => Self::Hebrew,
            "jpanyear" => Self::JapaneseYears,
            "romanlow" => Self::RomanLower,
            _ => Self::Digits,
        }
    }

    pub(crate) fn write(
        self,
        sink: &mut impl Write,
        digits: &Digits,
        value: i32,
        width: u8,
    ) -> fmt::Result {
        const NUMERALS: [char; 10] = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
        let number = usize::try_from(value).unwrap_or(0);
        match self {
            Self::ChineseDigits if number > 0 => {
                for digit in value.to_string().bytes() {
                    sink.write_char(NUMERALS[usize::from(digit - b'0')])?;
                }
                Ok(())
            }
            Self::ChineseDays if (1..=30).contains(&number) => {
                sink.write_str(match number {
                    ..=10 => "初",
                    11..=19 => "十",
                    20 => "二十",
                    21..=29 => "廿",
                    _ => "三十",
                })?;
                match number % 10 {
                    0 if number == 10 => sink.write_char('十'),
                    0 => Ok(()),
                    digit => sink.write_char(NUMERALS[digit]),
                }
            }
            Self::Hebrew if (1..10_000).contains(&number) => write_hebrew(sink, number),
            Self::JapaneseYears if number == 1 => sink.write_char('元'),
            Self::RomanLower if (1..40).contains(&number) => {
                const ONES: [&str; 10] =
                    ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"];
                for _ in 0..number / 10 {
                    sink.write_char('x')?;
                }
                sink.write_str(ONES[number % 10])
            }
            _ => digits.write(sink, value, width),
        }
    }
}

/// Letters that add up to the number. A year of the current millennium leaves that out.
fn write_hebrew(sink: &mut impl Write, number: usize) -> fmt::Result {
    let (thousands, rest) = (number / 1000, number % 1000);
    match (thousands, rest) {
        (1, 0) => return sink.write_str("אלף"),
        (2, 0) => return sink.write_str("אלפיים"),
        (_, 0) => {
            write_hebrew_letters(sink, thousands)?;
            return sink.write_str(" אלפים");
        }
        (0 | 5, _) => {}
        _ => write_hebrew_letters(sink, thousands)?,
    }
    write_hebrew_letters(sink, rest)
}

fn write_hebrew_letters(sink: &mut impl Write, number: usize) -> fmt::Result {
    const HUNDREDS: [&str; 10] = ["", "ק", "ר", "ש", "ת", "תק", "תר", "תש", "תת", "תתק"];
    const TENS: [&str; 10] = ["", "י", "כ", "ל", "מ", "נ", "ס", "ע", "פ", "צ"];
    const ONES: [&str; 10] = ["", "א", "ב", "ג", "ד", "ה", "ו", "ז", "ח", "ט"];
    let mut letters = String::new();
    // Some numbers are spelled in another order, to not read as a word or a name of God.
    match number {
        298 => letters.push_str("רחצ"),
        304 => letters.push_str("דש"),
        344 => letters.push_str("שדמ"),
        698 => letters.push_str("תרחצ"),
        744 => letters.push_str("תשדמ"),
        _ => {
            letters.push_str(HUNDREDS[number / 100]);
            match number % 100 {
                15 => letters.push_str("טו"),
                16 => letters.push_str("טז"),
                // The last letter has its final form.
                80 if number > 100 => letters.push('ף'),
                rest => {
                    letters.push_str(TENS[rest / 10]);
                    letters.push_str(ONES[rest % 10]);
                }
            }
        }
    }
    let last = letters.pop().ok_or(fmt::Error)?;
    sink.write_str(&letters)?;
    if letters.is_empty() {
        sink.write_char(last)?;
        return sink.write_char('׳');
    }
    sink.write_char('״')?;
    sink.write_char(last)
}
