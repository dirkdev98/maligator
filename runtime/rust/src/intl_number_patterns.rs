//! What goes around the digits of a number, out of CLDR's patterns and symbols, as ICU's
//! `number::impl` puts it together.

use super::NUMBERS;
use crate::intl_data_markers::NumberPatternsV1;
use crate::intl_decimal::supports_digits;
use crate::intl_parts::{
    Sink, APPROXIMATELY_SIGN, CURRENCY, LITERAL, MINUS_SIGN, PERCENT_SIGN, PLUS_SIGN,
};
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use core::fmt::{self, Write};
use icu_decimal::provider::DecimalDigitsV1;
use icu_provider::prelude::*;

/// The records of a locale in one numbering system.
pub(super) struct NumberData {
    records: Vec<DataPayload<NumberPatternsV1>>,
    pub(super) system: String,
    pub(super) digits: [char; 10],
}

impl NumberData {
    /// In the first of `requested` that has digits, or else the locale's own system.
    pub(super) fn new<'a>(
        locale: DataLocale,
        requested: impl IntoIterator<Item = &'a str>,
    ) -> Option<Self> {
        let load = |system: &str| {
            let system = DataMarkerAttributes::try_from_str(system).ok()?;
            NUMBERS.load_chain::<NumberPatternsV1>(system, locale).ok()
        };
        let latin = load("latn")?;
        let system = match requested.into_iter().find(|system| supports_digits(system)) {
            Some(system) => system.to_string(),
            None => find(&latin, "system")?.to_string(),
        };
        let mut records = if system == "latn" { Vec::new() } else { load(&system)? };
        records.extend(latin);
        let mut request = DataRequest::default();
        request.id = DataIdentifierBorrowed::for_marker_attributes(
            DataMarkerAttributes::try_from_str(&system).ok()?,
        );
        let digits: DataResponse<DecimalDigitsV1> = NUMBERS.load(request).ok()?;
        let digits = *digits.payload.get();
        Some(Self { records, system, digits })
    }

    pub(super) fn get(&self, key: &str) -> Option<&str> {
        find(&self.records, key)
    }

    /// A record that the root locale has.
    pub(super) fn text(&self, key: &str) -> &str {
        self.get(key).unwrap_or_default()
    }
}

fn find<'a>(records: &'a [DataPayload<NumberPatternsV1>], key: &str) -> Option<&'a str> {
    let text = records.iter().find_map(|records| records.get().get(key))?;
    (!text.is_empty()).then_some(text)
}

/// Text in which every run belongs to one part.
#[derive(Default, PartialEq, Eq)]
struct Runs {
    text: String,
    /// The part and the end of each run.
    parts: Vec<(i32, usize)>,
}

impl Runs {
    fn push(&mut self, part: i32, text: &str) {
        if text.is_empty() {
            return;
        }
        self.text.push_str(text);
        let end = self.text.len();
        match self.parts.last_mut() {
            Some(last) if last.0 == part => last.1 = end,
            _ => self.parts.push((part, end)),
        }
    }

    fn write(&self, sink: &mut Sink<'_>) -> fmt::Result {
        let mut start = 0;
        for &(part, end) in &self.parts {
            sink.tagged(part, |sink| sink.write_str(&self.text[start..end]))?;
            start = end;
        }
        Ok(())
    }
}

/// The sign of a number as `signDisplay` shows it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ShownSign {
    None,
    Minus,
    Plus,
}

/// The text before and after a number.
#[derive(PartialEq, Eq)]
pub(super) struct Modifier {
    prefix: Runs,
    suffix: Runs,
    /// Stands for the number, such as French `mille`.
    instead: bool,
    /// Whether a digit next to it is kept away from a currency.
    spaced: [bool; 2],
}

/// CLDR's `currencySpacing`, which is the same in every locale.
const CURRENCY_SPACE: &str = "\u{a0}";

/// Whether a currency that has this character next to a digit gets a space between them:
/// CLDR's `[[:^S:]&[:^Z:]]`, for which the currency symbols are the only ones that occur.
fn spaced(character: char) -> bool {
    !character.is_whitespace()
        && !matches!(character,
            '$' | '\u{a2}'..='\u{a5}' | '\u{58f}' | '\u{60b}' | '\u{7fe}' | '\u{7ff}'
            | '\u{9f2}' | '\u{9f3}' | '\u{9fb}' | '\u{af1}' | '\u{bf9}' | '\u{e3f}'
            | '\u{17db}' | '\u{20a0}'..='\u{20cf}' | '\u{a838}' | '\u{fdfc}' | '\u{fe69}'
            | '\u{ff04}' | '\u{ffe0}' | '\u{ffe1}' | '\u{ffe5}' | '\u{ffe6}')
}

impl Modifier {
    /// Its number of characters.
    pub(super) fn length(&self) -> usize {
        self.prefix.text.chars().count() + self.suffix.text.chars().count()
    }

    /// Writes it around `number`, which starts and ends with a digit when `digits`.
    pub(super) fn write(
        &self,
        sink: &mut Sink<'_>,
        digits: bool,
        number: impl FnOnce(&mut Sink<'_>) -> fmt::Result,
    ) -> fmt::Result {
        self.prefix.write(sink)?;
        if !self.instead {
            if digits && self.spaced[0] {
                sink.tagged(LITERAL, |sink| sink.write_str(CURRENCY_SPACE))?;
            }
            number(sink)?;
            if digits && self.spaced[1] {
                sink.tagged(LITERAL, |sink| sink.write_str(CURRENCY_SPACE))?;
            }
        }
        self.suffix.write(sink)
    }
}

/// What the placeholders of a pattern stand for.
pub(super) struct Symbols {
    pub(super) minus: String,
    plus: String,
    percent: String,
    approximately: String,
    pub(super) currency: String,
    /// The part that a percent sign is.
    pub(super) percent_part: i32,
}

impl Symbols {
    pub(super) fn new(data: &NumberData) -> Self {
        let text = |key| data.text(key).to_string();
        Self {
            minus: text("minus"),
            plus: text("plus"),
            percent: text("percent"),
            approximately: text("approximately"),
            currency: String::new(),
            percent_part: PERCENT_SIGN,
        }
    }
}

/// A character of an affix, and whether it is quoted.
fn characters(affix: &str) -> impl Iterator<Item = (usize, char, bool)> + '_ {
    let mut quoted = false;
    let mut characters = affix.char_indices().peekable();
    core::iter::from_fn(move || loop {
        let (at, character) = characters.next()?;
        if character != '\'' {
            return Some((at, character, quoted));
        }
        if characters.next_if(|(_, next)| *next == '\'').is_some() {
            return Some((at, character, true));
        }
        quoted = !quoted;
    })
}

fn position(pattern: &str, matches: impl Fn(char) -> bool) -> Option<usize> {
    characters(pattern)
        .find(|(_, character, quoted)| !quoted && matches(*character))
        .map(|(at, _, _)| at)
}

fn has(affixes: &[String; 2], symbol: char) -> bool {
    affixes.iter().any(|affix| position(affix, |character| character == symbol).is_some())
}

/// A number pattern: `¤#,##0.00;(¤#,##0.00)`.
pub(super) struct Pattern {
    positive: [String; 2],
    negative: Option<[String; 2]>,
    /// The number of digits in the group next to the decimal separator and in the others.
    pub(super) groups: Option<(i16, i16)>,
    instead: bool,
}

impl Pattern {
    pub(super) fn new(pattern: &str) -> Self {
        let digit = |character| matches!(character, '#' | '0' | ',' | '.');
        let split = |pattern: &str| {
            let start = position(pattern, digit).unwrap_or(pattern.len());
            let body = &pattern[start..];
            let end = body.find(|character| !digit(character)).unwrap_or(body.len());
            ([&pattern[..start], &body[end..]].map(ToString::to_string), body[..end].to_string())
        };
        let (positive, negative) = match position(pattern, |character| character == ';') {
            Some(at) => (&pattern[..at], Some(&pattern[at + 1..])),
            None => (pattern, None),
        };
        let (positive, body) = split(positive);
        let integer = body.split('.').next().unwrap_or_default();
        let mut groups = integer.rsplit(',').map(|group| group.len() as i16);
        let first = groups.next().unwrap_or(0);
        let second = groups.next();
        // The last one is what stands for all digits before the groups.
        let third = groups.next();
        Self {
            positive,
            negative: negative.map(|pattern| split(pattern).0),
            groups: second.map(|second| (first, if third.is_some() { second } else { first })),
            instead: body.is_empty(),
        }
    }

    /// The affixes for a sign, whose text that no placeholder stands for is `part`.
    pub(super) fn modifier(
        &self,
        sign: ShownSign,
        approximately: bool,
        part: i32,
        symbols: &Symbols,
    ) -> Modifier {
        let plus = sign == ShownSign::Plus && !has(&self.positive, '+');
        let negative = self.negative.as_ref().filter(|affixes| {
            sign == ShownSign::Minus || (has(affixes, '-') && (plus || approximately))
        });
        let mut signs: Vec<(i32, &str)> = Vec::new();
        if approximately {
            signs.push((APPROXIMATELY_SIGN, &symbols.approximately));
        }
        if plus {
            signs.push((PLUS_SIGN, &symbols.plus));
        } else if sign == ShownSign::Minus || !approximately {
            signs.push((MINUS_SIGN, &symbols.minus));
        }
        let affixes = negative.unwrap_or(&self.positive);
        let mut result = [Runs::default(), Runs::default()];
        if negative.is_none() && (sign == ShownSign::Minus || plus || approximately) {
            for &(part, sign) in &signs {
                result[0].push(part, sign);
            }
        }
        for (affix, result) in affixes.iter().zip(&mut result) {
            for (_, character, quoted) in characters(affix) {
                match character {
                    '-' if !quoted => {
                        for &(part, sign) in &signs {
                            result.push(part, sign);
                        }
                    }
                    '+' if !quoted => result.push(PLUS_SIGN, &symbols.plus),
                    '%' if !quoted => result.push(symbols.percent_part, &symbols.percent),
                    '¤' if !quoted => result.push(CURRENCY, &symbols.currency),
                    _ => result.push(part, character.encode_utf8(&mut [0; 4])),
                }
            }
        }
        let [prefix, suffix] = result;
        let last = prefix.parts.last().is_some_and(|(part, _)| *part == CURRENCY);
        let first = suffix.parts.first().is_some_and(|(part, _)| *part == CURRENCY);
        Modifier {
            spaced: [
                last && prefix.text.chars().next_back().is_some_and(spaced),
                first && suffix.text.chars().next().is_some_and(spaced),
            ],
            prefix,
            suffix,
            instead: self.instead,
        }
    }
}
