use alloc::boxed::Box;
use core::{ffi::c_void, str};
use regress::{Flags, Regex};

use crate::ffi::nullable_slice;

#[no_mangle]
pub unsafe extern "C" fn mal_url_regex_compile(data: *const u8, len: usize, icase: bool) -> *mut Regex {
    let source = unsafe { str::from_utf8_unchecked(nullable_slice(data, len)) };
    Regex::with_flags(source, Flags { icase, unicode: true, unicode_sets: true, ..Flags::default() })
        .map_or(core::ptr::null_mut(), |regex| Box::into_raw(Box::new(regex)))
}

#[no_mangle]
pub unsafe extern "C" fn mal_url_regex_free(regex: *mut Regex) {
    drop(unsafe { Box::from_raw(regex) });
}

#[no_mangle]
pub unsafe extern "C" fn mal_url_regex_match(
    regex: &Regex, data: *const u8, len: usize, context: *mut c_void,
    append: Option<extern "C" fn(*mut c_void, *const u8, usize)>,
) -> bool {
    let input = unsafe { str::from_utf8_unchecked(nullable_slice(data, len)) };
    let Some(found) = regex.find(input) else { return false; };
    if let Some(append) = append {
        for capture in found.captures {
            match capture {
                Some(range) => {
                    let text = &input[range];
                    append(context, text.as_ptr(), text.len());
                }
                None => append(context, core::ptr::null(), 0),
            }
        }
    }
    true
}
