use alloc::{boxed::Box, string::String};
use crate::intl_data::Linked;
use crate::intl_data_markers::{UnitPatterns, UnitPatternsV1};
use crate::intl_parts::UNIT_LABEL;
use core::fmt::{self, Write};
use icu_locale::preferences::LocalePreferences;
use icu_plurals::PluralCategory;
use icu_provider::prelude::*;
use writeable::PartsWrite;

#[path = "intl_unit_names.rs"]
mod names;

#[derive(Clone, Copy)]
pub(super) struct UnitSpec {
    numerator: u8,
    denominator: Option<u8>,
}
impl UnitSpec {
    pub(super) fn parse(identifier: &str) -> Option<Self> {
        let (numerator, denominator) = identifier
            .split_once("-per-")
            .map_or((identifier, None), |(a, b)| (a, Some(b)));
        Some(Self {
            numerator: names::SIMPLE.binary_search(&numerator).ok()? as u8,
            denominator: match denominator {
                Some(name) => Some(names::SIMPLE.binary_search(&name).ok()? as u8),
                None => None,
            },
        })
    }
}

fn category_index(category: PluralCategory) -> usize {
    match category {
        PluralCategory::Zero => 0,
        PluralCategory::One => 1,
        PluralCategory::Two => 2,
        PluralCategory::Few => 3,
        PluralCategory::Many => 4,
        PluralCategory::Other => 5,
    }
}

/// The text indexes of one unit: its pattern per plural category, the pattern that
/// divides by it and its name.
type Forms = [u16; 8];

fn forms(patterns: &UnitPatterns, unit: usize) -> Option<Forms> {
    let mut forms = Forms::default();
    for (index, form) in forms.iter_mut().enumerate() {
        *form = patterns.forms.get(unit * 8 + index)?;
    }
    Some(forms)
}

fn form<'a>(patterns: &'a UnitPatterns, forms: &Forms, category: usize) -> &'a str {
    let index = if forms[category] == 0 { forms[5] } else { forms[category] };
    patterns.text.get(index.into()).unwrap_or_default()
}

enum Patterns {
    Linked(DataPayload<UnitPatternsV1>, Forms),
    Compound(Box<[String; 6]>),
}
impl Patterns {
    fn get(&self, category: usize) -> &str {
        match self {
            Self::Linked(patterns, forms) => form(patterns.get(), forms, category),
            Self::Compound(patterns) => &patterns[category],
        }
    }
}

#[derive(Clone, Copy, Default)]
struct PatternLayout {
    number: u32,
    before_start: u32,
    before_end: u32,
    after_start: u32,
    after_end: u32,
}
impl PatternLayout {
    fn new(pattern: &str) -> Self {
        let offset = |value| u32::try_from(value).expect("unit pattern exceeds u32 offsets");
        let bounds = |text: &str| {
            let start = text.len() - text.trim_start_matches(boundary).len();
            let end = start + text.trim_matches(boundary).len();
            (offset(start), offset(end))
        };
        let number = pattern.find("{0}");
        let (before, after) =
            number.map_or((pattern, ""), |at| (&pattern[..at], &pattern[at + 3..]));
        let (before_start, before_end) = bounds(before);
        let (after_start, after_end) = bounds(after);
        Self {
            number: number.map_or(u32::MAX, offset),
            before_start,
            before_end,
            after_start,
            after_end,
        }
    }
}

pub(super) struct UnitFormat {
    patterns: Patterns,
    layouts: [PatternLayout; 6],
}
impl UnitFormat {
    fn prepare(patterns: Patterns) -> Self {
        let mut layouts = [PatternLayout::default(); 6];
        for category in 0..6 {
            let pattern = patterns.get(category);
            layouts[category] = (0..category)
                .find(|&previous| patterns.get(previous) == pattern)
                .map_or_else(|| PatternLayout::new(pattern), |previous| layouts[previous]);
        }
        Self { patterns, layouts }
    }

    /// The patterns of `spec` at a width: 0 long, 1 short, 2 narrow.
    pub(super) fn new<Service>(
        provider: &Linked<Service>,
        locale: LocalePreferences,
        spec: UnitSpec,
        width: usize,
    ) -> Result<Self, DataError>
    where
        Linked<Service>: DataProvider<UnitPatternsV1>,
    {
        const WIDTHS: [&DataMarkerAttributes; 3] = [
            DataMarkerAttributes::from_str_or_panic("long"),
            DataMarkerAttributes::from_str_or_panic("short"),
            DataMarkerAttributes::from_str_or_panic("narrow"),
        ];
        let locale = UnitPatternsV1::make_locale(locale);
        let payload = provider
            .load(DataRequest {
                id: DataIdentifierBorrowed::for_marker_attributes_and_locale(
                    WIDTHS[width],
                    &locale,
                ),
                ..Default::default()
            })?
            .payload;
        let patterns = payload.get();
        let row = |unit| {
            forms(patterns, unit)
                .ok_or_else(|| DataError::custom("short table").with_marker(UnitPatternsV1::INFO))
        };
        let numerator = row(spec.numerator.into())?;
        let Some(denominator) = spec.denominator else {
            return Ok(Self::prepare(Patterns::Linked(payload, numerator)));
        };
        if let Ok(index) = names::COMPOUNDS.binary_search(&(spec.numerator, denominator)) {
            let compound = row(names::SIMPLE.len() + index)?;
            return Ok(Self::prepare(Patterns::Linked(payload, compound)));
        }
        let denominator = row(denominator.into())?;
        let text = |index: u16| patterns.text.get(index.into()).unwrap_or_default();
        let per = if denominator[6] == 0 { &patterns.per } else { text(denominator[6]) };
        let compound = core::array::from_fn(|category| {
            per.replace("{0}", form(patterns, &numerator, category))
                .replace("{1}", text(denominator[7]))
        });
        Ok(Self::prepare(Patterns::Compound(Box::new(compound))))
    }
    pub(super) fn heap_bytes(&self) -> usize {
        match &self.patterns {
            Patterns::Linked(..) => 0,
            Patterns::Compound(patterns) => {
                core::mem::size_of::<[String; 6]>()
                    + patterns.iter().map(String::capacity).sum::<usize>()
            }
        }
    }
    pub(super) fn write<W: PartsWrite + ?Sized>(
        &self,
        category: PluralCategory,
        sink: &mut W,
        parts: bool,
        mut number: impl FnMut(&mut W) -> fmt::Result,
    ) -> fmt::Result {
        let category = category_index(category);
        let pattern = self.patterns.get(category);
        let layout = self.layouts[category];
        if layout.number != u32::MAX {
            let at = layout.number as usize;
            affix(
                &pattern[..at],
                layout.before_start,
                layout.before_end,
                sink,
                parts,
            )?;
            number(sink)?;
            affix(
                &pattern[at + 3..],
                layout.after_start,
                layout.after_end,
                sink,
                parts,
            )
        } else {
            // Some plural forms encode the amount in the unit word itself.
            affix(pattern, layout.before_start, layout.before_end, sink, parts)
        }
    }
}
fn boundary(character: char) -> bool {
    character.is_whitespace()
        || matches!(character,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
}
fn affix<W: PartsWrite + ?Sized>(
    pattern: &str,
    start: u32,
    end: u32,
    sink: &mut W,
    parts: bool,
) -> fmt::Result {
    if !parts || start == end {
        return sink.write_str(pattern);
    }
    let start = start as usize;
    let end = end as usize;
    if start > 0 {
        sink.write_str(&pattern[..start])?;
    }
    sink.with_part(UNIT_LABEL, |sink| sink.write_str(&pattern[start..end]))?;
    if end < pattern.len() {
        sink.write_str(&pattern[end..])?;
    }
    Ok(())
}

#[no_mangle]
pub unsafe extern "C" fn mal_i18n_unit_is_valid(identifier: *const u8, length: usize) -> i32 {
    let input = unsafe { crate::ffi::nullable_slice(identifier, length) };
    i32::from(
        core::str::from_utf8(input)
            .ok()
            .and_then(UnitSpec::parse)
            .is_some(),
    )
}
