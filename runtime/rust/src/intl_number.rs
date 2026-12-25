#[path = "intl_currency.rs"]
mod currency;
#[path = "intl_number_patterns.rs"]
mod patterns;

use crate::intl::parse_locale;
use crate::intl_data::{service, Linked};
use crate::intl_data_markers::NumberPatternsV1;
use crate::intl_parts::{
    MalI18nFormattedPart, Sink, COMPACT, CURRENCY, DECIMAL, EXPONENT_INTEGER, EXPONENT_MINUS_SIGN,
    EXPONENT_SEPARATOR, FRACTION, GROUP, INFINITY, INTEGER, LITERAL, NAN, PERCENT_SIGN, UNIT,
};
use crate::intl_notation::{self as notations, plural_operands, Notation, ENGINEERING, SCIENTIFIC};
use crate::intl_plural::{ranges, NumericOperand};
use crate::intl_recent::Recent;
use crate::intl_rounding::NumberRounding;
use crate::intl_unit::{UnitFormat, UnitSpec};
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use alloc::{boxed::Box, format, rc::Rc};
use core::cell::{OnceCell, RefCell};
use core::fmt::{self, Write};
use currency::CurrencyNames;
use fixed_decimal::{
    Decimal, RoundingIncrement, Sign, SignedRoundingMode, UnsignedDecimal,
    UnsignedRoundingMode,
};
use icu_locale::extensions::unicode::key;
use icu_plurals::{PluralCategory, PluralRules};
use icu_provider::prelude::*;
use patterns::{Modifier, NumberData, Pattern, ShownSign, Symbols};

const NUMBERS: Linked<service::NumberFormat> = Linked::new();

const PERCENT_STYLE: i32 = 1;
const CURRENCY_STYLE: i32 = 2;

struct Currency {
    code: [u8; 3],
    display: i32,
    accounting: bool,
    /// The text around the number for each plural category, when it has the name.
    names: Option<Box<[String; 6]>>,
}

struct Unit {
    identifier: String,
    width: i32,
}

struct Compact {
    /// What its records start with.
    style: &'static str,
    modifiers: RefCell<Vec<(CompactKey, Rc<Modifier>)>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct CompactKey {
    magnitude: usize,
    category: &'static str,
    sign: ShownSign,
    approximately: bool,
}

/// What is written around a number and its sign, per plural category.
enum Outer {
    None,
    Unit(UnitFormat),
    CurrencyName,
}

struct NumberPlan {
    data: NumberData,
    symbols: Symbols,
    pattern: Pattern,
    /// The decimal separator and that of groups.
    separators: [String; 2],
    /// The digits in the first group, in the others, and the least before the first.
    groups: Option<(i16, i16, i16)>,
    /// Without and with an approximately sign, by `ShownSign`.
    modifiers: [OnceCell<Rc<Modifier>>; 6],
    /// Only for the notations and styles that depend on it.
    plurals: Option<PluralRules>,
    ranges: &'static [u8; 36],
    outer: Outer,
    locale: String,
    style: i32,
    notation: i32,
    exponents: Notation,
    compact_display: i32,
    compact: Option<Box<Compact>>,
    unit: Option<Box<Unit>>,
    currency: Option<Box<Currency>>,
    grouping: i32,
    sign_display: i32,
    rounding: NumberRounding,
}

/// A number that is rounded and has the text around it.
struct Number {
    /// Without a value it is infinite or not a number.
    value: Option<UnsignedDecimal>,
    nan: bool,
    exponent: i16,
    modifier: Rc<Modifier>,
    category: PluralCategory,
}

/// The categories in the order of the plural ranges and the units.
const CATEGORIES: [PluralCategory; 6] = [
    PluralCategory::Zero,
    PluralCategory::One,
    PluralCategory::Two,
    PluralCategory::Few,
    PluralCategory::Many,
    PluralCategory::Other,
];

fn category_name(category: PluralCategory) -> &'static str {
    match category {
        PluralCategory::Zero => "zero",
        PluralCategory::One => "one",
        PluralCategory::Two => "two",
        PluralCategory::Few => "few",
        PluralCategory::Many => "many",
        PluralCategory::Other => "other",
    }
}

/// The source of a part in a range.
const SHARED: i32 = 0;

impl NumberPlan {
    fn resolved(&self) -> MalI18nNumberResolved {
        MalI18nNumberResolved {
            locale: self.locale.as_ptr(),
            locale_len: self.locale.len(),
            numbering: self.data.system.as_ptr(),
            numbering_len: self.data.system.len(),
            heap_bytes: self.heap_bytes(),
            style: self.style,
            notation: self.notation,
            compact_display: self.compact_display,
            currency: self.currency.as_ref().map_or([0; 3], |c| c.code),
            currency_display: self.currency.as_ref().map_or(0, |c| c.display),
            currency_sign: i32::from(self.currency.as_ref().is_some_and(|c| c.accounting)),
            unit: self
                .unit
                .as_ref()
                .map_or(core::ptr::null(), |unit| unit.identifier.as_ptr()),
            unit_len: self.unit.as_ref().map_or(0, |unit| unit.identifier.len()),
            unit_display: self.unit.as_ref().map_or(1, |unit| unit.width),
            min_integer: self.rounding.min_integer,
            min_fraction: self.rounding.min_fraction,
            max_fraction: self.rounding.max_fraction,
            min_significant: self.rounding.min_significant,
            max_significant: self.rounding.max_significant,
            grouping: self.grouping,
            sign_display: self.sign_display,
            rounding_mode: match self.rounding.rounding_mode {
                SignedRoundingMode::Ceil => 1,
                SignedRoundingMode::Floor => 2,
                SignedRoundingMode::Unsigned(UnsignedRoundingMode::Expand) => 3,
                SignedRoundingMode::Unsigned(UnsignedRoundingMode::Trunc) => 4,
                SignedRoundingMode::HalfCeil => 5,
                SignedRoundingMode::HalfFloor => 6,
                SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfTrunc) => 7,
                SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfEven) => 8,
                _ => 0,
            },
            increment: match self.rounding.rounding_increment {
                RoundingIncrement::MultiplesOf1 => 1,
                RoundingIncrement::MultiplesOf2 => 2,
                RoundingIncrement::MultiplesOf5 => 5,
                RoundingIncrement::MultiplesOf25 => 25,
                _ => unreachable!(),
            } * 10i32.pow(self.rounding.increment_shift as u32),
            priority: self.rounding.priority,
            strip_zero: i32::from(self.rounding.strip_zero),
        }
    }

    fn heap_bytes(&self) -> usize {
        // The modifiers appear as numbers ask for them, so these count as their share.
        core::mem::size_of::<Self>()
            + self.compact.as_ref().map_or(0, |_| core::mem::size_of::<Compact>())
            + self.locale.capacity()
            + self.data.system.capacity()
            + self.unit.as_ref().map_or(0, |unit| {
                core::mem::size_of::<Unit>() + unit.identifier.capacity()
            })
            + match &self.outer {
                Outer::Unit(unit) => unit.heap_bytes(),
                _ => 0,
            }
            + self.currency.as_ref().map_or(0, |currency| {
                core::mem::size_of::<Currency>()
                    + currency.names.as_ref().map_or(0, |names| {
                        core::mem::size_of_val(&**names)
                            + names.iter().map(String::capacity).sum::<usize>()
                    })
            })
    }

    fn shown_sign(&self, negative: bool, zero: bool) -> ShownSign {
        match self.sign_display {
            1 => ShownSign::None,
            2 if !negative => ShownSign::Plus,
            3 if zero => ShownSign::None,
            3 if !negative => ShownSign::Plus,
            4 if zero => ShownSign::None,
            _ if negative => ShownSign::Minus,
            _ => ShownSign::None,
        }
    }

    /// The affixes of a number: those of the compact pattern of its magnitude, or the
    /// style's own.
    fn modifier(
        &self,
        value: Option<(&UnsignedDecimal, i16)>,
        sign: ShownSign,
        approximately: bool,
    ) -> Rc<Modifier> {
        if let (Some(compact), Some((value, magnitude))) = (&self.compact, value) {
            if let Some(modifier) =
                self.compact_modifier(compact, value, magnitude, sign, approximately)
            {
                return modifier;
            }
        }
        self.modifiers[sign as usize + if approximately { 3 } else { 0 }]
            .get_or_init(|| {
                Rc::new(self.pattern.modifier(sign, approximately, LITERAL, &self.symbols))
            })
            .clone()
    }

    fn compact_modifier(
        &self,
        compact: &Compact,
        value: &UnsignedDecimal,
        magnitude: i16,
        sign: ShownSign,
        approximately: bool,
    ) -> Option<Rc<Modifier>> {
        let magnitude = self.exponents.compact(magnitude).filter(|_| !value.is_zero())?;
        // CLDR's pattern for the number itself goes before that of its plural category.
        let one = value.nonzero_magnitude_start() == 0
            && value.nonzero_magnitude_end() == 0
            && value.digit_at(0) == 1;
        let plurals = self.plurals.as_ref()?;
        let category = category_name(plurals.category_for(value));
        let categories = [if one { "1" } else { category }, category, "other"];
        let mut modifiers = compact.modifiers.borrow_mut();
        for category in categories {
            let key = CompactKey { magnitude, category, sign, approximately };
            if let Some((_, modifier)) = modifiers.iter().find(|(known, _)| *known == key) {
                return Some(modifier.clone());
            }
            let name = format!("{}/{magnitude}/{category}", compact.style);
            if let Some(pattern) = self.data.get(&name) {
                let pattern = Pattern::new(pattern);
                let modifier =
                    Rc::new(pattern.modifier(sign, approximately, COMPACT, &self.symbols));
                modifiers.push((key, modifier.clone()));
                return Some(modifier);
            }
        }
        None
    }

    /// Rounds an operand, whose number is not finite when the result is an error.
    fn number(&self, operand: &NumericOperand, approximately: bool) -> Result<Number, i32> {
        let exponent_for = |magnitude| self.exponents.exponent(magnitude);
        let token = unsafe { operand.token() };
        let percent = self.style == PERCENT_STYLE;
        match self.rounding.operand(token, operand.kind, operand.radix, percent, exponent_for) {
            Ok((value, magnitude, exponent)) => {
                let mut number = self.finite(value, magnitude, exponent, approximately);
                if exponent != 0 && self.notation == notations::COMPACT {
                    // ICU picks the form of a unit before it leaves out the exponent.
                    let whole =
                        self.rounding.operand(token, operand.kind, operand.radix, percent, |_| 0);
                    number.category = self.category(&whole?.0, 0);
                }
                Ok(number)
            }
            Err(special @ 3..=5) => Ok(Number {
                value: None,
                nan: special == 3,
                exponent: 0,
                modifier: self.modifier(
                    None,
                    self.shown_sign(special == 5, special == 3),
                    approximately,
                ),
                category: PluralCategory::Other,
            }),
            Err(error) => Err(error),
        }
    }

    fn finite(&self, value: Decimal, magnitude: i16, exponent: i16, approximately: bool) -> Number {
        let sign = self.shown_sign(value.sign == Sign::Negative, value.absolute.is_zero());
        let modifier = self.modifier(Some((&value.absolute, magnitude)), sign, approximately);
        let category = self.category(&value, exponent);
        Number { value: Some(value.absolute), nan: false, exponent, modifier, category }
    }

    /// The form of a unit or a currency's name.
    fn category(&self, value: &Decimal, exponent: i16) -> PluralCategory {
        match (&self.outer, &self.plurals) {
            (Outer::None, _) | (_, None) => PluralCategory::Other,
            (_, Some(plurals)) => plurals.category_for(plural_operands(value, exponent)),
        }
    }

    fn write_digits(&self, sink: &mut Sink<'_>, value: &UnsignedDecimal) -> fmt::Result {
        let range = value.magnitude_range();
        let (last, first) = (*range.start(), *range.end());
        let digit = |magnitude| self.data.digits[usize::from(value.digit_at(magnitude))];
        let groups = self.groups.filter(|(primary, _, least)| first + 1 >= primary + least);
        let interrupted = sink.enter(INTEGER, sink.unit());
        for magnitude in (0..=first).rev() {
            sink.write_char(digit(magnitude))?;
            if let Some((primary, secondary, _)) = groups {
                if magnitude >= primary && (magnitude - primary) % secondary == 0 {
                    sink.tagged(GROUP, |sink| sink.write_str(&self.separators[1]))?;
                }
            }
        }
        if last < 0 {
            sink.tagged(DECIMAL, |sink| sink.write_str(&self.separators[0]))?;
            sink.tagged(FRACTION, |sink| {
                (last..0).rev().try_for_each(|magnitude| sink.write_char(digit(magnitude)))
            })?;
        }
        sink.leave(interrupted);
        Ok(())
    }

    /// Writes a number without what surrounds it.
    fn write_number(&self, sink: &mut Sink<'_>, number: &Number) -> fmt::Result {
        let Some(value) = &number.value else {
            let (part, key) = if number.nan { (NAN, "nan") } else { (INFINITY, "infinity") };
            return sink.tagged(part, |sink| sink.write_str(self.data.text(key)));
        };
        self.write_digits(sink, value)?;
        if !matches!(self.notation, SCIENTIFIC | ENGINEERING) {
            return Ok(());
        }
        sink.tagged(EXPONENT_SEPARATOR, |sink| sink.write_str(self.data.text("exponent")))?;
        if number.exponent < 0 {
            sink.tagged(EXPONENT_MINUS_SIGN, |sink| sink.write_str(&self.symbols.minus))?;
        }
        sink.tagged(EXPONENT_INTEGER, |sink| {
            let digits = number.exponent.unsigned_abs().to_string();
            digits
                .bytes()
                .try_for_each(|digit| sink.write_char(self.data.digits[usize::from(digit - b'0')]))
        })
    }

    fn write_modified(
        &self,
        sink: &mut Sink<'_>,
        modifier: &Modifier,
        finite: bool,
        write: impl FnOnce(&mut Sink<'_>) -> fmt::Result,
    ) -> fmt::Result {
        // CLDR puts a space between a currency and a digit, which Unicode doesn't
        // count the Chinese numerals as.
        modifier.write(sink, finite && self.data.system != "hanidec", write)
    }

    /// Writes the unit or the name of a currency around what `write` writes.
    fn write_outer(
        &self,
        sink: &mut Sink<'_>,
        category: PluralCategory,
        mut write: impl FnMut(&mut Sink<'_>) -> fmt::Result,
    ) -> fmt::Result {
        let names = self.currency.as_ref().and_then(|currency| currency.names.as_ref());
        match (&self.outer, names) {
            (Outer::Unit(unit), _) => {
                let parts = sink.track;
                sink.label = if self.style == PERCENT_STYLE { PERCENT_SIGN } else { UNIT };
                unit.write(category, sink, parts, write)
            }
            (Outer::CurrencyName, Some(names)) => {
                let index = CATEGORIES.iter().position(|known| *known == category).unwrap_or(5);
                let (before, after) = names[index].split_once("{0}").unwrap_or_default();
                sink.tagged(CURRENCY, |sink| sink.write_str(before))?;
                write(sink)?;
                sink.tagged(CURRENCY, |sink| sink.write_str(after))
            }
            _ => write(sink),
        }
    }

    fn write(&self, sink: &mut Sink<'_>, number: &Number) -> fmt::Result {
        self.write_outer(sink, number.category, |sink| {
            self.write_modified(sink, &number.modifier, number.value.is_some(), |sink| {
                self.write_number(sink, number)
            })
        })
    }

    /// Writes a range as ICU's `NumberRangeFormatter` does: what surrounds both ends is
    /// written once, except a sign, percent sign or currency symbol of one character.
    fn write_range(&self, sink: &mut Sink<'_>, start: &Number, end: &Number) -> fmt::Result {
        let collapsed = start.modifier == end.modifier && start.modifier.length() > 1;
        let repeated = matches!(self.notation, SCIENTIFIC | ENGINEERING)
            || (!collapsed && start.modifier.length() > 0);
        let pattern = self.data.text("range");
        let (before, rest) = pattern.split_once("{0}").unwrap_or_default();
        let (between, after) = rest.split_once("{1}").unwrap_or_default();
        // Pattern_White_Space, which leaves out the no-break spaces.
        let space = |character: Option<char>| {
            matches!(character, Some('\t'..='\r' | ' ' | '\u{85}' | '\u{200e}' | '\u{200f}'))
        };
        let index = |category| CATEGORIES.iter().position(|known| *known == category).unwrap_or(5);
        let category = self.ranges[index(start.category) * 6 + index(end.category)];
        let category = CATEGORIES[usize::from(category)];
        let one = |sink: &mut Sink<'_>, source, number: &Number| {
            sink.within(source, |sink| {
                if collapsed {
                    return self.write_number(sink, number);
                }
                self.write_modified(sink, &number.modifier, number.value.is_some(), |sink| {
                    self.write_number(sink, number)
                })
            })
        };
        let both = |sink: &mut Sink<'_>| {
            one(sink, 1, start)?;
            if repeated && !space(between.chars().next()) {
                sink.write_char(' ')?;
            }
            sink.write_str(between)?;
            if repeated && !space(between.chars().next_back()) {
                sink.write_char(' ')?;
            }
            one(sink, 2, end)
        };
        sink.joined = Some(SHARED);
        sink.within(SHARED, |sink| {
            sink.write_str(before)?;
            self.write_outer(sink, category, |sink| {
                if !collapsed {
                    return both(sink);
                }
                let finite = start.value.is_some() && end.value.is_some();
                self.write_modified(sink, &start.modifier, finite, both)
            })?;
            sink.write_str(after)
        })
    }
}

#[repr(C)]
pub struct MalI18nNumberResolved {
    locale: *const u8,
    locale_len: usize,
    numbering: *const u8,
    numbering_len: usize,
    heap_bytes: usize,
    style: i32,
    notation: i32,
    compact_display: i32,
    currency: [u8; 3],
    currency_display: i32,
    currency_sign: i32,
    unit: *const u8,
    unit_len: usize,
    unit_display: i32,
    min_integer: i32,
    min_fraction: i32,
    max_fraction: i32,
    min_significant: i32,
    max_significant: i32,
    grouping: i32,
    sign_display: i32,
    rounding_mode: i32,
    increment: i32,
    priority: i32,
    strip_zero: i32,
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_number_formatter_resolved(
    handle: *mut core::ffi::c_void,
    resolved: *mut MalI18nNumberResolved,
) {
    if let (Some(plan), Some(resolved)) =
        (unsafe { handle.cast::<NumberPlan>().as_ref() }, unsafe {
            resolved.as_mut()
        })
    {
        *resolved = plan.resolved();
    }
}

crate::thread_local! {
    static PLANS: Recent<NumberPlan> = const { Recent::new() };
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_number_formatter_new(
    locale_ptr: *const u8,
    locale_len: usize,
    numbering_ptr: *const u8,
    numbering_len: usize,
    style: i32,
    notation: i32,
    compact_display: i32,
    currency_ptr: *const u8,
    currency_display: i32,
    currency_sign: i32,
    unit_ptr: *const u8,
    unit_len: usize,
    unit_display: i32,
    min_integer: i32,
    min_fraction: i32,
    max_fraction: i32,
    min_significant: i32,
    max_significant: i32,
    grouping: i32,
    sign_display: i32,
    rounding_mode: i32,
    increment: i32,
    priority: i32,
    strip_zero: i32,
    resolved: *mut MalI18nNumberResolved,
) -> *mut core::ffi::c_void {
    let text = |start, length| unsafe { crate::ffi::nullable_slice(start, length) };
    let texts = [
        text(locale_ptr, locale_len),
        text(numbering_ptr, numbering_len),
        text(currency_ptr, if style == 2 { 3 } else { 0 }),
        text(unit_ptr, unit_len),
    ];
    let codes = [
        style, notation, compact_display, currency_display, currency_sign, unit_display,
        min_integer, min_fraction, max_fraction, min_significant, max_significant, grouping,
        sign_display, rounding_mode, increment, priority, strip_zero,
    ];
    let build = || {
        let locale = parse_locale(locale_ptr, locale_len)?;
        let currency_code = (style == CURRENCY_STYLE).then(|| texts[2].try_into().ok()).flatten();
        let requested = core::str::from_utf8(texts[1]).ok()?.to_ascii_lowercase();
        let keyword = locale.extensions.unicode.keywords.get(&key!("nu"));
        let keyword = keyword.map(ToString::to_string).unwrap_or_default();
        let data_locale = NumberPatternsV1::make_locale((&locale).into());
        let data = NumberData::new(data_locale, [&*requested, &*keyword])?;
        let mut resolved_locale = icu_locale::Locale::from(locale.id.clone());
        if keyword == data.system {
            let system = keyword.parse().ok()?;
            resolved_locale.extensions.unicode.keywords.set(key!("nu"), system);
        }
        let rounding = NumberRounding::new(min_integer, min_fraction, max_fraction,
            min_significant, max_significant, rounding_mode, increment, priority, strip_zero != 0)?;
        let mut symbols = Symbols::new(&data);
        let mut outer = Outer::None;
        let mut pattern = "decimalPattern";
        let compact_notation = notation == notations::COMPACT;
        // ICU has the percent sign for this unit, unless it is written out.
        let unit = match (style, core::str::from_utf8(texts[3]).ok()?) {
            (PERCENT_STYLE, _) => Some(("percent", 1)),
            (3, identifier) => Some((identifier, unit_display)),
            _ => None,
        };
        match unit {
            Some(("percent", width)) if width != 0 && !compact_notation => {
                pattern = "percentPattern";
                if style != PERCENT_STYLE {
                    symbols.percent_part = UNIT;
                }
            }
            Some((identifier, width)) => {
                let spec = UnitSpec::parse(identifier)?;
                let width = usize::try_from(width).ok().filter(|width| *width < 3)?;
                let preferences = (&locale).into();
                outer = Outer::Unit(UnitFormat::new(&NUMBERS, preferences, spec, width).ok()?);
            }
            None => {}
        }
        let mut separators = ["decimal", "group"].map(|key| data.text(key).to_string());
        let mut own_pattern = None;
        let currency = match currency_code {
            Some(code) => {
                let code: [u8; 3] = code;
                let currency = CurrencyNames::new(data_locale, &code)?;
                symbols.currency = currency.symbol(currency_display).to_string();
                if let Some(decimal) = currency.get("/decimal") {
                    // A currency with its own separators has its pattern next to a name too.
                    let pattern = currency.get("/pattern").or_else(|| data.get("currencyPattern"));
                    own_pattern = pattern.map(ToString::to_string);
                    separators = [decimal, currency.get("/group").unwrap_or_default()]
                        .map(ToString::to_string);
                } else {
                    for (separator, key) in
                        separators.iter_mut().zip(["currencyDecimal", "currencyGroup"])
                    {
                        if let Some(text) = data.get(key) {
                            *separator = text.to_string();
                        }
                    }
                }
                let accounting = currency_sign == 1;
                let names = (currency_display == currency::NAME).then(|| {
                    outer = Outer::CurrencyName;
                    Box::new(CATEGORIES.map(|category| {
                        let category = category_name(category);
                        data.get(&format!("name/{category}"))
                            .unwrap_or_else(|| data.text("name/other"))
                            .replacen("{1}", currency.name(&format!("/{category}")), 1)
                    }))
                });
                if names.is_none() {
                    pattern = if accounting { "accountingPattern" } else { "currencyPattern" };
                }
                Some(Box::new(Currency { code, display: currency_display, accounting, names }))
            }
            None => None,
        };
        let compact = compact_notation.then(|| {
            let style = match &currency {
                Some(currency) if currency.names.is_none() => "currency",
                _ if compact_display == 1 => "long",
                _ => "short",
            };
            Box::new(Compact { style, modifiers: RefCell::new(Vec::new()) })
        });
        let exponents = Notation::new(notation, |magnitude| {
            data.get(&format!("{}/{magnitude}/other", compact.as_ref()?.style))
        });
        let plurals = (compact_notation || !matches!(outer, Outer::None))
            .then(|| PluralRules::try_new_cardinal_unstable(&NUMBERS, (&locale).into()));
        let pattern = Pattern::new(own_pattern.as_deref().unwrap_or_else(|| data.text(pattern)));
        let least = data.text("minimumGrouping").parse::<i16>().unwrap_or(1);
        let groups = match grouping {
            0 => None,
            2 => pattern.groups.or(Some((3, 3))).map(|(first, others)| (first, others, 1)),
            // ICU has no other default for a compact number.
            1 | 3 if grouping == 3 || compact_notation => {
                pattern.groups.map(|(first, others)| (first, others, least.max(2)))
            }
            _ => pattern.groups.map(|(first, others)| (first, others, least)),
        };
        Some(NumberPlan {
            symbols,
            pattern,
            separators,
            groups,
            modifiers: Default::default(),
            plurals: plurals.transpose().ok()?,
            ranges: ranges::for_language(locale.id.language.as_str()),
            outer,
            locale: resolved_locale.to_string(),
            style,
            notation,
            exponents,
            compact_display,
            compact,
            unit: (style == 3).then(|| {
                let identifier = core::str::from_utf8(texts[3]).unwrap_or_default().to_string();
                Box::new(Unit { identifier, width: unit_display })
            }),
            currency,
            grouping,
            sign_display,
            rounding,
            data,
        })
    };
    let Some(plan) = PLANS.with(|plans| plans.find_or_build(&texts, &codes, build)) else {
        return core::ptr::null_mut();
    };
    if !resolved.is_null() {
        unsafe {
            *resolved = plan.resolved();
        }
    }
    Rc::into_raw(plan).cast_mut().cast()
}

/// Rounds at `position` as ECMA-402 does unless a program asks for something else: to the
/// nearest, and away from zero in the middle.
fn round_half_expand(decimal: &mut Decimal, position: i16) {
    if decimal.digit_at(position - 1) >= 5 {
        decimal.expand(position);
    } else {
        decimal.trunc(position);
    }
}

/// `Number.prototype.toLocaleString` without arguments, for a finite number: the default
/// locale's decimal style with up to three digits after the separator. Apart from the
/// options, which a program can't observe here, it is what a formatter without any writes.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_number_format_default(
    text: *const u8,
    length: usize,
    out: *mut u16,
    out_cap: usize,
) -> i32 {
    crate::thread_local! {
        static DEFAULT: OnceCell<Option<Rc<NumberPlan>>> = const { OnceCell::new() };
    }
    let build = || {
        let locale = crate::intl::default_locale();
        let handle = unsafe {
            mal_i18n_number_formatter_new(
                locale.as_ptr(), locale.len(), core::ptr::null(), 0, 0, 0, 0, core::ptr::null(),
                0, 0, core::ptr::null(), 0, 1, 1, 0, 3, 0, 0, 1, 0, 0, 1, 0, 0,
                core::ptr::null_mut(),
            )
        };
        // SAFETY: a handle is a plan's `Rc`.
        (!handle.is_null()).then(|| unsafe { Rc::from_raw(handle.cast::<NumberPlan>()) })
    };
    let text = unsafe { crate::ffi::nullable_slice(text, length) };
    let sink = unsafe { Sink::new(out, out_cap, core::ptr::null_mut(), 0, core::ptr::null()) };
    let (Ok(mut value), Some(mut sink)) = (Decimal::try_from_utf8(text), sink) else {
        return -1;
    };
    round_half_expand(&mut value, -3);
    value.pad_end(0);
    DEFAULT.with(|plan| {
        let Some(plan) = plan.get_or_init(build) else {
            return -1;
        };
        let number = plan.finite(value, 0, 0, false);
        match plan.write(&mut sink, &number) {
            Ok(()) => sink.finish(core::ptr::null_mut()),
            Err(_) => -1,
        }
    })
}

/// Writes a number, or a range when `end` is not null, and returns the length of the whole
/// text, or -1 on failure and -2 for a range with an end that is not a number.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_number_formatter_format(
    handle: *const core::ffi::c_void,
    start: &NumericOperand,
    end: *const NumericOperand,
    out: *mut u16,
    out_cap: usize,
    spans: *mut MalI18nFormattedPart,
    spans_cap: usize,
    spans_needed: *mut usize,
) -> i32 {
    let sink = unsafe { Sink::new(out, out_cap, spans, spans_cap, spans_needed) };
    let plan = unsafe { handle.cast::<NumberPlan>().as_ref() };
    let (Some(plan), Some(mut sink)) = (plan, sink) else {
        return -1;
    };
    let Ok(number) = plan.number(start, false) else {
        return -1;
    };
    let written = match unsafe { end.as_ref() } {
        None => plan.write(&mut sink, &number),
        Some(end) => {
            let Ok(last) = plan.number(end, false) else {
                return -1;
            };
            if number.nan || last.nan {
                return -2;
            }
            let same = number.value == last.value
                && number.exponent == last.exponent
                && number.modifier == last.modifier;
            if same {
                let Ok(number) = plan.number(start, true) else {
                    return -1;
                };
                sink.within(SHARED, |sink| plan.write(sink, &number))
            } else {
                plan.write_range(&mut sink, &number, &last)
            }
        }
    };
    match written {
        Ok(()) => sink.finish(spans_needed),
        Err(_) => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_number_formatter_free(handle: *mut core::ffi::c_void) -> usize {
    if handle.is_null() {
        return 0;
    }
    let plan = unsafe { Rc::from_raw(handle.cast::<NumberPlan>()) };
    let bytes = plan.heap_bytes();
    drop(plan);
    bytes
}
