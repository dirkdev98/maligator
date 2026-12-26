use crate::intl::parse_locale;
use crate::intl_data::{service, Linked};
use crate::intl_data_markers::NumberPatternsV1;
use crate::intl_notation::{plural_operands, Notation, COMPACT};
use crate::intl_rounding::NumberRounding;
use alloc::{boxed::Box, format, vec::Vec};
use fixed_decimal::Decimal;
use icu_plurals::{PluralCategory, PluralRuleType, PluralRules};
use icu_provider::prelude::*;

#[path = "intl_plural_ranges.rs"]
pub(crate) mod ranges;

/// Slot order shared by the generated unit forms, range tables and C ABI.
pub(super) const CATEGORIES: [PluralCategory; 6] = [
    PluralCategory::Zero,
    PluralCategory::One,
    PluralCategory::Two,
    PluralCategory::Few,
    PluralCategory::Many,
    PluralCategory::Other,
];
pub(super) const CATEGORY_COUNT: usize = CATEGORIES.len();

pub(super) const fn category_index(category: PluralCategory) -> usize {
    category as usize
}

const _: () = {
    let mut index = 0;
    while index < CATEGORY_COUNT {
        assert!(category_index(CATEGORIES[index]) == index);
        index += 1;
    }
};

pub(super) type RangeTable = [u8; CATEGORY_COUNT * CATEGORY_COUNT];

pub(super) fn range_category_index(
    ranges: &RangeTable,
    start: PluralCategory,
    end: PluralCategory,
) -> usize {
    usize::from(ranges[category_index(start) * CATEGORY_COUNT + category_index(end)])
}

struct PluralPlan {
    rules: PluralRules,
    ranges: &'static RangeTable,
    rounding: NumberRounding,
    notation: Notation,
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_plural_rules_new(
    locale_ptr: *const u8,
    locale_len: usize,
    ordinal: i32,
    notation: i32,
    compact_display: i32,
    min_integer: i32,
    min_fraction: i32,
    max_fraction: i32,
    min_significant: i32,
    max_significant: i32,
    rounding_mode: i32,
    increment: i32,
    priority: i32,
    strip_zero: i32,
) -> *mut core::ffi::c_void {
    let Some(locale) = parse_locale(locale_ptr, locale_len) else {
        return core::ptr::null_mut();
    };
    let kind = if ordinal != 0 {
        PluralRuleType::Ordinal
    } else {
        PluralRuleType::Cardinal
    };
    let provider = Linked::<service::PluralRules>::new();
    let Ok(rules) = PluralRules::try_new_unstable(&provider, (&locale).into(), kind.into()) else {
        return core::ptr::null_mut();
    };
    let Some(rounding) = NumberRounding::new(
        min_integer,
        min_fraction,
        max_fraction,
        min_significant,
        max_significant,
        rounding_mode,
        increment,
        priority,
        strip_zero != 0,
    ) else {
        return core::ptr::null_mut();
    };
    let records = if notation == COMPACT {
        let system = DataMarkerAttributes::from_str_or_panic("latn");
        let locale = NumberPatternsV1::make_locale((&locale).into());
        let Ok(records) = provider.load_chain::<NumberPatternsV1>(system, locale) else {
            return core::ptr::null_mut();
        };
        records
    } else {
        Vec::new()
    };
    let style = if compact_display == 1 { "long" } else { "short" };
    let notation = Notation::new(notation, |magnitude| {
        let key = format!("{style}/{magnitude}/other");
        records.iter().find_map(|records| records.get().get(&key))
    });
    let ranges = ranges::for_language(locale.id.language.as_str());
    Box::into_raw(Box::new(PluralPlan {
        rules,
        ranges,
        rounding,
        notation,
    }))
    .cast()
}

#[repr(C)]
pub struct NumericOperand {
    text: *const u8,
    length: usize,
    pub(crate) kind: i32,
    pub(crate) radix: u32,
}

impl NumericOperand {
    /// # Safety
    /// The text outlives the result.
    pub(crate) unsafe fn token(&self) -> &[u8] {
        unsafe { crate::ffi::nullable_slice(self.text, self.length) }
    }
}

impl PluralPlan {
    /// The number as it would be formatted, and the exponent that it leaves out.
    unsafe fn operand(&self, input: &NumericOperand) -> Result<(Decimal, i16), i32> {
        let exponent = |magnitude| self.notation.exponent(magnitude);
        self.rounding
            .operand(unsafe { input.token() }, input.kind, input.radix, false, exponent)
            .map(|(value, _, exponent)| (value, exponent))
    }

    fn category(&self, input: &Result<(Decimal, i16), i32>) -> PluralCategory {
        input.as_ref().map_or(PluralCategory::Other, |(value, exponent)| {
            self.rules.category_for(plural_operands(value, *exponent))
        })
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_plural_category(
    handle: *mut core::ffi::c_void,
    start: &NumericOperand,
    end: *const NumericOperand,
) -> i32 {
    let plan = unsafe { &*handle.cast::<PluralPlan>() };
    let x = unsafe { plan.operand(start) };
    let xp = plan.category(&x);
    let Some(end) = (unsafe { end.as_ref() }) else {
        return category_index(xp) as i32;
    };
    let y = unsafe { plan.operand(end) };
    if matches!(x, Err(3)) || matches!(y, Err(3)) {
        return -1;
    }
    // FormatNumericToString returns unsigned digits after applying signed rounding.
    if matches!((&x, &y), (Ok(a), Ok(b)) if a.0.absolute == b.0.absolute && a.1 == b.1)
        || matches!((&x, &y), (Err(a), Err(b)) if a == b)
    {
        return category_index(xp) as i32;
    }
    range_category_index(plan.ranges, xp, plan.category(&y)) as i32
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_plural_categories(handle: *mut core::ffi::c_void) -> u32 {
    let plan = unsafe { &*handle.cast::<PluralPlan>() };
    plan.rules
        .categories()
        .fold(0, |mask, category| mask | (1 << category_index(category)))
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_plural_rules_free(handle: *mut core::ffi::c_void) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle.cast::<PluralPlan>()) });
    }
}
