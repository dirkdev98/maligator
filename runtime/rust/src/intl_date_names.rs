//! The names in the text of a date: of eras, years in a cycle, months, weekdays and parts of
//! the day.

use crate::intl_data::{service, Linked};
use crate::intl_date_patterns::Field;
use alloc::boxed::Box;
use core::fmt::{self, Write};
use icu_calendar::types::{EraYear, LeapStatus, MonthInfo, Weekday};
use icu_calendar::AnyCalendarKind;
use icu_datetime::provider::names::*;
use icu_datetime::provider::semantic_skeletons::marker_attrs;
use icu_pattern::{PatternItem, SinglePlaceholderPattern};
use icu_provider::prelude::*;

pub(crate) enum Names {
    Year(DataPayload<YearNamesV1>),
    Month(DataPayload<MonthNamesV1>),
    Weekday(DataPayload<WeekdayNamesV1>),
    /// The names of the two halves of a day, and of its other parts for `B`.
    DayPeriod(DataPayload<DayPeriodNamesV1>, Option<DayParts>),
}

/// The parts that a language divides a day into.
pub(crate) struct DayParts {
    /// The index of the part of each hour, and then that of noon where it is a part of its own.
    rules: Box<[u8]>,
    names: Box<[Box<str>]>,
}

impl DayParts {
    /// Reads the date patterns' records of the day's parts, which a language may lack.
    fn new<'a>(width: u8, record: impl Fn(&str) -> Option<&'a str>) -> Option<Self> {
        let names = record(match width {
            4 => "64",
            5 => "65",
            _ => "63",
        })?;
        Some(Self {
            rules: record("60")?.bytes().map(|digit| digit - b'0').collect(),
            names: names.split('|').map(Box::from).collect(),
        })
    }

    /// The name of an hour, or of noon, which ICU writes only when it has a name.
    fn name(&self, hour: u8, on_the_hour: bool) -> Option<&str> {
        let name = |index: usize| {
            let part = usize::from(*self.rules.get(index)?);
            self.names.get(part).map(|name| &**name).filter(|name| !name.is_empty())
        };
        let noon = if hour == 12 && on_the_hour { name(24) } else { None };
        noon.or_else(|| name(hour.into()))
    }
}

type Provider = Linked<service::DateTimeFormat>;

macro_rules! names_by_calendar {
    ($($($calendar:ident)|+ => $month:ident, $year:ident;)* _ => $other_month:ident, $other_year:ident;) => {
        fn load_months(
            kind: AnyCalendarKind,
            request: DataRequest,
        ) -> Result<DataPayload<MonthNamesV1>, DataError> {
            match kind {
                $($(AnyCalendarKind::$calendar)|+ => Provider::new().load_as::<$month, _>(request),)*
                _ => Provider::new().load_as::<$other_month, _>(request),
            }
        }

        fn load_years(
            kind: AnyCalendarKind,
            request: DataRequest,
        ) -> Result<DataPayload<YearNamesV1>, DataError> {
            match kind {
                $($(AnyCalendarKind::$calendar)|+ => Provider::new().load_as::<$year, _>(request),)*
                _ => Provider::new().load_as::<$other_year, _>(request),
            }
        }
    };
}
names_by_calendar! {
    Buddhist => DatetimeNamesMonthBuddhistV1, DatetimeNamesYearBuddhistV1;
    Chinese => DatetimeNamesMonthChineseV1, DatetimeNamesYearChineseV1;
    Coptic => DatetimeNamesMonthCopticV1, DatetimeNamesYearCopticV1;
    Dangi => DatetimeNamesMonthDangiV1, DatetimeNamesYearDangiV1;
    Ethiopian | EthiopianAmeteAlem => DatetimeNamesMonthEthiopianV1, DatetimeNamesYearEthiopianV1;
    Hebrew => DatetimeNamesMonthHebrewV1, DatetimeNamesYearHebrewV1;
    HijriTabularTypeIIFriday | HijriTabularTypeIIThursday | HijriSimulatedMecca | HijriUmmAlQura
        => DatetimeNamesMonthHijriV1, DatetimeNamesYearHijriV1;
    Indian => DatetimeNamesMonthIndianV1, DatetimeNamesYearIndianV1;
    Japanese => DatetimeNamesMonthJapaneseV1, DatetimeNamesYearJapaneseV1;
    Persian => DatetimeNamesMonthPersianV1, DatetimeNamesYearPersianV1;
    Roc => DatetimeNamesMonthRocV1, DatetimeNamesYearRocV1;
    _ => DatetimeNamesMonthGregorianV1, DatetimeNamesYearGregorianV1;
}

/// Whether months are counted from a leap month, which even a number then has to show.
fn has_repeated_months(kind: AnyCalendarKind) -> bool {
    matches!(kind, AnyCalendarKind::Chinese | AnyCalendarKind::Dangi)
}

/// Writes a pattern such as `閏{0}` with what `write` writes in its place.
fn write_around<W: Write>(
    sink: &mut W,
    pattern: &SinglePlaceholderPattern,
    write: impl Fn(&mut W) -> fmt::Result,
) -> fmt::Result {
    for item in pattern.iter() {
        match item {
            PatternItem::Literal(text) => sink.write_str(text)?,
            PatternItem::Placeholder(_) => write(sink)?,
        }
    }
    Ok(())
}

impl Names {
    /// The names that `field` asks for, or none for a number.
    pub(crate) fn load<'a>(
        field: Field,
        kind: AnyCalendarKind,
        locale: &DataLocale,
        record: impl Fn(&str) -> Option<&'a str>,
    ) -> Result<Option<Self>, DataError> {
        let Field { letter, width } = field;
        let width = match letter {
            b'M' | b'L' if width < 3 => {
                if !has_repeated_months(kind) {
                    return Ok(None);
                }
                1
            }
            b'G' | b'U' | b'M' | b'L' | b'E' | b'c' | b'e' | b'a' | b'B' => width.clamp(3, 6),
            _ => return Ok(None),
        };
        let attributes = match (width, matches!(letter, b'L' | b'c')) {
            (1, _) => marker_attrs::NUMERIC,
            (4, false) => marker_attrs::WIDE,
            (4, true) => marker_attrs::WIDE_STANDALONE,
            (5, false) => marker_attrs::NARROW,
            (5, true) => marker_attrs::NARROW_STANDALONE,
            (6, false) => marker_attrs::SHORT,
            (6, true) => marker_attrs::SHORT_STANDALONE,
            (_, false) => marker_attrs::ABBR,
            (_, true) => marker_attrs::ABBR_STANDALONE,
        };
        let mut request = DataRequest::default();
        request.id = DataIdentifierBorrowed::for_marker_attributes_and_locale(attributes, locale);
        let provider = Provider::new();
        Ok(Some(match letter {
            b'G' | b'U' => Self::Year(load_years(kind, request)?),
            b'M' | b'L' => Self::Month(load_months(kind, request)?),
            b'E' | b'c' | b'e' => {
                Self::Weekday(provider.load_as::<DatetimeNamesWeekdayV1, _>(request)?)
            }
            _ => Self::DayPeriod(
                provider.load_as::<DatetimeNamesDayperiodV1, _>(request)?,
                if letter == b'B' { DayParts::new(width, record) } else { None },
            ),
        }))
    }

    pub(crate) fn era(&self, year: &EraYear) -> Option<&str> {
        let Self::Year(names) = self else { return None };
        match names.get() {
            YearNames::FixedEras(names) => names.get(usize::from(year.era_index?)),
            YearNames::VariableEras(names) => {
                let code = year.era.as_str().as_bytes();
                let index = names.a().binary_search_by(|known| (**known).cmp(code)).ok()?;
                names.b().get(index)
            }
            YearNames::Cyclic(_) => None,
        }
    }

    /// The name of a year that counts from 1 in a cycle.
    pub(crate) fn cyclic(&self, year: u8) -> Option<&str> {
        match self {
            Self::Year(names) => match names.get() {
                YearNames::Cyclic(names) => names.get(usize::from(year).checked_sub(1)?),
                _ => None,
            },
            _ => None,
        }
    }

    pub(crate) fn weekday(&self, day: Weekday) -> Option<&str> {
        match self {
            Self::Weekday(names) => names.get().get(day),
            _ => None,
        }
    }

    /// The part of the day of a time, which is `on_the_hour` as far as its pattern shows.
    pub(crate) fn day_period(&self, hour: u8, on_the_hour: bool) -> Option<&str> {
        let Self::DayPeriod(halves, parts) = self else { return None };
        let part = parts.as_ref().and_then(|parts| parts.name(hour, on_the_hour));
        part.or_else(|| halves.get().names.get(usize::from(hour >= 12)))
    }

    /// Writes the name of a month, whose number `number` writes.
    pub(crate) fn write_month<W: Write>(
        &self,
        sink: &mut W,
        month: MonthInfo,
        number: impl Fn(&mut W, u8) -> fmt::Result,
    ) -> fmt::Result {
        let Self::Month(names) = self else { return Err(fmt::Error) };
        let index = usize::from(month.number() - 1);
        let status = month.leap_status();
        match names.get() {
            MonthNames::Linear(names) => sink.write_str(names.get(index).ok_or(fmt::Error)?),
            MonthNames::LeapLinear(names) => {
                // A Hebrew month after the leap month has a leap name too, a Chinese one
                // before it does not.
                let leap = status == LeapStatus::Leap
                    || (status == LeapStatus::Base && month.number() < month.ordinal);
                let index = if leap { index + names.len() / 2 } else { index };
                sink.write_str(names.get(index).ok_or(fmt::Error)?)
            }
            MonthNames::LeapNumeric(pattern) if status == LeapStatus::Leap => {
                write_around(sink, pattern, |sink| number(sink, month.number()))
            }
            MonthNames::LeapNumericWithBase(patterns) => {
                let pattern = match status {
                    LeapStatus::Leap => patterns.get(0),
                    LeapStatus::Base => patterns.get(1),
                    _ => None,
                };
                match pattern {
                    Some(pattern) => write_around(sink, &pattern.variable, |sink| {
                        number(sink, month.number().saturating_add_signed(pattern.sized))
                    }),
                    None => number(sink, month.number()),
                }
            }
            MonthNames::LeapPattern(names) => {
                let count = names.len().checked_sub(2).ok_or(fmt::Error)?;
                let name = names.get(index).filter(|_| index < count).ok_or(fmt::Error)?;
                let pattern = match status {
                    LeapStatus::Leap => names.get(count),
                    LeapStatus::Base => names.get(count + 1),
                    _ => None,
                };
                match pattern {
                    Some(pattern) => write_around(
                        sink,
                        SinglePlaceholderPattern::from_ref_store(pattern).map_err(|_| fmt::Error)?,
                        |sink| sink.write_str(name),
                    ),
                    None => sink.write_str(name),
                }
            }
            _ => number(sink, month.number()),
        }
    }
}
