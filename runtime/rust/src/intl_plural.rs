use crate::intl::parse_locale;
use crate::intl_data::{service, Linked};
use crate::intl_rounding::NumberRounding;
use alloc::boxed::Box;
use fixed_decimal::Decimal;
use icu_plurals::{PluralCategory, PluralRuleType, PluralRules};

#[path = "intl_plural_ranges.rs"]
mod ranges;

struct PluralPlan {
    rules: PluralRules,
    ranges: &'static [u8; 36],
    rounding: NumberRounding,
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_plural_rules_new(
    locale_ptr: *const u8,
    locale_len: usize,
    ordinal: i32,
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
    let ranges = ranges::for_language(locale.id.language.as_str());
    Box::into_raw(Box::new(PluralPlan {
        rules,
        ranges,
        rounding,
    }))
    .cast()
}

#[repr(C)]
pub struct NumericOperand {
    text: *const u8,
    length: usize,
    kind: i32,
    radix: u32,
}

impl PluralPlan {
    unsafe fn operand(&self, input: &NumericOperand) -> Result<Decimal, i32> {
        let bytes = unsafe { crate::ffi::nullable_slice(input.text, input.length) };
        self.rounding.operand(bytes, input.kind, input.radix, false, |_| 0).map(|(value, _, _)| value)
    }

    fn category(&self, input: &Result<Decimal, i32>) -> PluralCategory {
        input.as_ref().map_or(PluralCategory::Other, |decimal| {
            self.rules.category_for(decimal)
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
        return xp as i32;
    };
    let y = unsafe { plan.operand(end) };
    if matches!(x, Err(3)) || matches!(y, Err(3)) {
        return -1;
    }
    // FormatNumericToString returns unsigned digits after applying signed rounding.
    if matches!((&x, &y), (Ok(a), Ok(b)) if a.absolute == b.absolute)
        || matches!((&x, &y), (Err(a), Err(b)) if a == b)
    {
        return xp as i32;
    }
    i32::from(plan.ranges[xp as usize * 6 + plan.category(&y) as usize])
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_plural_categories(handle: *mut core::ffi::c_void) -> u32 {
    let plan = unsafe { &*handle.cast::<PluralPlan>() };
    plan.rules
        .categories()
        .fold(0, |mask, category| mask | (1 << category as u32))
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_plural_rules_free(handle: *mut core::ffi::c_void) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle.cast::<PluralPlan>()) });
    }
}
