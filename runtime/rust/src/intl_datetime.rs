use crate::ffi::nullable_slice;
use crate::intl_date_format::{DateFormat, Failure, Kind, MalI18nDateTimeResolved, Options, Value};
use crate::intl_parts::{MalI18nFormattedPart, Sink};
use alloc::boxed::Box;

/// The zone of a formatter. One without a zone follows that of the system.
pub(super) enum DateZone {
    Fixed(i64),
    Utc,
    Named { name: &'static str, zone: crate::native_timezone::TimeZone, tzif_bytes: usize },
}

impl DateZone {
    fn parse_offset(input: &[u8]) -> Option<i64> {
        let [sign @ (b'+' | b'-'), h1, h2, rest @ ..] = input else {
            return None;
        };
        let [m1, m2] = match rest {
            [] => [b'0'; 2],
            [m1, m2] | [b':', m1, m2] => [*m1, *m2],
            _ => return None,
        };
        if ![h1, h2, &m1, &m2].iter().all(|n| n.is_ascii_digit()) {
            return None;
        }
        let hours = (h1 - b'0') * 10 + (h2 - b'0');
        let minutes = (m1 - b'0') * 10 + (m2 - b'0');
        if hours > 23 || minutes > 59 {
            return None;
        }
        let offset = i64::from(hours) * 60 + i64::from(minutes);
        Some(if *sign == b'-' { -offset } else { offset })
    }

    fn parse(input: &[u8], identifier: &mut [u8]) -> Option<(Self, usize)> {
        if let Some(minutes) = Self::parse_offset(input) {
            let abs = minutes.unsigned_abs();
            let name = [
                if minutes < 0 { b'-' } else { b'+' },
                b'0' + (abs / 600) as u8,
                b'0' + (abs / 60 % 10) as u8,
                b':',
                b'0' + (abs % 60 / 10) as u8,
                b'0' + (abs % 10) as u8,
            ];
            identifier.get_mut(..name.len())?.copy_from_slice(&name);
            return Some((Self::Fixed(minutes * 60_000), name.len()));
        }

        use timezone_provider::provider::TimeZoneNormalizer;
        let normalizer = timezone_provider::CompiledNormalizer;
        let normalized = normalizer.normalized(input).ok()?;
        let primary = normalizer.canonicalized(normalized).ok()?;
        // A link keeps its own name in `resolvedOptions`, while it formats as its zone.
        let written = normalizer.identifier(normalized).ok()?;
        let name = normalizer.identifier(primary).ok()?;
        let zone = if name == "UTC" {
            Self::Utc
        } else {
            let (name, tzif) = jiff_tzdb::get(name)?;
            Self::Named {
                name,
                zone: crate::native_timezone::TimeZone::from_tzif(None, tzif)?,
                tzif_bytes: tzif.len(),
            }
        };
        identifier.get_mut(..written.len())?.copy_from_slice(written.as_bytes());
        Some((zone, written.len()))
    }

    pub(super) fn offset_ms(zone: Option<&Self>, epoch: f64) -> i64 {
        match zone {
            Some(Self::Fixed(offset)) => *offset,
            Some(Self::Utc) => 0,
            Some(Self::Named { zone, .. }) => crate::offset_ms_at(zone, epoch as i64),
            None => crate::mal_i18n_local_offset_ms(epoch as i64),
        }
    }

    pub(super) fn heap_bytes(&self) -> usize {
        core::mem::size_of::<Self>()
            + match self {
                Self::Fixed(_) | Self::Utc => 0,
                Self::Named { tzif_bytes, .. } => *tzif_bytes,
            }
    }

    /// The IANA identifier whose names it has, or none for an offset.
    pub(super) fn name(zone: Option<&Self>) -> Option<&'static str> {
        match zone {
            Some(Self::Fixed(0)) => Some("GMT"),
            Some(Self::Fixed(_)) => None,
            Some(Self::Utc) => Some("UTC"),
            Some(Self::Named { name, .. }) => Some(name),
            None => Some(crate::system_time_zone().name()),
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_zone_new(
    zone: *const u8,
    zone_len: usize,
    identifier: *mut u8,
    identifier_cap: usize,
    identifier_len: *mut usize,
) -> *mut core::ffi::c_void {
    let zone = unsafe { core::slice::from_raw_parts(zone, zone_len) };
    let identifier = unsafe { core::slice::from_raw_parts_mut(identifier, identifier_cap) };
    let Some((zone, len)) = DateZone::parse(zone, identifier) else {
        return core::ptr::null_mut();
    };
    unsafe { *identifier_len = len };
    Box::into_raw(Box::new(zone)).cast()
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_zone_free(zone: *mut core::ffi::c_void) {
    if !zone.is_null() {
        drop(unsafe { Box::from_raw(zone.cast::<DateZone>()) });
    }
}

/// The texts and options of a formatter, which borrow for a call.
#[repr(C)]
pub struct MalI18nDateTimeRequest {
    locale: *const u8,
    locale_len: usize,
    calendar: *const u8,
    calendar_len: usize,
    numbering: *const u8,
    numbering_len: usize,
    options: Options,
}

/// A date to format, or one end of a range.
#[repr(C)]
pub struct MalI18nDateTimeValue {
    kind: Kind,
    epoch_ms: f64,
    calendar: *const u8,
    calendar_len: usize,
}

impl MalI18nDateTimeValue {
    unsafe fn borrow(&self) -> Value<'_> {
        Value {
            kind: self.kind,
            epoch_ms: self.epoch_ms,
            calendar: unsafe { nullable_slice(self.calendar, self.calendar_len) },
        }
    }
}

/// Takes ownership of `zone`, also when it returns null.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_formatter_new(
    request: *const MalI18nDateTimeRequest,
    zone: *mut core::ffi::c_void,
) -> *mut core::ffi::c_void {
    let zone = (!zone.is_null()).then(|| unsafe { Box::from_raw(zone.cast::<DateZone>()) });
    let request = unsafe { &*request };
    let format = DateFormat::new(
        unsafe { nullable_slice(request.locale, request.locale_len) },
        unsafe { nullable_slice(request.calendar, request.calendar_len) },
        unsafe { nullable_slice(request.numbering, request.numbering_len) },
        request.options,
        zone,
    );
    format.map_or(core::ptr::null_mut(), |format| Box::into_raw(Box::new(format)).cast())
}

/// Fills `resolved`, whose texts live as long as the formatter, or returns false.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_formatter_resolved(
    handle: *const core::ffi::c_void,
    resolved: *mut MalI18nDateTimeResolved,
) -> bool {
    let format = unsafe { &*handle.cast::<DateFormat>() };
    match format.resolved() {
        Ok(value) => {
            unsafe { *resolved = value };
            true
        }
        Err(_) => false,
    }
}

/// Writes the date `start`, or a range when `end` is not null, and returns the length of the
/// whole text, or one of the negative `MalI18nDateTimeFailure`s.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_formatter_format(
    handle: *const core::ffi::c_void,
    start: *const MalI18nDateTimeValue,
    end: *const MalI18nDateTimeValue,
    out: *mut u16,
    out_cap: usize,
    spans: *mut MalI18nFormattedPart,
    spans_cap: usize,
    spans_needed: *mut usize,
) -> i32 {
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
    let format = unsafe { &*handle.cast::<DateFormat>() };
    let start = unsafe { (*start).borrow() };
    let end = unsafe { end.as_ref() }.map(|end| unsafe { end.borrow() });
    match format.format(&start, end.as_ref(), &mut sink) {
        Ok(()) => {}
        Err(Failure::Other) => return -1,
        Err(Failure::NoOverlap) => return -2,
        Err(Failure::OtherCalendar) => return -3,
    }
    if !spans_needed.is_null() {
        unsafe { *spans_needed = sink.count };
    }
    i32::try_from(sink.written).unwrap_or(-1)
}

/// Releases a formatter and returns its charged bytes; null releases zero.
#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_formatter_free(handle: *mut core::ffi::c_void) -> usize {
    if handle.is_null() {
        return 0;
    }
    unsafe { Box::from_raw(handle.cast::<DateFormat>()) }.heap_bytes()
}
