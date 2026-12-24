#[path = "intl_currency.rs"]
mod currency;
#[path = "intl_notation.rs"]
mod notation;
use notation::Compact;
use currency::CurrencyFormat;
use icu_experimental::dimension::currency::CurrencyType;
use alloc::{boxed::Box, rc::Rc, string::String};
use crate::intl_recent::Recent;
use crate::intl_rounding::NumberRounding;
use crate::intl::parse_locale;
use crate::intl_data::{service, Linked};
use crate::intl_data_markers::NumberSpecialSymbolsV1;
use crate::intl_decimal::{supports_digits, DecimalProvider};
use crate::intl_unit::{UnitFormat, UnitSpec};
use core::fmt;
use fixed_decimal::{Decimal, RoundingIncrement, Sign, SignedRoundingMode, UnsignedRoundingMode};
use icu_decimal::provider::{DecimalDigitsV1, DecimalSymbolsV1};
use icu_provider::prelude::*;
use core::cell::{OnceCell, RefCell};
use writeable::Writeable;

const NUMBERS: Linked<service::NumberFormat> = Linked::new();

fn localized<M: DataMarker>(
    provider: &impl DataProvider<M>,
    prefs: icu_decimal::DecimalFormatterPreferences,
) -> Result<DataPayload<M>, DataError> {
    let locale = M::make_locale(prefs.locale_preferences);
    let mut request = DataRequest::default();
    if let Some(id) = prefs.nu_id(&locale) {
        request.id = id;
        request.metadata.silent = true;
        if let Some(response) = provider.load(request).allow_identifier_not_found()? {
            return Ok(response.payload);
        }
    }
    Ok(provider.load(DataRequest {
        id: DataIdentifierBorrowed::for_locale(&locale),
        ..Default::default()
    })?.payload)
}

struct NumberProvider {
    decimal: DecimalProvider<service::NumberFormat>,
    currency: Option<CurrencyType>,
    symbols: RefCell<Option<DataPayload<DecimalSymbolsV1>>>,
}

impl DataProvider<DecimalSymbolsV1> for NumberProvider {
    fn load(&self, request: DataRequest) -> Result<DataResponse<DecimalSymbolsV1>, DataError> {
        let currency_symbols = self.currency.map(|code| currency::decimal_symbols(request, code)).transpose()?.flatten();
        let response = match currency_symbols {
            Some(payload) => DataResponse { metadata: Default::default(), payload },
            None => self.decimal.load(request)?,
        };
        *self.symbols.borrow_mut() = Some(response.payload.clone());
        Ok(response)
    }
}
impl DataProvider<DecimalDigitsV1> for NumberProvider {
    fn load(&self, request: DataRequest) -> Result<DataResponse<DecimalDigitsV1>, DataError> {
        self.decimal.load(request)
    }
}

struct NumberUnit {
    identifier: String,
    width: i32,
    formatter: UnitFormat,
    plurals: icu_plurals::PluralRules,
}

/// The symbols of NaN, infinity and the exponent for one numbering system.
struct SpecialSymbols {
    locale: DataPayload<NumberSpecialSymbolsV1>,
    system: usize,
}

impl SpecialSymbols {
    fn get(&self, symbol: usize) -> &str {
        &self.locale.get().symbols[self.system * 3 + symbol]
    }
}

struct NumberPlan {
    formatter: icu_decimal::DecimalFormatter,
    symbols: DataPayload<DecimalSymbolsV1>,
    locale: String,
    numbering: Box<DataMarkerAttributes>,
    style: i32,
    notation: i32,
    compact_display: i32,
    compact: Option<Box<Compact>>,
    special_symbols: OnceCell<SpecialSymbols>,
    unit: Option<Box<NumberUnit>>,
    currency: Option<Box<CurrencyFormat>>,
    data_locale: DataLocale,
    grouping: i32,
    sign_display: i32,
    rounding: NumberRounding,
}

impl NumberPlan {
    fn resolved(&self) -> MalI18nNumberResolved {
        MalI18nNumberResolved {
            locale: self.locale.as_ptr(),
            locale_len: self.locale.len(),
            numbering: self.numbering.as_str().as_ptr(),
            numbering_len: self.numbering.as_str().len(),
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

    fn special_symbols(&self) -> Result<&SpecialSymbols, fmt::Error> {
        if let Some(symbols) = self.special_symbols.get() {
            return Ok(symbols);
        }
        let request = DataRequest {
            id: DataIdentifierBorrowed::for_locale(&self.data_locale),
            ..Default::default()
        };
        let response: DataResponse<NumberSpecialSymbolsV1> =
            NUMBERS.load(request).map_err(|_| fmt::Error)?;
        let locale = response.payload;
        let systems = &locale.get().systems;
        // The first entry stands for every system without symbols of its own.
        let system = systems.iter().position(|name| name == self.numbering.as_str()).unwrap_or(0);
        Ok(self.special_symbols.get_or_init(|| SpecialSymbols { locale, system }))
    }

    fn heap_bytes(&self) -> usize {
        core::mem::size_of::<Self>()
            + self.currency.as_ref().map_or(0, |_| core::mem::size_of::<CurrencyFormat>())
            + self.compact.as_ref().map_or(0, |_| core::mem::size_of::<Compact>())
            + self.locale.capacity()
            + self.numbering.as_str().len()
            + self.unit.as_ref().map_or(0, |unit| {
                core::mem::size_of::<NumberUnit>()
                    + unit.identifier.capacity()
                    + unit.formatter.heap_bytes()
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
        let mut prefs = icu_decimal::DecimalFormatterPreferences::from(&locale);
        if numbering_len > 0 {
            if let Ok(text) = core::str::from_utf8(texts[1]) {
                let text = text.to_ascii_lowercase();
                if supports_digits(&text) {
                    if let Ok(value) = icu_locale::extensions::unicode::Value::try_from_str(&text) {
                        prefs.numbering_system = (&value).try_into().ok();
                    }
                }
            }
        }
        let currency_code = if style == 2 {
            Some(unsafe { currency::parse_code(currency_ptr) }?)
        } else { None };
        let provider = NumberProvider {
            currency: currency_code,
            decimal: DecimalProvider::new(),
            symbols: RefCell::new(None),
        };
        let mut options = icu_decimal::options::DecimalFormatterOptions::default();
        use icu_decimal::options::GroupingStrategy;
        options.grouping_strategy = Some(match grouping {
            0 => GroupingStrategy::Never,
            2 => GroupingStrategy::Always,
            3 => GroupingStrategy::Min2,
            _ => GroupingStrategy::Auto,
        });
        let formatter = icu_decimal::DecimalFormatter::try_new_unstable(&provider, prefs, options).ok()?;
        let numbering = provider.decimal.numbering_system.into_inner()?;
        let symbols = provider.symbols.into_inner()?;
        let mut resolved_locale = icu_locale::Locale::from(locale.id.clone());
        if let Some(requested) = locale
            .extensions
            .unicode
            .keywords
            .get(&icu_locale::extensions::unicode::key!("nu"))
        {
            if requested.to_string() == numbering.as_str() {
                resolved_locale.extensions.unicode.keywords.set(
                    icu_locale::extensions::unicode::key!("nu"),
                    requested.clone(),
                );
            }
        }
        let rounding = NumberRounding::new(min_integer, min_fraction, max_fraction,
            min_significant, max_significant, rounding_mode, increment, priority, strip_zero != 0)?;
        let unit = if style == 3 {
            let identifier = core::str::from_utf8(texts[3]).ok()?;
            let spec = UnitSpec::parse(identifier)?;
            if !(0..=2).contains(&unit_display) {
                return None;
            }
            let plurals = icu_plurals::PluralRules::try_new_cardinal_unstable(&NUMBERS, (&locale).into()).ok()?;
            let formatter = UnitFormat::new(&NUMBERS, prefs.locale_preferences, spec, unit_display as usize).ok()?;
            Some(Box::new(NumberUnit {
                identifier: identifier.into(),
                width: unit_display,
                formatter,
                plurals,
            }))
        } else {
            None
        };
        let currency = if let Some(code) = currency_code {
            let currency = CurrencyFormat::new(prefs, code, currency_display, currency_sign == 1).ok()?;
            Some(Box::new(currency))
        } else { None };
        let compact = if notation == 3 {
            let patterns = Compact::new(prefs, compact_display == 1).ok()?;
            Some(Box::new(patterns))
        } else { None };
        Some(NumberPlan {
            compact,
            special_symbols: OnceCell::new(),
            data_locale: DecimalSymbolsV1::make_locale(prefs.locale_preferences),
            currency,
            formatter,
            symbols,
            locale: resolved_locale.to_string(),
            numbering,
            style,
            notation,
            compact_display,
            unit,
            grouping,
            sign_display,
            rounding,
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

use crate::intl_parts::{MalI18nFormattedPart, Sink};

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_number_formatter_format(
    handle: *mut core::ffi::c_void,
    text: *const u8,
    length: usize,
    mut kind: i32,
    radix: u32,
    out: *mut u16,
    out_cap: usize,
    spans: *mut MalI18nFormattedPart,
    spans_cap: usize,
    spans_needed: *mut usize,
) -> i32 {
    if (out_cap != 0 && out.is_null())
        || (spans_cap != 0 && spans.is_null())
        || (kind == 1 && !matches!(radix, 2 | 8 | 16))
    {
        return -1;
    }
    let Some(plan) = (unsafe { handle.cast::<NumberPlan>().as_ref() }) else {
        return -1;
    };
    let token = unsafe { crate::ffi::nullable_slice(text, length) };
    let mut sink = Sink {
        out: if out_cap == 0 {
            &mut []
        } else {
            unsafe { core::slice::from_raw_parts_mut(out, out_cap) }
        },
        spans: if spans_cap == 0 {
            &mut []
        } else {
            unsafe { core::slice::from_raw_parts_mut(spans, spans_cap) }
        },
        track: !spans_needed.is_null(),
        written: 0,
        start: 0,
        count: 0,
        kind: 0,
        unit: -1,
    };
    let exponent_for = |magnitude: i16| match plan.notation {
        1 => magnitude,
        2 => magnitude.div_euclid(3) * 3,
        _ => plan.compact.as_ref().map_or(0, |compact| compact.exponent(magnitude)),
    };
    let (mut number, magnitude, exponent) = match plan.rounding.operand(token, kind, radix, plan.style == 1, exponent_for) {
        Ok(decimal) => decimal,
        Err(special @ 3..=5) => {
            kind = special;
            (Decimal::from(match special { 3 => 0, 5 => -1, _ => 1 }), 0, 0)
        }
        Err(_) => return -1,
    };
    number.apply_sign_display(crate::intl::sign_display_from_code(plan.sign_display));
    let sign = number.sign;
    if plan.currency.is_some() || plan.notation != 0 {
        number.set_sign(Sign::None);
    }
    let decimal = (kind < 3).then_some(&number);
    let strings = &plan.symbols.get().strings;
    let affixes = match sign {
        Sign::Negative => (strings.minus_sign_prefix(), strings.minus_sign_suffix(), 5),
        Sign::Positive => (strings.plus_sign_prefix(), strings.plus_sign_suffix(), 6),
        _ => ("", "", 0),
    };
    let numeric = |sink: &mut Sink<'_>| {
        use fmt::Write;
        let (prefix, suffix, sign_kind) = if plan.currency.is_some() { ("", "", 0) } else { affixes };
        if let Some(decimal) = decimal {
            let digits = |s: &mut Sink<'_>| plan.formatter.format(decimal).write_to_parts(s);
            if plan.notation == 0 { return digits(sink); }
            sink.tagged(sign_kind, |s| s.write_str(prefix))?;
            if let Some(compact) = &plan.compact {
                compact.write(decimal, magnitude, sink, digits)?;
            } else {
                digits(sink)?;
                sink.tagged(26, |s| s.write_str(plan.special_symbols()?.get(2)))?;
                if exponent < 0 {
                    sink.tagged(27, |s| s.write_str(strings.minus_sign_prefix()))?;
                }
                sink.tagged(28, |s| write!(s, "{}", exponent.unsigned_abs()))?;
                if exponent < 0 {
                    sink.tagged(27, |s| s.write_str(strings.minus_sign_suffix()))?;
                }
            }
            return sink.tagged(sign_kind, |s| s.write_str(suffix));
        }
        sink.tagged(sign_kind, |s| s.write_str(prefix))?;
        let (part, symbol) = if kind == 3 { (7, 0) } else { (8, 1) };
        sink.tagged(part, |s| s.write_str(plan.special_symbols()?.get(symbol)))?;
        sink.tagged(sign_kind, |s| s.write_str(suffix))
    };
    let result = if let Some(currency) = &plan.currency {
        currency.write(decimal, sign, affixes, &mut sink, numeric)
    } else if let Some(unit) = &plan.unit {
        let category = decimal
            .map_or(icu_plurals::PluralCategory::Other, |decimal| {
                unit.plurals.category_for(decimal)
            });
        let parts = sink.track;
        unit.formatter.write(category, &mut sink, parts, numeric)
    } else {
        numeric(&mut sink)
    };

    if result.is_err() {
        return -1;
    }
    if plan.style == 1 {
        use fmt::Write;
        if sink.tagged(9, |s| s.write_str("%")).is_err() {
            return -1;
        }
    }
    sink.flush();
    if !spans_needed.is_null() {
        unsafe {
            *spans_needed = sink.count;
        }
    }
    sink.written as i32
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
