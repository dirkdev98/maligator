//! Chooses the pattern of a date or a range of dates out of CLDR's, as ICU's
//! `DateTimePatternGenerator` and `DateIntervalFormat` do.

use alloc::string::{String, ToString};
use alloc::vec::Vec;

/// A run of one pattern letter: `MMM` is `M` with width 3.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Field {
    pub letter: u8,
    pub width: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Item {
    Text(String),
    Field(Field),
}

pub(crate) type Pattern = Vec<Item>;

const fn field(letter: u8, width: u8) -> Field {
    Field { letter, width }
}

const FIELDS: usize = 11;
const YEAR: usize = 1;
const MONTH: usize = 2;
const WEEKDAY: usize = 3;
const DAY_PERIOD: usize = 5;
const HOUR: usize = 6;
const MINUTE: usize = 7;
const SECOND: usize = 8;
const FRACTION: usize = 9;
const DATE_MASK: u16 = (1 << DAY_PERIOD) - 1;
const TIME_MASK: u16 = !DATE_MASK & ((1 << FIELDS) - 1);

/// Which field a letter belongs to, and what kind of value it asks for at `width`.
/// Kinds are only compared: the closer two are, the better one replaces the other.
/// Numbers are positive and count their width, names are negative.
fn classify(Field { letter, width }: Field) -> Option<(usize, i16)> {
    const NARROW: i16 = -0x101;
    const SHORT: i16 = -0x103;
    const LONG: i16 = -0x104;
    const NUMBER: i16 = 0x100;
    let number = NUMBER + i16::from(width);
    let name = match width {
        ..=3 => SHORT,
        4 => LONG,
        _ => NARROW,
    };
    Some(match letter {
        b'G' => (0, name),
        b'y' => (YEAR, number),
        b'Y' => (YEAR, number + 0x10),
        b'u' => (YEAR, number + 0x20),
        b'r' => (YEAR, number + 0x30),
        b'U' => (YEAR, name),
        b'M' => (MONTH, if width < 3 { number } else { name }),
        b'L' => (MONTH, if width < 3 { number + 0x10 } else { name - 0x10 }),
        b'E' => (WEEKDAY, name),
        b'c' => (WEEKDAY, if width < 3 { number + 0x20 } else { name - 0x20 }),
        b'e' => (WEEKDAY, if width < 3 { number + 0x10 } else { name - 0x10 }),
        b'd' => (4, number),
        b'a' => (DAY_PERIOD, name),
        b'B' => (DAY_PERIOD, name - 0x30),
        b'h' => (HOUR, number),
        b'K' => (HOUR, number + 0x10),
        b'H' => (HOUR, number + 0xa0),
        b'k' => (HOUR, number + 0xb0),
        b'm' => (MINUTE, number),
        b's' => (SECOND, number),
        b'S' => (FRACTION, number),
        b'z' => (10, name),
        b'v' => (10, name - 0x20),
        b'O' => (10, name - 0x10),
        b'Z' => (10, [NARROW, LONG, SHORT][usize::from(width.saturating_sub(3)).min(2)] - 0x10),
        _ => return None,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Skeleton {
    fields: [Option<Field>; FIELDS],
    kinds: [i16; FIELDS],
}

impl Skeleton {
    fn new(fields: impl IntoIterator<Item = Field>) -> Self {
        let mut skeleton = Self { fields: [None; FIELDS], kinds: [0; FIELDS] };
        for field in fields {
            skeleton.set(field);
        }
        if skeleton.fields[MINUTE].is_some()
            && skeleton.fields[FRACTION].is_some()
            && skeleton.fields[SECOND].is_none()
        {
            skeleton.set(field(b's', 1));
        }
        match skeleton.fields[HOUR] {
            Some(Field { letter: b'h' | b'K', .. }) => {
                if skeleton.fields[DAY_PERIOD].is_none() {
                    skeleton.set(field(b'a', 1));
                }
            }
            Some(_) => {
                skeleton.fields[DAY_PERIOD] = None;
                skeleton.kinds[DAY_PERIOD] = 0;
            }
            None => {}
        }
        skeleton
    }

    fn set(&mut self, field: Field) {
        if let Some((index, kind)) = classify(field) {
            self.fields[index] = Some(field);
            self.kinds[index] = kind;
        }
    }

    fn mask(&self) -> u16 {
        (0..FIELDS).filter(|&index| self.kinds[index] != 0).fold(0, |mask, index| mask | 1 << index)
    }

    /// Whether both ask for the same fields with the same kinds, whatever the width of a number.
    fn same_base(&self, other: &Self) -> bool {
        let base = |field: Option<Field>| {
            field.map(|field| {
                let numeric = classify(field).is_some_and(|(_, kind)| kind > 0);
                (field.letter, if numeric { 1 } else { field.width.max(3) })
            })
        };
        (0..FIELDS).all(|index| base(self.fields[index]) == base(other.fields[index]))
    }

    /// The distance to `other` in the fields of `mask`, and which of these it lacks.
    fn distance(&self, other: &Self, mask: u16) -> (u32, u16, bool) {
        const EXTRA: u32 = 0x10000;
        const MISSING: u32 = 0x1000;
        let (mut distance, mut missing, mut extra) = (0, 0, false);
        for index in 0..FIELDS {
            let mine = if mask & 1 << index == 0 { 0 } else { self.kinds[index] };
            let theirs = other.kinds[index];
            if mine == theirs {
                continue;
            }
            if mine == 0 {
                distance += EXTRA;
                extra = true;
            } else if theirs == 0 {
                distance += MISSING;
                missing |= 1 << index;
            } else {
                distance += u32::from(mine.abs_diff(theirs));
            }
        }
        (distance, missing, extra)
    }
}

pub(crate) fn parse(text: &str) -> Pattern {
    let mut items = Vec::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    let push = |items: &mut Pattern, character: char| match items.last_mut() {
        Some(Item::Text(text)) => text.push(character),
        _ => items.push(Item::Text(character.to_string())),
    };
    while let Some(character) = chars.next() {
        if character == '\'' {
            if chars.next_if_eq(&'\'').is_some() {
                push(&mut items, '\'');
            } else {
                quoted = !quoted;
            }
        } else if quoted || !character.is_ascii_alphabetic() {
            push(&mut items, character);
        } else {
            let mut width = 1;
            while chars.next_if_eq(&character).is_some() {
                width += 1;
            }
            items.push(Item::Field(field(character as u8, width)));
        }
    }
    items
}

pub(crate) fn fields(pattern: &[Item]) -> impl Iterator<Item = Field> + '_ {
    pattern.iter().filter_map(|item| match item {
        Item::Field(field) => Some(*field),
        Item::Text(_) => None,
    })
}

pub(crate) enum GluePart<'a> {
    Text(&'a str),
    /// The number in braces.
    Slot(usize),
}

/// The parts of a text such as `{1}, {0}`.
pub(crate) fn glue_parts(glue: &str) -> impl Iterator<Item = GluePart<'_>> {
    glue.split('{').flat_map(|text| {
        let (slot, text) = match text.split_once('}') {
            Some((slot, text)) => (slot.parse().ok(), text),
            None => (None, text),
        };
        [slot.map(GluePart::Slot), (!text.is_empty()).then_some(GluePart::Text(text))]
            .into_iter()
            .flatten()
    })
}

/// The pattern `glue`, whose `{0}` to `{2}` stand for the patterns of `parts`.
fn join(glue: &str, parts: [&[Item]; 3]) -> Pattern {
    let mut items = Pattern::new();
    let mut extend = |part: &[Item]| {
        for item in part {
            match (items.last_mut(), item) {
                (Some(Item::Text(last)), Item::Text(text)) => last.push_str(text),
                _ => items.push(item.clone()),
            }
        }
    };
    for part in glue_parts(glue) {
        match part {
            GluePart::Text(text) => extend(&parse(text)),
            GluePart::Slot(index) => extend(parts[index]),
        }
    }
    items
}

/// CLDR's pattern for the fields of `skeleton`.
struct Format<'a> {
    skeleton: Skeleton,
    pattern: &'a str,
    /// Whether the skeleton is CLDR's own, so that its widths say what the pattern's are for.
    specified: bool,
}

/// The patterns of a range whose ends differ in a certain field first.
struct Interval<'a> {
    skeleton: &'a str,
    difference: &'a str,
    pattern: &'a str,
}

/// The patterns of one calendar in one locale. Those by style go from `full` to `short`.
pub(crate) struct Patterns<'a> {
    dates: [&'a str; 4],
    times: [&'a str; 4],
    /// Joins `{1}`, a date, and `{0}`, a time, by the style of the date.
    glues: [&'a str; 4],
    /// Joins a date and a range of times.
    pub(crate) range_glue: &'a str,
    /// Joins the ends of a range that has no pattern of its own.
    pub(crate) fallback: &'a str,
    appends: [&'a str; FIELDS],
    names: [&'a str; FIELDS],
    formats: Vec<Format<'a>>,
    intervals: Vec<Interval<'a>>,
    decimal: &'a str,
}

const FULL: usize = 0;
const LONG: usize = 1;
const MEDIUM: usize = 2;
const SHORT: usize = 3;

/// Which field two dates differ in first, in the order of the ranges' patterns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Difference {
    Era,
    Year,
    Month,
    Day,
    DayPeriod,
    Hour,
    Minute,
    Second,
    Fraction,
}

/// The differences that CLDR has patterns for.
const DIFFERENCES: [Difference; 7] = [
    Difference::Era,
    Difference::Year,
    Difference::Month,
    Difference::Day,
    Difference::DayPeriod,
    Difference::Hour,
    Difference::Minute,
];

pub(crate) const DIFFERENCE_COUNT: usize = Difference::Fraction as usize + 1;

impl Difference {
    fn letters(self) -> &'static [u8] {
        match self {
            Self::Era => b"G",
            Self::Year => b"y",
            Self::Month => b"M",
            Self::Day => b"d",
            Self::DayPeriod => b"aB",
            Self::Hour => b"hH",
            Self::Minute => b"m",
            Self::Second => b"s",
            Self::Fraction => b"S",
        }
    }

    /// Whether every field of `letters` is larger than this one, so that both ends read the same.
    pub(crate) fn is_ignored(self, letters: impl IntoIterator<Item = u8>) -> bool {
        letters.into_iter().all(|letter| {
            let level = match letter {
                b'y' | b'U' | b'r' | b'u' => 1,
                b'M' | b'L' => 2,
                b'd' | b'E' | b'c' => 3,
                b'a' | b'B' => 4,
                b'h' | b'H' | b'K' | b'k' => 5,
                b'm' => 6,
                b's' => 7,
                b'S' => 8,
                _ => 0,
            };
            self as usize > level
        })
    }
}

/// How a range is written whose ends differ in a certain field first.
#[derive(Clone, Debug)]
pub(crate) enum Range {
    /// The first pattern for the start, the second for the end.
    Interval(Pattern, Pattern),
    /// Both ends in this pattern, joined by the fallback.
    Ends(Pattern),
}

pub(crate) struct Ranges {
    /// By `Difference`.
    pub by_difference: [Option<Range>; DIFFERENCE_COUNT],
    /// The formatter's pattern for a single end.
    pub single: Pattern,
    /// The patterns of the date and of either time, for ends on one day.
    pub same_day: Option<(Pattern, Pattern)>,
}

fn letters_of(fields: &[Field]) -> [u8; 58] {
    let mut widths = [0; 58];
    for field in fields {
        widths[usize::from(field.letter - b'A')] += field.width;
    }
    widths
}

fn width(widths: &[u8; 58], letter: u8) -> u8 {
    widths[usize::from(letter - b'A')]
}

/// How well an interval's skeleton fits.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Fit {
    Same,
    Widths,
    /// The same but for letters CLDR has no intervals for, such as `z` instead of `v`.
    Letters,
    Fields,
}

impl<'a> Patterns<'a> {
    /// Reads the records that `scripts/generate-intl-date-patterns.ts` writes, in the
    /// order of their keys.
    pub(crate) fn new(records: impl Iterator<Item = (&'a str, &'a str)>, decimal: &'a str) -> Self {
        // What ICU has for the fields that CLDR has no text for.
        let mut names = [""; FIELDS];
        names[FRACTION] = "F14";
        let mut patterns = Self {
            dates: [""; 4],
            times: [""; 4],
            glues: [""; 4],
            range_glue: "",
            fallback: "",
            appends: ["{0} ├{2}: {1}┤"; FIELDS],
            names,
            formats: Vec::new(),
            intervals: Vec::new(),
            decimal,
        };
        let mut formats = Vec::new();
        for (key, pattern) in records {
            match *key.as_bytes() {
                [kind @ b'0'..=b'9', index] => {
                    let index = char::from(index).to_digit(16).unwrap_or_default() as usize;
                    let slot = match kind {
                        b'0' => patterns.dates.get_mut(index),
                        b'1' => patterns.times.get_mut(index),
                        b'2' if index == 0 => Some(&mut patterns.range_glue),
                        b'2' => Some(&mut patterns.fallback),
                        b'3' => patterns.appends.get_mut(index),
                        b'4' => patterns.glues.get_mut(index),
                        b'5' => patterns.names.get_mut(index),
                        _ => None,
                    };
                    if let Some(slot) = slot {
                        *slot = pattern;
                    }
                }
                _ => match key.split_once('/') {
                    Some((skeleton, difference)) => {
                        patterns.intervals.push(Interval { skeleton, difference, pattern });
                    }
                    None => formats.push((key, pattern)),
                },
            }
        }
        for letter in ["G", "y", "M", "E", "d", "a", "H", "m", "s", "S", "v"] {
            patterns.add(None, letter);
        }
        for style in 0..4 {
            patterns.add(None, patterns.dates[style].split('\t').next().unwrap_or_default());
            patterns.add(None, patterns.times[style]);
        }
        for (skeleton, pattern) in formats {
            patterns.add(Some(skeleton), pattern);
        }
        // ICU goes through them by the first letter of the skeleton.
        patterns.formats.sort_by_key(|format| {
            format.skeleton.fields.iter().flatten().next().map(|field| field.letter)
        });
        patterns
    }

    fn add(&mut self, skeleton: Option<&str>, pattern: &'a str) {
        let format = Format {
            skeleton: Skeleton::new(fields(&parse(skeleton.unwrap_or(pattern)))),
            pattern,
            specified: skeleton.is_some(),
        };
        let conflict = self
            .formats
            .iter()
            .find(|other| other.skeleton.same_base(&format.skeleton));
        if conflict.is_some_and(|other| !other.specified) && !format.specified {
            return;
        }
        match self.formats.iter_mut().find(|other| other.skeleton.fields == format.skeleton.fields)
        {
            Some(same) if !same.specified => *same = format,
            Some(_) => {}
            None => self.formats.push(format),
        }
    }

    /// The closest of CLDR's patterns to the fields of `wanted` in `mask`, and those it lacks.
    fn closest(&self, wanted: &Skeleton, mask: u16) -> (&Format<'a>, u16, bool) {
        let mut best: Option<(u32, u16, bool, &Format)> = None;
        for format in &self.formats {
            let (distance, missing, extra) = wanted.distance(&format.skeleton, mask);
            if best.is_none_or(|(nearest, lacking, ..)| {
                distance < nearest || (distance == nearest && lacking < missing)
            }) {
                best = Some((distance, missing, extra, format));
            }
        }
        let (_, missing, extra, format) = best.expect("a pattern for every field");
        (format, missing, extra)
    }

    /// `format`'s pattern with the widths and letters that `wanted` asks for.
    fn adjust(&self, format: &Format, wanted: &Skeleton, match_hour: bool) -> Pattern {
        let mut pattern = parse(format.pattern);
        for item in &mut pattern {
            let Item::Field(field) = item else { continue };
            let Some((index, kind)) = classify(*field) else { continue };
            let Some(request) = wanted.fields[index] else { continue };
            let requested =
                if request.letter == b'E' { request.width.max(3) } else { request.width };
            let keeps_width = match index {
                HOUR if !match_hour => true,
                MINUTE | SECOND => true,
                _ => {
                    format.specified && {
                        let theirs = format.skeleton.fields[index].map_or(0, |field| field.width);
                        theirs == requested || (kind > 0) != (wanted.kinds[index] > 0)
                    }
                }
            };
            if !keeps_width {
                field.width = requested;
            }
            if !matches!(index, HOUR | MONTH | WEEKDAY | YEAR) {
                field.letter = request.letter;
            }
        }
        pattern
    }

    fn append_fraction(&self, pattern: Pattern, wanted: &Skeleton) -> Pattern {
        let mut items = Pattern::new();
        for item in pattern {
            let second = matches!(&item, Item::Field(Field { letter: b's', .. }));
            items.push(item);
            if second {
                items.push(Item::Text(self.decimal.to_string()));
                items.extend(wanted.fields[FRACTION].map(Item::Field));
            }
        }
        items
    }

    fn best_part(&self, wanted: &Skeleton, mask: u16, match_hour: bool) -> Pattern {
        const SECONDS: u16 = 1 << SECOND | 1 << FRACTION;
        if mask == 0 {
            return Pattern::new();
        }
        let (format, mut missing, _) = self.closest(wanted, mask);
        let mut pattern = self.adjust(format, wanted, match_hour);
        while missing != 0 {
            if missing & SECONDS == 1 << FRACTION && mask & SECONDS == SECONDS {
                pattern = self.append_fraction(pattern, wanted);
                missing &= !(1 << FRACTION);
                continue;
            }
            let (format, still, _) = self.closest(wanted, missing);
            let top = (missing & !still).ilog2() as usize;
            let name = [Item::Text(self.names[top].to_string())];
            let part = self.adjust(format, wanted, match_hour);
            pattern = join(self.appends[top], [&pattern, &part, &name]);
            // ICU appends a single pattern.
            break;
        }
        pattern
    }

    /// The pattern with the fields of `skeleton`. Its hour has the width of the locale's own
    /// pattern unless `match_hour`.
    pub(crate) fn best(&self, skeleton: &[Field], match_hour: bool) -> Pattern {
        let wanted = Skeleton::new(skeleton.iter().copied());
        let mask = wanted.mask();
        let (format, missing, extra) = self.closest(&wanted, mask);
        if missing == 0 && !extra {
            return self.adjust(format, &wanted, match_hour);
        }
        let date = self.best_part(&wanted, mask & DATE_MASK, match_hour);
        let time = self.best_part(&wanted, mask & TIME_MASK, match_hour);
        if date.is_empty() || time.is_empty() {
            return if date.is_empty() { time } else { date };
        }
        let style = match wanted.fields[MONTH] {
            Some(Field { width: 4, .. }) if wanted.fields[WEEKDAY].is_some() => FULL,
            Some(Field { width: 4, .. }) => LONG,
            Some(Field { width: 3, .. }) => MEDIUM,
            _ => SHORT,
        };
        join(self.glues[style], [&time, &date, &[]])
    }

    /// The pattern of a `dateStyle` and a `timeStyle`, each counted from `full`, and the
    /// numbering system that the date prescribes.
    pub(crate) fn styled(&self, date: Option<usize>, time: Option<usize>) -> (Pattern, &'a str) {
        let (date_pattern, numbers) = date
            .map(|style| self.dates[style].split_once('\t').unwrap_or((self.dates[style], "")))
            .unwrap_or_default();
        let time_pattern = parse(time.map_or("", |style| self.times[style]));
        let pattern = match (date, time) {
            (Some(style), Some(_)) => {
                join(self.glues[style], [&time_pattern, &parse(date_pattern), &[]])
            }
            (Some(_), None) => parse(date_pattern),
            _ => time_pattern,
        };
        (pattern, numbers)
    }

    fn interval(&self, skeleton: &str, difference: Difference) -> Option<&'a str> {
        self.intervals
            .iter()
            .find(|interval| {
                interval.skeleton == skeleton
                    && interval.difference.bytes().all(|field| difference.letters().contains(&field))
            })
            .map(|interval| interval.pattern)
    }

    fn closest_interval(&self, skeleton: &[Field]) -> Option<(&'a str, Fit)> {
        let mut replaced = false;
        let wanted: Vec<_> = skeleton
            .iter()
            .filter_map(|&Field { letter, width }| {
                let known = match letter {
                    b'z' => b'v',
                    b'k' => b'H',
                    b'K' => b'h',
                    b'a' => 0,
                    _ => letter,
                };
                replaced |= known != letter;
                (known != 0).then_some(field(known, width))
            })
            .collect();
        let wanted = letters_of(&wanted);
        let mut best: Option<(u32, &str, Fit)> = None;
        let mut last = "";
        for Interval { skeleton, .. } in &self.intervals {
            if core::mem::replace(&mut last, skeleton) == *skeleton {
                continue;
            }
            let theirs = letters_of(&fields(&parse(skeleton)).collect::<Vec<_>>());
            let (mut distance, mut fit) = (0, Fit::Widths);
            for (index, (&mine, &other)) in wanted.iter().zip(&theirs).enumerate() {
                distance += if mine == other {
                    0
                } else if mine == 0 || other == 0 {
                    fit = Fit::Fields;
                    0x1000
                } else if index == usize::from(b'M' - b'A') && (mine <= 2) != (other <= 2) {
                    0x100
                } else {
                    u32::from(mine.abs_diff(other))
                };
            }
            if distance == 0 {
                fit = Fit::Same;
            }
            if best.is_none_or(|(nearest, ..)| distance < nearest) {
                best = Some((distance, *skeleton, fit));
            }
        }
        best.map(|(_, skeleton, fit)| {
            (skeleton, if replaced && fit != Fit::Fields { Fit::Letters } else { fit })
        })
    }

    /// `pattern`, which is `theirs`, with the widths of `wanted`.
    fn adjust_interval(pattern: &str, wanted: &[Field], theirs: &str, fit: Fit) -> Pattern {
        let mut pattern = parse(pattern);
        if fit == Fit::Same {
            return pattern;
        }
        let asks = |letter: u8| wanted.iter().any(|field| field.letter == letter);
        let widths = letters_of(wanted);
        let mut own = letters_of(&fields(&parse(theirs)).collect::<Vec<_>>());
        let day_period = &mut own[usize::from(b'a' - b'A')];
        *day_period = (*day_period).max(1);
        for item in &mut pattern {
            let Item::Field(field) = item else { continue };
            if fit == Fit::Letters {
                field.letter = match field.letter {
                    b'v' if asks(b'z') => b'z',
                    b'h' if asks(b'K') => b'K',
                    b'H' if asks(b'k') => b'k',
                    letter => letter,
                };
            }
            let letter = if field.letter == b'L' { b'M' } else { field.letter };
            if width(&own, letter) == field.width && width(&widths, letter) > field.width {
                field.width = width(&widths, letter);
            }
        }
        pattern
    }

    /// The patterns of a range, for a formatter whose pattern has the fields of `skeleton`.
    pub(crate) fn ranges(&self, skeleton: &[Field]) -> Ranges {
        let is_date = |letter: u8| matches!(classify(field(letter, 1)), Some((..=4, _)));
        let date: Vec<_> = skeleton.iter().copied().filter(|field| is_date(field.letter)).collect();
        let time: Vec<_> = skeleton
            .iter()
            .copied()
            .filter(|field| !is_date(field.letter) && field.letter != b'O')
            .map(|item| match item.letter {
                b'h' | b'H' | b'k' | b'K' => field(item.letter, 1),
                _ => item,
            })
            .collect();
        // CLDR lists intervals for the plain widths of a field.
        let normalize = |fields: &[Field]| -> Vec<Field> {
            fields
                .iter()
                .filter(|field| field.letter != b'a')
                .map(|&Field { letter, width }| {
                    let width = match letter {
                        b'M' if width < 3 => 1,
                        b'E' if width <= 3 => 1,
                        b'd' | b'h' | b'H' | b'k' | b'K' | b'm' | b'z' | b'v' => 1,
                        _ => width,
                    };
                    field(letter, width)
                })
                .collect()
        };
        let mut ranges = Ranges {
            by_difference: [const { None }; DIFFERENCE_COUNT],
            single: self.best(skeleton, false),
            same_day: None,
        };
        let looked_up = normalize(if time.is_empty() { &date } else { &time });
        let best = self.closest_interval(&looked_up);
        if best.is_some() && !date.is_empty() && !time.is_empty() {
            ranges.same_day = Some((
                self.best(&normalize(&date), false),
                self.best(&normalize(&time), false),
            ));
        }
        if let Some((theirs, fit)) = best.filter(|(_, fit)| *fit != Fit::Fields) {
            let differences = if time.is_empty() { &DIFFERENCES[..4] } else { &DIFFERENCES[4..] };
            self.set_intervals(&mut ranges, differences, looked_up, theirs, fit);
        }
        let mut fall_back = |difference: Difference, skeleton: &[Field]| {
            ranges.by_difference[difference as usize] =
                Some(Range::Ends(self.best(skeleton, false)));
        };
        if date.is_empty() && !time.is_empty() {
            let mut full = Vec::from([field(b'y', 1), field(b'M', 1), field(b'd', 1)]);
            full.extend(&time);
            for difference in [Difference::Year, Difference::Month, Difference::Day] {
                fall_back(difference, &full);
            }
            full.insert(0, field(b'G', 1));
            fall_back(Difference::Era, &full);
        } else if best.is_some_and(|(_, fit)| fit != Fit::Fields) && !time.is_empty() {
            let mut full = skeleton.to_vec();
            for (difference, letter) in [
                (Difference::Day, b'd'),
                (Difference::Month, b'M'),
                (Difference::Year, b'y'),
                (Difference::Era, b'G'),
            ] {
                if !date.iter().any(|field| field.letter == letter) {
                    full.insert(0, field(letter, 1));
                    fall_back(difference, &full);
                }
            }
            if !date.is_empty() {
                let date = &self.best(&date, false);
                // The date goes to the end that comes first.
                for difference in &DIFFERENCES[4..] {
                    if let Some(Range::Interval(first, second)) =
                        &mut ranges.by_difference[*difference as usize]
                    {
                        let mut whole = core::mem::take(first);
                        whole.extend(core::mem::take(second));
                        let (start, end) =
                            split(&join(self.range_glue, [&whole, date, &[]]));
                        (*first, *second) = (start, end);
                    }
                }
            }
        }
        ranges
    }

    fn set_intervals(
        &self,
        ranges: &mut Ranges,
        differences: &[Difference],
        mut wanted: Vec<Field>,
        theirs: &'a str,
        best_fit: Fit,
    ) {
        let mut theirs = theirs.to_string();
        // Whether a month was put in front, which ICU then also does with the year.
        let mut extended = false;
        for &difference in differences.iter().rev() {
            let mut fit = best_fit;
            let mut own = theirs.clone();
            let mut asked = wanted.clone();
            let mut pattern = self.interval(&own, difference);
            if pattern.is_none() {
                if difference.is_ignored(own.bytes()) {
                    continue;
                }
                if difference == Difference::DayPeriod {
                    pattern = self.interval(&own, Difference::Hour);
                } else if (difference as usize) < Difference::DayPeriod as usize {
                    let letter = difference.letters()[0];
                    own.insert(0, letter as char);
                    let longer = own.clone();
                    if extended {
                        theirs.clone_from(&own);
                        wanted.insert(0, field(letter, 1));
                        asked.clone_from(&wanted);
                    }
                    pattern = self.interval(&own, difference);
                    if pattern.is_none() && fit == Fit::Same {
                        let fields: Vec<_> = fields(&parse(&own)).collect();
                        if let Some((closest, closest_fit)) =
                            self.closest_interval(&fields).filter(|(_, fit)| *fit != Fit::Fields)
                        {
                            pattern = self.interval(closest, difference);
                            fit = closest_fit;
                            own = closest.to_string();
                        }
                    }
                    if pattern.is_some() && difference == Difference::Month {
                        extended = true;
                        theirs = longer;
                        wanted.insert(0, field(letter, 1));
                    }
                }
            }
            if let Some(pattern) = pattern {
                let (first, second) = split(&Self::adjust_interval(pattern, &asked, &own, fit));
                ranges.by_difference[difference as usize] = Some(Range::Interval(first, second));
            }
        }
    }
}

/// The parts of an interval's pattern for its start and its end: the end begins at the
/// first letter that occurs again.
fn split(pattern: &[Item]) -> (Pattern, Pattern) {
    let mut seen: Vec<u8> = Vec::new();
    let end = pattern.iter().position(|item| {
        let Item::Field(field) = item else { return false };
        if seen.contains(&field.letter) {
            return true;
        }
        seen.push(field.letter);
        false
    });
    let (first, second) = pattern.split_at(end.unwrap_or(pattern.len()));
    (first.to_vec(), second.to_vec())
}
