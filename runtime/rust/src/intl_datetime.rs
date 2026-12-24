pub(super) enum DateZone {
    Fixed(i64),
    Named(crate::native_timezone::TimeZone, usize),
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
        let name = normalizer.identifier(primary).ok()?;
        let zone = if name == "UTC" {
            Self::Fixed(0)
        } else {
            let (_, tzif) = jiff_tzdb::get(name)?;
            Self::Named(crate::native_timezone::TimeZone::from_tzif(None, tzif)?, tzif.len())
        };
        identifier.get_mut(..name.len())?.copy_from_slice(name.as_bytes());
        Some((zone, name.len()))
    }

    pub(super) fn offset_ms(zone: Option<&Self>, epoch: f64) -> i64 {
        match zone {
            Some(Self::Fixed(offset)) => *offset,
            Some(Self::Named(zone, _)) => crate::offset_ms_at(zone, epoch as i64),
            None => crate::mal_i18n_local_offset_ms(epoch as i64),
        }
    }

    pub(super) fn heap_bytes(&self) -> usize {
        core::mem::size_of::<Self>()
            + match self {
                Self::Fixed(_) => 0,
                Self::Named(_, tzif_bytes) => *tzif_bytes,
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
    alloc::boxed::Box::into_raw(alloc::boxed::Box::new(zone)).cast()
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_zone_offset_ms(
    zone: *const core::ffi::c_void, epoch: f64,
) -> i64 {
    DateZone::offset_ms(unsafe { zone.cast::<DateZone>().as_ref() }, epoch)
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_datetime_zone_free(zone: *mut core::ffi::c_void) {
    if !zone.is_null() {
        drop(unsafe { alloc::boxed::Box::from_raw(zone.cast::<DateZone>()) });
    }
}

#[repr(C)]
pub struct MalI18nDateTimeResolved {
    pub(super) calendar: *const u8,
    pub(super) calendar_len: usize,
    pub(super) numbering: [u8; 8],
    pub(super) numbering_len: usize,
    pub(super) heap_bytes: usize,
}

pub(super) struct DateWriter<'a> {
    pub(super) output: crate::intl_parts::Sink<'a>,
    pub(super) related_year: Option<(
        &'a icu_decimal::DecimalFormatter,
        &'a fixed_decimal::Decimal,
    )>,
}

impl DateWriter<'_> {
    #[inline(never)]
    fn enter_part(&mut self, part: writeable::Part) -> Option<(i32, i32)> {
        if !self.output.track || self.output.kind == 22 || part.category != "datetime" {
            return None;
        }
        let kind = match part.value {
            "era" => 11,
            "year" => 12,
            "relatedYear" => 13,
            "yearName" => 14,
            "month" => 15,
            "day" => 16,
            "weekday" => 17,
            "dayPeriod" => 18,
            "hour" => 19,
            "minute" => 20,
            "second" => 21,
            "timeZoneName" => 22,
            _ => 23,
        };
        self.output.enter(kind, self.output.unit)
    }

    /// ICU uses UTS35 Latin related-year digits; ECMA-402 uses the selected numbering system.
    #[inline(never)]
    fn write_related_year(&mut self) -> Option<core::fmt::Result> {
        use writeable::Writeable;
        let (formatter, year) = self.related_year?;
        Some(self.output.tagged(13, |sink| formatter.format(year).write_to(sink)))
    }
}

impl core::fmt::Write for DateWriter<'_> {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        self.output.write_str(text)
    }
    fn write_char(&mut self, value: char) -> core::fmt::Result {
        self.output.write_char(value)
    }
}

impl writeable::PartsWrite for DateWriter<'_> {
    type SubPartsWrite = Self;
    fn with_part(
        &mut self,
        part: writeable::Part,
        mut write: impl FnMut(&mut Self) -> core::fmt::Result,
    ) -> core::fmt::Result {
        if part == icu_datetime::parts::RELATED_YEAR {
            if let Some(result) = self.write_related_year() {
                return result;
            }
        }
        let interrupted = self.enter_part(part);
        write(self)?;
        self.output.leave(interrupted);
        Ok(())
    }
}

pub(super) fn write(
    formatted: &impl writeable::Writeable,
    out: &mut [u16],
    spans: &mut [crate::intl_parts::MalI18nFormattedPart],
    track: bool,
    related_year: Option<(&icu_decimal::DecimalFormatter, &fixed_decimal::Decimal)>,
) -> Result<(usize, usize), core::fmt::Error> {
    let mut sink = DateWriter {
        related_year,
        output: crate::intl_parts::Sink {
            out,
            spans,
            track,
            written: 0,
            start: 0,
            count: 0,
            kind: 0,
            unit: -1,
        },
    };
    formatted.write_to_parts(&mut sink)?;
    sink.output.flush();
    Ok((sink.output.written, sink.output.count))
}
