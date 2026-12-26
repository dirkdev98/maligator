//! `Intl.DateTimeFormat`: the fields a date is written with, and the text of a date or of
//! a range of dates.
//!
//! ICU4X has the names, calendars and zones. The patterns are CLDR's own, because
//! ECMA-402 asks for combinations of fields and widths that ICU4X's field sets lack.

use crate::intl_data::{service, Linked};
use crate::intl_data_markers::DatePatternsV1;
use crate::intl_date_names::Names;
use crate::intl_date_numbers::{Counting, Digits};
use crate::intl_date_patterns::{
    fields, glue_parts, parse, Difference, Field, GluePart, Item, Pattern, Patterns, Range,
    DIFFERENCE_COUNT,
};
use crate::intl_datetime::DateZone;
use crate::intl_parts::Sink;
use crate::intl_recent::Recent;
use alloc::boxed::Box;
use alloc::rc::Rc;
use alloc::string::String;
use alloc::vec::Vec;
use core::cell::OnceCell;
use core::fmt::{self, Write};
use icu_calendar::cal::Gregorian;
use icu_calendar::preferences::{CalendarAlgorithm, CalendarPreferences};
use icu_calendar::types::{RataDie, YearInfo};
use icu_calendar::{AnyCalendar, AnyCalendarKind, Calendar, Date, Ref};
use icu_datetime::fieldsets::enums::ZoneFieldSet;
use icu_datetime::pattern::{DateTimePattern, FixedCalendarDateTimeNames};
use icu_locale::extensions::unicode::{key, Key, Value as Keyword};
use icu_locale::Locale;
use icu_provider::prelude::*;
use icu_time::zone::{IanaParser, UtcOffset, ZoneNameTimestamp};
use icu_time::TimeZone;
use writeable::TryWriteable;

/// The indexes of `Options`, which `MalI18nDateTimeOption` in `mal_i18n.h` mirrors.
#[derive(Clone, Copy)]
enum Opt {
    Hour12,
    HourCycle,
    Weekday,
    Era,
    Year,
    Month,
    Day,
    DayPeriod,
    Hour,
    Minute,
    Second,
    FractionalSecondDigits,
    TimeZoneName,
    DateStyle,
    TimeStyle,
    Required,
    Defaults,
}

const OPTION_COUNT: usize = Opt::Defaults as usize + 1;

/// The options of a formatter, as `mal_i18n.h` numbers their values. An absent one is 0.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct Options([u8; OPTION_COUNT]);

impl Options {
    fn get(&self, option: Opt) -> u8 {
        self.0[option as usize]
    }

    fn set(&mut self, option: Opt, value: u8) {
        self.0[option as usize] = value;
    }

    fn style(&self, option: Opt) -> Option<usize> {
        usize::from(self.get(option)).checked_sub(1)
    }
}

const NUMERIC: u8 = 1;
const HOUR_CYCLES: [(&str, u8); 4] = [("h11", b'K'), ("h12", b'h'), ("h23", b'H'), ("h24", b'k')];

fn is_hour(letter: u8) -> bool {
    HOUR_CYCLES.iter().any(|(_, known)| *known == letter)
}

/// The value of ECMA-402's `required` and `defaults`, in the order of `mal_i18n.h`.
const ANY: u8 = 0;
const DATE: u8 = 1;
const TIME: u8 = 2;
const YEAR_MONTH: u8 = 3;
const MONTH_DAY: u8 = 4;
/// Every field and the zone's name, unless another option asks for a field.
const ZONED: u8 = 5;

/// What is formatted, in the order of `mal_i18n.h`: a time value or a Temporal object. All
/// but the first two have no zone.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
#[allow(dead_code)] // C constructs them.
pub enum Kind {
    Number,
    Instant,
    PlainDate,
    PlainDateTime,
    PlainTime,
    PlainYearMonth,
    PlainMonthDay,
}

const KIND_COUNT: usize = Kind::PlainMonthDay as usize + 1;

/// ECMA-402's GetDateTimeFormat up to the choice of a format: the components to write for a
/// `kind`, or `None` when the options ask for some that it lacks.
fn components(options: &Options, kind: Kind) -> Option<Options> {
    use Opt::*;
    let (required, defaults, inherit) = match kind {
        Kind::Number => (options.get(Required), options.get(Defaults), true),
        Kind::Instant => (ANY, ANY, true),
        Kind::PlainDate => (DATE, DATE, false),
        Kind::PlainDateTime => (ANY, ANY, false),
        Kind::PlainTime => (TIME, TIME, false),
        Kind::PlainYearMonth => (YEAR_MONTH, YEAR_MONTH, false),
        Kind::PlainMonthDay => (MONTH_DAY, MONTH_DAY, false),
    };
    let all = [Weekday, Year, Month, Day, DayPeriod, Hour, Minute, Second, FractionalSecondDigits];
    let required = match required {
        DATE => &all[..4],
        TIME => &all[4..],
        YEAR_MONTH => &all[1..3],
        MONTH_DAY => &all[2..4],
        _ => &all[..],
    };
    let mut result = *options;
    if !inherit {
        for option in all {
            result.set(option, 0);
        }
        result.set(TimeZoneName, 0);
        if matches!(kind, Kind::PlainTime | Kind::PlainMonthDay) {
            result.set(Era, 0);
        }
        for option in required {
            result.set(*option, options.get(*option));
        }
    }
    if required.iter().all(|option| options.get(*option) == 0) {
        if !inherit && all.iter().any(|option| options.get(*option) != 0) {
            return None;
        }
        let defaults: &[Opt] = match defaults {
            DATE => &[Year, Month, Day],
            TIME => &[Hour, Minute, Second],
            YEAR_MONTH => &[Year, Month],
            MONTH_DAY => &[Month, Day],
            _ => &[Year, Month, Day, Hour, Minute, Second],
        };
        for option in defaults {
            result.set(*option, NUMERIC);
        }
        if kind == Kind::Number && options.get(Defaults) == ZONED && result.get(TimeZoneName) == 0 {
            result.set(TimeZoneName, NUMERIC);
        }
    }
    Some(result)
}

/// The fields of `components`, in the order that ICU's skeletons take from V8.
fn skeleton(components: &Options, hour: u8) -> Vec<Field> {
    use Opt::*;
    let mut skeleton = Vec::new();
    let mut add = |letter, width| {
        if width > 0 {
            skeleton.push(Field { letter, width });
        }
    };
    add(b'E', components.get(Weekday));
    add(b'G', components.get(Era));
    add(b'y', components.get(Year));
    add(b'M', components.get(Month));
    add(b'd', components.get(Day));
    add(b'B', [0, 0, 0, 1, 4, 5][usize::from(components.get(DayPeriod))]);
    add(hour, components.get(Hour));
    add(b'm', components.get(Minute));
    add(b's', components.get(Second));
    add(b'S', components.get(FractionalSecondDigits));
    let zone = components.get(TimeZoneName);
    if zone > 0 {
        let index = usize::from(zone - 1);
        add([b'z', b'O', b'v'][index / 2], [1, 4][index % 2]);
    }
    skeleton
}

/// What `fields` say about the components: the reverse of `skeleton`.
fn resolved_components(pattern: &[Item], options: &mut Options) {
    use Opt::*;
    for option in [Weekday, Era, Year, Month, Day, DayPeriod, Hour, Minute, Second] {
        options.set(option, 0);
    }
    options.set(FractionalSecondDigits, 0);
    options.set(TimeZoneName, 0);
    options.set(Hour12, 0);
    options.set(HourCycle, 0);
    for Field { letter, width } in fields(pattern) {
        let number = if width == 2 { 2 } else { NUMERIC };
        let name = width.clamp(3, 5);
        let zone = |kind: u8| kind * 2 + if width < 4 { 1 } else { 2 };
        let (option, value) = match letter {
            b'E' | b'c' | b'e' => (Weekday, name),
            // A calendar that writes its era with every year has a short letter, and nobody
            // asked for that era.
            b'G' if width < 3 => continue,
            b'G' => (Era, name),
            b'y' | b'u' | b'r' | b'U' => (Year, number),
            b'M' | b'L' => (Month, if width < 3 { number } else { name }),
            b'd' => (Day, number),
            b'B' => (DayPeriod, name),
            b'm' => (Minute, number),
            b's' => (Second, number),
            b'S' => (FractionalSecondDigits, width),
            b'z' => (TimeZoneName, zone(0)),
            b'O' => (TimeZoneName, zone(1)),
            b'v' => (TimeZoneName, zone(2)),
            _ => {
                if let Some(index) = HOUR_CYCLES.iter().position(|(_, hour)| *hour == letter) {
                    options.set(HourCycle, index as u8 + 1);
                    options.set(Hour12, if index < 2 { 2 } else { 1 });
                    options.set(Hour, number);
                }
                continue;
            }
        };
        options.set(option, value);
    }
}

type Provider = Linked<service::DateTimeFormat>;

/// What a locale, a calendar and a numbering system determine.
struct DateLocale {
    /// The locale without extensions.
    locale: Locale,
    data_locale: DataLocale,
    kind: AnyCalendarKind,
    calendar: AnyCalendar,
    calendar_name: &'static str,
    digits: Digits,
    /// The patterns of the calendar, from those of the locale itself to its parents', and
    /// after them those for any calendar.
    patterns: Vec<DataPayload<DatePatternsV1>>,
    /// The Gregorian ones, which also have the names of fields and parts of the day, unless `patterns` are.
    gregorian: Vec<DataPayload<DatePatternsV1>>,
    /// The letter of the hour that the locale prefers.
    hour: u8,
    /// Which of the locale's extensions apply: `ca`, `nu`, and the index of `hc`'s value.
    has_calendar: bool,
    has_numbering: bool,
    extension_cycle: Option<usize>,
}

impl DateLocale {
    fn shared(locale: &[u8], calendar: &[u8], numbering: &[u8]) -> Option<Rc<Self>> {
        crate::thread_local! {
            static LOCALES: Recent<DateLocale> = const { Recent::new() };
        }
        LOCALES.with(|locales| {
            locales.find_or_build(&[locale, calendar, numbering], &[], || {
                Self::new(locale, calendar, numbering)
            })
        })
    }

    fn new(tag: &[u8], calendar: &[u8], numbering: &[u8]) -> Option<Self> {
        let requested = crate::intl::parse_locale(tag.as_ptr(), tag.len())?;
        let mut locale = Locale::from(requested.id.clone());
        let option = |key: Key, bytes: &[u8]| {
            if bytes.is_empty() {
                return None;
            }
            let mut locale = Locale::UNKNOWN;
            locale.extensions.unicode.keywords.set(key, Keyword::try_from_utf8(bytes).ok()?);
            crate::intl::canonicalize_locale_extension_types(&mut locale);
            locale.extensions.unicode.keywords.remove(key)
        };
        let extension = |key: Key| requested.extensions.unicode.keywords.get(&key).cloned();

        let calendar_kind = |algorithm: Option<CalendarAlgorithm>| {
            let mut prefs = CalendarPreferences::from(&locale);
            prefs.calendar_algorithm = algorithm;
            AnyCalendarKind::try_new_unstable(&Provider::new(), prefs).ok()
        };
        let supported_kind = |value: Keyword| {
            calendar_kind(Some(CalendarAlgorithm::try_from(&value).ok()?))
        };
        let asked = option(key!("ca"), calendar).and_then(supported_kind);
        let extended = extension(key!("ca")).and_then(supported_kind);
        let has_calendar = extended.is_some() && asked.is_none_or(|kind| Some(kind) == extended);
        let kind = asked.or(extended).or_else(|| calendar_kind(None))?;

        let supported_digits =
            |value: Keyword| crate::intl_decimal::supports_digits(&value.to_string()).then_some(value);
        let asked = option(key!("nu"), numbering).and_then(supported_digits);
        let extended = extension(key!("nu")).and_then(supported_digits);
        let has_numbering =
            extended.is_some() && asked.as_ref().is_none_or(|system| Some(system) == extended.as_ref());
        if let Some(system) = asked.or(extended) {
            locale.extensions.unicode.keywords.set(key!("nu"), system);
        }
        let digits = Digits::new((&locale).into())?;
        locale.extensions.unicode.clear();

        let extension_cycle = extension(key!("hc")).and_then(|value| {
            let value = value.to_string();
            HOUR_CYCLES.iter().position(|(name, _)| *name == value)
        });
        let cycle = crate::intl::locale_hour_cycle(locale.clone());
        let hour = HOUR_CYCLES.iter().find(|(name, _)| *name == cycle).map_or(b'H', |(_, hour)| *hour);

        let calendar = AnyCalendar::try_new_unstable(&Provider::new(), kind).ok()?;
        // ICU4X names every calendar but the ISO one.
        let calendar_name = calendar.calendar_algorithm().map_or("iso8601", |name| name.as_str());
        let data_locale = DatePatternsV1::INFO.make_locale(
            CalendarPreferences::from(&locale).locale_preferences,
        );
        let load = |calendar: &'static str| {
            let calendar = DataMarkerAttributes::from_str_or_panic(calendar);
            Provider::new().load_chain::<DatePatternsV1>(calendar, data_locale).ok()
        };
        let data_calendar = match calendar_name {
            name if name.starts_with("islamic") => "islamic",
            name => name,
        };
        let mut patterns = load(data_calendar)?;
        let mut gregorian = Vec::new();
        if data_calendar != "gregory" {
            gregorian = load("gregory")?;
            if data_calendar != "iso8601" {
                patterns.extend(load("generic")?);
            }
        }
        Some(Self {
            locale,
            data_locale,
            kind,
            calendar,
            calendar_name,
            digits,
            patterns,
            gregorian,
            hour,
            has_calendar,
            has_numbering,
            extension_cycle,
        })
    }

    fn patterns(&self) -> Patterns<'_> {
        /// What every calendar takes from the Gregorian one.
        fn is_gregorian(key: &str) -> bool {
            matches!(key.as_bytes()[0], b'4'..=b'6')
        }
        fn records(payloads: &[DataPayload<DatePatternsV1>]) -> impl Iterator<Item = (&str, &str)> {
            payloads
                .iter()
                .flat_map(|payload| payload.get().records.split('\n'))
                .filter_map(|line| line.split_once('\t'))
        }
        let mut merged: Vec<_> = records(&self.patterns)
            .chain(records(&self.gregorian).filter(|(key, _)| is_gregorian(key)))
            .collect();
        // The nearest one stays, which hides the others also when it is empty.
        merged.sort_by_key(|(key, _)| *key);
        merged.dedup_by_key(|(key, _)| *key);
        Patterns::new(
            merged.into_iter().filter(|(_, pattern)| !pattern.is_empty()),
            &self.digits.decimal,
        )
    }

    /// A record that every calendar takes from the Gregorian one.
    fn shared_record(&self, key: &str) -> Option<&str> {
        let payloads = if self.gregorian.is_empty() { &self.patterns } else { &self.gregorian };
        payloads
            .iter()
            .flat_map(|payload| payload.get().records.split('\n'))
            .find_map(|line| line.strip_prefix(key)?.strip_prefix('\t'))
    }

    /// The letter of the hour for `options`.
    fn hour(&self, options: &Options) -> u8 {
        match options.get(Opt::Hour12) {
            1 => return b'H',
            2 if matches!(self.hour, b'h' | b'K') => return self.hour,
            2 => {
                let japan = self.locale.id.region.is_some_and(|region| region.as_str() == "JP");
                return if japan { b'K' } else { b'h' };
            }
            _ => {}
        }
        let asked = usize::from(options.get(Opt::HourCycle)).checked_sub(1);
        asked.or(self.extension_cycle).map_or(self.hour, |index| HOUR_CYCLES[index].1)
    }

    /// The locale with the extensions that a formatter with `options` uses.
    fn resolved(&self, options: &Options) -> String {
        let mut locale = self.locale.clone();
        let keywords = &mut locale.extensions.unicode.keywords;
        let mut set = |key: Key, value: &str| {
            if let Ok(value) = value.parse() {
                keywords.set(key, value);
            }
        };
        if self.has_calendar {
            set(key!("ca"), self.calendar_name);
        }
        if let Some(index) = self.extension_cycle.filter(|&index| {
            let asked = usize::from(options.get(Opt::HourCycle));
            options.get(Opt::Hour12) == 0 && (asked == 0 || asked == index + 1)
        }) {
            set(key!("hc"), HOUR_CYCLES[index].0);
        }
        if self.has_numbering {
            set(key!("nu"), &self.digits.numbering_system);
        }
        locale.to_string()
    }

    /// The pattern for `kind` and how its numbers count, or `None` when the options ask for
    /// no field that it has.
    fn pattern<'a>(
        &self,
        patterns: &Patterns<'a>,
        options: &Options,
        kind: Kind,
    ) -> Option<(Pattern, &'a str)> {
        let hour = self.hour(options);
        let (date, time) = (options.style(Opt::DateStyle), options.style(Opt::TimeStyle));
        let (mut pattern, mut counting) = if date.is_none() && time.is_none() {
            let components = components(options, kind)?;
            // Like V8, a Temporal value's hour has the width that the locale gives it, "02:30"
            // in Dutch and "2 AM" in English, whichever width the options ask for.
            let temporal = kind != Kind::Number || options.get(Opt::Defaults) == ZONED;
            (patterns.best(&skeleton(&components, hour), !temporal), "")
        } else {
            let (date, time) = match kind {
                Kind::Number | Kind::Instant | Kind::PlainDateTime => (date, time),
                Kind::PlainTime => (None, time),
                _ => (date, None),
            };
            if date.is_none() && time.is_none() {
                return None;
            }
            patterns.styled(date, time)
        };
        let has = |letter: u8| match kind {
            Kind::Number | Kind::Instant => true,
            Kind::PlainYearMonth => b"GyurUML".contains(&letter),
            Kind::PlainMonthDay => b"MLd".contains(&letter),
            _ => !b"zOv".contains(&letter),
        };
        if fields(&pattern).any(|Field { letter, .. }| !has(letter) || (is_hour(letter) && letter != hour))
            && (date.is_some() || time.is_some())
        {
            let skeleton: Vec<_> = fields(&pattern)
                .filter(|field| has(field.letter) && field.letter != b'a')
                .map(|field| if is_hour(field.letter) { Field { letter: hour, ..field } } else { field })
                .collect();
            (pattern, counting) = (patterns.best(&skeleton, true), "");
        }
        set_hour(&mut pattern, hour);
        // CLDR writes a day and an hour next to each other in some patterns.
        let mut index = 1;
        while index < pattern.len() {
            if matches!(pattern[index], Item::Field(Field { letter, .. }) if is_hour(letter))
                && matches!(pattern[index - 1], Item::Field(Field { letter: b'd', .. }))
            {
                pattern.insert(index, Item::Text(" ".into()));
            }
            index += 1;
        }
        Some((pattern, counting))
    }
}

fn set_hour(pattern: &mut [Item], hour: u8) {
    for item in pattern {
        if let Item::Field(field) = item {
            if is_hour(field.letter) {
                field.letter = hour;
            }
        }
    }
}

/// The name of a zone in one of the styles of `timeZoneName`.
struct ZoneNames {
    names: FixedCalendarDateTimeNames<Gregorian, ZoneFieldSet>,
    pattern: DateTimePattern,
}

impl ZoneNames {
    fn load(field: Field, locale: &DateLocale) -> Option<Self> {
        let provider = Provider::new();
        let mut prefs = icu_datetime::DateTimeFormatterPreferences::from(&locale.locale);
        prefs.numbering_system =
            locale.digits.numbering_system.parse::<Keyword>().ok().and_then(|system| (&system).try_into().ok());
        let mut names = FixedCalendarDateTimeNames::try_new_unstable(&provider, prefs).ok()?;
        let long = field.width >= 4;
        match (field.letter, long) {
            (b'z', false) => names.load_time_zone_specific_short_names_with_fallback(&provider),
            (b'z', true) => names.load_time_zone_specific_long_names_with_fallback(&provider),
            (b'v', false) => names.load_time_zone_generic_short_names_with_fallback(&provider),
            (b'v', true) => names.load_time_zone_generic_long_names_with_fallback(&provider),
            _ => names.load_time_zone_localized_offset_names_with_fallback(&provider),
        }
        .ok()?;
        let letters: String =
            core::iter::repeat_n(char::from(field.letter), if long { 4 } else { 1 }).collect();
        let pattern = DateTimePattern::try_from_pattern_str(&letters).ok()?;
        Some(Self { names, pattern })
    }

    fn write(&self, sink: &mut Sink, zone: TimeZone, moment: &Moment) -> fmt::Result {
        let offset = i32::try_from(moment.offset_ms.div_euclid(1000)).ok();
        let zone = zone
            .with_offset(offset.and_then(|offset| UtcOffset::try_from_seconds(offset).ok()))
            .with_zone_name_timestamp(ZoneNameTimestamp::from_epoch_seconds(
                (moment.local_ms - moment.offset_ms).div_euclid(1000),
            ));
        let text = self.names.with_pattern_unchecked(&self.pattern);
        text.format(&zone).try_write_to(sink)?.map_err(|_| fmt::Error)
    }
}

/// The names that a pattern's fields need.
enum Lookup {
    Names(Names),
    Zone(Box<ZoneNames>),
}

struct Lookups(Vec<(Field, Lookup)>);

impl Lookups {
    /// The index of the names of `field`, or none for a number.
    fn index(&mut self, field: Field, locale: &DateLocale) -> Result<Option<usize>, Unavailable> {
        if let Some(index) = self.0.iter().position(|(known, _)| *known == field) {
            return Ok(Some(index));
        }
        let lookup = if matches!(field.letter, b'z' | b'O' | b'v') {
            Lookup::Zone(Box::new(ZoneNames::load(field, locale).ok_or(Unavailable)?))
        } else {
            match Names::load(field, locale.kind, &locale.data_locale, |key| locale.shared_record(key)) {
                Ok(Some(names)) => Lookup::Names(names),
                Ok(None) => return Ok(None),
                Err(_) => return Err(Unavailable),
            }
        };
        self.0.push((field, lookup));
        Ok(Some(self.0.len() - 1))
    }
}

/// The program lacks the data of a formatter, which the driver links with it.
#[derive(Debug)]
struct Unavailable;

/// Which end of a range has a part, as `source` of `formatRangeToParts` tells.
const SHARED: i32 = 0;
const START: i32 = 1;
const END: i32 = 2;
/// The part of a single date.
const SINGLE: i32 = -1;

struct Piece {
    item: Item,
    lookup: Option<usize>,
    counting: Counting,
    /// Whether the pattern shows minutes and seconds, which make 12:01 not noon.
    shows: (bool, bool),
    /// Whether this is about the end of a range.
    is_end: bool,
    source: i32,
}

impl Piece {
    fn day_period<'a>(&self, names: &'a Names, moment: &Moment) -> Option<&'a str> {
        let (minutes, seconds) = self.shows;
        let on_the_hour = !(minutes && moment.minute() != 0 || seconds && moment.second() != 0);
        names.day_period(moment.hour(), on_the_hour)
    }
}

/// Turns patterns into pieces with the names they need.
struct Compiler<'a> {
    locale: &'a DateLocale,
    lookups: Lookups,
}

impl Compiler<'_> {
    fn compile(
        &mut self,
        pieces: &mut Vec<Piece>,
        pattern: &[Item],
        counting: &str,
        is_end: bool,
    ) -> Result<(), Unavailable> {
        let shows = |letter| fields(pattern).any(|field| field.letter == letter);
        let shows = (shows(b'm'), shows(b's'));
        for item in pattern {
            let (lookup, counting) = match item {
                Item::Field(field) => (
                    self.lookups.index(*field, self.locale)?,
                    Counting::of(counting, field.letter),
                ),
                Item::Text(_) => (None, Counting::Digits),
            };
            pieces.push(Piece { item: item.clone(), lookup, counting, shows, is_end, source: SINGLE });
        }
        Ok(())
    }

    /// Both ends in `pattern`, joined by the text of `fallback`.
    fn ends(
        &mut self,
        pieces: &mut Vec<Piece>,
        fallback: &str,
        pattern: &[Item],
    ) -> Result<(), Unavailable> {
        for part in glue_parts(fallback) {
            match part {
                GluePart::Text(text) => {
                    self.compile(pieces, &[Item::Text(text.into())], "", false)?;
                }
                GluePart::Slot(end) => self.compile(pieces, pattern, "", end == 1)?,
            }
        }
        Ok(())
    }
}

/// Says which end each piece belongs to: a field that occurs twice belongs to one of them,
/// with everything between the first and the last field of that end.
fn set_sources(pieces: &mut [Piece]) {
    let letter = |piece: &Piece| match piece.item {
        Item::Field(Field { letter: b'L', .. }) => Some(b'M'),
        Item::Field(Field { letter, .. }) => Some(letter),
        Item::Text(_) => None,
    };
    let (mut start, mut end) = ((usize::MAX, 0), (usize::MAX, 0));
    for first in 0..pieces.len() {
        let Some(wanted) = letter(&pieces[first]) else { continue };
        let again = pieces[first + 1..].iter().position(|piece| letter(piece) == Some(wanted));
        if let Some(again) = again {
            let again = first + 1 + again;
            start = (start.0.min(first), start.1.max(first));
            end = (end.0.min(again), end.1.max(again));
        }
    }
    for (index, piece) in pieces.iter_mut().enumerate() {
        piece.source = if (start.0..=start.1).contains(&index) {
            START
        } else if (end.0..=end.1).contains(&index) {
            END
        } else {
            SHARED
        };
    }
}

/// The pieces of a range by the first field in which its ends differ, and none where both
/// ends read the same.
struct RangePlan {
    by_difference: [Option<Vec<Piece>>; DIFFERENCE_COUNT],
    lookups: Lookups,
}

struct DatePlan {
    locale: Rc<DateLocale>,
    pattern: Pattern,
    hour: u8,
    pieces: Vec<Piece>,
    lookups: Lookups,
    range: OnceCell<Option<RangePlan>>,
}

impl DatePlan {
    fn new(locale: &Rc<DateLocale>, options: &Options, kind: Kind) -> Result<Option<Self>, Unavailable> {
        let Some((pattern, counting)) = locale.pattern(&locale.patterns(), options, kind) else {
            return Ok(None);
        };
        let mut compiler = Compiler { locale, lookups: Lookups(Vec::new()) };
        let mut pieces = Vec::new();
        compiler.compile(&mut pieces, &pattern, counting, false)?;
        Ok(Some(Self {
            hour: locale.hour(options),
            lookups: compiler.lookups,
            locale: locale.clone(),
            pattern,
            pieces,
            range: OnceCell::new(),
        }))
    }

    fn range(&self) -> Option<&RangePlan> {
        self.range.get_or_init(|| self.new_range().ok()).as_ref()
    }

    fn day_period_differs(&self, start: &Moment, end: &Moment) -> bool {
        for piece in &self.pieces {
            if matches!(piece.item, Item::Field(Field { letter: b'B', .. })) {
                if let Some(Lookup::Names(names)) =
                    piece.lookup.map(|index| &self.lookups.0[index].1)
                {
                    return piece.day_period(names, start) != piece.day_period(names, end);
                }
            }
        }
        start.hour() / 12 != end.hour() / 12
    }

    fn new_range(&self) -> Result<RangePlan, Unavailable> {
        const DIFFERENCES: [Difference; DIFFERENCE_COUNT] = [
            Difference::Era,
            Difference::Year,
            Difference::Month,
            Difference::Day,
            Difference::DayPeriod,
            Difference::Hour,
            Difference::Minute,
            Difference::Second,
            Difference::Fraction,
        ];
        let patterns = self.locale.patterns();
        let skeleton: Vec<_> = fields(&self.pattern).collect();
        let mut ranges = patterns.ranges(&skeleton);
        let shown = |difference: Difference| {
            !difference.is_ignored(fields(&ranges.single).map(|field| field.letter))
        };
        let shown = DIFFERENCES.map(shown);
        set_hour(&mut ranges.single, self.hour);
        let mut compiler = Compiler { locale: &self.locale, lookups: Lookups(Vec::new()) };
        let mut by_difference = [const { None }; DIFFERENCE_COUNT];
        for (index, difference) in DIFFERENCES.into_iter().enumerate() {
            let mut pieces = Vec::new();
            match (&mut ranges.by_difference[index], &mut ranges.same_day) {
                (Some(Range::Interval(first, second)), _) => {
                    set_hour(first, self.hour);
                    set_hour(second, self.hour);
                    compiler.compile(&mut pieces, first, "", false)?;
                    compiler.compile(&mut pieces, second, "", true)?;
                }
                (Some(Range::Ends(pattern)), _) => {
                    set_hour(pattern, self.hour);
                    compiler.ends(&mut pieces, patterns.fallback, pattern)?;
                }
                (None, _) if !shown[index] => continue,
                (None, Some((date, time))) if difference as usize >= Difference::DayPeriod as usize => {
                    set_hour(time, self.hour);
                    for part in glue_parts(patterns.range_glue) {
                        match part {
                            GluePart::Text(text) => {
                                compiler.compile(&mut pieces, &parse(text), "", false)?;
                            }
                            GluePart::Slot(0) => {
                                compiler.ends(&mut pieces, patterns.fallback, time)?;
                            }
                            GluePart::Slot(_) => compiler.compile(&mut pieces, date, "", false)?,
                        }
                    }
                }
                (None, _) => compiler.ends(&mut pieces, patterns.fallback, &ranges.single)?,
            }
            set_sources(&mut pieces);
            by_difference[index] = Some(pieces);
        }
        Ok(RangePlan { by_difference, lookups: compiler.lookups })
    }
}

const DAY_MS: i64 = 86_400_000;

/// A point in time as the calendar and the clock of a zone show it.
struct Moment<'a> {
    date: Date<Ref<'a, AnyCalendar>>,
    /// Milliseconds from the start of 1970 on that clock.
    local_ms: i64,
    offset_ms: i64,
    /// Milliseconds from the start of the day.
    time: u32,
}

impl<'a> Moment<'a> {
    fn new(calendar: &'a AnyCalendar, epoch_ms: i64, offset_ms: i64) -> Self {
        /// 1970-01-01.
        const EPOCH_DAY: i64 = 719_163;
        let local_ms = epoch_ms + offset_ms;
        Self {
            date: Date::from_rata_die(
                RataDie::new(local_ms.div_euclid(DAY_MS) + EPOCH_DAY),
                Ref(calendar),
            ),
            local_ms,
            offset_ms,
            time: local_ms.rem_euclid(DAY_MS) as u32,
        }
    }

    fn hour(&self) -> u8 {
        (self.time / 3_600_000) as u8
    }

    fn minute(&self) -> u32 {
        self.time / 60_000 % 60
    }

    fn second(&self) -> u32 {
        self.time / 1000 % 60
    }

    fn difference(&self, other: &Self, plan: &DatePlan) -> Option<Difference> {
        let era = |moment: &Self| moment.date.year().era().map(|year| year.era);
        let year = |moment: &Self| moment.date.year().era_year_or_related_iso();
        [
            (era(self) != era(other), Difference::Era),
            (year(self) != year(other), Difference::Year),
            (self.date.month().ordinal != other.date.month().ordinal, Difference::Month),
            (self.date.day_of_month() != other.date.day_of_month(), Difference::Day),
            (plan.day_period_differs(self, other), Difference::DayPeriod),
            (self.hour() != other.hour(), Difference::Hour),
            (self.minute() != other.minute(), Difference::Minute),
            (self.second() != other.second(), Difference::Second),
            (self.time != other.time, Difference::Fraction),
        ]
        .into_iter()
        .find_map(|(differs, difference)| differs.then_some(difference))
    }
}

/// A date to format, or one end of a range.
pub(super) struct Value<'a> {
    pub kind: Kind,
    /// Milliseconds from the start of 1970, in UTC for a value without a zone.
    pub epoch_ms: f64,
    /// That of a Temporal object, or empty.
    pub calendar: &'a [u8],
}

/// What an `Intl.DateTimeFormat` owns.
pub(super) struct DateFormat {
    locale: Rc<DateLocale>,
    /// The texts and the options that the plans of other kinds are found with.
    request: (Box<[u8]>, Box<[u8]>, Box<[u8]>),
    options: Options,
    zone: Option<Box<DateZone>>,
    /// ICU4X's identifier of the zone, for its name.
    zone_id: OnceCell<TimeZone>,
    plans: [OnceCell<Option<Rc<Option<DatePlan>>>>; KIND_COUNT],
    /// The locale that `resolvedOptions` reports.
    resolved_locale: String,
}

pub(super) enum Failure {
    /// The options ask for no field that the value has.
    NoOverlap,
    /// The value is of another calendar than the formatter.
    OtherCalendar,
    Other,
}

impl From<fmt::Error> for Failure {
    fn from(_: fmt::Error) -> Self {
        Self::Other
    }
}

impl DateFormat {
    pub(super) fn new(
        locale: &[u8],
        calendar: &[u8],
        numbering: &[u8],
        options: Options,
        zone: Option<Box<DateZone>>,
    ) -> Option<Self> {
        let date_locale = DateLocale::shared(locale, calendar, numbering)?;
        Some(Self {
            resolved_locale: date_locale.resolved(&options),
            locale: date_locale,
            request: (locale.into(), calendar.into(), numbering.into()),
            options,
            zone,
            zone_id: OnceCell::new(),
            plans: [const { OnceCell::new() }; KIND_COUNT],
        })
    }

    fn plan(&self, kind: Kind) -> Result<&DatePlan, Failure> {
        crate::thread_local! {
            static PLANS: Recent<Option<DatePlan>> = const { Recent::new() };
        }
        let plan = self.plans[kind as usize].get_or_init(|| {
            let (locale, calendar, numbering) = &self.request;
            PLANS.with(|plans| {
                plans.find_or_build(
                    &[locale, calendar, numbering, &self.options.0, &[kind as u8]],
                    &[],
                    || DatePlan::new(&self.locale, &self.options, kind).ok(),
                )
            })
        });
        plan.as_deref().ok_or(Failure::Other)?.as_ref().ok_or(Failure::NoOverlap)
    }

    fn moment(&self, value: &Value) -> Result<Moment<'_>, Failure> {
        let offset_ms = match value.kind {
            Kind::Number | Kind::Instant => {
                DateZone::offset_ms(self.zone.as_deref(), value.epoch_ms)
            }
            _ => 0,
        };
        let is_partial = matches!(value.kind, Kind::PlainYearMonth | Kind::PlainMonthDay);
        let fits = match value.calendar {
            b"" => true,
            // A whole date can be converted to the formatter's calendar.
            b"iso8601" if !is_partial => true,
            calendar => calendar == self.locale.calendar_name.as_bytes(),
        };
        if !fits {
            return Err(Failure::OtherCalendar);
        }
        Ok(Moment::new(&self.locale.calendar, value.epoch_ms as i64, offset_ms))
    }

    /// Writes a date, or a range when there is an `end` of the same kind.
    pub(super) fn format(
        &self,
        start: &Value,
        end: Option<&Value>,
        sink: &mut Sink,
    ) -> Result<(), Failure> {
        let kind = start.kind;
        let start = self.moment(start)?;
        let end = end.map(|end| self.moment(end)).transpose()?;
        let plan = self.plan(kind)?;
        let Some(end) = end else {
            self.write(&plan.pieces, &plan.lookups, [&start; 2], SINGLE, sink)?;
            return Ok(());
        };
        let range = match start.difference(&end, plan) {
            Some(difference) => {
                let range = plan.range().ok_or(Failure::Other)?;
                range.by_difference[difference as usize].as_ref().map(|pieces| (pieces, range))
            }
            None => None,
        };
        match range {
            Some((pieces, range)) => {
                self.write(pieces, &range.lookups, [&start, &end], SHARED, sink)?;
            }
            None => self.write(&plan.pieces, &plan.lookups, [&start; 2], SHARED, sink)?,
        }
        Ok(())
    }

    /// Writes `pieces`, whose own source counts when they have one.
    fn write(
        &self,
        pieces: &[Piece],
        lookups: &Lookups,
        ends: [&Moment; 2],
        source: i32,
        sink: &mut Sink,
    ) -> fmt::Result {
        for piece in pieces {
            let source = if piece.source == SINGLE { source } else { piece.source };
            match &piece.item {
                Item::Text(text) => {
                    sink.enter(0, source);
                    sink.write_str(text)?;
                }
                Item::Field(field) => {
                    sink.enter(part_kind(field.letter), source);
                    let lookup = piece.lookup.map(|index| &lookups.0[index].1);
                    self.write_field(*field, piece, lookup, ends[usize::from(piece.is_end)], sink)?;
                }
            }
        }
        Ok(())
    }

    fn write_field(
        &self,
        Field { letter, width }: Field,
        piece: &Piece,
        lookup: Option<&Lookup>,
        moment: &Moment,
        sink: &mut Sink,
    ) -> fmt::Result {
        let digits = &self.locale.digits;
        let number = |sink: &mut Sink, value: i32| piece.counting.write(sink, digits, value, width);
        let hour = moment.hour();
        let names = match lookup {
            Some(Lookup::Names(names)) => Some(names),
            Some(Lookup::Zone(names)) => {
                return names.write(sink, self.zone_id(), moment)
            }
            None => None,
        };
        match (letter, names) {
            (b'y', _) => {
                let year = match moment.date.year() {
                    YearInfo::Era(year) => year.year,
                    YearInfo::Cyclic(year) => year.year.into(),
                    _ => return Err(fmt::Error),
                };
                number(sink, if width == 2 { year.rem_euclid(100) } else { year })
            }
            (b'u', _) => number(sink, moment.date.year().extended_year()),
            (b'r', _) => number(sink, moment.date.year().era_year_or_related_iso()),
            (b'G', Some(names)) => match moment.date.year().era() {
                Some(year) => sink.write_str(names.era(&year).unwrap_or(year.era.as_str())),
                None => Ok(()),
            },
            (b'U', Some(names)) => {
                let year = moment.date.year().cyclic().ok_or(fmt::Error)?;
                match names.cyclic(year.year) {
                    Some(name) => sink.write_str(name),
                    None => number(sink, year.year.into()),
                }
            }
            (b'M' | b'L', Some(names)) => names.write_month(sink, moment.date.month(), |sink, month| {
                piece.counting.write(sink, digits, month.into(), if width < 3 { width } else { 1 })
            }),
            // A leap month has the number of its own place in the year.
            (b'M' | b'L', None) => number(sink, moment.date.month().ordinal.into()),
            (b'd', _) => number(sink, moment.date.day_of_month().0.into()),
            (b'E' | b'c' | b'e', Some(names)) => {
                sink.write_str(names.weekday(moment.date.weekday()).ok_or(fmt::Error)?)
            }
            (b'a' | b'B', Some(names)) => {
                sink.write_str(piece.day_period(names, moment).ok_or(fmt::Error)?)
            }
            (b'H', _) => number(sink, hour.into()),
            (b'k', _) => number(sink, if hour == 0 { 24 } else { hour.into() }),
            (b'K', _) => number(sink, (hour % 12).into()),
            (b'h', _) => number(sink, if hour % 12 == 0 { 12 } else { (hour % 12).into() }),
            (b'm', _) => number(sink, moment.minute() as i32),
            (b's', _) => number(sink, moment.second() as i32),
            (b'S', _) => {
                let scale = 10_u32.pow(3 - u32::from(width.min(3)));
                number(sink, (moment.time % 1000 / scale) as i32)
            }
            _ => Err(fmt::Error),
        }
    }

    fn zone_id(&self) -> TimeZone {
        *self.zone_id.get_or_init(|| {
            let parser = IanaParser::try_new_unstable(&Provider::new());
            match (&parser, DateZone::name(self.zone.as_deref())) {
                (Ok(parser), Some(name)) => parser.as_borrowed().parse(name),
                _ => TimeZone::UNKNOWN,
            }
        })
    }

    pub(super) fn resolved(&self) -> Result<MalI18nDateTimeResolved, Failure> {
        let numbering = &self.locale.digits.numbering_system;
        let mut options = self.options;
        resolved_components(&self.plan(Kind::Number)?.pattern, &mut options);
        Ok(MalI18nDateTimeResolved {
            locale: self.resolved_locale.as_ptr(),
            locale_len: self.resolved_locale.len(),
            calendar: self.locale.calendar_name.as_ptr(),
            calendar_len: self.locale.calendar_name.len(),
            numbering: numbering.as_ptr(),
            numbering_len: numbering.len(),
            heap_bytes: self.heap_bytes(),
            options,
        })
    }

    /// The bytes that only this formatter owns. The plans of recent ones are shared.
    pub(super) fn heap_bytes(&self) -> usize {
        core::mem::size_of::<Self>()
            + self.request.0.len()
            + self.request.1.len()
            + self.request.2.len()
            + self.resolved_locale.len()
            + self.zone.as_deref().map_or(0, DateZone::heap_bytes)
    }
}

/// What a formatter resolved. The texts live as long as it does.
#[repr(C)]
pub struct MalI18nDateTimeResolved {
    locale: *const u8,
    locale_len: usize,
    calendar: *const u8,
    calendar_len: usize,
    numbering: *const u8,
    numbering_len: usize,
    heap_bytes: usize,
    options: Options,
}

/// The index of a field's part in `intl_formatted_result`'s types.
fn part_kind(letter: u8) -> i32 {
    match letter {
        b'G' => 11,
        b'y' | b'u' => 12,
        b'r' => 13,
        b'U' => 14,
        b'M' | b'L' => 15,
        b'd' => 16,
        b'E' | b'c' | b'e' => 17,
        b'a' | b'B' => 18,
        b'h' | b'H' | b'k' | b'K' => 19,
        b'm' => 20,
        b's' => 21,
        b'z' | b'O' | b'v' => 22,
        b'S' => 29,
        _ => 23,
    }
}
