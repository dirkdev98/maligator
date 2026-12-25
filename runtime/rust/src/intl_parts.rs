use core::fmt;
use writeable::PartsWrite;

pub(super) const UNIT_LABEL: writeable::Part = writeable::Part {
    category: "mal-unit",
    value: "label",
};
pub(super) const DURATION_UNITS: [&str; 10] = [
    "year",
    "month",
    "week",
    "day",
    "hour",
    "minute",
    "second",
    "millisecond",
    "microsecond",
    "nanosecond",
];
pub(super) fn duration_unit(unit: usize) -> writeable::Part {
    writeable::Part {
        category: "mal-duration-unit",
        value: DURATION_UNITS[unit],
    }
}

#[repr(C)]
pub struct MalI18nFormattedPart {
    pub(super) start: usize,
    pub(super) len: usize,
    pub(super) kind: i32,
    pub(super) unit: i32,
}

/// The literal part.
pub(super) const LITERAL: i32 = 0;
pub(super) const INTEGER: i32 = 1;
pub(super) const GROUP: i32 = 2;
pub(super) const DECIMAL: i32 = 3;
pub(super) const FRACTION: i32 = 4;
pub(super) const MINUS_SIGN: i32 = 5;
pub(super) const PLUS_SIGN: i32 = 6;
pub(super) const NAN: i32 = 7;
pub(super) const INFINITY: i32 = 8;
pub(super) const PERCENT_SIGN: i32 = 9;
pub(super) const UNIT: i32 = 10;
pub(super) const CURRENCY: i32 = 24;
pub(super) const COMPACT: i32 = 25;
pub(super) const EXPONENT_SEPARATOR: i32 = 26;
pub(super) const EXPONENT_MINUS_SIGN: i32 = 27;
pub(super) const EXPONENT_INTEGER: i32 = 28;
pub(super) const APPROXIMATELY_SIGN: i32 = 30;

/// Whether spaces and bidirectional marks at the edges of a part belong to the literals
/// around it, as ICU has it for the parts of a number except the separator of groups.
fn trimmed(kind: i32) -> bool {
    matches!(kind, INTEGER | DECIMAL..=UNIT | CURRENCY..=EXPONENT_INTEGER | APPROXIMATELY_SIGN)
}

fn invisible(character: char) -> bool {
    matches!(character,
        '\t' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{202f}' | '\u{205f}'
        | '\u{3000}' | '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2066}'..='\u{2069}' | '\u{fe00}'..='\u{fe0f}')
}

/// The text of one part, which goes on while the text that follows is of the same one.
#[derive(Clone, Copy)]
struct Run {
    kind: i32,
    unit: i32,
    start: usize,
    /// From its first visible character to its last.
    visible: Option<(usize, usize)>,
}

/// A caller's UTF-16 buffer, and with `track` the parts of what it holds.
pub(super) struct Sink<'a> {
    out: &'a mut [u16],
    spans: &'a mut [MalI18nFormattedPart],
    pub(super) track: bool,
    pub(super) written: usize,
    pub(super) count: usize,
    kind: i32,
    unit: i32,
    run: Run,
    /// The unit of the last span when it is a literal.
    literal: Option<i32>,
    /// The unit of a literal that runs from one unit into another, which without it is a
    /// part for each.
    pub(super) joined: Option<i32>,
    /// What the label of a unit is: a percentage in compact notation has the unit's pattern.
    pub(super) label: i32,
}
impl<'a> Sink<'a> {
    /// A sink over the buffers of a C caller, which wants parts when `spans_needed` isn't
    /// null. A null buffer is an empty one.
    ///
    /// # Safety
    /// The buffers hold as many elements as their capacities say.
    pub(super) unsafe fn new(
        out: *mut u16,
        out_cap: usize,
        spans: *mut MalI18nFormattedPart,
        spans_cap: usize,
        spans_needed: *const usize,
    ) -> Option<Self> {
        if (out_cap != 0 && out.is_null()) || (spans_cap != 0 && spans.is_null()) {
            return None;
        }
        let out = match out_cap {
            0 => &mut [],
            _ => unsafe { core::slice::from_raw_parts_mut(out, out_cap) },
        };
        let spans = match spans_cap {
            0 => &mut [],
            _ => unsafe { core::slice::from_raw_parts_mut(spans, spans_cap) },
        };
        Some(Self {
            out,
            spans,
            track: !spans_needed.is_null(),
            written: 0,
            count: 0,
            kind: LITERAL,
            unit: -1,
            run: Run { kind: LITERAL, unit: -1, start: 0, visible: None },
            literal: None,
            joined: None,
            label: UNIT,
        })
    }

    pub(super) fn unit(&self) -> i32 {
        self.unit
    }

    /// The length of the text, after its last part went into the spans.
    pub(super) fn finish(mut self, spans_needed: *mut usize) -> i32 {
        self.close();
        if let Some(needed) = unsafe { spans_needed.as_mut() } {
            *needed = self.count;
        }
        i32::try_from(self.written).unwrap_or(-1)
    }

    fn push(&mut self, kind: i32, unit: i32, start: usize, end: usize) {
        if start == end {
            return;
        }
        let last = self.literal.filter(|_| kind == LITERAL);
        let joined = last.and_then(|last| if last == unit { Some(unit) } else { self.joined });
        if let Some(unit) = joined {
            if let Some(part) = self.spans.get_mut(self.count - 1) {
                part.len += end - start;
                part.unit = unit;
            }
            self.literal = joined;
            return;
        }
        if let Some(part) = self.spans.get_mut(self.count) {
            *part = MalI18nFormattedPart { start, len: end - start, kind, unit };
        }
        self.count += 1;
        self.literal = (kind == LITERAL).then_some(unit);
    }

    fn close(&mut self) {
        let Run { kind, unit, start, visible } = self.run;
        let end = self.written;
        if self.track {
            if trimmed(kind) {
                let (from, to) = visible.unwrap_or((end, end));
                self.push(LITERAL, unit, start, from);
                self.push(kind, unit, from, to);
                self.push(LITERAL, unit, to, end);
            } else {
                self.push(kind, unit, start, end);
            }
        }
        self.run = Run { kind: self.kind, unit: self.unit, start: end, visible: None };
    }

    /// Makes the text that follows a part, and returns what it was.
    pub(super) fn enter(&mut self, kind: i32, unit: i32) -> (i32, i32) {
        (core::mem::replace(&mut self.kind, kind), core::mem::replace(&mut self.unit, unit))
    }
    pub(super) fn leave(&mut self, (kind, unit): (i32, i32)) {
        (self.kind, self.unit) = (kind, unit);
    }
    pub(super) fn tagged(
        &mut self,
        kind: i32,
        write: impl FnOnce(&mut Self) -> fmt::Result,
    ) -> fmt::Result {
        let interrupted = self.enter(kind, self.unit);
        write(self)?;
        self.leave(interrupted);
        Ok(())
    }
    /// What `write` writes, as parts with this unit.
    pub(super) fn within(
        &mut self,
        unit: i32,
        write: impl FnOnce(&mut Self) -> fmt::Result,
    ) -> fmt::Result {
        let interrupted = self.enter(self.kind, unit);
        write(self)?;
        self.leave(interrupted);
        Ok(())
    }

    #[inline(never)]
    fn mark(&mut self, text: &str) {
        if (self.kind, self.unit) != (self.run.kind, self.run.unit) {
            self.close();
        }
        if !trimmed(self.kind) {
            return;
        }
        let shown = text.trim_start_matches(invisible);
        let units = |text: &str| text.chars().map(char::len_utf16).sum::<usize>();
        let from = self.written + units(&text[..text.len() - shown.len()]);
        let shown = shown.trim_end_matches(invisible);
        if !shown.is_empty() {
            let start = self.run.visible.map_or(from, |(start, _)| start);
            self.run.visible = Some((start, from + units(shown)));
        }
    }

    #[inline(never)]
    fn enter_part(&mut self, part: writeable::Part) -> (i32, i32) {
        if part.category == "mal-duration-unit" {
            let unit = DURATION_UNITS.iter().position(|&name| name == part.value);
            return self.enter(self.kind, unit.map_or(-1, |unit| unit as i32));
        }
        let kind = if part == UNIT_LABEL {
            self.label
        } else if part == icu_decimal::parts::INTEGER {
            INTEGER
        } else if part == icu_decimal::parts::GROUP {
            GROUP
        } else if part == icu_decimal::parts::DECIMAL {
            DECIMAL
        } else if part == icu_decimal::parts::FRACTION {
            FRACTION
        } else if part == icu_decimal::parts::MINUS_SIGN {
            MINUS_SIGN
        } else if part == icu_decimal::parts::PLUS_SIGN {
            PLUS_SIGN
        } else {
            self.kind
        };
        self.enter(kind, self.unit)
    }
}
impl fmt::Write for Sink<'_> {
    fn write_char(&mut self, ch: char) -> fmt::Result {
        self.write_str(ch.encode_utf8(&mut [0; 4]))
    }

    fn write_str(&mut self, text: &str) -> fmt::Result {
        if self.track && !text.is_empty() {
            self.mark(text);
        }
        if text.is_ascii() {
            let end = self
                .written
                .checked_add(text.len())
                .filter(|&end| end <= i32::MAX as usize)
                .ok_or(fmt::Error)?;
            let start = self.written.min(self.out.len());
            let copied_end = end.min(self.out.len());
            for (slot, byte) in self.out[start..copied_end].iter_mut().zip(text.bytes()) {
                *slot = u16::from(byte);
            }
            self.written = end;
            return Ok(());
        }
        for unit in text.encode_utf16() {
            if self.written >= i32::MAX as usize {
                return Err(fmt::Error);
            }
            if let Some(slot) = self.out.get_mut(self.written) {
                *slot = unit;
            }
            self.written += 1;
        }
        Ok(())
    }
}
impl PartsWrite for Sink<'_> {
    type SubPartsWrite = Self;
    fn with_part(
        &mut self,
        part: writeable::Part,
        mut write: impl FnMut(&mut Self) -> fmt::Result,
    ) -> fmt::Result {
        if !self.track {
            return write(self);
        }
        let interrupted = self.enter_part(part);
        write(self)?;
        self.leave(interrupted);
        Ok(())
    }
}
