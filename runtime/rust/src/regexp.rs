//! RegExp match primitives over the `regress` ECMAScript engine.
//!
//! This module lives in the `mal_rust` crate rather than a crate of its own
//! because two Rust `staticlib`s cannot be linked into one binary — each bundles
//! its own copy of the std panic runtime, producing duplicate symbols
//! (`rust_eh_personality`, `EMPTY_PANIC`). So the runtime's Rust FFI lives in a
//! single staticlib; this module is the regexp half. C ABI is `mal_regexp.h`.
//!
//! Design contract (same as the i18n half): the C runtime owns the JS protocol
//! (flag parsing, lastIndex, result-array shaping, the
//! Symbol.* protocol, `$`-substitution, the `d`-flag indices array). This module
//! exposes only flat match primitives. Patterns and subjects cross as UTF-16
//! (`*const u16` + len), matching MalString; offsets are u16 code-unit indices.
//!
//! Encoding: a `u`/`v` pattern matches over code points (`find_from_utf16`,
//! combining surrogate pairs); everything else over code units
//! (`find_from_ucs2`). Positions are code-unit indices in both. C selects single
//! or global execution and owns lastIndex; allocation-free code-unit plans can
//! fill a batch of nonoverlapping matches. Sticky matches start at the supplied position.

use alloc::collections::VecDeque;
use alloc::rc::Rc;
use alloc::{boxed::Box, vec, vec::Vec};
use core::cell::{OnceCell, RefCell};

use regress::{Flags, Regex, WideScratch};

use crate::ffi::{nullable_slice, nullable_u16_slice};

mod dfa;
mod scalar;
mod units;
mod words;
use dfa::WholeInputDfa;
use scalar::ScalarRun;
use words::Words;

/// Ownership and execution contract mirrored by `mal_regexp.h`.
pub const MAL_REGEXP_ABI_VERSION: u32 = 19;

const EXEC_FAST: u32 = 1 << 0;
const EXEC_LATIN1: u32 = 1 << 1;
const EXEC_CACHE_HIT: u32 = 1 << 2;
const EXEC_CACHE_FILL: u32 = 1 << 3;

// Flag bits, mirrored by MAL_REGEXP_FLAG_* in mal_regexp.h.
const FLAG_IGNORE_CASE: u32 = 1 << 0; // i
const FLAG_MULTILINE: u32 = 1 << 1; // m
const FLAG_DOT_ALL: u32 = 1 << 2; // s
const FLAG_UNICODE: u32 = 1 << 3; // u
const FLAG_UNICODE_SETS: u32 = 1 << 4; // v
const FLAG_STICKY: u32 = 1 << 5; // y, execution only
const COMPILE_FLAGS: u32 =
    FLAG_IGNORE_CASE | FLAG_MULTILINE | FLAG_DOT_ALL | FLAG_UNICODE | FLAG_UNICODE_SETS;

const PATTERN_CACHE_CAPACITY: usize = 24;
/// Only a pattern that isn't among the built ones looks here, which costs less than a parse.
const PARSED_CACHE_CAPACITY: usize = 128;
const ASCII_SUBJECT_CACHE_MAX_BYTES: usize = 64 * 1024;
const LATIN1_WIDE_RETAINED_UNITS: usize = 64 * 1024;
const FAST_CAPTURE_CAPACITY: usize = 31;
const FAST_CAPTURE_SLOTS: usize = (FAST_CAPTURE_CAPACITY + 1) * 2;
// The fast exec entries' callers size their buffers by MAL_REGEXP_FAST_CAPTURE_SLOTS.
const _: () = assert!(FAST_CAPTURE_SLOTS == 64);

/// A set of UTF-16 code units: a bitmap below 256 and sorted disjoint ranges above.
#[derive(Debug, Clone)]
struct FastClass {
    low: [u64; 4],
    high: Box<[(u16, u16)]>,
}

impl FastClass {
    fn empty() -> Self {
        Self::new([0; 4], Vec::new())
    }

    fn new(low: [u64; 4], high: Vec<(u16, u16)>) -> Self {
        Self {
            low,
            high: high.into(),
        }
    }

    fn from_ranges(mut ranges: Vec<(u16, u16)>, negate: bool) -> Self {
        ranges.sort_unstable();
        let mut merged: Vec<(u16, u16)> = Vec::with_capacity(ranges.len());
        for (first, last) in ranges {
            match merged.last_mut() {
                Some(previous) if u32::from(first) <= u32::from(previous.1) + 1 => {
                    previous.1 = previous.1.max(last);
                }
                _ => merged.push((first, last)),
            }
        }
        if negate {
            let mut complement = Vec::with_capacity(merged.len() + 1);
            let mut next = 0u32;
            for (first, last) in merged {
                if u32::from(first) > next {
                    complement.push((next as u16, first - 1));
                }
                next = u32::from(last) + 1;
            }
            if next <= 0xffff {
                complement.push((next as u16, 0xffff));
            }
            merged = complement;
        }
        let mut low = [0u64; 4];
        let mut high = Vec::new();
        for (first, last) in merged {
            for unit in first..=last.min(255) {
                low[usize::from(unit >> 6)] |= 1 << (unit & 63);
            }
            if last >= 256 {
                high.push((first.max(256), last));
            }
        }
        Self::new(low, high)
    }

    fn unit(unit: u16) -> Self {
        Self::from_ranges(vec![(unit, unit)], false)
    }

    #[inline]
    fn contains(&self, unit: u16) -> bool {
        if unit < 256 {
            return self.low[usize::from(unit >> 6)] >> (unit & 63) & 1 != 0;
        }
        self.high
            .binary_search_by(|(first, last)| {
                if *last < unit {
                    core::cmp::Ordering::Less
                } else if *first > unit {
                    core::cmp::Ordering::Greater
                } else {
                    core::cmp::Ordering::Equal
                }
            })
            .is_ok()
    }

    fn complement(&self) -> Self {
        let mut high = Vec::with_capacity(self.high.len() + 1);
        let mut next = 256u32;
        for &(first, last) in self.high.iter() {
            if u32::from(first) > next {
                high.push((next as u16, first - 1));
            }
            next = u32::from(last) + 1;
        }
        if next <= 0xffff {
            high.push((next as u16, 0xffff));
        }
        Self::new(self.low.map(|word| !word), high)
    }

    fn is_empty(&self) -> bool {
        self.low == [0; 4] && self.high.is_empty()
    }

    fn intersects_surrogates(&self) -> bool {
        self.high
            .iter()
            .any(|&(first, last)| first <= 0xdfff && last >= 0xd800)
    }

    fn intersects(&self, other: &Self) -> bool {
        if self.low.iter().zip(&other.low).any(|(a, b)| a & b != 0) {
            return true;
        }
        let (mut left, mut right) = (0, 0);
        while left < self.high.len() && right < other.high.len() {
            let (a, b) = (self.high[left], other.high[right]);
            if a.1 < b.0 {
                left += 1;
            } else if b.1 < a.0 {
                right += 1;
            } else {
                return true;
            }
        }
        false
    }

    fn is_subset_of(&self, other: &Self) -> bool {
        if self.low.iter().zip(&other.low).any(|(a, b)| a & !b != 0) {
            return false;
        }
        let mut ranges = other.high.iter().peekable();
        self.high.iter().all(|&(start, end)| {
            while ranges.peek().is_some_and(|&&(_, last)| last < start) {
                ranges.next();
            }
            ranges
                .peek()
                .is_some_and(|&&(first, last)| first <= start && end <= last)
        })
    }

    fn union(&self, other: &Self) -> Self {
        let mut low = self.low;
        for (word, other_word) in low.iter_mut().zip(&other.low) {
            *word |= other_word;
        }
        let mut high = self.high.to_vec();
        high.extend_from_slice(&other.high);
        let merged = Self::from_ranges(high, false);
        Self::new(low, merged.high.into())
    }

    fn single_range(&self) -> Option<(u16, u16)> {
        let mut first = None;
        let mut last = 0;
        let mut count = 0;
        for (index, word) in self.low.iter().copied().enumerate() {
            if word == 0 {
                continue;
            }
            first.get_or_insert((index * 64 + word.trailing_zeros() as usize) as u16);
            last = (index * 64 + 63 - word.leading_zeros() as usize) as u16;
            count += word.count_ones();
        }
        for &(begin, end) in &self.high {
            first.get_or_insert(begin);
            last = end;
            count += u32::from(end) - u32::from(begin) + 1;
        }
        let first = first?;
        (count == u32::from(last) - u32::from(first) + 1).then_some((first, last))
    }
}

/// One element of an allocation-free plan. Every quantifier runs greedily and never
/// backtracks. Complete plans prove that every match and miss agrees with the general
/// engine. A preferred path proves only matches and can delegate an uncertain miss.
#[derive(Debug, Clone)]
enum FastNode {
    Literal(Box<[u16]>),
    Repeat {
        class: FastClass,
        min: u32,
        max: u32,
        lazy: bool,
    },
    Group {
        body: Box<[FastNode]>,
        capture: Option<usize>,
        /// Capture indices inside the group, cleared when an optional group is skipped.
        inner: core::ops::Range<usize>,
        optional: bool,
    },
    /// Ordered alternatives whose first success can commit without retrying the continuation.
    Alternation {
        alternatives: Box<[FastAlternative]>,
    },
    /// A quantified group without captures whose body always consumes.
    Loop {
        body: Box<[FastNode]>,
        min: u32,
        max: u32,
    },
    End,
    /// Terminal `(?=$|class)`: observes the next unit without consuming it.
    EndOrClass(FastClass),
}

#[derive(Debug, Clone)]
struct FastAlternative {
    body: Box<[FastNode]>,
    /// Capture indices inside the body, cleared when it fails.
    inner: core::ops::Range<usize>,
    /// Units the body can begin with, when it always consumes one first.
    first: Option<FastClass>,
}

impl FastAlternative {
    fn new(body: Box<[FastNode]>, inner: core::ops::Range<usize>) -> Self {
        let first = match fast_first(&body) {
            (first, FastFirstEnd::Consumes) => Some(first),
            _ => None,
        };
        Self { body, inner, first }
    }

    /// Whether the body can match where the subject continues with `next`.
    #[inline(always)]
    fn admits(&self, next: Option<u16>) -> bool {
        match (&self.first, next) {
            (Some(first), Some(unit)) => first.contains(unit),
            (Some(_), None) => false,
            (None, _) => true,
        }
    }
}

#[derive(Debug)]
enum FastLinearOp {
    Literal(Box<[u16]>),
    Repeat {
        first: u16,
        last: u16,
        min: u32,
        max: u32,
        capture: Option<u8>,
    },
    CaptureStart(u8),
    CaptureEnd(u8),
    Select {
        first: u16,
        targets: Box<[u16]>,
    },
    Jump(u16),
    Optional {
        first: FastClass,
        body: Box<[FastNode]>,
        capture: Option<usize>,
        inner: core::ops::Range<usize>,
    },
    End,
}

#[derive(Debug)]
enum FastProgram {
    ScalarRun(ScalarRun),
    WholeInput(WholeInputDfa),
    Linear(Box<[FastLinearOp]>),
    Tree(Box<[FastNode]>),
    Literal(Box<[u16]>),
    Repeat {
        class: Box<FastClass>,
        min: u32,
        max: u32,
    },
    Run {
        class: Box<FastClass>,
        end: bool,
    },
    EndOrClass(Box<FastClass>),
    Second(Box<[FastClass; 2]>),
}

/// A lookbehind that opens the pattern, such as `(?<=\$)` or `(?<![a-z_])`, as one
/// class per unit of the window that ends at the match start. Every class matches
/// a single unit, and in Unicode mode only an exact pair admits surrogates, so the
/// window agrees with the specification's backward code point match. Assertions
/// before any choice point need no backtracking proof.
#[derive(Debug)]
struct FastBehind {
    units: Box<[FastClass]>,
    negate: bool,
}

#[derive(Debug)]
struct FastPattern {
    preferred: bool,
    anchored_start: bool,
    leading_unit: Option<u16>,
    behind: Box<[FastBehind]>,
    program: FastProgram,
    capture_count: usize,
    /// Units a match can begin with, when every match consumes one.
    first: Option<FastClass>,
    /// The class of the unbounded run that opens the plan. The run always ends at the
    /// same place and the plan never comes back to it, so a match that fails from the
    /// start of a run fails from every start inside it.
    leading_run: Option<FastClass>,
    /// Units every match begins with, which a search confined to one position
    /// tests before preparing captures or entering the plan.
    prefix: Box<[FastPrefixUnit]>,
    /// How far past the match start the plan begins. An anchored plan omits the
    /// leading prefix units outside capture groups, which the prefix test has
    /// already compared.
    plan_offset: usize,
}

/// A subject unit `u` passes when `u | fold == unit`. A fold of 0x20 admits exactly
/// `unit` and `unit - 0x20`, such as both cases of an ASCII letter under `i`.
#[derive(Debug, Clone, Copy)]
struct FastPrefixUnit {
    unit: u16,
    fold: u16,
}

/// Distinct routes and tokens usually differ within their first units. A match
/// compares prefix units again where the plan keeps them, inside a capture group
/// or in a sticky search, so the prefix stays short.
const FAST_PREFIX_LIMIT: usize = 8;

/// The end of the run of `class` members at the start of `subject`.
#[inline(always)]
fn run_length(class: &FastClass, subject: &[u16]) -> usize {
    subject
        .iter()
        .position(|unit| !class.contains(*unit))
        .unwrap_or(subject.len())
}

#[inline(always)]
fn range_run(subject: &[u16], first: u16, last: u16) -> usize {
    let width = last - first;
    let outside = |unit: &u16| unit.wrapping_sub(first) > width;
    let mut position = 0;
    if subject.get(15).is_some_and(|unit| !outside(unit)) {
        while let Some(block) = subject[position..].first_chunk::<16>() {
            // A fixed-width reduction lets LLVM compare every lane at once.
            if block
                .iter()
                .fold(false, |found, unit| found | outside(unit))
            {
                break;
            }
            position += block.len();
        }
    }
    let rest = &subject[position..];
    position + rest.iter().position(outside).unwrap_or(rest.len())
}

/// The index in `subject` of the first member of `class`.
#[inline(always)]
fn find_member(class: &FastClass, subject: &[u16]) -> Option<usize> {
    subject.iter().position(|unit| class.contains(*unit))
}

fn find_unit(subject: &[u16], from: usize, needle: u16) -> Option<usize> {
    const LANE_ONES: u64 = 0x0001_0001_0001_0001;
    const LANE_HIGH_BITS: u64 = 0x8000_8000_8000_8000;

    let repeated = u64::from(needle) * LANE_ONES;
    let mut position = from;
    while position + 4 <= subject.len() {
        let word = unsafe {
            subject
                .as_ptr()
                .add(position)
                .cast::<u64>()
                .read_unaligned()
        };
        let difference = word ^ repeated;
        let candidates = difference.wrapping_sub(LANE_ONES) & !difference & LANE_HIGH_BITS;
        if candidates != 0 {
            // A borrow only flags lanes above a real match, so the lowest flag is exact.
            return Some(position + candidates.to_le().trailing_zeros() as usize / 16);
        }
        position += 4;
    }
    (position..subject.len()).find(|index| subject[*index] == needle)
}

impl FastPattern {
    fn literal_matches_at(literal: &[u16], subject: &[u16], position: usize) -> bool {
        if position + literal.len() > subject.len() {
            return false;
        }
        literal
            .iter()
            .zip(&subject[position..position + literal.len()])
            .all(|(expected, unit)| *unit == *expected)
    }

    #[inline(always)]
    fn repeat_end(
        class: &FastClass,
        min: u32,
        max: u32,
        subject: &[u16],
        position: usize,
    ) -> Option<usize> {
        let rest = &subject[position..];
        let length = if max == 1 {
            usize::from(matches!(rest, [unit, ..] if class.contains(*unit)))
        } else {
            run_length(class, &rest[..rest.len().min(max as usize)])
        };
        (length >= min as usize).then_some(position + length)
    }

    // A leaf executor keeps the recursive tree interpreter's frame and dispatch
    // out of straight-line plans. Admission still uses the same greedy proof.
    #[inline(never)]
    fn match_linear(
        ops: &[FastLinearOp],
        subject: &[u16],
        mut position: usize,
        captures: &mut [i32],
    ) -> Option<usize> {
        let mut pc = 0;
        while let Some(op) = ops.get(pc) {
            pc += 1;
            match op {
                FastLinearOp::Literal(literal) => {
                    if !Self::literal_matches_at(literal, subject, position) {
                        return None;
                    }
                    position += literal.len();
                }
                FastLinearOp::Repeat {
                    first,
                    last,
                    min,
                    max,
                    capture,
                } => {
                    let end =
                        if *max == 1 {
                            position
                                + usize::from(subject.get(position).is_some_and(|unit| {
                                    unit.wrapping_sub(*first) <= *last - *first
                                }))
                        } else {
                            let limit = subject.len().min(position.saturating_add(*max as usize));
                            position + range_run(&subject[position..limit], *first, *last)
                        };
                    if end - position < *min as usize {
                        return None;
                    }
                    if let Some(capture) = capture {
                        captures[usize::from(*capture) * 2] = position as i32;
                        captures[usize::from(*capture) * 2 + 1] = end as i32;
                    }
                    position = end;
                }
                FastLinearOp::CaptureStart(capture) => {
                    captures[usize::from(*capture) * 2] = position as i32
                }
                FastLinearOp::CaptureEnd(capture) => {
                    captures[usize::from(*capture) * 2 + 1] = position as i32
                }
                FastLinearOp::Select { first, targets } => {
                    let unit = subject.get(position)?;
                    let target = *targets.get(usize::from(unit.wrapping_sub(*first)))?;
                    if target == u16::MAX {
                        return None;
                    }
                    position += usize::from(target >> 15);
                    pc = usize::from(target & !SELECT_CONSUMES_UNIT);
                }
                FastLinearOp::Jump(target) => pc = usize::from(*target),
                FastLinearOp::Optional {
                    first,
                    body,
                    capture,
                    inner,
                } => {
                    if subject
                        .get(position)
                        .is_some_and(|unit| first.contains(*unit))
                    {
                        if let Some(end) = Self::match_nodes(body, subject, position, captures) {
                            if let Some(index) = capture {
                                captures[index * 2] = position as i32;
                                captures[index * 2 + 1] = end as i32;
                            }
                            position = end;
                        } else if !inner.is_empty() {
                            captures[inner.start * 2..inner.end * 2].fill(-1);
                        }
                    }
                }
                FastLinearOp::End if position != subject.len() => return None,
                FastLinearOp::End => {}
            }
        }
        Some(position)
    }

    /// `captures` holds a start and end per group, -1 when the group did not participate.
    fn match_nodes(
        nodes: &[FastNode],
        subject: &[u16],
        mut position: usize,
        captures: &mut [i32],
    ) -> Option<usize> {
        for node in nodes {
            match node {
                FastNode::Literal(literal) => {
                    if !Self::literal_matches_at(literal, subject, position) {
                        return None;
                    }
                    position += literal.len();
                }
                FastNode::Repeat {
                    class, min, max, ..
                } => {
                    position = Self::repeat_end(class, *min, *max, subject, position)?;
                }
                // A capture around one literal or repeat, such as `([a-z]+)` or `(a)?`,
                // needs no nested sequence; skipping it clears only its own slots.
                FastNode::Group {
                    body,
                    capture: Some(index),
                    optional,
                    ..
                } if matches!(
                    body.as_ref(),
                    [FastNode::Repeat { .. } | FastNode::Literal(_)]
                ) =>
                {
                    let end = match body.as_ref() {
                        [FastNode::Repeat {
                            class, min, max, ..
                        }] => Self::repeat_end(class, *min, *max, subject, position),
                        [FastNode::Literal(literal)] => {
                            Self::literal_matches_at(literal, subject, position)
                                .then(|| position + literal.len())
                        }
                        _ => unreachable!(),
                    };
                    match end {
                        Some(end) => {
                            captures[index * 2] = position as i32;
                            captures[index * 2 + 1] = end as i32;
                            position = end;
                        }
                        None if *optional => {
                            captures[index * 2] = -1;
                            captures[index * 2 + 1] = -1;
                        }
                        None => return None,
                    }
                }
                FastNode::Group {
                    body,
                    capture,
                    inner,
                    optional,
                } => match Self::match_nodes(body, subject, position, captures) {
                    Some(end) => {
                        if let Some(index) = capture {
                            captures[index * 2] = position as i32;
                            captures[index * 2 + 1] = end as i32;
                        }
                        position = end;
                    }
                    // A fill of variable length calls memset even when it is empty.
                    None if *optional => {
                        if !inner.is_empty() {
                            captures[inner.start * 2..inner.end * 2].fill(-1);
                        }
                    }
                    None => return None,
                },
                FastNode::Alternation { alternatives } => {
                    let mut matched = None;
                    let next = subject.get(position).copied();
                    for alternative in alternatives.iter() {
                        if !alternative.admits(next) {
                            continue;
                        }
                        matched = Self::match_nodes(&alternative.body, subject, position, captures);
                        if matched.is_some() {
                            break;
                        }
                        // A fill of variable length calls memset even when it is empty.
                        let inner = &alternative.inner;
                        if !inner.is_empty() {
                            captures[inner.start * 2..inner.end * 2].fill(-1);
                        }
                    }
                    position = matched?;
                }
                FastNode::Loop { body, min, max } => {
                    let mut count = 0;
                    while count < *max {
                        match Self::match_nodes(body, subject, position, captures) {
                            Some(end) => position = end,
                            None => break,
                        }
                        count += 1;
                    }
                    if count < *min {
                        return None;
                    }
                }
                FastNode::End => {
                    if position != subject.len() {
                        return None;
                    }
                }
                FastNode::EndOrClass(class) => {
                    if position != subject.len() && !class.contains(subject[position]) {
                        return None;
                    }
                }
            }
        }
        Some(position)
    }

    #[inline(always)]
    fn behind_holds(&self, subject: &[u16], start: usize) -> bool {
        self.behind.iter().all(|assertion| {
            let found = start
                .checked_sub(assertion.units.len())
                .is_some_and(|from| {
                    assertion
                        .units
                        .iter()
                        .zip(&subject[from..start])
                        .all(|(class, unit)| class.contains(*unit))
                });
            found != assertion.negate
        })
    }

    // The search reuses this attempt as it advances from one candidate to the next.
    #[inline(always)]
    fn match_at(
        &self,
        subject: &[u16],
        start: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
    ) -> bool {
        // The captures still hold the -1 that `find_admitted` or the last failed
        // attempt wrote.
        if !self.behind_holds(subject, start) {
            return false;
        }
        let (range, captures) = slots.split_at_mut(2);
        let captures = &mut captures[..self.capture_count * 2];
        let position = start + self.plan_offset;
        let matched = match &self.program {
            FastProgram::Linear(ops) => Self::match_linear(ops, subject, position, captures),
            FastProgram::Tree(nodes) => Self::match_nodes(nodes, subject, position, captures),
            _ => unreachable!("handled by search"),
        };
        match matched {
            Some(end) => {
                range[0] = start as i32;
                range[1] = end as i32;
                true
            }
            None => {
                // A fill of this variable length calls memset even when it is empty.
                if !captures.is_empty() {
                    captures.fill(-1);
                }
                false
            }
        }
    }

    /// Whether a search that `^` or stickiness confines to one position fails there
    /// without running the plan. Without the `m` flag `^` matches only at index 0.
    #[inline(always)]
    fn rejects_single_position(&self, subject: &[u16], start: usize, at_start_only: bool) -> bool {
        let position = if self.anchored_start {
            if start != 0 {
                return true;
            }
            0
        } else if at_start_only {
            start
        } else {
            return false;
        };
        let Some(units) = subject.get(position..) else {
            return true;
        };
        if units.len() < self.prefix.len() {
            return true;
        }
        if self.prefix.is_empty() {
            return false;
        }
        self.prefix
            .iter()
            .zip(units)
            .any(|(expected, unit)| *unit | expected.fold != expected.unit)
    }

    /// Writes the match range and its groups' ranges into `slots`, the layout the
    /// engine's caller copies out. After a failed search the slots hold no result.
    #[inline(never)]
    fn find(
        &self,
        subject: &[u16],
        start: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        at_start_only: bool,
    ) -> bool {
        !self.rejects_single_position(subject, start, at_start_only)
            && self.find_admitted(subject, start, slots, at_start_only)
    }

    /// `find` for a search `rejects_single_position` has admitted. An anchored plan
    /// starts past the prefix units, so it must never run without that test.
    #[inline(always)]
    fn find_admitted(
        &self,
        subject: &[u16],
        start: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        at_start_only: bool,
    ) -> bool {
        let single = self.anchored_start || at_start_only;
        let range = match &self.program {
            FastProgram::Literal(literal) => Self::find_literal(literal, subject, start, single),
            FastProgram::Repeat {
                class,
                min: 1,
                max: 1,
            } => {
                let rest = &subject[start..];
                let at = if rest.first().is_some_and(|unit| class.contains(*unit)) {
                    start
                } else if single {
                    return false;
                } else {
                    let Some(skipped) = find_member(class, rest) else {
                        return false;
                    };
                    start + skipped
                };
                Some((at, at + 1))
            }
            FastProgram::Repeat { class, min, max } => {
                Self::find_repeat(class, *min, *max, subject, start, single)
            }
            FastProgram::Run { class, end } => {
                let mut from = start;
                if !single {
                    let Some(rest) = subject.get(start..) else {
                        return false;
                    };
                    if !rest.first().is_some_and(|unit| class.contains(*unit)) {
                        let Some(skipped) = find_member(class, rest) else {
                            return false;
                        };
                        from += skipped;
                    }
                }
                let stop = from + run_length(class, &subject[from..]);
                (stop != from && (!end || stop == subject.len())).then_some((from, stop))
            }
            FastProgram::EndOrClass(class) => {
                let rest = &subject[start..];
                let found = find_member(class, rest).unwrap_or(rest.len());
                (found == 0 || !single).then_some((start + found, start + found))
            }
            FastProgram::Second(classes) => Self::find_second(classes, subject, start, single),
            FastProgram::ScalarRun(run) => Self::find_scalar(run, subject, start, single),
            FastProgram::WholeInput(dfa) => {
                Self::matches_whole(dfa, subject).then_some((0, subject.len()))
            }
            FastProgram::Linear(_) | FastProgram::Tree(_) => {
                return self.find_sequence(subject, start, slots, single);
            }
        };
        let Some((from, end)) = range else {
            return false;
        };
        slots[0] = from as i32;
        slots[1] = end as i32;
        true
    }

    #[inline]
    fn find_literal(
        literal: &[u16],
        subject: &[u16],
        mut start: usize,
        single: bool,
    ) -> Option<(usize, usize)> {
        if single {
            return Self::literal_matches_at(literal, subject, start)
                .then_some((start, start + literal.len()));
        }
        let unit = literal[0];
        while let Some(found) = find_unit(subject, start, unit) {
            if literal.len() == 1 || Self::literal_matches_at(literal, subject, found) {
                return Some((found, found + literal.len()));
            }
            start = found + 1;
        }
        None
    }

    #[inline(never)]
    fn find_repeat(
        class: &FastClass,
        min: u32,
        max: u32,
        subject: &[u16],
        mut position: usize,
        single: bool,
    ) -> Option<(usize, usize)> {
        loop {
            if let Some(end) = Self::repeat_end(class, min, max, subject, position) {
                return Some((position, end));
            }
            if single {
                return None;
            }
            // The run here is too short, and so is each that starts inside it.
            position += run_length(class, &subject[position..]);
            position += find_member(class, &subject[position..])?;
        }
    }

    #[inline(never)]
    fn find_second(
        [first, second]: &[FastClass; 2],
        subject: &[u16],
        start: usize,
        single: bool,
    ) -> Option<(usize, usize)> {
        if single {
            let [a, b, ..] = &subject[start..] else {
                return None;
            };
            return (first.contains(*a) && second.contains(*b)).then_some((start, start + 2));
        }
        let mut candidate = start + 1;
        let mut rest = subject.get(candidate..)?;
        while let Some(found) = find_member(second, rest) {
            candidate += found;
            if first.contains(subject[candidate - 1]) {
                return Some((candidate - 1, candidate + 1));
            }
            candidate += 1;
            rest = &subject[candidate..];
        }
        None
    }

    #[inline(never)]
    fn find_scalar(
        run: &ScalarRun,
        subject: &[u16],
        start: usize,
        single: bool,
    ) -> Option<(usize, usize)> {
        run.find(subject, start, single)
    }

    #[inline(never)]
    fn matches_whole(dfa: &WholeInputDfa, subject: &[u16]) -> bool {
        dfa.matches(subject)
    }

    #[inline(always)]
    fn find_sequence(
        &self,
        subject: &[u16],
        start: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        single: bool,
    ) -> bool {
        // A fill of fixed length is a few vector stores; a variable one calls memset.
        if self.capture_count > 0 {
            if self.capture_count <= 8 {
                slots[2..18].fill(-1);
            } else {
                slots[2..2 + self.capture_count * 2].fill(-1);
            }
        }
        if single {
            return self.match_at(subject, start, slots);
        }
        let mut candidate = start;
        while candidate <= subject.len() {
            if let Some(unit) = self.leading_unit {
                match find_unit(subject, candidate, unit) {
                    Some(found) => candidate = found,
                    None => return false,
                }
            } else if let Some(first) = &self.first {
                match subject[candidate..] {
                    [] => return false,
                    // Where most units are members, a search for each would cost more.
                    [unit, ..] if first.contains(unit) => {}
                    [_, ref rest @ ..] => match find_member(first, rest) {
                        Some(skipped) => candidate += 1 + skipped,
                        None => return false,
                    },
                }
            }
            if self.match_at(subject, candidate, slots) {
                return true;
            }
            let run = self
                .leading_run
                .as_ref()
                .map_or(0, |class| run_length(class, &subject[candidate..]));
            candidate += run.max(1);
        }
        false
    }
}

/// How a sequence's first-unit set ends: at a node that always consumes, at a `$`
/// or terminal lookahead after which nothing can consume, or by matching empty.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FastFirstEnd {
    Consumes,
    Blocked,
    Nullable,
}

fn fast_first(nodes: &[FastNode]) -> (FastClass, FastFirstEnd) {
    let mut first = FastClass::empty();
    for node in nodes {
        let (node_first, end) = match node {
            FastNode::Literal(literal) => (FastClass::unit(literal[0]), FastFirstEnd::Consumes),
            FastNode::Repeat { class, min, .. } => (
                class.clone(),
                if *min > 0 {
                    FastFirstEnd::Consumes
                } else {
                    FastFirstEnd::Nullable
                },
            ),
            FastNode::Group { body, optional, .. } => {
                let (body_first, end) = fast_first(body);
                (
                    body_first,
                    if *optional {
                        FastFirstEnd::Nullable
                    } else {
                        end
                    },
                )
            }
            FastNode::Alternation { alternatives } => {
                let mut first = FastClass::empty();
                let mut end = FastFirstEnd::Consumes;
                for FastAlternative { body, .. } in alternatives.iter() {
                    let (body_first, body_end) = fast_first(body);
                    first = first.union(&body_first);
                    end = match (end, body_end) {
                        (FastFirstEnd::Nullable, _) | (_, FastFirstEnd::Nullable) => {
                            FastFirstEnd::Nullable
                        }
                        (FastFirstEnd::Blocked, _) | (_, FastFirstEnd::Blocked) => {
                            FastFirstEnd::Blocked
                        }
                        _ => FastFirstEnd::Consumes,
                    };
                }
                (first, end)
            }
            FastNode::Loop { body, min, .. } => (
                fast_first(body).0,
                if *min > 0 {
                    FastFirstEnd::Consumes
                } else {
                    FastFirstEnd::Nullable
                },
            ),
            FastNode::End => (FastClass::empty(), FastFirstEnd::Blocked),
            FastNode::EndOrClass(class) => (class.clone(), FastFirstEnd::Blocked),
        };
        first = first.union(&node_first);
        if end != FastFirstEnd::Nullable {
            return (first, end);
        }
    }
    (first, FastFirstEnd::Nullable)
}

/// Units the continuation can consume or test with a terminal lookahead.
fn fast_follow(nodes: &[FastNode], outer: &FastClass) -> FastClass {
    match fast_first(nodes) {
        (first, FastFirstEnd::Nullable) => first.union(outer),
        (first, _) => first,
    }
}

impl FastPrefixUnit {
    /// The entry for a class of one unit or of two units that differ only in bit 0x20.
    fn of_class(class: &FastClass) -> Option<Self> {
        if !class.high.is_empty() {
            return None;
        }
        let mut units = class.low.iter().enumerate().filter(|(_, bits)| **bits != 0);
        let (word, &bits) = units.next()?;
        if units.next().is_some() {
            return None;
        }
        let index = bits.trailing_zeros();
        let unit = (word * 64) as u16 + index as u16;
        if bits == 1 << index {
            Some(Self { unit, fold: 0 })
        } else if index < 32 && bits == (1 << index) | (1 << (index + 32)) {
            Some(Self {
                unit: unit | 0x20,
                fold: 0x20,
            })
        } else {
            None
        }
    }
}

/// Appends the units every match of `nodes` begins with, up to `FAST_PREFIX_LIMIT`.
/// Returns whether all of `nodes` had a fixed width, so that what follows them
/// still starts at a known offset and may extend the prefix.
fn fast_prefix(nodes: &[FastNode], prefix: &mut Vec<FastPrefixUnit>) -> bool {
    for node in nodes {
        let (entry, count, fixed) = match node {
            FastNode::Literal(literal) => {
                for &unit in literal.iter() {
                    if prefix.len() == FAST_PREFIX_LIMIT {
                        return false;
                    }
                    prefix.push(FastPrefixUnit { unit, fold: 0 });
                }
                continue;
            }
            FastNode::Repeat {
                class, min, max, ..
            } => match FastPrefixUnit::of_class(class) {
                Some(entry) => (entry, *min as usize, min == max),
                None => return false,
            },
            FastNode::Group {
                body,
                optional: false,
                ..
            } => {
                if !fast_prefix(body, prefix) {
                    return false;
                }
                continue;
            }
            _ => return false,
        };
        let room = FAST_PREFIX_LIMIT - prefix.len();
        prefix.extend(core::iter::repeat_n(entry, count.min(room)));
        if !fixed || count > room {
            return false;
        }
    }
    true
}

/// Removes the nodes of up to `count` leading units that a passed prefix test has
/// compared, stopping at a capture group, whose start the plan records. A repeat
/// keeps its optional remainder. Returns the number of units removed.
fn strip_prefix(nodes: &mut Vec<FastNode>, count: usize) -> usize {
    let mut stripped = 0;
    while stripped < count {
        let Some(node) = nodes.first_mut() else {
            break;
        };
        let consumed = match node {
            FastNode::Literal(literal) => {
                let take = literal.len().min(count - stripped);
                stripped += take;
                *literal = literal[take..].into();
                literal.is_empty()
            }
            FastNode::Repeat { min, max, .. } => {
                let take = (*min as usize).min(count - stripped);
                stripped += take;
                *min -= take as u32;
                if *max != u32::MAX {
                    *max -= take as u32;
                }
                *max == 0
            }
            _ => break,
        };
        if !consumed {
            break;
        }
        nodes.remove(0);
    }
    stripped
}

/// Whether the plan executor always matches `nodes` from a position whose next unit,
/// if there is one, lies in `next` (`None`: any unit). Returns `None` when `nodes` can
/// fail, and otherwise what the next unit can then be. An unbounded greedy repeat
/// stops only before a unit outside its class or at the end, which lets a following
/// alternation such as `(?:;|\s|$)` cover every way the subject can continue.
fn fast_infallible(nodes: &[FastNode], mut next: Option<FastClass>) -> Option<Option<FastClass>> {
    for node in nodes {
        next = match node {
            FastNode::Repeat {
                class,
                min: 0,
                max,
                lazy,
            } => (*max == u32::MAX && !*lazy).then(|| class.complement()),
            FastNode::Group {
                body,
                optional: false,
                ..
            } => fast_infallible(body, next)?,
            FastNode::Group { optional: true, .. } | FastNode::Loop { min: 0, .. } => None,
            // The executor takes the first alternative that matches: one that cannot
            // fail, or single-unit alternatives covering every possible next unit
            // together with a `$` alternative for the end.
            FastNode::Alternation { alternatives } => {
                let mut covered = FastClass::empty();
                let mut ends = false;
                let mut always = false;
                for FastAlternative { body, .. } in alternatives.iter() {
                    match body.as_ref() {
                        [FastNode::Literal(literal)] if literal.len() == 1 => {
                            covered = covered.union(&FastClass::unit(literal[0]));
                        }
                        [FastNode::Repeat { class, min: 1, .. }] => {
                            covered = covered.union(class);
                        }
                        [FastNode::End] => ends = true,
                        _ => always |= fast_infallible(body, next.clone()).is_some(),
                    }
                }
                let units_covered = next
                    .as_ref()
                    .is_some_and(|units| !units.intersects(&covered.complement()));
                if !always && !(ends && units_covered) {
                    return None;
                }
                None
            }
            FastNode::End => match next {
                Some(units) if units.is_empty() => Some(units),
                _ => return None,
            },
            FastNode::EndOrClass(class) => match next {
                Some(units) if !units.intersects(&class.complement()) => Some(units),
                _ => return None,
            },
            _ => return None,
        };
    }
    Some(next)
}

/// If the earlier branch succeeds, a match of the later branch has to end before
/// its first mandatory unit outside the later branch's alphabet. Up through that
/// unit the earlier branch consumes no possible first unit of the continuation.
/// At the shorter endpoint the continuation therefore cannot consume, assert its
/// end-or-class boundary, or reach end of input. An unconditional empty suffix
/// can also succeed after the longer branch.
fn longer_branch_commits(earlier: &[FastNode], later: &[FastNode], follow: &FastClass) -> bool {
    // Each union merges the accumulated non-Latin-1 ranges again.
    if later.len() > 8 {
        return false;
    }
    let mut alphabet = FastClass::empty();
    for node in later {
        match node {
            FastNode::Repeat { class, .. } => alphabet = alphabet.union(class),
            FastNode::Literal(units) if units.len() == 1 => {
                alphabet = alphabet.union(&FastClass::unit(units[0]));
            }
            _ => return false,
        }
    }
    for node in earlier {
        match node {
            FastNode::Repeat { class, min, .. } => {
                if class.intersects(follow) {
                    return false;
                }
                if *min > 0 && !class.intersects(&alphabet) {
                    return true;
                }
            }
            FastNode::Literal(units) => {
                for &unit in units.iter() {
                    if follow.contains(unit) {
                        return false;
                    }
                    if !alphabet.contains(unit) {
                        return true;
                    }
                }
            }
            _ => return false,
        }
    }
    false
}

/// A prefix of optional runs ending in an unbounded greedy class can absorb
/// additional leading units of that class without changing where the rest starts.
/// Any units displaced from a bounded run must also fit in the unbounded run.
fn absorbing_prefix<'a>(
    nodes: &'a [FastNode],
    mut tail: Option<&'a FastClass>,
) -> Option<&'a FastClass> {
    for node in nodes.iter().rev() {
        tail = match node {
            FastNode::Repeat {
                class,
                min: 0,
                max: u32::MAX,
                lazy: false,
            } => Some(class),
            FastNode::Repeat {
                class,
                min: 0,
                lazy: false,
                ..
            } => tail.filter(|sink| class.is_subset_of(sink)),
            FastNode::Group {
                body,
                optional: false,
                ..
            } => absorbing_prefix(body, tail),
            _ => None,
        };
    }
    tail
}

/// Greedy matching equals ECMAScript backtracking when no quantified class shares a unit
/// with what can follow it: a backtracking engine would only retry shorter runs, and the
/// continuation can neither consume a unit of the run nor end the match inside it. An
/// optional group or a loop needs the same disjointness and a body that always consumes,
/// so skipping it or stopping earlier cannot succeed where taking it failed. Alternatives
/// with disjoint first units cannot compete. Overlapping branches may commit when
/// the shorter endpoint cannot start the continuation, or when the match ends here.
///
/// A lazy repeat stops at the first count after which the continuation matches. Under the
/// same disjointness the continuation cannot match inside the run when it has to consume a
/// unit or reach `$` first (`outer_end` describes what follows the enclosing sequence), so
/// the lazy repeat stops where the greedy one does. A terminal end-or-class
/// lookahead contributes its tested class to the continuation: overlap declines
/// the plan because the assertion could succeed before the run ends.
///
/// A greedy repeat may overlap its continuation when that continuation cannot fail
/// (`fast_infallible`, with `rest_infallible` covering what follows the enclosing
/// sequence): the backtracking engine then keeps the longest run as well.
fn fast_nodes_are_greedy_safe<'a>(
    nodes: &'a [FastNode],
    outer: &FastClass,
    outer_end: FastFirstEnd,
    terminal: bool,
    rest_infallible: bool,
    mut absorber: Option<&'a FastClass>,
) -> bool {
    for (index, node) in nodes.iter().enumerate().rev() {
        let follow = fast_follow(&nodes[index + 1..], outer);
        let follow_end = match fast_first(&nodes[index + 1..]).1 {
            FastFirstEnd::Nullable => outer_end,
            end => end,
        };
        let ends_match = terminal && index + 1 == nodes.len();
        let body_rest_infallible =
            rest_infallible && fast_infallible(&nodes[index + 1..], None).is_some();
        match node {
            FastNode::Repeat {
                class,
                min,
                max,
                lazy,
            } if min != max
                && (class.intersects(&follow)
                    || (*lazy && follow_end == FastFirstEnd::Nullable)) =>
            {
                let next = (*max == u32::MAX).then(|| class.complement());
                if *lazy
                    || (!absorber.is_some_and(|sink| class.is_subset_of(sink))
                        && (!rest_infallible
                            || fast_infallible(&nodes[index + 1..], next).is_none()))
                {
                    return false;
                }
            }
            FastNode::Group { body, optional, .. } => {
                if *optional {
                    let (first, end) = fast_first(body);
                    if end != FastFirstEnd::Consumes || first.intersects(&follow) {
                        return false;
                    }
                }
                if !fast_nodes_are_greedy_safe(
                    body,
                    &follow,
                    follow_end,
                    ends_match,
                    body_rest_infallible,
                    absorber,
                ) {
                    return false;
                }
            }
            FastNode::Alternation { alternatives } => {
                let mut seen = FastClass::empty();
                for (index, FastAlternative { body, .. }) in alternatives.iter().enumerate() {
                    let (first, end) = fast_first(body);
                    if !ends_match {
                        if end == FastFirstEnd::Nullable {
                            return false;
                        }
                        // Limit the number of branch pairs examined during compilation.
                        if first.intersects(&seen)
                            && (alternatives.len() > 8
                                || !alternatives[..index].iter().all(
                                    |FastAlternative { body: prior, .. }| {
                                        !first.intersects(&fast_first(prior).0)
                                            || longer_branch_commits(prior, body, &follow)
                                    },
                                ))
                        {
                            return false;
                        }
                    }
                    if !fast_nodes_are_greedy_safe(
                        body,
                        &follow,
                        follow_end,
                        ends_match,
                        body_rest_infallible,
                        absorber,
                    ) {
                        return false;
                    }
                    seen = seen.union(&first);
                }
            }
            FastNode::Loop { body, min, max } => {
                let (first, end) = fast_first(body);
                if end != FastFirstEnd::Consumes
                    || (min != max && first.intersects(&follow))
                    || !fast_nodes_are_greedy_safe(
                        body,
                        &first.union(&follow),
                        FastFirstEnd::Nullable,
                        false,
                        false,
                        None,
                    )
                {
                    return false;
                }
            }
            _ => {}
        }
        absorber = absorbing_prefix(core::slice::from_ref(node), absorber);
    }
    true
}

const FAST_REPEAT_LIMIT: u32 = 0xffff;

/// Recursive-descent reader for the allocation-free subset: literals, escapes, classes,
/// quantifiers, groups, disjoint alternatives, a leading `^`, `$`, and a terminal
/// end-or-unit lookahead. Constructs requiring backtracking decline the plan.
struct FastParser<'a> {
    units: &'a [u16],
    position: usize,
    capture_count: usize,
    /// Under `i` without `u`, Canonicalize never maps a non-ASCII unit to ASCII, so an
    /// ASCII-only pattern matches as if its letters stood for both cases.
    fold_ascii_case: bool,
    multiline: bool,
    unicode: bool,
    /// `v` mode: classes are `ClassSetExpression`s with nesting and set operators.
    unicode_sets: bool,
    /// Groups open around the current position.
    depth: usize,
}

fn fast_fold_ascii_ranges(ranges: &mut Vec<(u16, u16)>) {
    let mut swapped = Vec::new();
    for &(first, last) in ranges.iter() {
        let (upper_first, upper_last) = (first.max(0x41), last.min(0x5a));
        if upper_first <= upper_last {
            swapped.push((upper_first + 0x20, upper_last + 0x20));
        }
        let (lower_first, lower_last) = (first.max(0x61), last.min(0x7a));
        if lower_first <= lower_last {
            swapped.push((lower_first - 0x20, lower_last - 0x20));
        }
    }
    ranges.extend(swapped);
}

enum FastAtom {
    Unit(u16),
    Pair([u16; 2]),
    Class(FastClass),
    Group(FastNode),
    End,
    EndOrClass(FastClass),
}

const MAX_CODE_POINT: u32 = 0x10_ffff;

/// One `ClassSetOperand` of a `v`-mode class, as sorted disjoint code point ranges
/// unless it is a single character, which may still start a range.
enum ClassSetOperand {
    Character(u32),
    Set(Vec<(u32, u32)>),
}

impl ClassSetOperand {
    fn into_ranges(self) -> Vec<(u32, u32)> {
        match self {
            Self::Character(code_point) => vec![(code_point, code_point)],
            Self::Set(ranges) => ranges,
        }
    }
}

fn code_point_ranges(mut ranges: Vec<(u32, u32)>) -> Vec<(u32, u32)> {
    ranges.sort_unstable();
    let mut merged: Vec<(u32, u32)> = Vec::with_capacity(ranges.len());
    for (first, last) in ranges {
        match merged.last_mut() {
            Some(previous) if first <= previous.1 + 1 => previous.1 = previous.1.max(last),
            _ => merged.push((first, last)),
        }
    }
    merged
}

fn code_point_complement(ranges: &[(u32, u32)]) -> Vec<(u32, u32)> {
    let mut complement = Vec::with_capacity(ranges.len() + 1);
    let mut next = 0;
    for &(first, last) in ranges {
        if first > next {
            complement.push((next, first - 1));
        }
        next = last + 1;
    }
    if next <= MAX_CODE_POINT {
        complement.push((next, MAX_CODE_POINT));
    }
    complement
}

fn code_point_intersection(left: &[(u32, u32)], right: &[(u32, u32)]) -> Vec<(u32, u32)> {
    let mut shared = Vec::new();
    let (mut l, mut r) = (0, 0);
    while l < left.len() && r < right.len() {
        let (first, last) = (left[l].0.max(right[r].0), left[l].1.min(right[r].1));
        if first <= last {
            shared.push((first, last));
        }
        if left[l].1 < right[r].1 {
            l += 1;
        } else {
            r += 1;
        }
    }
    shared
}

fn fast_shorthand_ranges(unit: u16) -> Option<(Vec<(u16, u16)>, bool)> {
    let digits = vec![(0x30, 0x39)];
    let word = vec![(0x30, 0x39), (0x41, 0x5a), (0x5f, 0x5f), (0x61, 0x7a)];
    let space = vec![
        (0x09, 0x0d),
        (0x20, 0x20),
        (0xa0, 0xa0),
        (0x1680, 0x1680),
        (0x2000, 0x200a),
        (0x2028, 0x2029),
        (0x202f, 0x202f),
        (0x205f, 0x205f),
        (0x3000, 0x3000),
        (0xfeff, 0xfeff),
    ];
    match unit {
        0x64 => Some((digits, false)), // d
        0x44 => Some((digits, true)),  // D
        0x77 => Some((word, false)),   // w
        0x57 => Some((word, true)),    // W
        0x73 => Some((space, false)),  // s
        0x53 => Some((space, true)),   // S
        _ => None,
    }
}

impl FastParser<'_> {
    fn peek(&self) -> Option<u16> {
        self.units.get(self.position).copied()
    }

    fn hex(&mut self, digits: usize) -> Option<u16> {
        let mut value = 0u32;
        for _ in 0..digits {
            let digit = char::from_u32(u32::from(self.peek()?))?.to_digit(16)?;
            value = value * 16 + digit;
            self.position += 1;
        }
        Some(value as u16)
    }

    /// A single-unit escape after the backslash, shared by atoms and class members.
    fn escaped_unit(&mut self, unit: u16) -> Option<u16> {
        match unit {
            0x74 => Some(0x09), // t
            0x6e => Some(0x0a), // n
            0x76 => Some(0x0b), // v
            0x66 => Some(0x0c), // f
            0x72 => Some(0x0d), // r
            0x30 if !self
                .peek()
                .is_some_and(|next| (0x30..=0x39).contains(&next)) =>
            {
                Some(0)
            }
            0x78 => self.hex(2),
            0x75 => self.hex(4),
            _ if unit < 0x80 && b"^$\\.*+?()[]{}|/-".contains(&(unit as u8)) => Some(unit),
            _ => None,
        }
    }

    fn class(&mut self) -> Option<FastClass> {
        let negate = self.peek() == Some(u16::from(b'^'));
        if negate {
            // A negated BMP class includes astral code points even when it excludes
            // every surrogate. Its complement cannot be represented in a unit bitmap.
            if self.unicode {
                return None;
            }
            self.position += 1;
        }
        let mut ranges = Vec::new();
        let mut members = 0;
        loop {
            let unit = self.peek()?;
            self.position += 1;
            if unit == u16::from(b']') {
                break;
            }
            members += 1;
            let first = if unit == u16::from(b'\\') {
                let escaped = self.peek()?;
                self.position += 1;
                if let Some((shorthand, false)) = fast_shorthand_ranges(escaped) {
                    ranges.extend(shorthand);
                    continue;
                }
                self.escaped_unit(escaped)?
            } else {
                unit
            };
            let is_range = self.peek() == Some(u16::from(b'-'))
                && self.units.get(self.position + 1) != Some(&u16::from(b']'))
                && self.position + 1 < self.units.len();
            if !is_range {
                if self.fold_ascii_case && first >= 0x80 {
                    return None;
                }
                ranges.push((first, first));
                continue;
            }
            self.position += 1;
            let unit = self.peek()?;
            self.position += 1;
            let last = if unit == u16::from(b'\\') {
                let escaped = self.peek()?;
                self.position += 1;
                if fast_shorthand_ranges(escaped).is_some() {
                    return None;
                }
                self.escaped_unit(escaped)?
            } else {
                unit
            };
            if first > last || (self.fold_ascii_case && last >= 0x80) {
                return None;
            }
            ranges.push((first, last));
        }
        if self.fold_ascii_case {
            fast_fold_ascii_ranges(&mut ranges);
        }
        (negate || members > 0).then(|| FastClass::from_ranges(ranges, negate))
    }

    /// A `v`-mode class after its `[`. Nesting, `&&` and `--` are evaluated here,
    /// once per compiled pattern, so the plan matches the result as an ordinary
    /// unit class. A set with astral members has no unit class and declines; the
    /// atom rejects surrogate members as for `u` classes.
    fn set_class(&mut self) -> Option<FastClass> {
        let set = self.class_set_contents()?;
        if set.is_empty() || set.last()?.1 > 0xffff {
            return None;
        }
        let ranges = set
            .into_iter()
            .map(|(first, last)| (first as u16, last as u16))
            .collect();
        Some(FastClass::from_ranges(ranges, false))
    }

    /// The `ClassContents` of a `v`-mode class through its closing `]`, as exact
    /// code point ranges. Regress has validated the syntax, so an operator after
    /// the first operand fixes the expression kind for the whole class.
    fn class_set_contents(&mut self) -> Option<Vec<(u32, u32)>> {
        let negate = self.peek() == Some(u16::from(b'^'));
        if negate {
            self.position += 1;
        }
        let mut set = Vec::new();
        if self.peek()? != u16::from(b']') {
            let first = self.class_set_operand()?;
            let operator: Option<[u16; 2]> = match self.units.get(self.position..) {
                Some([0x26, 0x26, ..]) => Some([0x26, 0x26]), // &&
                Some([0x2d, 0x2d, ..]) => Some([0x2d, 0x2d]), // --
                _ => None,
            };
            if let Some(operator) = operator {
                set = first.into_ranges();
                while self.peek()? != u16::from(b']') {
                    if self.units.get(self.position..self.position + 2) != Some(&operator) {
                        return None;
                    }
                    self.position += 2;
                    let operand = self.class_set_operand()?.into_ranges();
                    set = if operator[0] == 0x26 {
                        code_point_intersection(&set, &operand)
                    } else {
                        code_point_intersection(&set, &code_point_complement(&operand))
                    };
                }
            } else {
                let mut members = Vec::new();
                let mut operand = first;
                loop {
                    match operand {
                        ClassSetOperand::Character(first)
                            if self.peek() == Some(u16::from(b'-')) =>
                        {
                            self.position += 1;
                            let ClassSetOperand::Character(last) = self.class_set_operand()? else {
                                return None;
                            };
                            if first > last {
                                return None;
                            }
                            members.push((first, last));
                        }
                        operand => members.extend(operand.into_ranges()),
                    }
                    if self.peek()? == u16::from(b']') {
                        break;
                    }
                    operand = self.class_set_operand()?;
                }
                set = code_point_ranges(members);
            }
        }
        self.position += 1;
        Some(if negate {
            code_point_complement(&set)
        } else {
            set
        })
    }

    fn class_set_operand(&mut self) -> Option<ClassSetOperand> {
        let unit = self.peek()?;
        self.position += 1;
        Some(match unit {
            0x5b => ClassSetOperand::Set(self.class_set_contents()?), // [
            0x5c => {
                let escaped = self.peek()?;
                self.position += 1;
                if let Some((ranges, negate)) = fast_shorthand_ranges(escaped) {
                    let ranges = code_point_ranges(
                        ranges
                            .into_iter()
                            .map(|(first, last)| (u32::from(first), u32::from(last)))
                            .collect(),
                    );
                    ClassSetOperand::Set(if negate {
                        code_point_complement(&ranges)
                    } else {
                        ranges
                    })
                } else if escaped == u16::from(b'q') {
                    ClassSetOperand::Set(self.class_string_disjunction()?)
                } else {
                    ClassSetOperand::Character(self.class_set_escape(escaped)?)
                }
            }
            // The remaining ClassSetSyntaxCharacters never stand for themselves.
            0x28 | 0x29 | 0x2d | 0x2f | 0x5d | 0x7b | 0x7c | 0x7d => return None,
            _ => ClassSetOperand::Character(self.source_code_point(unit)),
        })
    }

    /// `\q{...}` after its `q`. An alternative of one code point is an ordinary
    /// member; longer strings match longest first and the empty string matches
    /// without consuming, neither of which a unit class can express.
    fn class_string_disjunction(&mut self) -> Option<Vec<(u32, u32)>> {
        if self.peek()? != 0x7b {
            return None;
        }
        self.position += 1;
        let mut members = Vec::new();
        loop {
            let unit = self.peek()?;
            self.position += 1;
            let member = match unit {
                0x5c => {
                    let escaped = self.peek()?;
                    self.position += 1;
                    self.class_set_escape(escaped)?
                }
                0x7c | 0x7d => return None,
                _ => self.source_code_point(unit),
            };
            members.push((member, member));
            match self.peek()? {
                0x7c => self.position += 1,
                0x7d => {
                    self.position += 1;
                    return Some(code_point_ranges(members));
                }
                _ => return None,
            }
        }
    }

    /// A `ClassSetCharacter` escape after its backslash.
    fn class_set_escape(&mut self, escaped: u16) -> Option<u32> {
        match escaped {
            0x62 => Some(0x08), // b
            0x75 => match self.unicode_escape_atom()? {
                FastAtom::Unit(unit) => Some(u32::from(unit)),
                FastAtom::Pair([lead, trail]) => {
                    Some(0x10000 + ((u32::from(lead) - 0xd800) << 10) + (u32::from(trail) - 0xdc00))
                }
                _ => None,
            },
            // ClassSetReservedPunctuator
            _ if escaped < 0x80 && b"&-!#%,:;<=>@`~".contains(&(escaped as u8)) => {
                Some(u32::from(escaped))
            }
            _ => self.escaped_unit(escaped).map(u32::from),
        }
    }

    /// The code point that starts with the consumed `unit`; Unicode mode reads a
    /// surrogate pair in the pattern source as one character.
    fn source_code_point(&mut self, unit: u16) -> u32 {
        if let (0xd800..=0xdbff, Some(trail @ 0xdc00..=0xdfff)) = (unit, self.peek()) {
            self.position += 1;
            return 0x10000 + ((u32::from(unit) - 0xd800) << 10) + (u32::from(trail) - 0xdc00);
        }
        u32::from(unit)
    }

    /// The bounds of a quantifier after an atom and whether it is lazy.
    fn quantifier(&mut self) -> Option<Option<(u32, u32, bool)>> {
        let bounds = match self.peek() {
            Some(0x2a) => (0, u32::MAX), // *
            Some(0x2b) => (1, u32::MAX), // +
            Some(0x3f) => (0, 1),        // ?
            Some(0x7b) => {
                // {
                self.position += 1;
                let min = self.number()?;
                let max = if self.peek() == Some(u16::from(b',')) {
                    self.position += 1;
                    if self.peek() == Some(u16::from(b'}')) {
                        u32::MAX
                    } else {
                        self.number()?
                    }
                } else {
                    min
                };
                if self.peek() != Some(u16::from(b'}')) || min > max {
                    return None;
                }
                (min, max)
            }
            _ => return Some(None),
        };
        self.position += 1;
        let lazy = self.peek() == Some(u16::from(b'?'));
        if lazy {
            self.position += 1;
        }
        Some(Some((bounds.0, bounds.1, lazy)))
    }

    fn number(&mut self) -> Option<u32> {
        let start = self.position;
        let mut value = 0u32;
        while let Some(digit @ 0x30..=0x39) = self.peek() {
            value = value * 10 + u32::from(digit - 0x30);
            if value > FAST_REPEAT_LIMIT {
                return None;
            }
            self.position += 1;
        }
        (self.position > start).then_some(value)
    }

    fn unicode_escape_atom(&mut self) -> Option<FastAtom> {
        if self.peek() == Some(0x7b) {
            self.position += 1;
            let mut value = u32::from(self.hex(1)?);
            while self.peek()? != 0x7d {
                value = value
                    .checked_mul(16)?
                    .checked_add(u32::from(self.hex(1)?))?;
            }
            self.position += 1;
            let mut pair = [0; 2];
            return Some(match char::from_u32(value)?.encode_utf16(&mut pair) {
                [unit] => FastAtom::Unit(*unit),
                _ => FastAtom::Pair(pair),
            });
        }
        let lead = self.hex(4)?;
        // Only adjacent fixed-width escapes form one escaped surrogate pair in
        // Unicode mode. Mixing braced escapes or raw units keeps the atoms separate.
        if (0xd800..=0xdbff).contains(&lead)
            && self.units.get(self.position..self.position + 2) == Some(&[0x5c, 0x75])
        {
            self.position += 2;
            let trail = self.hex(4)?;
            return (0xdc00..=0xdfff)
                .contains(&trail)
                .then_some(FastAtom::Pair([lead, trail]));
        }
        Some(FastAtom::Unit(lead))
    }

    fn atom(&mut self, unit: u16) -> Option<FastAtom> {
        let atom = match unit {
            0x24 if !self.multiline => FastAtom::End, // $
            0x24 => return None,
            0x2e => FastAtom::Class(FastClass::from_ranges(
                vec![(0x0a, 0x0a), (0x0d, 0x0d), (0x2028, 0x2029)],
                true,
            )),
            0x5b if self.unicode_sets => FastAtom::Class(self.set_class()?), // [
            0x5b => FastAtom::Class(self.class()?),
            0x5c => {
                let escaped = self.peek()?;
                self.position += 1;
                if self.unicode && escaped == 0x75 {
                    self.unicode_escape_atom()?
                } else if let Some((ranges, negate)) = fast_shorthand_ranges(escaped) {
                    FastAtom::Class(FastClass::from_ranges(ranges, negate))
                } else {
                    FastAtom::Unit(self.escaped_unit(escaped)?)
                }
            }
            0x28 => {
                // With no captures and only one-unit alternatives, this assertion
                // succeeds exactly at end of input or before a unit of its class.
                if !self.multiline
                    && self.units.get(self.position..self.position + 4)
                        == Some(&[0x3f, 0x3d, 0x24, 0x7c])
                {
                    self.position += 4;
                    let unit = self.peek()?;
                    self.position += 1;
                    let class = match self.atom(unit)? {
                        FastAtom::Unit(unit) => {
                            if self.fold_ascii_case && unit >= 0x80 {
                                return None;
                            }
                            let mut ranges = vec![(unit, unit)];
                            if self.fold_ascii_case {
                                fast_fold_ascii_ranges(&mut ranges);
                            }
                            FastClass::from_ranges(ranges, false)
                        }
                        FastAtom::Class(class) => class,
                        _ => return None,
                    };
                    if self.peek() != Some(0x29) || self.position + 1 != self.units.len() {
                        return None;
                    }
                    self.position += 1;
                    return Some(FastAtom::EndOrClass(class));
                }
                let capture = if self.peek() == Some(u16::from(b'?')) {
                    match self.units.get(self.position + 1).copied()? {
                        0x3a => {
                            self.position += 2;
                            None
                        }
                        0x3c => {
                            self.position += 2;
                            if matches!(self.peek()?, 0x3d | 0x21) {
                                return None;
                            }
                            // Regress has validated the name; execution only needs its
                            // numeric capture. Names are read from compiled metadata.
                            while self.peek()? != u16::from(b'>') {
                                self.position += 1;
                            }
                            self.position += 1;
                            Some(self.next_capture()?)
                        }
                        _ => return None,
                    }
                } else {
                    Some(self.next_capture()?)
                };
                let inner_start = self.capture_count;
                self.depth += 1;
                let body = self.alternation()?;
                self.depth -= 1;
                if self.peek() != Some(u16::from(b')')) {
                    return None;
                }
                self.position += 1;
                FastAtom::Group(FastNode::Group {
                    body: body.into(),
                    capture,
                    inner: capture.unwrap_or(inner_start)..self.capture_count,
                    optional: false,
                })
            }
            0x5e | 0x2a | 0x2b | 0x3f | 0x7b | 0x7d | 0x5d | 0x7c | 0x29 => return None,
            0xd800..=0xdbff if self.unicode => {
                let trail = self.peek()?;
                if !(0xdc00..=0xdfff).contains(&trail) {
                    return None;
                }
                self.position += 1;
                FastAtom::Pair([unit, trail])
            }
            _ => FastAtom::Unit(unit),
        };
        // A unit plan can consume an astral scalar as an exact pair, but no
        // atom may consume a lone half or let a quantifier split a pair.
        if self.unicode {
            match &atom {
                FastAtom::Unit(u) if (0xd800..=0xdfff).contains(u) => return None,
                FastAtom::Class(class) if class.intersects_surrogates() => return None,
                _ => {}
            }
        }
        Some(atom)
    }

    /// The lookbehinds at the parser's position whose bodies are single-unit atoms
    /// without quantifiers or groups.
    fn leading_lookbehinds(&mut self) -> Option<Vec<FastBehind>> {
        let mut assertions = Vec::new();
        while let Some(&[0x28, 0x3f, 0x3c, kind @ (0x3d | 0x21)]) =
            self.units.get(self.position..self.position + 4)
        {
            self.position += 4;
            self.depth += 1;
            let body = self.sequence()?;
            self.depth -= 1;
            if self.peek() != Some(u16::from(b')')) {
                return None;
            }
            self.position += 1;
            let mut units = Vec::new();
            for node in body {
                match node {
                    FastNode::Literal(literal) => units.extend(
                        literal
                            .iter()
                            .map(|unit| FastClass::from_ranges(vec![(*unit, *unit)], false)),
                    ),
                    FastNode::Repeat {
                        class,
                        min: 1,
                        max: 1,
                        ..
                    } => units.push(class),
                    _ => return None,
                }
            }
            assertions.push(FastBehind {
                units: units.into(),
                negate: kind == 0x21,
            });
        }
        Some(assertions)
    }

    fn next_capture(&mut self) -> Option<usize> {
        (self.capture_count < FAST_CAPTURE_CAPACITY).then(|| {
            self.capture_count += 1;
            self.capture_count - 1
        })
    }

    fn alternation(&mut self) -> Option<Vec<FastNode>> {
        let mut alternatives = Vec::new();
        loop {
            let inner_start = self.capture_count;
            let body = self.sequence()?;
            alternatives.push(FastAlternative::new(
                body.into_boxed_slice(),
                inner_start..self.capture_count,
            ));
            if self.peek() != Some(u16::from(b'|')) {
                break;
            }
            self.position += 1;
            if self.depth == 0 && self.units.first() == Some(&u16::from(b'^')) {
                // A leading anchor binds to its own alternative. Hoist it only
                // when every top-level alternative explicitly starts with it.
                if self.peek() != Some(u16::from(b'^')) {
                    return None;
                }
                self.position += 1;
            }
        }
        if alternatives.len() == 1 {
            return alternatives.pop().map(|only| only.body.into_vec());
        }
        Some(vec![FastNode::Alternation {
            alternatives: alternatives.into(),
        }])
    }

    fn sequence(&mut self) -> Option<Vec<FastNode>> {
        let mut nodes: Vec<FastNode> = Vec::new();
        let mut literal: Vec<u16> = Vec::new();
        while let Some(unit) = self.peek() {
            if unit == u16::from(b')') || unit == u16::from(b'|') {
                break;
            }
            self.position += 1;
            let atom = self.atom(unit)?;
            let quantifier = self.quantifier()?;
            let folds = match atom {
                FastAtom::Unit(unit) if self.fold_ascii_case => {
                    if unit >= 0x80 {
                        return None;
                    }
                    (unit as u8).is_ascii_alphabetic()
                }
                _ => false,
            };
            let node = match (atom, quantifier) {
                (FastAtom::Unit(unit), None) if !folds => {
                    literal.push(unit);
                    continue;
                }
                (FastAtom::Pair(pair), None) => {
                    literal.extend(pair);
                    continue;
                }
                (FastAtom::Pair(pair), Some((min, max, false))) => FastNode::Loop {
                    body: Box::new([FastNode::Literal(Box::new(pair))]),
                    min,
                    max,
                },
                (FastAtom::Unit(unit), bounds) => {
                    let mut ranges = vec![(unit, unit)];
                    if folds {
                        fast_fold_ascii_ranges(&mut ranges);
                    }
                    let (min, max, lazy) = bounds.unwrap_or((1, 1, false));
                    FastNode::Repeat {
                        class: FastClass::from_ranges(ranges, false),
                        min,
                        max,
                        lazy,
                    }
                }
                (FastAtom::Class(class), bounds) => {
                    let (min, max, lazy) = bounds.unwrap_or((1, 1, false));
                    FastNode::Repeat {
                        class,
                        min,
                        max,
                        lazy,
                    }
                }
                // A non-capturing group matches as its body does, and inlining it
                // spares the executor a nested walk.
                (
                    FastAtom::Group(FastNode::Group {
                        body,
                        capture: None,
                        optional: false,
                        ..
                    }),
                    None,
                ) => {
                    if !literal.is_empty() {
                        nodes.push(FastNode::Literal(core::mem::take(&mut literal).into()));
                    }
                    nodes.extend(body.into_vec());
                    continue;
                }
                (FastAtom::Group(group), None) => group,
                (
                    FastAtom::Group(FastNode::Group {
                        body,
                        capture,
                        inner,
                        ..
                    }),
                    Some((0, 1, false)),
                ) => FastNode::Group {
                    body,
                    capture,
                    inner,
                    optional: true,
                },
                (
                    FastAtom::Group(FastNode::Group {
                        body,
                        capture: None,
                        inner,
                        ..
                    }),
                    Some((min, max, false)),
                ) if inner.is_empty() => FastNode::Loop { body, min, max },
                (FastAtom::End, None) => FastNode::End,
                (FastAtom::EndOrClass(class), None) => FastNode::EndOrClass(class),
                _ => return None,
            };
            if !literal.is_empty() {
                nodes.push(FastNode::Literal(core::mem::take(&mut literal).into()));
            }
            nodes.push(node);
        }
        if !literal.is_empty() {
            nodes.push(FastNode::Literal(literal.into()));
        }
        Some(nodes)
    }
}

const MAX_LINEAR_OPS: usize = 256;
const SELECT_CONSUMES_UNIT: u16 = 1 << 15;

/// First-unit dispatch commits only when every arm consumes and no other arm can
/// start with the same unit. The branch then shares the sequence's failure exit.
fn linear_choice(alternatives: &[FastAlternative], ops: &mut Vec<FastLinearOp>) -> Option<()> {
    const MAX_WIDTH: usize = 64;
    let mut keys = [(0, 0); MAX_WIDTH];
    let keys = keys.get_mut(..alternatives.len())?;
    let mut first = u16::MAX;
    let mut last = 0;
    for (alternative, key) in alternatives.iter().zip(&mut *keys) {
        *key = alternative.first.as_ref()?.single_range()?;
        first = first.min(key.0);
        last = last.max(key.1);
    }
    let width = usize::from(last - first) + 1;
    let mut targets = [u16::MAX; MAX_WIDTH];
    let targets = targets.get_mut(..width)?;
    let select = ops.len();
    ops.push(FastLinearOp::End);
    let mut jumps = [0; MAX_WIDTH];
    for (index, (alternative, &(from, to))) in alternatives.iter().zip(keys.iter()).enumerate() {
        let entries = &mut targets[usize::from(from - first)..=usize::from(to - first)];
        if entries.iter().any(|entry| *entry != u16::MAX) {
            return None;
        }
        let body = alternative.body.as_ref();
        let rest = match body {
            [FastNode::Literal(units), rest @ ..] if units.len() == 1 => rest,
            [FastNode::Repeat { min: 1, max: 1, .. }, rest @ ..] => rest,
            _ => body,
        };
        let consumes = if body.len() == rest.len() {
            0
        } else {
            SELECT_CONSUMES_UNIT
        };
        entries.fill(ops.len() as u16 | consumes);
        linear_program(rest, ops)?;
        if index + 1 < alternatives.len() {
            jumps[index] = ops.len();
            ops.push(FastLinearOp::End);
        }
    }
    let end = ops.len() as u16;
    for &jump in &jumps[..alternatives.len() - 1] {
        ops[jump] = FastLinearOp::Jump(end);
    }
    ops[select] = FastLinearOp::Select {
        first,
        targets: targets.into(),
    };
    Some(())
}

fn linear_program(nodes: &[FastNode], ops: &mut Vec<FastLinearOp>) -> Option<()> {
    for node in nodes {
        if ops.len() >= MAX_LINEAR_OPS {
            return None;
        }
        match node {
            FastNode::Literal(literal) => ops.push(FastLinearOp::Literal(literal.clone())),
            FastNode::Repeat {
                class, min, max, ..
            } => {
                let (first, last) = class.single_range()?;
                ops.push(FastLinearOp::Repeat {
                    first,
                    last,
                    min: *min,
                    max: *max,
                    capture: None,
                });
            }
            FastNode::Group {
                body,
                capture: Some(capture),
                optional: false,
                ..
            } => {
                let start = ops.len();
                ops.push(FastLinearOp::CaptureStart(*capture as u8));
                linear_program(body, ops)?;
                if let [FastLinearOp::Repeat {
                    capture: slot @ None,
                    ..
                }] = &mut ops[start + 1..]
                {
                    *slot = Some(*capture as u8);
                    // A single repeat cannot contain any instruction targeting this entry.
                    let repeat = ops.pop().expect("repeat is present");
                    ops[start] = repeat;
                } else {
                    ops.push(FastLinearOp::CaptureEnd(*capture as u8));
                }
            }
            FastNode::Group {
                body,
                capture: None,
                optional: false,
                ..
            } => linear_program(body, ops)?,
            FastNode::Group {
                body,
                capture,
                inner,
                optional: true,
            } => {
                let (first, end) = fast_first(body);
                if end != FastFirstEnd::Consumes {
                    return None;
                }
                ops.push(FastLinearOp::Optional {
                    first,
                    body: body.clone(),
                    capture: *capture,
                    inner: inner.clone(),
                });
            }
            FastNode::Alternation { alternatives } => linear_choice(alternatives, ops)?,
            FastNode::End => ops.push(FastLinearOp::End),
            _ => return None,
        }
    }
    (ops.len() <= MAX_LINEAR_OPS).then_some(())
}

fn consumes_through_end(node: &FastNode) -> bool {
    match node {
        FastNode::Repeat {
            class,
            max: u32::MAX,
            lazy: false,
            ..
        } => class.low == [u64::MAX; 4] && class.high.as_ref() == [(256, u16::MAX)],
        FastNode::Group {
            body,
            optional: false,
            ..
        } => body.last().is_some_and(consumes_through_end),
        _ => false,
    }
}

/// Keep the first ordered path through an anchored pattern. A failed trial
/// delegates to the general engine. A successful trial may skip a branch
/// only when it had no possible match at that position.
fn prepare_preferred_path(nodes: &mut [FastNode]) -> Option<()> {
    fn exact(body: &[FastNode]) -> bool {
        fast_nodes_are_greedy_safe(
            body,
            &FastClass::empty(),
            FastFirstEnd::Nullable,
            true,
            true,
            None,
        )
    }
    for node in nodes.iter_mut() {
        match node {
            FastNode::Repeat {
                lazy: true,
                min,
                max,
                ..
            } if min != max => return None,
            FastNode::Group {
                body,
                optional,
                inner,
                ..
            } => {
                if *optional {
                    let (first, end) = fast_first(body);
                    if end != FastFirstEnd::Consumes {
                        return None;
                    }
                    if !exact(body) {
                        prepare_preferred_path(body)?;
                        // A failed greedy attempt inside the group might succeed
                        // after backtracking. Only allow the empty alternative
                        // when its first unit rules out the group altogether.
                        *optional = false;
                        let captures = inner.clone();
                        let group = core::mem::replace(node, FastNode::End);
                        *node = FastNode::Alternation {
                            alternatives: Box::new([
                                FastAlternative::new(Box::new([group]), captures),
                                FastAlternative::new(
                                    Box::new([FastNode::EndOrClass(first.complement())]),
                                    0..0,
                                ),
                            ]),
                        };
                    }
                } else {
                    prepare_preferred_path(body)?;
                }
            }
            FastNode::Alternation { alternatives } => {
                let mut later = FastClass::empty();
                let mut nullable = false;
                for FastAlternative { body, .. } in alternatives.iter_mut().rev() {
                    let (first, end) = fast_first(body);
                    if !exact(body) {
                        // An uncertain earlier branch must never be skipped for a
                        // later success on the same input, including an empty one.
                        if nullable || end != FastFirstEnd::Consumes || first.intersects(&later) {
                            return None;
                        }
                        prepare_preferred_path(body)?;
                    }
                    later = later.union(&first);
                    nullable |= end == FastFirstEnd::Nullable;
                }
            }
            FastNode::Loop { body, .. } => {
                if fast_first(body).1 != FastFirstEnd::Consumes || !exact(body) {
                    return None;
                }
            }
            _ => {}
        }
    }
    Some(())
}

fn fast_leading_run(nodes: &[FastNode]) -> Option<&FastClass> {
    match nodes.first()? {
        FastNode::Repeat {
            class,
            max: u32::MAX,
            ..
        } => Some(class),
        FastNode::Group {
            body,
            optional: false,
            ..
        } => fast_leading_run(body),
        _ => None,
    }
}

fn compile_fast_pattern(units: &[u16], flags: u32) -> Option<FastPattern> {
    let unicode = flags & (FLAG_UNICODE | FLAG_UNICODE_SETS) != 0;
    // Unicode ignore-case canonicalizes through simple case folding, which maps
    // non-ASCII code points such as U+017F onto ASCII letters.
    if units.is_empty() || flags & FLAG_DOT_ALL != 0 || (unicode && flags & FLAG_IGNORE_CASE != 0) {
        return None;
    }
    let anchored_start = units[0] == u16::from(b'^');
    let multiline = flags & FLAG_MULTILINE != 0;
    if multiline && anchored_start {
        return None;
    }
    let mut parser = FastParser {
        units,
        position: usize::from(anchored_start),
        capture_count: 0,
        fold_ascii_case: flags & FLAG_IGNORE_CASE != 0,
        multiline,
        unicode,
        unicode_sets: flags & FLAG_UNICODE_SETS != 0,
        depth: 0,
    };
    let behind = parser.leading_lookbehinds()?;
    // A lookbehind belongs to the top-level alternative it opens, so a pattern that
    // starts with one must continue as a single sequence.
    let mut nodes = if behind.is_empty() {
        parser.alternation()?
    } else {
        parser.sequence()?
    };
    // A greedy run of every code unit first stops at end of input. There, an
    // optional capture-free suffix and an end assertion always succeed without
    // consuming or writing anything, so the engine can never shorten the run.
    let tail = nodes.iter().rposition(|node| match node {
        FastNode::End => false,
        FastNode::Group {
            optional: true,
            inner,
            ..
        } if inner.is_empty() => false,
        _ => true,
    });
    if let Some(last) = tail {
        if last + 1 < nodes.len() && consumes_through_end(&nodes[last]) {
            nodes.truncate(last + 1);
        }
    }
    if parser.position != units.len() || nodes.is_empty() {
        return None;
    }
    let preferred = !fast_nodes_are_greedy_safe(
        &nodes,
        &FastClass::empty(),
        FastFirstEnd::Nullable,
        true,
        true,
        None,
    );
    if preferred {
        if !behind.is_empty() {
            return None;
        }
        // Bound the extra per-group proofs to small whole-input parsers.
        let ends_at_input = |body: &[FastNode]| matches!(body.last(), Some(FastNode::End));
        let anchored_end = match nodes.as_slice() {
            [FastNode::Alternation { alternatives }] => {
                alternatives.iter().all(|only| ends_at_input(&only.body))
            }
            _ => ends_at_input(&nodes),
        };
        // The trial examines a single whole-input parse; misses, including
        // competing captures, go through the backtracking engine.
        if !anchored_start || !anchored_end || units.len() > 1024 {
            return None;
        }
        prepare_preferred_path(&mut nodes)?;
        return Some(FastPattern {
            preferred,
            anchored_start,
            leading_unit: None,
            behind: Box::new([]),
            capture_count: parser.capture_count,
            program: FastProgram::Tree(nodes.into()),
            first: None,
            leading_run: None,
            prefix: Box::new([]),
            plan_offset: 0,
        });
    }
    let first = match fast_first(&nodes) {
        (first, FastFirstEnd::Consumes) => Some(first),
        _ => None,
    };
    // A lookbehind before the run does tell its starts apart.
    let leading_run = if behind.is_empty() {
        fast_leading_run(&nodes).cloned()
    } else {
        None
    };
    // If the second unit is rarer, scanning it finds the same candidates in
    // order and only loads the predecessor where there can be a match.
    let search_second = !anchored_start
        && behind.is_empty()
        && matches!(nodes.as_slice(), [
        FastNode::Repeat { class: first, min: 1, max: 1, .. },
        FastNode::Repeat { class: second, min: 1, max: 1, .. },
    ] if second.high.is_empty() && first.low.iter().map(|word| word.count_ones()).sum::<u32>() >=
        4 * second.low.iter().map(|word| word.count_ones()).sum::<u32>());
    let mut prefix = Vec::new();
    fast_prefix(&nodes, &mut prefix);
    let plan_offset = if anchored_start {
        strip_prefix(&mut nodes, prefix.len())
    } else {
        0
    };
    // Capture fusion pays for the program dispatch. Capture-free plans keep the
    // tree executor, avoiding lowering and dispatch costs when no writes fuse.
    let mut ops = Vec::new();
    let leading_unit = match nodes.first() {
        Some(FastNode::Literal(literal)) => Some(literal[0]),
        _ => None,
    };
    let program = if parser.capture_count > 0 && linear_program(&nodes, &mut ops).is_some() {
        FastProgram::Linear(ops.into())
    } else if behind.is_empty() && plan_offset == 0 {
        match nodes.as_slice() {
            [FastNode::Literal(_)] => {
                let FastNode::Literal(literal) = nodes.pop()? else {
                    unreachable!()
                };
                FastProgram::Literal(literal)
            }
            [FastNode::Repeat {
                min: 1,
                max: u32::MAX,
                ..
            }]
            | [FastNode::Repeat {
                min: 1,
                max: u32::MAX,
                ..
            }, FastNode::End]
                if nodes.len() == 1 || anchored_start =>
            {
                let end = nodes.len() == 2;
                let FastNode::Repeat { class, .. } = nodes.remove(0) else {
                    unreachable!()
                };
                FastProgram::Run {
                    class: Box::new(class),
                    end,
                }
            }
            [FastNode::Repeat { .. }] => {
                let FastNode::Repeat {
                    class, min, max, ..
                } = nodes.pop()?
                else {
                    unreachable!()
                };
                FastProgram::Repeat {
                    class: Box::new(class),
                    min,
                    max,
                }
            }
            [FastNode::EndOrClass(_)] => {
                let FastNode::EndOrClass(class) = nodes.pop()? else {
                    unreachable!()
                };
                FastProgram::EndOrClass(Box::new(class))
            }
            [FastNode::Repeat { .. }, FastNode::Repeat { .. }] if search_second => {
                let FastNode::Repeat { class: second, .. } = nodes.pop()? else {
                    unreachable!()
                };
                let FastNode::Repeat { class: first, .. } = nodes.pop()? else {
                    unreachable!()
                };
                FastProgram::Second(Box::new([first, second]))
            }
            _ => FastProgram::Tree(nodes.into()),
        }
    } else {
        FastProgram::Tree(nodes.into())
    };
    Some(FastPattern {
        preferred,
        anchored_start,
        leading_unit,
        behind: behind.into(),
        program,
        capture_count: parser.capture_count,
        first,
        leading_run,
        prefix: prefix.into(),
        plan_offset,
    })
}

/// What matches byte text without allocating.
enum Bytes {
    Words(Words),
    Units(units::Program),
}

/// A pattern with what matches it. Each part is made when a text first needs it: most patterns
/// only ever see byte text, and making one part takes as long as many searches.
struct BuiltPattern {
    pattern: Box<[u16]>,
    compile_flags: u32,
    /// The parsed pattern, until the general program takes it.
    syntax: RefCell<Option<regress::ir::Regex>>,
    groups: usize,
    /// The index and name of each named group, in the order of the pattern.
    names: Box<[(usize, Box<str>)]>,
    /// None inside for a pattern that only the general program matches.
    bytes: OnceCell<Option<Bytes>>,
    /// The plan that spares UTF-16 text most of the general program.
    fast: OnceCell<Option<FastPattern>>,
    general: OnceCell<Regex>,
}

impl BuiltPattern {
    fn new(pattern: &[u16], compile_flags: u32, syntax: regress::ir::Regex) -> Self {
        let mut groups = 0;
        let mut names = Vec::new();
        regress::ir::walk(false, false, &syntax.node, &mut |node, _| {
            if let regress::ir::Node::CaptureGroup { id, name, .. } = node {
                groups += 1;
                if let Some(name) = name {
                    names.push((usize::from(*id) + 1, name.as_str().into()));
                }
            }
        });
        // A lookbehind holds its parts back to front.
        names.sort_by_key(|&(index, _): &(usize, Box<str>)| index);
        Self {
            pattern: pattern.into(),
            compile_flags,
            syntax: RefCell::new(Some(syntax)),
            groups,
            names: names.into(),
            bytes: OnceCell::new(),
            fast: OnceCell::new(),
            general: OnceCell::new(),
        }
    }

    fn is(&self, pattern: &[u16], compile_flags: u32) -> bool {
        self.compile_flags == compile_flags && self.pattern.as_ref() == pattern
    }

    fn parse(&self) -> regress::ir::Regex {
        parse_pattern(&self.pattern, self.compile_flags).expect("the pattern parsed before")
    }

    fn with_syntax<T>(&self, read: impl FnOnce(&regress::ir::Regex) -> T) -> T {
        read(self.syntax.borrow_mut().get_or_insert_with(|| self.parse()))
    }

    #[inline(always)]
    fn bytes(&self) -> Option<&Bytes> {
        self.bytes.get_or_init(|| self.build_bytes()).as_ref()
    }

    #[cold]
    #[inline(never)]
    fn build_bytes(&self) -> Option<Bytes> {
        self.with_syntax(|syntax| {
            Words::compile(&syntax.node)
                .map(Bytes::Words)
                .or_else(|| units::Program::compile(&syntax.node).map(Bytes::Units))
        })
    }

    #[inline(always)]
    fn fast(&self) -> Option<&FastPattern> {
        self.fast.get_or_init(|| self.build_fast()).as_ref()
    }

    #[cold]
    #[inline(never)]
    fn build_fast(&self) -> Option<FastPattern> {
        compile_fast_pattern(&self.pattern, self.compile_flags).or_else(|| {
            self.with_syntax(|syntax| compile_scalar_pattern(syntax, self.pattern.len()))
        })
    }

    #[inline(always)]
    fn general(&self) -> &Regex {
        self.general.get_or_init(|| self.build_general())
    }

    #[cold]
    #[inline(never)]
    fn build_general(&self) -> Regex {
        let syntax = self.syntax.take().unwrap_or_else(|| self.parse());
        Regex::from_syntax(syntax)
    }
}

/// Most recently used first. A pattern is in one of the two at most.
struct PatternCache {
    built: VecDeque<Rc<BuiltPattern>>,
    /// What `check_pattern` accepted and nothing has matched with yet. A module that defines
    /// many patterns before it uses any would otherwise parse them all a second time.
    parsed: VecDeque<Rc<BuiltPattern>>,
}

crate::thread_local! {
    /// RegExp construction is thread-confined by the runtime, so a small local
    /// cache avoids synchronization while bounding retained patterns.
    static PATTERN_CACHE: RefCell<PatternCache> =
        const { RefCell::new(PatternCache { built: VecDeque::new(), parsed: VecDeque::new() }) };
}

/// A compiled pattern plus its most recent match. The C runtime drives one exec
/// at a time on a single thread and fully consumes each result before issuing the
/// next exec, so retaining the last captures here lets wide capture buffers be
/// copied without re-running the matcher. They are offsets and do not borrow the
/// subject, so they are safe to retain past the exec call. That same discipline lets RegExp objects of one
/// source and flags share a handle: every cache below is a pure function of the
/// pattern, subject and start position.
struct CompiledPattern {
    /// Owners on the handle's single mutator thread; the last release frees it.
    refs: u32,
    built: Rc<BuiltPattern>,
    /// `u`/`v` patterns match over code points; everything else over code units.
    unicode_mode: bool,
    sticky: bool,
    wide_scratch: WideScratch,
    accounted_scratch_bytes: usize,
    subject_cache: Option<SubjectCache>,
    /// Groups of the retained match, the whole match included; 0 without one.
    last_groups: i32,
    /// Offset pairs per group, with room for every group and for any plan's slots.
    last_captures: Box<[i32]>,
}

const SCRATCH_LIMIT_PER_ENCODING: usize = 32 * 1024;
impl CompiledPattern {
    fn fresh(built: Rc<BuiltPattern>, unicode_mode: bool, sticky: bool) -> Self {
        let slots = (2 * (built.groups + 1)).max(FAST_CAPTURE_SLOTS);
        Self {
            refs: 1,
            built,
            unicode_mode,
            sticky,
            wide_scratch: WideScratch::default(),
            accounted_scratch_bytes: 0,
            subject_cache: None,
            last_groups: 0,
            last_captures: vec![-1; slots].into(),
        }
    }
}

/// A copy of a subject in the other encoding.
enum CachedText {
    /// One-shot searches of UTF-16 text stay zero-copy, so only the second search of the same
    /// immutable subject looks whether it is ASCII.
    Unread,
    Ascii(Vec<u8>),
    /// UTF-16 text that isn't ASCII, or is too long to copy.
    Utf16,
    /// Byte text for a pattern that needs UTF-16 input.
    Wide(Vec<u16>),
}

struct SubjectCache {
    heap_identity: u64,
    heap_epoch: u32,
    string_identity: usize,
    text: CachedText,
}

impl SubjectCache {
    fn matches(&self, heap_identity: u64, heap_epoch: u32, string_identity: usize) -> bool {
        self.heap_identity == heap_identity
            && self.heap_epoch == heap_epoch
            && self.string_identity == string_identity
    }
}

/// Returns the ABI version baked into this archive.
#[no_mangle]
pub extern "C" fn mal_regexp_abi_version() -> u32 {
    MAL_REGEXP_ABI_VERSION
}

/// The characters of a pattern: code points in Unicode mode, with lone surrogates
/// as they are, and code units otherwise.
fn pattern_characters(units: &[u16], unicode_mode: bool) -> Vec<u32> {
    if !unicode_mode {
        return units.iter().copied().map(u32::from).collect();
    }
    let mut out = Vec::with_capacity(units.len());
    let mut i = 0;
    while i < units.len() {
        let u = units[i];
        if (0xD800..=0xDBFF).contains(&u)
            && i + 1 < units.len()
            && (0xDC00..=0xDFFF).contains(&units[i + 1])
        {
            let hi = u as u32;
            let lo = units[i + 1] as u32;
            out.push(0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00));
            i += 2;
        } else {
            out.push(u as u32);
            i += 1;
        }
    }
    out
}

fn regress_flags(bits: u32) -> Flags {
    let mut flags = Flags::default();
    flags.icase = bits & FLAG_IGNORE_CASE != 0;
    flags.multiline = bits & FLAG_MULTILINE != 0;
    flags.dot_all = bits & FLAG_DOT_ALL != 0;
    flags.unicode = bits & (FLAG_UNICODE | FLAG_UNICODE_SETS) != 0;
    flags.unicode_sets = bits & FLAG_UNICODE_SETS != 0;
    flags
}

/// Takes the pattern out of the cache, for `cache_pattern` to put back at the front.
fn cached_pattern(units: &[u16], semantic_flags: u32) -> Option<Rc<BuiltPattern>> {
    PATTERN_CACHE.with(|cache| {
        let built = &mut cache.borrow_mut().built;
        let index = built
            .iter()
            .position(|known| known.is(units, semantic_flags))?;
        let known = built.remove(index)?;
        built.push_front(known.clone());
        Some(known)
    })
}

fn take_parsed(units: &[u16], semantic_flags: u32) -> Option<Rc<BuiltPattern>> {
    PATTERN_CACHE.with(|cache| {
        let parsed = &mut cache.borrow_mut().parsed;
        let index = parsed
            .iter()
            .position(|known| known.is(units, semantic_flags))?;
        parsed.remove(index)
    })
}

fn parse_pattern(units: &[u16], semantic_flags: u32) -> Result<regress::ir::Regex, regress::Error> {
    let regress = regress_flags(semantic_flags);
    let characters = pattern_characters(units, regress.unicode || regress.unicode_sets);
    Regex::parse(characters.into_iter(), regress)
}

/// The cached pattern, or a newly parsed one. Only the parse can reject a pattern.
fn parsed_pattern(units: &[u16], semantic_flags: u32) -> Result<Rc<BuiltPattern>, regress::Error> {
    if let Some(parsed) = take_parsed(units, semantic_flags) {
        return Ok(parsed);
    }
    let syntax = parse_pattern(units, semantic_flags)?;
    Ok(Rc::new(BuiltPattern::new(units, semantic_flags, syntax)))
}

/// A plan for a Unicode pattern whose steps are whole code points.
fn compile_scalar_pattern(syntax: &regress::ir::Regex, length: usize) -> Option<FastPattern> {
    if !syntax.flags.unicode || length > 2048 {
        return None;
    }
    let (program, anchored_start) =
        if let Some((run, anchored_start)) = ScalarRun::compile(&syntax.node) {
            (FastProgram::ScalarRun(run), anchored_start)
        } else {
            (
                FastProgram::WholeInput(WholeInputDfa::compile(&syntax.node)?),
                true,
            )
        };
    Some(FastPattern {
        preferred: false,
        anchored_start,
        leading_unit: None,
        behind: Box::new([]),
        program,
        capture_count: 0,
        first: None,
        leading_run: None,
        prefix: Box::new([]),
        plan_offset: 0,
    })
}

/// Every evaluation of a regex literal constructs a new RegExp; what matches it depends only on
/// the pattern and semantic flags, so it is shared through the cache.
fn compile_pattern(units: &[u16], flags: u32) -> Result<Rc<BuiltPattern>, regress::Error> {
    let semantic_flags = flags & COMPILE_FLAGS;
    if let Some(known) = cached_pattern(units, semantic_flags) {
        return Ok(known);
    }
    let made = parsed_pattern(units, semantic_flags)?;
    PATTERN_CACHE.with(|cache| {
        let built = &mut cache.borrow_mut().built;
        built.push_front(made.clone());
        built.truncate(PATTERN_CACHE_CAPACITY);
    });
    Ok(made)
}

/// Accepts what `compile_pattern` does and leaves the syntax for it in the cache. A pattern that
/// has been compiled before comes back.
fn check_pattern(units: &[u16], flags: u32) -> Result<Option<Rc<BuiltPattern>>, regress::Error> {
    let semantic_flags = flags & COMPILE_FLAGS;
    if let Some(known) = cached_pattern(units, semantic_flags) {
        return Ok(Some(known));
    }
    let made = parsed_pattern(units, semantic_flags)?;
    PATTERN_CACHE.with(|cache| {
        let parsed = &mut cache.borrow_mut().parsed;
        parsed.push_front(made);
        parsed.truncate(PARSED_CACHE_CAPACITY);
    });
    Ok(None)
}

/// A handle with one reference, which the caller owns.
fn new_handle(built: Rc<BuiltPattern>, flags: u32) -> *mut core::ffi::c_void {
    let regress = regress_flags(flags);
    let unicode_mode = regress.unicode || regress.unicode_sets;
    let sticky = flags & FLAG_STICKY != 0;
    let boxed = Box::new(CompiledPattern::fresh(built, unicode_mode, sticky));
    Box::into_raw(boxed) as *mut core::ffi::c_void
}

/// Writes the NUL-terminated reason a pattern is invalid, cut off at `size` bytes.
unsafe fn write_reason(error: &regress::Error, reason: *mut u8, size: usize) {
    if size != 0 {
        let length = error.text.len().min(size - 1);
        unsafe {
            core::ptr::copy_nonoverlapping(error.text.as_ptr(), reason, length);
            reason.add(length).write(0);
        }
    }
}

/// Whether `mal_regexp_compile` accepts the pattern, without building what matches it. Stores
/// a handle as that returns when building takes no work, and null otherwise.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_check(
    pattern: *const u16,
    pattern_len: usize,
    flags: u32,
    handle: *mut *mut core::ffi::c_void,
    reason: *mut u8,
    reason_size: usize,
) -> bool {
    match check_pattern(unsafe { nullable_u16_slice(pattern, pattern_len) }, flags) {
        Ok(built) => {
            let made = built.map_or(core::ptr::null_mut(), |built| new_handle(built, flags));
            unsafe { handle.write(made) };
            true
        }
        Err(error) => {
            unsafe { write_reason(&error, reason, reason_size) };
            false
        }
    }
}

/// Compile a pattern (UTF-16) with the given flag bitmask. Returns an opaque,
/// leaked handle (a boxed `CompiledPattern`), or NULL if the pattern is invalid
/// — the C side maps NULL to a SyntaxError with the NUL-terminated `reason`, which has
/// room for `reason_size` bytes. The caller owns one reference.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_compile(
    pattern: *const u16,
    pattern_len: usize,
    flags: u32,
    reason: *mut u8,
    reason_size: usize,
) -> *mut core::ffi::c_void {
    // Keep raw code units here: compile_pattern deliberately preserves lone
    // surrogates as their numeric values instead of replacing them.
    let units = unsafe { nullable_u16_slice(pattern, pattern_len) };

    match compile_pattern(units, flags) {
        Ok(built) => new_handle(built, flags),
        Err(error) => {
            unsafe { write_reason(&error, reason, reason_size) };
            core::ptr::null_mut()
        }
    }
}

/// Add an owner to a live handle and return it; a null handle returns null.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_retain(
    handle: *mut core::ffi::c_void,
) -> *mut core::ffi::c_void {
    if !handle.is_null() {
        let pattern = unsafe { &mut *(handle as *mut CompiledPattern) };
        pattern.refs += 1;
    }
    handle
}

/// Drop one owner of a handle, freeing it with the last. Null-tolerant, so
/// the GC finalizer (which nulls the field after the call) is idempotent.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_release(handle: *mut core::ffi::c_void) -> usize {
    if handle.is_null() {
        return 0;
    }
    let pattern = unsafe { &mut *(handle as *mut CompiledPattern) };
    pattern.refs -= 1;
    if pattern.refs != 0 {
        return 0;
    }
    let bytes = pattern.accounted_scratch_bytes;
    drop(unsafe { Box::from_raw(handle as *mut CompiledPattern) });
    bytes
}

/// Drain the retained-capacity change once, for the owning VM's pressure account.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_scratch_delta(handle: *mut core::ffi::c_void) -> i64 {
    if handle.is_null() {
        return 0;
    }
    let pattern = unsafe { &mut *(handle as *mut CompiledPattern) };
    let bytes = pattern.wide_scratch.retained_bytes();
    let delta = bytes as i64 - pattern.accounted_scratch_bytes as i64;
    pattern.accounted_scratch_bytes = bytes;
    delta
}

/// Copies the first `groups` pairs of the retained slots `cached` into `out`, at most
/// `cap` slots of them, and returns `groups`.
unsafe fn copy_cached_captures(cached: &[i32], groups: i32, out: *mut i32, cap: i32) -> i32 {
    let slots = ((groups.max(0) as usize) * 2).min(cap.max(0) as usize);
    if !out.is_null() && slots > 0 {
        // Slots past the groups are scratch the caller never reads; copying a fixed
        // count avoids a memcpy call. The retained slots always number at least that.
        if slots == 2 {
            unsafe { core::ptr::copy_nonoverlapping(cached.as_ptr(), out, 2) };
        } else if slots <= 16 && cap >= 16 {
            let head = unsafe { cached.as_ptr().cast::<[i32; 16]>().read() };
            unsafe { out.cast::<[i32; 16]>().write_unaligned(head) };
        } else {
            unsafe { core::ptr::copy_nonoverlapping(cached.as_ptr(), out, slots) };
        }
    }
    groups
}

/// The slots a plan writes, which `CompiledPattern::fresh` allots at least.
#[inline(always)]
fn plan_slots(captures: &mut [i32]) -> &mut [i32; FAST_CAPTURE_SLOTS] {
    captures
        .first_chunk_mut()
        .expect("retained slots hold any plan's")
}

/// Runs the allocation-free plan from a `start` within the subject. A caller buffer that holds
/// every plan's groups receives the captures directly, and the match is not retained, since no
/// copy can be asked for; a smaller buffer gets a copy of the retained slots.
#[inline(never)]
fn fast_exec(
    cp: &mut CompiledPattern,
    subject: &[u16],
    start: usize,
    caps_out: *mut i32,
    caps_cap: i32,
) -> i32 {
    cp.last_groups = 0;
    let fast = cp.built.fast().expect("fast plan exists");
    if fast.rejects_single_position(subject, start, cp.sticky) {
        return 0;
    }
    let direct = !caps_out.is_null() && caps_cap >= FAST_CAPTURE_SLOTS as i32;
    let slots = if direct {
        unsafe { &mut *caps_out.cast::<[i32; FAST_CAPTURE_SLOTS]>() }
    } else {
        plan_slots(&mut cp.last_captures)
    };
    if !fast.find_admitted(subject, start, slots, cp.sticky) {
        return 0;
    }
    let groups = (fast.capture_count + 1) as i32;
    if direct {
        groups
    } else {
        cp.last_groups = groups;
        unsafe { copy_cached_captures(&cp.last_captures, groups, caps_out, caps_cap) }
    }
}

fn starts_surrogate_pair(subject: &[u16], index: usize) -> bool {
    subject
        .get(index)
        .is_some_and(|unit| (0xd800..=0xdbff).contains(&*unit))
        && subject
            .get(index + 1)
            .is_some_and(|unit| (0xdc00..=0xdfff).contains(&*unit))
}

/// The index a search from code unit `start` begins at. A Unicode-mode matcher reads
/// code points, and RegExpBuiltinExec starts it at the code point holding lastIndex,
/// so a start at the trail half of a surrogate pair moves back to the pair's lead,
/// sticky searches included. A match can then begin one unit before the caller's
/// start, as `mal_regexp.h` states. Latin-1 subjects hold no surrogates.
#[inline(always)]
fn code_point_start(unicode_mode: bool, subject: &[u16], start: usize) -> usize {
    if unicode_mode && start != 0 && starts_surrogate_pair(subject, start - 1) {
        start - 1
    } else {
        start
    }
}

fn collect_fast(
    cp: &mut CompiledPattern,
    subject: &[u16],
    mut start: usize,
    output: &mut [i32],
) -> (usize, usize, usize) {
    let fast = cp.built.fast().expect("fast plan exists");
    let unicode_mode = cp.unicode_mode;
    start = code_point_start(unicode_mode, subject, start);
    let groups = fast.capture_count + 1;
    let stride = 2 * groups;
    let mut slots = 0;
    let mut attempts = 0;
    while start <= subject.len() && output.len() - slots >= stride {
        attempts += 1;
        if !fast.find(subject, start, plan_slots(&mut cp.last_captures), cp.sticky) {
            cp.last_groups = 0;
            return (slots, subject.len() + 1, attempts);
        }
        cp.last_groups = groups as i32;
        output[slots..slots + stride].copy_from_slice(&cp.last_captures[..stride]);
        slots += stride;
        let begin = cp.last_captures[0] as usize;
        let end = cp.last_captures[1] as usize;
        start = if end != begin {
            end
        } else if unicode_mode && starts_surrogate_pair(subject, end) {
            end + 2
        } else {
            end + 1
        };
    }
    (slots, start, attempts)
}

/// Whether no byte of the subject can start a match, so that a search needs no room for one.
/// False when that takes a search to find out.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_lacks_prefix_byte(
    handle: *const core::ffi::c_void,
    subject: *const u8,
    len: usize,
) -> bool {
    let pattern = unsafe { &*handle.cast::<CompiledPattern>() };
    let Some(Bytes::Units(program)) = pattern.built.bytes() else {
        return false;
    };
    program.lacks_start(unsafe { nullable_slice(subject, len) })
}

/// Advances past an empty match as AdvanceStringIndex does. The caller owns
/// protocol effects and consumes each batch before any reentry.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_collect_fast(
    handle: *mut core::ffi::c_void,
    subject: *const core::ffi::c_void,
    subject_len: usize,
    latin1: u32,
    start: usize,
    caps_out: *mut i32,
    caps_cap: usize,
    slots_out: *mut usize,
    next_start_out: *mut usize,
    attempts_out: *mut usize,
) -> i32 {
    if handle.is_null() {
        return 0;
    }
    let cp = unsafe { &mut *(handle as *mut CompiledPattern) };
    let output = if caps_cap == 0 {
        &mut []
    } else {
        unsafe { core::slice::from_raw_parts_mut(caps_out, caps_cap) }
    };
    let (groups, (slots, next, attempts)) = if latin1 != 0 {
        let Some(Bytes::Units(program)) = cp.built.bytes() else {
            return 0;
        };
        cp.last_groups = 0;
        let units = unsafe { nullable_slice(subject.cast::<u8>(), subject_len) };
        (
            program.groups(),
            program.collect(units, start, cp.sticky, output),
        )
    } else {
        let Some(fast) = cp.built.fast().filter(|fast| !fast.preferred) else {
            return 0;
        };
        let groups = (fast.capture_count + 1) as i32;
        let units = unsafe { nullable_u16_slice(subject.cast::<u16>(), subject_len) };
        (groups, collect_fast(cp, units, start, output))
    };
    unsafe {
        *slots_out = slots;
        *next_start_out = next;
        *attempts_out = attempts;
    }
    groups
}

/// Publishes a general search whose captures, if it found a match, are in the
/// retained slots.
#[inline(always)]
fn finish_exec(cp: &mut CompiledPattern, found: bool, caps_out: *mut i32, caps_cap: i32) -> i32 {
    if !found {
        cp.last_groups = 0;
        return 0;
    }
    let groups = (cp.built.groups + 1) as i32;
    cp.last_groups = groups;
    unsafe { copy_cached_captures(&cp.last_captures, groups, caps_out, caps_cap) }
}

/// What the fast exec entries return for a pattern without an allocation-free plan.
const EXEC_NO_FAST_PLAN: i32 = -2;

// Keep the trial off the complete plan's leaf entry, including when a literal prefix rejects
// the subject.
#[inline(never)]
fn preferred_exec(
    cp: &mut CompiledPattern,
    subject: &[u16],
    start: usize,
    caps_out: *mut i32,
) -> i32 {
    let plan = cp.built.fast().expect("preferred plan exists");
    if caps_out.is_null() || start > subject.len() {
        return EXEC_NO_FAST_PLAN;
    }
    if start != 0 {
        cp.last_groups = 0;
        return 0;
    }
    let slots = unsafe { &mut *caps_out.cast::<[i32; FAST_CAPTURE_SLOTS]>() };
    let FastProgram::Tree(nodes) = &plan.program else {
        unreachable!()
    };
    let (range, captures) = slots.split_at_mut(2);
    let captures = &mut captures[..2 * plan.capture_count];
    captures.fill(-1);
    let Some(end) = FastPattern::match_nodes(nodes, subject, 0, captures) else {
        return EXEC_NO_FAST_PLAN;
    };
    range[0] = 0;
    range[1] = end as i32;
    cp.last_groups = 0;
    (plan.capture_count + 1) as i32
}

/// Runs the allocation-free plan, if the pattern has one, from a `start` the caller
/// has bounded by the subject length. `caps_out` holds `FAST_CAPTURE_SLOTS` slots,
/// which every plan's groups fit. Unlike `mal_regexp_exec`, this entry takes no
/// subject identity, reports no execution flags and retains no scratch, so a hit
/// reaches the plan walk through one out-of-line call. A pattern without a plan
/// still answers here when its engine rules out the only position the search
/// would try: most anchored rules of a tokenizer fail on their first characters,
/// and the general entry's subject caches, scratch and memo cost more than that.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_exec_fast(
    handle: *mut core::ffi::c_void,
    subject: *const u16,
    subject_len: usize,
    start: usize,
    caps_out: *mut i32,
) -> i32 {
    let Some(cp) = (unsafe { (handle as *mut CompiledPattern).as_mut() }) else {
        return EXEC_NO_FAST_PLAN;
    };
    debug_assert!(start <= subject_len);
    let subj = unsafe { nullable_u16_slice(subject, subject_len) };
    let start = code_point_start(cp.unicode_mode, subj, start);
    match cp.built.fast() {
        Some(fast) if fast.preferred => preferred_exec(cp, subj, start, caps_out),
        Some(_) => fast_exec(cp, subj, start, caps_out, FAST_CAPTURE_SLOTS as i32),
        None if cp
            .built
            .general()
            .rejects_search_utf16(subj, start, cp.sticky) =>
        {
            cp.last_groups = 0;
            0
        }
        None => EXEC_NO_FAST_PLAN,
    }
}

/// What a pattern finds in byte text, in `slots`, or `EXEC_NO_FAST_PLAN` when only its general
/// program can tell.
#[inline(never)]
fn exec_bytes(
    built: &BuiltPattern,
    sticky: bool,
    subject: &[u8],
    start: usize,
    slots: &mut [i32; FAST_CAPTURE_SLOTS],
) -> i32 {
    match built.bytes() {
        Some(Bytes::Units(program)) => program.search(subject, start, sticky, slots),
        Some(Bytes::Words(words)) => {
            if start != 0 || !words.lists(subject) {
                return 0;
            }
            slots[0] = 0;
            slots[1] = subject.len() as i32;
            1
        }
        None => EXEC_NO_FAST_PLAN,
    }
}

/// `mal_regexp_exec_fast` over compact Latin-1 bytes.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_exec_fast_latin1(
    handle: *mut core::ffi::c_void,
    subject: *const u8,
    subject_len: usize,
    start: usize,
    caps_out: *mut i32,
) -> i32 {
    let Some(cp) = (unsafe { (handle as *mut CompiledPattern).as_mut() }) else {
        return EXEC_NO_FAST_PLAN;
    };
    debug_assert!(start <= subject_len && !caps_out.is_null());
    let subj = unsafe { nullable_slice(subject, subject_len) };
    let slots = unsafe { &mut *caps_out.cast::<[i32; FAST_CAPTURE_SLOTS]>() };
    cp.last_groups = 0;
    // The usual case without the call in between.
    if let Some(Some(Bytes::Units(program))) = cp.built.bytes.get() {
        return program.search(subj, start, cp.sticky, slots);
    }
    exec_bytes(&cp.built, cp.sticky, subj, start, slots)
}

/// Execute against `subject` (UTF-16) starting at code-unit index `start`.
/// Returns the group count (>= 1) on a match, 0 on no match, -1 on error.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_exec(
    handle: *mut core::ffi::c_void,
    subject: *const u16,
    subject_len: usize,
    mut start: usize,
    subject_identity: *const core::ffi::c_void,
    heap_identity: u64,
    heap_epoch: u32,
    caps_out: *mut i32,
    caps_cap: i32,
    execution_flags_out: *mut u32,
) -> i32 {
    // Allocation-free plans answer before the general path's frame and caches.
    if !handle.is_null() {
        let cp = unsafe { &mut *(handle as *mut CompiledPattern) };
        let subj = unsafe { nullable_u16_slice(subject, subject_len) };
        start = code_point_start(cp.unicode_mode, subj, start);
        if start <= subject_len && cp.built.fast().is_some_and(|fast| !fast.preferred) {
            if !execution_flags_out.is_null() {
                unsafe { *execution_flags_out = EXEC_FAST };
            }
            return fast_exec(cp, subj, start, caps_out, caps_cap);
        }
    }
    unsafe {
        exec_general(
            handle,
            subject,
            subject_len,
            start,
            subject_identity,
            heap_identity,
            heap_epoch,
            caps_out,
            caps_cap,
            execution_flags_out,
        )
    }
}

#[inline(never)]
unsafe fn exec_general(
    handle: *mut core::ffi::c_void,
    subject: *const u16,
    subject_len: usize,
    start: usize,
    subject_identity: *const core::ffi::c_void,
    heap_identity: u64,
    heap_epoch: u32,
    caps_out: *mut i32,
    caps_cap: i32,
    execution_flags_out: *mut u32,
) -> i32 {
    if !execution_flags_out.is_null() {
        unsafe { *execution_flags_out = 0 };
    }
    if handle.is_null() {
        return -1;
    }
    let cp = unsafe { &mut *(handle as *mut CompiledPattern) };

    if start > subject_len {
        cp.last_groups = 0;
        return 0;
    }
    // regress receives the original code units so non-Unicode mode can match
    // lone surrogates and Unicode mode can apply its own pair handling.
    let subj = unsafe { nullable_u16_slice(subject, subject_len) };

    let string_identity = subject_identity as usize;
    let known = cp
        .subject_cache
        .as_ref()
        .is_some_and(|cache| cache.matches(heap_identity, heap_epoch, string_identity));
    if !known {
        cp.subject_cache = Some(SubjectCache {
            heap_identity,
            heap_epoch,
            string_identity,
            text: CachedText::Unread,
        });
    }
    let mut execution_flags = EXEC_CACHE_FILL;
    let mut ascii = None;
    if let Some(cache) = cp.subject_cache.as_mut().filter(|_| known) {
        if matches!(cache.text, CachedText::Unread) {
            cache.text = if subj.len() <= ASCII_SUBJECT_CACHE_MAX_BYTES
                && subj.iter().all(|unit| *unit <= 0x7f)
                && cp.built.bytes().is_some()
            {
                CachedText::Ascii(subj.iter().map(|unit| *unit as u8).collect())
            } else {
                CachedText::Utf16
            };
        } else {
            execution_flags = EXEC_CACHE_HIT;
        }
        if let CachedText::Ascii(text) = &cache.text {
            ascii = Some(text);
            execution_flags |= EXEC_FAST;
        }
    }
    let found = match ascii {
        Some(text) => {
            let slots = plan_slots(&mut cp.last_captures);
            exec_bytes(&cp.built, cp.sticky, text, start, slots) != 0
        }
        None => cp.built.general().search_utf16(
            subj,
            start,
            cp.sticky,
            &mut cp.wide_scratch,
            SCRATCH_LIMIT_PER_ENCODING,
            &mut cp.last_captures,
        ),
    };
    if !execution_flags_out.is_null() {
        unsafe { *execution_flags_out = execution_flags };
    }
    finish_exec(cp, found, caps_out, caps_cap)
}

/// Execute against compact Latin-1 `subject` bytes. Positions remain UTF-16
/// code-unit indices because every Latin-1 byte is exactly one code unit.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_exec_latin1(
    handle: *mut core::ffi::c_void,
    subject: *const u8,
    subject_len: usize,
    start: usize,
    subject_identity: *const core::ffi::c_void,
    heap_identity: u64,
    heap_epoch: u32,
    caps_out: *mut i32,
    caps_cap: i32,
    execution_flags_out: *mut u32,
) -> i32 {
    if !execution_flags_out.is_null() {
        unsafe { *execution_flags_out = 0 };
    }
    if handle.is_null() {
        return -1;
    }
    let cp = unsafe { &mut *(handle as *mut CompiledPattern) };
    if start > subject_len {
        cp.last_groups = 0;
        return 0;
    }
    let subj = unsafe { nullable_slice(subject, subject_len) };
    let slots = plan_slots(&mut cp.last_captures);
    let groups = exec_bytes(&cp.built, cp.sticky, subj, start, slots);
    if groups != EXEC_NO_FAST_PLAN {
        if !execution_flags_out.is_null() {
            unsafe { *execution_flags_out = EXEC_FAST | EXEC_LATIN1 };
        }
        cp.last_groups = groups;
        return unsafe { copy_cached_captures(&cp.last_captures, groups, caps_out, caps_cap) };
    }

    let string_identity = subject_identity as usize;
    let previous = cp.subject_cache.take();
    let same = previous
        .as_ref()
        .is_some_and(|cache| cache.matches(heap_identity, heap_epoch, string_identity));
    let (wide, cached) = match previous.map(|cache| cache.text) {
        Some(CachedText::Wide(wide)) if same => (wide, EXEC_CACHE_HIT),
        previous => {
            // Keep one widening buffer per pattern so loops over many short
            // subjects do not allocate for every line.
            let mut wide = match previous {
                Some(CachedText::Wide(wide))
                    if wide.capacity() <= LATIN1_WIDE_RETAINED_UNITS
                        || wide.capacity() <= subject_len.saturating_mul(4) =>
                {
                    wide
                }
                _ => Vec::new(),
            };
            wide.clear();
            wide.extend(subj.iter().map(|unit| u16::from(*unit)));
            (wide, EXEC_CACHE_FILL)
        }
    };
    let found = cp.built.general().search_utf16(
        &wide,
        start,
        cp.sticky,
        &mut cp.wide_scratch,
        SCRATCH_LIMIT_PER_ENCODING,
        &mut cp.last_captures,
    );
    if !execution_flags_out.is_null() {
        unsafe { *execution_flags_out = EXEC_LATIN1 | cached };
    }
    cp.subject_cache = Some(SubjectCache {
        heap_identity,
        heap_epoch,
        string_identity,
        text: CachedText::Wide(wide),
    });
    finish_exec(cp, found, caps_out, caps_cap)
}

/// Copy the most recent successful match's capture pairs into caps_out without
/// re-matching. Returns the group count, or 0 if there is no retained match.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_copy_captures(
    handle: *mut core::ffi::c_void,
    caps_out: *mut i32,
    caps_cap: i32,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    let cp = unsafe { &*(handle as *const CompiledPattern) };
    unsafe { copy_cached_captures(&cp.last_captures, cp.last_groups, caps_out, caps_cap) }
}

/// Named captures in the compiled pattern, including duplicate names.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_capture_name_count(handle: *mut core::ffi::c_void) -> i32 {
    if handle.is_null() {
        return 0;
    }
    let cp = unsafe { &*(handle as *const CompiledPattern) };
    cp.built.names.len() as i32
}

/// Borrow a compiled capture name and its numeric group index. No match state is read.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_capture_name(
    handle: *mut core::ffi::c_void,
    index: i32,
    name_out: *mut *const u8,
    capture_out: *mut i32,
) -> i32 {
    if handle.is_null() || index < 0 {
        return -1;
    }
    let cp = unsafe { &*(handle as *const CompiledPattern) };
    let Some((capture, name)) = cp.built.names.get(index as usize) else {
        return -1;
    };
    if !name_out.is_null() {
        unsafe { *name_out = name.as_ptr() };
    }
    if !capture_out.is_null() {
        unsafe { *capture_out = *capture as i32 };
    }
    name.len() as i32
}

#[cfg(test)]
mod tests {
    use super::*;
    use regress::find_byte;

    #[test]
    fn collected_capture_rows_match_repeated_exec_across_buffer_boundaries() {
        for (pattern, subject, flags) in [
            (r"([a-z]+)=(\d+)", "oak=7;elm=12;é;ash=0;Σ", 0),
            (r"(a)?(b)", "ab b ab", 0),
            (r"\d*", "x1😀22", 0),
            (r"a(?=$|;)", "a;a;ab;a", 0),
            (r"[a-cx-z]+", "a xyz d é bc", 0),
            (r"[^\w]+", "a é 中 b", 0),
            (r"[a-z]+", "oak;elm", FLAG_STICKY),
            (r"^a", "aa", 0),
            (r"a{0}", "\u{100}😀", 0),
        ] {
            let pattern = utf16(pattern);
            let subject = utf16(subject);
            for latin1 in [false, true] {
                if latin1 && subject.iter().any(|unit| *unit > 255) {
                    continue;
                }
                let expected_handle = unsafe { handle(&pattern, flags) };
                let mut expected = Vec::new();
                let mut start = 0;
                let mut groups = 0;
                while start <= subject.len() {
                    let mut caps = [-1; FAST_CAPTURE_SLOTS];
                    groups = unsafe {
                        mal_regexp_exec(
                            expected_handle,
                            subject.as_ptr(),
                            subject.len(),
                            start,
                            core::ptr::null(),
                            0,
                            0,
                            caps.as_mut_ptr(),
                            caps.len() as i32,
                            core::ptr::null_mut(),
                        )
                    };
                    if groups == 0 {
                        break;
                    }
                    expected.extend_from_slice(&caps[..2 * groups as usize]);
                    start = caps[1] as usize + usize::from(caps[0] == caps[1]);
                }
                let expected_retained = groups;
                unsafe { mal_regexp_release(expected_handle) };
                for capacity in [2, 6, 16, 64] {
                    let compiled = unsafe { handle(&pattern, flags) };
                    let bytes: Vec<u8> = subject.iter().map(|unit| *unit as u8).collect();
                    let pointer = if latin1 {
                        bytes.as_ptr().cast()
                    } else {
                        subject.as_ptr().cast()
                    };
                    let mut output = vec![-1; capacity];
                    let mut actual = Vec::new();
                    let mut start = 0;
                    loop {
                        let (mut slots, mut next, mut attempts) = (0, 0, 0);
                        let groups = unsafe {
                            mal_regexp_collect_fast(
                                compiled,
                                pointer,
                                subject.len(),
                                u32::from(latin1),
                                start,
                                output.as_mut_ptr(),
                                output.len(),
                                &mut slots,
                                &mut next,
                                &mut attempts,
                            )
                        };
                        assert!(groups > 0);
                        actual.extend_from_slice(&output[..slots]);
                        if next > subject.len() {
                            break;
                        }
                        if next == start {
                            assert_eq!((slots, attempts), (0, 0));
                            output.resize(2 * groups as usize, -1);
                        }
                        start = next;
                    }
                    assert_eq!(
                        actual, expected,
                        "{pattern:?} capacity {capacity} Latin-1 {latin1}"
                    );
                    assert_eq!(
                        unsafe { mal_regexp_copy_captures(compiled, core::ptr::null_mut(), 0) },
                        expected_retained
                    );
                    unsafe { mal_regexp_release(compiled) };
                }
            }
        }
    }

    #[test]
    fn batch_declines_patterns_without_a_plan_without_replacing_the_last_match() {
        for (pattern, flags) in [(r"a+?a", 0), (r"([^b])", FLAG_UNICODE)] {
            let pattern = utf16(pattern);
            let compiled = unsafe { handle(&pattern, flags) };
            let subject = utf16("aaa");
            let mut captures = [-1; 4];
            let groups = unsafe {
                mal_regexp_exec(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    0,
                    core::ptr::null(),
                    0,
                    0,
                    captures.as_mut_ptr(),
                    captures.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            assert!(groups > 0);
            let (mut slots, mut next, mut attempts) = (99, 99, 99);
            assert_eq!(
                unsafe {
                    mal_regexp_collect_fast(
                        compiled,
                        subject.as_ptr().cast(),
                        subject.len(),
                        0,
                        0,
                        core::ptr::null_mut(),
                        0,
                        &mut slots,
                        &mut next,
                        &mut attempts,
                    )
                },
                0
            );
            assert_eq!((slots, next, attempts), (99, 99, 99));
            let mut retained = [-1; 4];
            assert_eq!(
                unsafe {
                    mal_regexp_copy_captures(compiled, retained.as_mut_ptr(), retained.len() as i32)
                },
                groups
            );
            assert_eq!(retained, captures);
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn compiled_capture_names_preserve_numeric_indices_without_a_match() {
        let pattern = utf16(r"(x)(?<leaf>a)|(?<leaf>b)(?<stem>c)?");
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(!compiled.is_null());
        let expected = [("leaf", 2), ("leaf", 3), ("stem", 4)];
        assert_eq!(
            unsafe { mal_regexp_capture_name_count(compiled) },
            expected.len() as i32
        );
        for (index, (expected_name, expected_capture)) in expected.iter().enumerate() {
            let mut name = core::ptr::null();
            let mut capture = -1;
            let length =
                unsafe { mal_regexp_capture_name(compiled, index as i32, &mut name, &mut capture) };
            assert_eq!(capture, *expected_capture);
            assert_eq!(
                unsafe { core::slice::from_raw_parts(name, length as usize) },
                expected_name.as_bytes()
            );
        }
        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn cached_fast_misses_clear_prior_capture_ranges() {
        let pattern = utf16(r"(?<key>[a-z]+)=(?<value>\d+)");
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(!compiled.is_null());
        let mut captures = [-1; 6];
        for subject in ["no match", "route=123", "no match", "field=234", "no match"] {
            let bytes = subject.as_bytes().to_vec();
            let groups = unsafe {
                mal_regexp_exec_latin1(
                    compiled,
                    bytes.as_ptr(),
                    bytes.len(),
                    0,
                    bytes.as_ptr().cast(),
                    1,
                    0,
                    captures.as_mut_ptr(),
                    captures.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            if subject == "no match" {
                assert_eq!(groups, 0);
                assert_eq!(
                    unsafe {
                        mal_regexp_copy_captures(
                            compiled,
                            captures.as_mut_ptr(),
                            captures.len() as i32,
                        )
                    },
                    0
                );
            } else {
                assert_eq!(groups, 3);
                assert_eq!(captures, [0, 9, 0, 5, 6, 9]);
            }
        }
        unsafe { mal_regexp_release(compiled) };
    }

    fn utf16(value: &str) -> Vec<u16> {
        value.encode_utf16().collect()
    }

    fn clear_cache() {
        PATTERN_CACHE.with(|cache| {
            let mut cache = cache.borrow_mut();
            cache.built.clear();
            cache.parsed.clear();
        });
    }

    fn cache_len() -> usize {
        PATTERN_CACHE.with(|cache| {
            let cache = cache.borrow();
            cache.built.len() + cache.parsed.len()
        })
    }

    unsafe fn handle(pattern: &[u16], flags: u32) -> *mut core::ffi::c_void {
        unsafe {
            mal_regexp_compile(
                pattern.as_ptr(),
                pattern.len(),
                flags,
                core::ptr::null_mut(),
                0,
            )
        }
    }

    #[test]
    fn byte_search_agrees_with_membership_at_every_length_and_place() {
        let mut bits = [0u8; 32];
        for b in [0u8, 7, 8, b'<', 0x7F, 0x80, 0xC3, 0xFF] {
            bits[usize::from(b >> 3)] |= 1 << (b & 7);
        }
        let contains = |b: u8| bits[usize::from(b >> 3)] >> (b & 7) & 1 != 0;
        for member in [true, false] {
            let filler = (0..=255u8).find(|&b| contains(b) != member).unwrap();
            for length in 0..40 {
                assert_eq!(find_byte(&bits, member, &[filler; 40][..length]), None);
                for place in 0..length {
                    for b in 0..=255u8 {
                        let mut bytes = [filler; 40];
                        bytes[place] = b;
                        let expected = (contains(b) == member).then_some(place);
                        assert_eq!(find_byte(&bits, member, &bytes[..length]), expected);
                    }
                }
            }
        }
    }

    #[test]
    fn sticky_execution_attempts_only_the_requested_position_on_the_full_subject() {
        for (pattern, subject, flags, start, expected) in [
            ("b", "ab", 0, 0, false),
            ("b", "ab", 0, 1, true),
            ("(?<=a)(b)", "ab", 0, 0, false),
            ("(?<=a)(b)", "ab", 0, 1, true),
            ("^b", "ab", 0, 1, false),
            ("^b", "a\nb", FLAG_MULTILINE, 2, true),
            ("(?<=é)b", "éb", 0, 1, true),
            ("(?<=😀)b", "😀b", FLAG_UNICODE, 2, true),
        ] {
            let compiled = unsafe { handle(&utf16(pattern), flags | FLAG_STICKY) };
            assert!(!compiled.is_null());
            let wide = utf16(subject);
            for _ in 0..2 {
                let mut caps = [-1; 8];
                let count = unsafe {
                    mal_regexp_exec(
                        compiled,
                        wide.as_ptr(),
                        wide.len(),
                        start,
                        wide.as_ptr().cast(),
                        1,
                        0,
                        caps.as_mut_ptr(),
                        caps.len() as i32,
                        core::ptr::null_mut(),
                    )
                };
                assert_eq!(count > 0, expected, "{pattern} on {subject} at {start}");
                if expected {
                    assert_eq!(caps[0], start as i32);
                }
            }
            if wide.iter().all(|unit| *unit <= 255) {
                let latin1: Vec<u8> = wide.iter().map(|unit| *unit as u8).collect();
                for _ in 0..2 {
                    let mut caps = [-1; 8];
                    let count = unsafe {
                        mal_regexp_exec_latin1(
                            compiled,
                            latin1.as_ptr(),
                            latin1.len(),
                            start,
                            latin1.as_ptr().cast(),
                            1,
                            0,
                            caps.as_mut_ptr(),
                            caps.len() as i32,
                            core::ptr::null_mut(),
                        )
                    };
                    assert_eq!(
                        count > 0,
                        expected,
                        "Latin-1 {pattern} on {subject} at {start}"
                    );
                    if expected {
                        assert_eq!(caps[0], start as i32);
                    }
                }
            }
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn retained_scratch_is_bounded_and_charged_once_per_shared_handle() {
        let pattern = utf16(r"(?<word>[a-z]+):\k<word>");
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(!compiled.is_null());
        let shared = unsafe { mal_regexp_retain(compiled) };
        let mut charged = 0i64;
        for index in 0..8 {
            let word = "a".repeat(300 + index);
            let text = utf16(&format!("{word}:{word}"));
            let mut captures = [-1; 8];
            let count = unsafe {
                mal_regexp_exec(
                    compiled,
                    text.as_ptr(),
                    text.len(),
                    0,
                    text.as_ptr().cast(),
                    1,
                    index as u32,
                    captures.as_mut_ptr(),
                    captures.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            assert_eq!(count, 2);
            assert_eq!(
                &captures[..4],
                &[0, text.len() as i32, 0, word.len() as i32]
            );
            charged += unsafe { mal_regexp_scratch_delta(compiled) };
            assert!(charged > 0 && charged as usize <= SCRATCH_LIMIT_PER_ENCODING * 2);
            assert_eq!(unsafe { mal_regexp_scratch_delta(shared) }, 0);
        }
        assert_eq!(unsafe { mal_regexp_release(compiled) }, 0);
        assert_eq!(unsafe { mal_regexp_release(shared) }, charged as usize);
    }

    #[test]
    fn oversized_execution_does_not_retain_its_scratch() {
        let pattern = utf16(&("(a)".repeat(1500) + r"\1"));
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(!compiled.is_null());
        let text = "a".repeat(1501);
        let mut captures = [-1; 4];
        for epoch in 0..2 {
            assert_eq!(
                unsafe {
                    mal_regexp_exec_latin1(
                        compiled,
                        text.as_ptr(),
                        text.len(),
                        0,
                        text.as_ptr().cast(),
                        1,
                        epoch,
                        captures.as_mut_ptr(),
                        4,
                        core::ptr::null_mut(),
                    )
                },
                1501
            );
            assert_eq!(unsafe { mal_regexp_scratch_delta(compiled) }, 0);
        }
        assert_eq!(unsafe { mal_regexp_release(compiled) }, 0);
    }

    #[test]
    fn repeated_compilation_shares_only_the_pattern() {
        clear_cache();
        let pattern = utf16("(a)(b)?");
        let first = unsafe { handle(&pattern, 0) };
        let second = unsafe { handle(&pattern, 0) };

        assert!(!first.is_null());
        assert!(!second.is_null());
        assert_ne!(first, second);
        let first_pattern = unsafe { &*(first as *const CompiledPattern) };
        let second_pattern = unsafe { &*(second as *const CompiledPattern) };
        assert!(Rc::ptr_eq(&first_pattern.built, &second_pattern.built));
        assert_eq!(first_pattern.last_groups, 0);
        assert_eq!(second_pattern.last_groups, 0);

        unsafe {
            mal_regexp_release(first);
            mal_regexp_release(second);
        }
    }

    #[test]
    fn retained_handle_outlives_all_but_its_last_release() {
        clear_cache();
        assert!(unsafe { mal_regexp_retain(core::ptr::null_mut()) }.is_null());
        let pattern = utf16("(a)(b)?");
        let source = unsafe { handle(&pattern, 0) };
        let shared = unsafe { mal_regexp_retain(source) };
        assert_eq!(source, shared);
        unsafe { mal_regexp_release(source) };
        let mut caps = [-1; 6];
        let mut flags = 0;
        assert_eq!(
            unsafe { exec_latin1(shared, b"zab", 1, 7, &mut caps, &mut flags) },
            3
        );
        assert_eq!(caps, [1, 3, 1, 2, 2, 3]);
        unsafe { mal_regexp_release(shared) };
    }

    #[test]
    fn shared_regex_handles_retain_independent_captures() {
        clear_cache();
        let pattern = utf16("(a)(b)?|^$");
        let first = unsafe { handle(&pattern, 0) };
        let second = unsafe { handle(&pattern, 0) };
        let first_subject = utf16("ab");
        let second_subject = utf16("a");
        let mut first_caps = [-1; 6];
        let mut second_caps = [-1; 6];
        let mut first_flags = 0;
        let mut second_flags = 0;

        assert_eq!(
            unsafe {
                mal_regexp_exec(
                    first,
                    first_subject.as_ptr(),
                    first_subject.len(),
                    0,
                    first_subject.as_ptr().cast(),
                    1,
                    0,
                    first_caps.as_mut_ptr(),
                    first_caps.len() as i32,
                    &mut first_flags,
                )
            },
            3
        );
        assert_eq!(
            unsafe {
                mal_regexp_exec(
                    second,
                    second_subject.as_ptr(),
                    second_subject.len(),
                    0,
                    second_subject.as_ptr().cast(),
                    1,
                    0,
                    second_caps.as_mut_ptr(),
                    second_caps.len() as i32,
                    &mut second_flags,
                )
            },
            3
        );
        assert_eq!(first_caps, [0, 2, 0, 1, 1, 2]);
        assert_eq!(second_caps, [0, 1, 0, 1, -1, -1]);
        assert_eq!(first_flags, EXEC_CACHE_FILL);
        assert_eq!(second_flags, EXEC_CACHE_FILL);

        let mut retained = [-1; 6];
        assert_eq!(
            unsafe {
                mal_regexp_copy_captures(first, retained.as_mut_ptr(), retained.len() as i32)
            },
            3
        );
        assert_eq!(retained, first_caps);

        unsafe {
            mal_regexp_release(first);
            mal_regexp_release(second);
        }
    }

    #[test]
    fn repeated_immutable_subjects_use_ascii_after_one_utf16_probe() {
        clear_cache();
        let pattern = utf16("value=([0-9]{1,})|^$");
        let subject = utf16("prefix value=42 suffix");
        let compiled = unsafe { handle(&pattern, 0) };
        let mut caps = [-1; 4];
        let mut flags = 0;

        for (expected_flags, epoch) in [
            (EXEC_CACHE_FILL, 7),
            (EXEC_FAST | EXEC_CACHE_FILL, 7),
            (EXEC_FAST | EXEC_CACHE_HIT, 7),
            (EXEC_CACHE_FILL, 8),
        ] {
            assert_eq!(
                unsafe {
                    mal_regexp_exec(
                        compiled,
                        subject.as_ptr(),
                        subject.len(),
                        0,
                        subject.as_ptr().cast(),
                        11,
                        epoch,
                        caps.as_mut_ptr(),
                        caps.len() as i32,
                        &mut flags,
                    )
                },
                2
            );
            assert_eq!(flags, expected_flags);
            assert_eq!(caps, [7, 15, 13, 15]);
        }

        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn fast_literal_and_class_plan_writes_captures_without_a_match_allocation() {
        clear_cache();
        let pattern = utf16("^level=([A-Z]+);user=([a-z]+)-([0-9]+);action=([a-z]+);");
        let subject = utf16("level=INFO;user=alpha-17;action=read;");
        let compiled = unsafe { handle(&pattern, 0) };
        let compiled_pattern = unsafe { &*(compiled as *const CompiledPattern) };
        assert!(compiled_pattern.built.fast().is_some());

        let mut captures = [-1; 10];
        let mut flags = 0;
        assert_eq!(
            unsafe {
                mal_regexp_exec(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    0,
                    subject.as_ptr().cast(),
                    1,
                    0,
                    captures.as_mut_ptr(),
                    captures.len() as i32,
                    &mut flags,
                )
            },
            5
        );
        assert_eq!(flags, EXEC_FAST);
        assert_eq!(captures, [0, 37, 6, 10, 16, 21, 22, 24, 32, 36]);

        let mut retained = [-1; 10];
        assert_eq!(
            unsafe {
                mal_regexp_copy_captures(compiled, retained.as_mut_ptr(), retained.len() as i32)
            },
            5
        );
        assert_eq!(retained, captures);
        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn fast_entries_agree_with_the_general_entries_and_decline_other_patterns() {
        let route = r"^\/users\/([^\/]+)(\/)?$";
        let cases = [
            (route, FLAG_IGNORE_CASE, "/USERS/a%20b/", 3, 3),
            (route, FLAG_IGNORE_CASE, "/users/42", 3, 3),
            (route, FLAG_IGNORE_CASE, "/middleware", 0, 0),
            (r"\s*([^;\s]*)(?:;|\s|$)", 0, "  text/plain ;q=1", 2, 2),
            (r"(\d+)", FLAG_STICKY, "a12", 0, 0),
            (
                r"^(\D+)\1\.ts$",
                FLAG_IGNORE_CASE,
                "abAB.js",
                0,
                EXEC_NO_FAST_PLAN,
            ),
            (
                r"^(\D+)\1\.ts$",
                FLAG_IGNORE_CASE,
                "abAB.ts",
                2,
                EXEC_NO_FAST_PLAN,
            ),
        ];
        for (pattern, flags, subject, expected_general, expected_fast) in cases {
            let compiled = unsafe { handle(&utf16(pattern), flags) };
            let units = utf16(subject);
            let mut general = [-1; FAST_CAPTURE_SLOTS];
            let general_groups = unsafe {
                mal_regexp_exec(
                    compiled,
                    units.as_ptr(),
                    units.len(),
                    0,
                    core::ptr::null(),
                    0,
                    0,
                    general.as_mut_ptr(),
                    6,
                    core::ptr::null_mut(),
                )
            };
            let mut wide = [-1; FAST_CAPTURE_SLOTS];
            let wide_groups = unsafe {
                mal_regexp_exec_fast(compiled, units.as_ptr(), units.len(), 0, wide.as_mut_ptr())
            };
            let mut narrow = [-1; FAST_CAPTURE_SLOTS];
            let narrow_groups = unsafe {
                mal_regexp_exec_fast_latin1(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    0,
                    narrow.as_mut_ptr(),
                )
            };
            assert_eq!(
                (general_groups, wide_groups, narrow_groups),
                (expected_general, expected_fast, expected_fast),
                "{pattern} on {subject}"
            );
            let slots = 2 * expected_fast.max(0) as usize;
            assert_eq!(wide[..slots], general[..slots], "{pattern} on {subject}");
            assert_eq!(narrow[..slots], general[..slots], "{pattern} on {subject}");
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn fast_plan_is_conservative_about_flags_and_greedy_backtracking() {
        assert!(compile_fast_pattern(&utf16("value=([0-9]+)"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("payload=[a-z]+"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("value="), 0).is_some());
        assert!(compile_fast_pattern(&utf16("value$"), 0).is_some());
        assert!(compile_fast_pattern(&utf16(r"^(?:\/users\/([^\/]+))(?:\/$)?$"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("[a-z]+a"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("[a-z]+[a-c]"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("[a-c]+d?b"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?:ab)?a"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(a*)?"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("a+?"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("a+?b?"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(a+?)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("a+?a"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?:ab)+?c"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?:ab)??c"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("a+?b"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("[a-z]+?$"), 0).is_some());
        assert!(
            compile_fast_pattern(&utf16(r"^\/users\/(?:([^\/]+?))\/?$"), FLAG_IGNORE_CASE)
                .is_some()
        );
        assert!(compile_fast_pattern(&utf16("a|b"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("ab|ac"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("a|"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("(?:a|ab)c"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?:a|ab)$"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?:|a)b"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?:a|ab)+"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("^a|b"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(a)*"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?:a*)*"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?:ab)*a"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r":\d{4}$|[^0-9a-z]"), 0).is_some());
        assert!(compile_fast_pattern(&utf16(r"\bword"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("x{2,1}"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("a{"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?<name>a)"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("(?<=a)b"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("(?<!a)b"), 0).is_some());
        // A lookbehind past a choice point, one with a quantifier or capture, and
        // one that opens only the first top-level alternative stay with the engine.
        assert!(compile_fast_pattern(&utf16("a*(?<=b)a"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?<=a+)b"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?<=(a))b"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?<=a|b)c"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("(?<=a)b|c"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"(?<name>a)\k<name>"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("value=([0-9]+)"), FLAG_IGNORE_CASE).is_some());
        assert!(compile_fast_pattern(&utf16("caf\u{e9}"), FLAG_IGNORE_CASE).is_none());
        assert!(compile_fast_pattern(&utf16(r"[\u00e0-\u00ff]"), FLAG_IGNORE_CASE).is_none());
        assert!(compile_fast_pattern(&utf16("^value"), FLAG_MULTILINE).is_none());
        assert!(compile_fast_pattern(&utf16("value$"), FLAG_MULTILINE).is_none());
        assert!(compile_fast_pattern(&utf16("value(?=$|\\s)"), FLAG_MULTILINE).is_none());
        assert!(compile_fast_pattern(&utf16(r"a+?(?=$|a)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"a*(?=$|a)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"a(?=$|b)c"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"a(?=$|bc)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"a(?=$|b*)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"a(?=$|(b))"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"a(?=$|b)"), FLAG_MULTILINE).is_none());
        assert!(compile_fast_pattern(&utf16(r"a(?=$|b)"), FLAG_UNICODE).is_some());
        assert!(compile_fast_pattern(&utf16(r"a(?=$|[^b])"), FLAG_UNICODE).is_none());
        assert!(compile_fast_pattern(&utf16(r"a(?=$|b)"), FLAG_UNICODE_SETS).is_some());
    }

    #[test]
    fn unicode_set_operations_compare_case_folded_operands() {
        let flags = Flags::from("iv");
        for (pattern, subject, expected) in [
            (r"[\w--[a-r]]", "a2b😀bS", vec!["2", "S"]),
            (r"[[\q{AB|K}]&&[\q{ab}]]", "xabKkK", vec!["ab"]),
            (r"[\q{K|AB}--\q{k|ab}]", "ABKkK", vec![]),
            (r"[\q{AK}&&\q{ak}]", "AK aK", vec!["AK", "aK"]),
        ] {
            let re = Regex::with_flags(pattern, flags).unwrap();
            let matches: Vec<_> = re.find_iter(subject).map(|m| m.as_str(subject)).collect();
            assert_eq!(matches, expected, "{pattern}");
        }
    }

    #[test]
    fn single_character_class_strings_match_every_simple_case_equivalent() {
        let subject = "xabKkK";
        let re = Regex::with_flags(
            r"[\q{AB|k}]",
            regress_flags(FLAG_UNICODE_SETS | FLAG_IGNORE_CASE),
        )
        .unwrap();
        let matches: Vec<_> = re.find_iter(subject).map(|m| m.as_str(subject)).collect();
        assert_eq!(matches, ["ab", "K", "k", "K"]);
    }

    #[test]
    fn empty_class_strings_follow_longer_matches_and_remain_available_on_backtracking() {
        let flags = regress_flags(FLAG_UNICODE_SETS);
        for (pattern, subject, expected) in [
            (r"[\q{|ab}a]", "ab", "ab"),
            (r"[a\q{ab|}]", "ax", "a"),
            (r"[a\q{ab||}]", "x", ""),
            (r"[a\q{ab|}]ab", "ab", "ab"),
            (r"[\q{}&&\q{|x}]", "", ""),
        ] {
            let re = Regex::with_flags(pattern, flags).unwrap();
            assert_eq!(
                re.find(subject).map(|m| m.as_str(subject)),
                Some(expected),
                "{pattern}"
            );
        }
    }

    #[test]
    fn negated_unicode_sets_check_string_possibility_before_matching() {
        let flags = regress_flags(FLAG_UNICODE_SETS);
        for pattern in [
            r"[^\q{}]",
            r"[^[\q{a|}]]",
            r"[^\q{ab}&&\q{cd}]",
            r"[^\q{ab}--\q{ab}]",
        ] {
            assert!(Regex::with_flags(pattern, flags).is_err(), "{pattern}");
        }
        for pattern in [
            r"[^\q{a|b}]",
            r"[^\q{}&&a]",
            r"[^a--\q{}]",
            r"[^a&&\p{RGI_Emoji}]",
        ] {
            let re = Regex::with_flags(pattern, flags).unwrap();
            assert!(re.find("x").is_some(), "{pattern}");
        }
    }

    #[test]
    fn unicode_sets_plans_decline_strings_properties_and_non_unit_members() {
        let v = FLAG_UNICODE_SETS;
        assert!(compile_fast_pattern(&utf16(r"[[a-c]--[b]]"), v).is_some());
        assert!(compile_fast_pattern(&utf16(r"[\q{a|b}]"), v).is_some());
        assert!(compile_fast_pattern(&utf16(r"[\q{ab}]"), v).is_none());
        assert!(compile_fast_pattern(&utf16(r"[\q{|a}]"), v).is_none());
        assert!(compile_fast_pattern(&utf16(r"[\p{ASCII}--[a]]"), v).is_none());
        assert!(compile_fast_pattern(&utf16(r"[^a]"), v).is_none());
        assert!(compile_fast_pattern(&utf16(r"[\u{1F680}--[a]]"), v).is_none());
        assert!(compile_fast_pattern(&utf16(r"[\ud800--a]"), v).is_none());
        assert!(compile_fast_pattern(&utf16(r"[[a]&&[b]]"), v).is_none());
        assert!(compile_fast_pattern(&utf16(r"[[a-c]--[b]]"), v | FLAG_IGNORE_CASE).is_none());
    }

    #[test]
    fn unicode_plans_consume_astral_literals_only_as_whole_pairs() {
        assert!(compile_fast_pattern(&utf16("(a)?b"), FLAG_UNICODE).is_some());
        assert!(compile_fast_pattern(&utf16(r"[\u0100-\ud7ff]+"), FLAG_UNICODE).is_some());
        assert!(compile_fast_pattern(&utf16("a\u{1F600}"), FLAG_UNICODE).is_some());
        assert!(compile_fast_pattern(&utf16(r"a\ud83d\ude00"), FLAG_UNICODE).is_some());
        assert!(compile_fast_pattern(&utf16(r"\ud800"), FLAG_UNICODE).is_none());
        assert!(compile_fast_pattern(&utf16(r"[\u0100-\ud800]"), FLAG_UNICODE).is_none());
        assert!(compile_fast_pattern(&utf16(r"(?:a|\S)"), FLAG_UNICODE).is_none());
        assert!(compile_fast_pattern(&utf16("a"), FLAG_UNICODE | FLAG_IGNORE_CASE).is_none());
    }

    #[test]
    fn unicode_batches_step_over_a_surrogate_pair_after_an_empty_match() {
        let pattern = utf16("a?");
        for (flags, expected) in [
            (FLAG_UNICODE, &[0, 0, 2, 3, 3, 3][..]),
            (0, &[0, 0, 1, 1, 2, 3, 3, 3][..]),
        ] {
            let compiled = unsafe { handle(&pattern, flags) };
            let subject = [0xd83d, 0xde00, u16::from(b'a')];
            let mut captures = [-1; 16];
            let (mut slots, mut next, mut attempts) = (0, 0, 0);
            unsafe {
                mal_regexp_collect_fast(
                    compiled,
                    subject.as_ptr().cast(),
                    subject.len(),
                    0,
                    0,
                    captures.as_mut_ptr(),
                    captures.len(),
                    &mut slots,
                    &mut next,
                    &mut attempts,
                )
            };
            assert_eq!(&captures[..slots], expected);
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn unicode_searches_from_a_trail_surrogate_begin_at_its_pair() {
        let (b, x) = (u16::from(b'b'), u16::from(b'x'));
        let smile = [0xd83d, 0xde00];
        let smile_b = [0xd83d, 0xde00, b];
        let lone_trail = [x, 0xde00, b];
        let lead_then_pair = [0xd83d, 0xd83d, 0xde00];
        for (pattern, flags, subject, start, expected) in [
            ("a?", FLAG_UNICODE, &smile_b[..], 1, Some((0, 0))),
            ("a?", FLAG_UNICODE_SETS, &smile_b, 1, Some((0, 0))),
            ("a?", 0, &smile_b, 1, Some((1, 1))),
            ("a?", FLAG_UNICODE, &smile_b, 2, Some((2, 2))),
            ("[^a]", FLAG_UNICODE, &smile_b, 1, Some((0, 2))),
            (
                "[^a]",
                FLAG_UNICODE | FLAG_STICKY,
                &smile_b,
                1,
                Some((0, 2)),
            ),
            ("[^a]", FLAG_STICKY, &smile_b, 1, Some((1, 2))),
            ("\\u{1F600}", FLAG_UNICODE, &smile, 1, Some((0, 2))),
            ("^", FLAG_UNICODE, &smile, 1, Some((0, 0))),
            ("[^a]", FLAG_UNICODE, &lone_trail, 1, Some((1, 2))),
            ("[^a]", FLAG_UNICODE, &lead_then_pair, 2, Some((1, 3))),
            ("b", FLAG_UNICODE | FLAG_STICKY, &smile_b, 1, None),
        ] {
            let compiled = unsafe { handle(&utf16(pattern), flags) };
            assert!(!compiled.is_null());
            let range = |count: i32, caps: &[i32]| (count > 0).then(|| (caps[0], caps[1]));
            let mut caps = [-1; FAST_CAPTURE_SLOTS];
            let fast = unsafe {
                mal_regexp_exec_fast(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    start,
                    caps.as_mut_ptr(),
                )
            };
            if fast != EXEC_NO_FAST_PLAN {
                assert_eq!(
                    range(fast, &caps),
                    expected,
                    "fast /{pattern}/ from {start}"
                );
            }
            let mut caps = [-1; FAST_CAPTURE_SLOTS];
            let count = unsafe {
                mal_regexp_exec(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    start,
                    core::ptr::null(),
                    0,
                    0,
                    caps.as_mut_ptr(),
                    caps.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            assert_eq!(range(count, &caps), expected, "/{pattern}/ from {start}");
            unsafe { mal_regexp_release(compiled) };
        }
        let compiled = unsafe { handle(&utf16("a?"), FLAG_UNICODE) };
        let subject = [0xd83d, 0xde00, u16::from(b'a')];
        let mut captures = [-1; 16];
        let (mut slots, mut next, mut attempts) = (0, 0, 0);
        unsafe {
            mal_regexp_collect_fast(
                compiled,
                subject.as_ptr().cast(),
                subject.len(),
                0,
                1,
                captures.as_mut_ptr(),
                captures.len(),
                &mut slots,
                &mut next,
                &mut attempts,
            )
        };
        assert_eq!(&captures[..slots], &[0, 0, 2, 3, 3, 3]);
        unsafe { mal_regexp_release(compiled) };
    }

    // Trying every start of the run would take longer than anyone waits for this test.
    #[test]
    fn searches_that_open_with_a_run_try_it_once() {
        let digits = utf16(&"1".repeat(1 << 21));
        for pattern in [
            r"\d+$x",
            r"(\d+)-",
            r"\d+(?=px)",
            r"\d+?(?=p|q)",
            r"\d{2,}(?!1|$)",
        ] {
            let units = utf16(pattern);
            let parts = compile_pattern(&units, 0).unwrap();
            let mut slots = [0i32; FAST_CAPTURE_SLOTS];
            if let Some(fast) = parts.fast() {
                assert!(!fast.find(digits.as_slice(), 0, &mut slots, false));
            }
            assert!(
                parts.general().find_from_utf16(&digits, 0).next().is_none(),
                "{pattern}"
            );
        }
    }

    #[test]
    fn greedy_runs_may_overlap_a_continuation_that_cannot_fail() {
        assert!(compile_fast_pattern(&utf16(r"^\s*([^;\s]*)(?:;|\s|$)"), 0).is_some());
        assert!(compile_fast_pattern(&utf16(r"\s*([^,]*)(?:,|$)"), 0).is_some());
        assert!(compile_fast_pattern(&utf16(r"a*(?:a|$)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"\s*([^;\s]*)(?:;|\s)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"\s*?([^;\s]*)(?:;|\s|$)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"\s*([^;\s]*)(?:;|\s|$)x"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"\s*([^;\s]{0,3})(?:;|\s|$)"), 0).is_none());
        assert!(compile_fast_pattern(&utf16(r"\s*([^,\s]*)(?:,{2}|\s|$)"), 0).is_none());
    }

    #[test]
    fn inlined_groups_keep_a_leading_caret_on_every_alternative() {
        assert!(compile_fast_pattern(&utf16("^(?:a|b)c"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("^(?:a|b)"), 0).is_some());
        assert!(compile_fast_pattern(&utf16("^a|b"), 0).is_none());
        assert!(compile_fast_pattern(&utf16("^(?:a)|b"), 0).is_none());
    }

    fn fast_match_ranges(
        fast: &FastPattern,
        subject: &[u16],
        start: usize,
    ) -> Option<Vec<Option<(usize, usize)>>> {
        fast_search_ranges(fast, subject, start, false)
    }

    fn fast_search_ranges(
        fast: &FastPattern,
        subject: &[u16],
        start: usize,
        sticky: bool,
    ) -> Option<Vec<Option<(usize, usize)>>> {
        let mut slots = [0; FAST_CAPTURE_SLOTS];
        fast.find(subject, start, &mut slots, sticky)
            .then(|| capture_ranges(&slots, fast.capture_count + 1))
    }

    fn capture_ranges(slots: &[i32], groups: usize) -> Vec<Option<(usize, usize)>> {
        slots[..2 * groups]
            .chunks_exact(2)
            .map(|pair| (pair[0] >= 0).then(|| (pair[0] as usize, pair[1] as usize)))
            .collect()
    }

    /// Renders a prefix with each folded pair as a bracketed class, then the plan offset.
    fn prefix_summary(pattern: &str, flags: u32) -> (String, usize) {
        let fast = compile_fast_pattern(&utf16(pattern), flags)
            .unwrap_or_else(|| panic!("{pattern} has no fast plan"));
        let text = fast
            .prefix
            .iter()
            .map(|entry| {
                let unit = char::from_u32(u32::from(entry.unit)).unwrap();
                if entry.fold == 0 {
                    unit.to_string()
                } else {
                    let other = char::from_u32(u32::from(entry.unit & !entry.fold)).unwrap();
                    format!("[{other}{unit}]")
                }
            })
            .collect();
        (text, fast.plan_offset)
    }

    #[test]
    fn plans_record_the_units_every_match_begins_with() {
        for (pattern, flags, prefix, offset) in [
            (
                r"^(?:\/users\/([^\/]+))(?:\/$)?$",
                FLAG_IGNORE_CASE,
                "/[Uu][Ss][Ee][Rr][Ss]/",
                7,
            ),
            (
                r"^\/users\/(?:([^\/]+?))\/?$",
                FLAG_IGNORE_CASE,
                "/[Uu][Ss][Ee][Rr][Ss]/",
                7,
            ),
            (r"^(?:\/json)(?:\/$)?$", 0, "/json", 5),
            (r"^\/(users)\/(\d+)", 0, "/users/", 1),
            (r"^a{2,4}b", 0, "aa", 2),
            (r"^abcdefghijkl", 0, "abcdefgh", 8),
            (r"^[@`]x", 0, "[@`]x", 2),
            (r"^\[x", FLAG_IGNORE_CASE, "[[Xx]", 2),
            (r"users\/(\d+)", 0, "users/", 0),
            (r"^(?:api\/)?users", 0, "", 0),
            (r"^\/(?:json|form)", 0, "/", 1),
            (r"^[a-c]x", 0, "", 0),
            (r"^\/assets(?=$|\/)", 0, "/assets", 7),
        ] {
            assert_eq!(
                prefix_summary(pattern, flags),
                (prefix.to_string(), offset),
                "{pattern}"
            );
        }
    }

    #[test]
    fn ignore_case_plans_keep_non_ascii_units_off_ascii_letters() {
        for (pattern, subject) in [
            (r"\w", "\u{212a}"),
            ("k", "\u{212a}"),
            ("s", "\u{17f}"),
            ("[a-z]", "\u{17f}"),
        ] {
            let fast = compile_fast_pattern(&utf16(pattern), FLAG_IGNORE_CASE).unwrap();
            assert!(
                fast_match_ranges(&fast, &utf16(subject)[..], 0).is_none(),
                "{pattern}"
            );
        }
        let fast = compile_fast_pattern(&utf16("k"), FLAG_IGNORE_CASE).unwrap();
        assert!(fast_match_ranges(&fast, &utf16("K")[..], 0).is_some());
    }

    #[test]
    fn fast_plans_agree_with_the_backtracking_engine() {
        let cases = [
            (r"^(?:[^\n]|\n)*$", "🍎a\nÉ", FLAG_UNICODE),
            (
                r"^(?:[-?:](?=[a-zé猫𐐷])|(?![ ,])[a-zé猫𐐷])#*(?: *(?:[:](?=[a-zé猫𐐷])|[a-zé猫𐐷])#*)*$",
                "-é# 猫:𐐷",
                FLAG_UNICODE,
            ),
            (
                r"^(?:[-?:](?=[a-zé猫𐐷])|(?![ ,])[a-zé猫𐐷])#*(?: *(?:[:](?=[a-zé猫𐐷])|[a-zé猫𐐷])#*)*$",
                "-é# 猫:",
                FLAG_UNICODE,
            ),
            (r"^(?=[abc])(?:|a){2,3}bc*$", "abbc", FLAG_UNICODE),
            (
                r"^(?:(?![x]|\uFEFF)[\u0000-\u{10ffff}])*$",
                "🍎a\nÉ",
                FLAG_UNICODE,
            ),
            (
                r"^(?:(?![x]|\uFEFF)[\u0000-\u{10ffff}])*$",
                "🍎x\nÉ",
                FLAG_UNICODE,
            ),
            (
                r"^(?:(?=[\p{Letter}])[\u0000-\u{10ffff}])*$",
                "é猫𐐷",
                FLAG_UNICODE,
            ),
            (r"^\p{Letter}{3,4}$", "é猫𐐷", FLAG_UNICODE),
            (r"\p{Letter}+", "@😀é猫𐐷!", FLAG_UNICODE),
            (r"\p{Letter}+", "@😀é猫𐐷!", FLAG_UNICODE | FLAG_STICKY),
            (r".[/:]", "\n/x:猫/a", 0),
            (r".[/:]", "\n/x:猫/a", FLAG_STICKY),
            (r"[^abc][x]", "axbx\nxx", 0),
            (
                r#"([^\s=]+)\s*(=\s*(?:"([^"]*)"|'([^']*)'))?"#,
                "é='cat'\n魚=\"fish\"",
                FLAG_MULTILINE,
            ),
            (r"([^=\s]+)", "word\nnext", FLAG_MULTILINE),
            (r"^(?:be|berry|beet|bench|band)$", "beet", 0),
            (r"^(?:be|berry|beet|bench|band)$", "beer", 0),
            (
                r"^(?:ab|abcdefghi|abcdefghijklmno|abcdefghié)$",
                "abcdefghié",
                0,
            ),
            (
                r"^(?:ab|abcdefghi|abcdefghijklmno|abcdefghié)$",
                "abcdefghi\u{1e9}",
                0,
            ),
            (
                r"^(?:ab|abcdefghi|abcdefghijklmno|abcdefghié)$",
                "abcdefghijklmno",
                0,
            ),
            (r"^(?:~|[Nn]ull|NULL)?$", "", 0),
            (r"^(?:~|[Nn]ull|NULL)?$", "Null", FLAG_STICKY),
            (r"^(?:~|[Nn]ull|NULL)?$", "nULL", 0),
            (
                r"^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-(\d+))?$",
                "17.0-3",
                0,
            ),
            (
                r"^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-(\d+))?$",
                "17.00",
                0,
            ),
            (
                r"^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-(\d+))?$",
                "17.0",
                0,
            ),
            (r"^([a-z]+)(?:(-\d+)q)?", "hi-4z", 0),
            (
                r"^([a-z]+)([0-9]{2})$",
                "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz12",
                0,
            ),
            (
                r"^([\u0100-\u011f]+)([0-9]{2})$",
                "ĀāĂăĄąĆćĈĉĊċČčĎďĐđĒēĔĕĖėĘęĚěĜĝĞğ57",
                0,
            ),
            (r"^(=?)\s?([v=\s]*)([0-9]+)$|^$", "= v==42", 0),
            (r"^([a-z]+)$|^([0-9]+)$", "42", 0),
            (r"^(?=$|/)", "/posts/p499", FLAG_IGNORE_CASE),
            (r"^/([^/]+?)(?=$|/)", "/posts/p499", FLAG_IGNORE_CASE),
            (r"^/([^/]+?)(?=$|/)", "/POSTS", FLAG_IGNORE_CASE),
            (r"^/([^/]+?)(?=$|/)", "/posts\n", FLAG_IGNORE_CASE),
            (r"(a+?)(?=$|b)", "xaaab", 0),
            (r"(a+?)(?=$|[bc])", "xaaac", 0),
            (r"(a+?)(?=$|B)", "xaaab", FLAG_IGNORE_CASE),
            (r"(?=$|\s)", "a b", 0),
            (r"(?=$|[^a-z])", "abcé", FLAG_IGNORE_CASE),
            (r"(?=$|.)", "a\n", 0),
            (r"(?=$|é)", "aé", 0),
            (r"(?<key>[a-z]+)=(?<value>\d+)", "route=123", 0),
            (r"(?<outer>(?<inner>birch))", "birch", 0),
            (r"(?:(?<tree>birch)|(?<tree>cedar))(?<tail>x)?", "cedar", 0),
            (r"(?:(?<tree>birch)|(?<tree>cedar))(?<tail>x)?", "birchx", 0),
            (r"(?<\u0061>é)(?<β>x)?", "é", 0),
            (r"(?<tree>[a-z]+)=(?<count>\d+)", "no match", 0),
            (r#"^(?:\/users\/([^\/]+))(?:\/$)?$"#, "/users/a b/", 0),
            (r#"^(?:\/middleware)(?:\/$)?$"#, "/middleware/", 0),
            (
                r#"^ *([A-Za-z0-9][A-Za-z0-9!#$&^_-]{0,126})\/([A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}) *$"#,
                " application/json ",
                0,
            ),
            (
                r#"^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$"#,
                "text/plain",
                0,
            ),
            (r#"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$"#, "token", 0),
            (r#"\+"#, "a+b", 0),
            (r#"%5B"#, "x%5By", 0),
            (
                r#"^[\x20\x09\x0a\x0d]*([^\x20\x09\x0a\x0d])"#,
                " \tvalue",
                0,
            ),
            (r#"^[\u0020-\u003A\u003D-\u007E]*$"#, "abc=;", 0),
            (r#"^text\/"#, "text/html", 0),
            (r#"a{2,3}b"#, "aaab", 0),
            (r#"(?:ab)?c$"#, "abc", 0),
            (r#"x(\d+)(?:\.(\d+))?y"#, "x12.5y", 0),
            (r#"(\w+)=([^;]*);?"#, "k=v;", 0),
            (r#"\s*,\s*"#, "a , b", 0),
            (r#"\u00e9+"#, "\u{e9}\u{e9}", 0),
            (r#".+"#, "abc", 0),
            (r#"a.c"#, "abc", 0),
            (r#"(a)(b)?"#, "ab", 0),
            (r#"[^a]+a"#, "bba", 0),
            (r#"^$"#, "", 0),
            (r#"x*"#, "xx", 0),
            (r#"([a-z]+)-(\d{2})"#, "ab-12", 0),
            (r#"(?:-(\S+))?$"#, "-foo", 0),
            (r#"\W\D"#, "!a", 0),
            (r#"(?:(a)b)?c"#, "abc", 0),
            (r#"x(?:(a)b)?"#, "xab", 0),
            (
                r#"^(?:\/users\/([^\/]+))(?:\/$)?$"#,
                "/Users/AB/",
                FLAG_IGNORE_CASE,
            ),
            (r#"^(?:\/json)(?:\/$)?$"#, "/JSON/", FLAG_IGNORE_CASE),
            (r#"[a-c]+X"#, "abCx", FLAG_IGNORE_CASE),
            (r#"(\w+)=([^;]*);?"#, "Key=Value;", FLAG_IGNORE_CASE),
            (r#"^text\/"#, "TEXT/html", FLAG_IGNORE_CASE),
            (r#"[^a-z]+"#, "1-A_", FLAG_IGNORE_CASE),
            (r#"x(\d+)y"#, "X12Y", FLAG_IGNORE_CASE),
            (r#"\W\Ds"#, "!aS", FLAG_IGNORE_CASE),
            (r#"[A-z]+"#, "a^Z", FLAG_IGNORE_CASE),
            (
                r#"; *([!#$%&'*+.^_`|~0-9A-Za-z-]+) *= *("(?:[\u000b\u0020\u0021\u0023-\u005b\u005d-\u007e\u0080-\u00ff]|\\[\u000b\u0020-\u00ff])*"|[!#$%&'*+.^_`|~0-9A-Za-z-]+) *"#,
                "; charset=\"u\\\"t\" ;q=0.5",
                0,
            ),
            (r#"(?:;|,)\s*"#, "a; b", 0),
            (r#"a(?:bc|d)*e"#, "abcdde", 0),
            (r#"x(?:y|$)"#, "xy", 0),
            (r#"(?:ab|cd)+"#, "abcdab", 0),
            (r#"(foo|bar)baz"#, "barbaz", 0),
            (
                r"^(\d{0,3}[a-z][a-z0-9]*|0|[1-9]\d*)(?:\.(\d+))?$",
                "12a4.9",
                0,
            ),
            (r"^/files/([^]+)(?:/$)?$", "/FiLes/\n/😀/", FLAG_IGNORE_CASE),
            (r#"(?:(a)|b)c"#, "bc", 0),
            (r#"(?:a|b)(c|d)?"#, "ad", FLAG_IGNORE_CASE),
            (
                r#"^\/users\/(?:([^\/]+?))\/?$"#,
                "/users/a b",
                FLAG_IGNORE_CASE,
            ),
            (
                r#"^\/users\/(?:([^\/]+?))\/?$"#,
                "/USERS/ab/",
                FLAG_IGNORE_CASE,
            ),
            (
                r#"^\/users\/(?:([^\/]+?))\/?$"#,
                "/users/a/b",
                FLAG_IGNORE_CASE,
            ),
            (
                r#"^\/users\/(?:([^\/]+?))\/?$"#,
                "/users/",
                FLAG_IGNORE_CASE,
            ),
            (r#"a+?b"#, "xaaab", 0),
            (r#"a{2,3}?b"#, "aaaab", 0),
            (r#"([a-z]+?)$"#, "ab1cd", 0),
            (r#"x([0-9]*?)y"#, "x12y", 0),
            (r#":\d{4}$|[^0-9a-z]"#, "cp:1252", 0),
            (r#":\d{4}$|[^0-9a-z]"#, "a:12b-", 0),
            (r#"a|ab"#, "xab", 0),
            (r#"(ab)|(a)"#, "xab", 0),
            (r#"x(?:a|ab)"#, "xab", 0),
            (r#"x(a|ab)?"#, "xab", 0),
            (r#"a|"#, "ba", 0),
            (r#"a(?:b|bc)"#, "ABC", FLAG_IGNORE_CASE),
            (r#"(([a-c]{1,3})z)"#, "aabczabz", 0),
            (r#"([a-z]+)=([0-9]{1,3})"#, "oak=1234;elm=9", 0),
            (r#"((ab)(c+))$"#, "xabccc", 0),
            (r#"((a{0})b)"#, "bab", 0),
            (r#"([\u0000-\uffff]+)"#, "aΣé", 0),
            (r#"users\/(\d+)"#, "/v1/users/42", FLAG_IGNORE_CASE),
            (r#"^(?:api\/)?users"#, "api/users", 0),
            (r#"^\/(?:json|form)\/x"#, "/FORM/X", FLAG_IGNORE_CASE),
            (r#"^a{2,4}b"#, "aaaab", 0),
            (r#"^x+y"#, "xXy", FLAG_IGNORE_CASE),
            (r#"^abcdefghijkl"#, "ABCDEFGHIJKL", FLAG_IGNORE_CASE),
            (r#"^\/(users)\/(\d+)"#, "/USERS/9", FLAG_IGNORE_CASE),
            (r#"^\/assets(?=$|\/)"#, "/assets/x", FLAG_IGNORE_CASE),
            (r#"^[@`]x"#, "`x", 0),
            (r#"^[\u00c0\u00e0]b"#, "\u{e0}b", 0),
            (r#"^\[x"#, "[x", FLAG_IGNORE_CASE),
            (r#"^\u00e9+x"#, "\u{e9}x", 0),
            (r#"^ab"#, "ab", 0),
            (
                r#"^\s*([^;\s]*)(?:;|\s|$)"#,
                "application/json; charset=utf-8",
                0,
            ),
            (r#"^\s*([^;\s]*)(?:;|\s|$)"#, " \u{3000}text/html ", 0),
            (r#"\s*([^;\s]*)(?:;|\s|$)"#, "a ;b", 0),
            (r#"\s*([^,]*)(?:,|$)"#, " x, y", 0),
            (r#"^(?:a|b)c"#, "bc", 0),
            (r#"(?:x(?:ab|c))+d"#, "xabxcd", 0),
            (r#"(?<=a)(?<letter>2)(?<digit>b)?"#, "a2b\u{1F680}b", 0),
            (r#"(?<!a)(2)(b)?"#, "a2b2b", 0),
            (r#"(?<=[ab]c)\d+"#, "ac12 bc3 c4", 0),
            (r#"(?<![a-z_])x"#, "ax _x x", 0),
            (r#"(?<=A)b"#, "ab Ab aB", FLAG_IGNORE_CASE),
            (r#"(?<=\$)\d+(?:\.\d+)?"#, "$12.5 13 $7", 0),
            (r#"(?<=a)(?<!ba)c"#, "ac bac aac", 0),
            (r#"^(?<=a)b"#, "ab", 0),
            (r#"^(?<!a)b"#, "b", 0),
            (r#"(?<=)a"#, "ba", 0),
            (r#"(?<!)a"#, "ba", 0),
            (r#"(?<=\u{1F680})b"#, "\u{1F680}b b", FLAG_UNICODE),
            (r#"(?<!a)b"#, "\u{1F680}b ab", FLAG_UNICODE),
            (
                r"(?<letter>[[a-c]--[b]])(?<digit>2)?",
                "a2b\u{1F680}b",
                FLAG_UNICODE_SETS,
            ),
            (
                r"(?<letter>[[a-c]&&[b-d]])(?<digit>2)?",
                "a2b\u{1F680}b",
                FLAG_UNICODE_SETS,
            ),
            (
                r"([[a-z]--[aeiou]]{2,})(\d)?",
                "street rhythm2",
                FLAG_UNICODE_SETS,
            ),
            (r"[\w--\d]+", "ab12_c\u{e9}", FLAG_UNICODE_SETS),
            (r"[[^a-z]&&[\x20-\x7e]]", "a B;", FLAG_UNICODE_SETS),
            (r"[\D&&[0-9a]]", "0a9", FLAG_UNICODE_SETS),
            (
                r"[[\s\w]--[\x80-\u{10FFFF}]]+",
                "a b\u{3000}\u{1F680}c",
                FLAG_UNICODE_SETS,
            ),
            (
                r"[\q{a|\u00e9|x}\d]+",
                "xa9\u{e9}\u{1F680}",
                FLAG_UNICODE_SETS,
            ),
            (r"[a--b]c", "ac bc", FLAG_UNICODE_SETS),
            (r"[\-\&\q{\}}]", "-&}", FLAG_UNICODE_SETS),
        ];
        let extras = [
            'a', 'b', 'c', 'x', 'y', 'Z', '0', '9', ' ', '/', ';', '=', ',', '-', '.', '\t',
            '\u{e9}', '\u{ff}', '\u{100}', '\u{2028}', '\u{3000}', 'A', 'S', 'X', '\u{c9}',
            '\u{17f}', '\u{212a}', 'k', 's',
        ];
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for (pattern, seed, flags) in cases {
            let units = utf16(pattern);
            let parts = compile_pattern(&units, flags)
                .unwrap_or_else(|error| panic!("{pattern}: {error:?}"));
            let fast = parts
                .fast()
                .unwrap_or_else(|| panic!("{pattern} has no fast plan"));
            let regex = parts.general();
            let mut alphabet: Vec<u16> =
                units.iter().copied().filter(|unit| *unit < 0x80).collect();
            alphabet.extend(extras.iter().map(|unit| *unit as u16));
            for round in 0..1200 {
                let mut subject: Vec<u16> = if round % 2 == 0 {
                    utf16(seed)
                } else {
                    Vec::new()
                };
                let edits = if round % 2 == 0 {
                    next() % 4
                } else {
                    next() % 11
                };
                for _ in 0..edits {
                    let unit = alphabet[(next() % alphabet.len() as u64) as usize];
                    let position = (next() % (subject.len() as u64 + 1)) as usize;
                    match next() % 3 {
                        0 if position < subject.len() => subject[position] = unit,
                        1 if position < subject.len() => {
                            subject.remove(position);
                        }
                        _ => subject.insert(position, unit),
                    }
                }
                for start in 0..=subject.len() {
                    // As in `find_wide`, a Unicode pattern reads surrogate pairs as
                    // one code point.
                    let found = if flags & (FLAG_UNICODE | FLAG_UNICODE_SETS) != 0 {
                        regex.find_from_utf16(&subject, start).next()
                    } else {
                        regex.find_from_ucs2(&subject, start).next()
                    };
                    let expected = found.map(|found| {
                        let groups = found
                            .captures
                            .iter()
                            .map(|capture| capture.as_ref().map(|range| (range.start, range.end)));
                        let mut ranges = vec![Some((found.range.start, found.range.end))];
                        ranges.extend(groups);
                        ranges
                    });
                    // A sticky search succeeds exactly when the search from `start`
                    // finds its first match there.
                    let sticky = expected
                        .clone()
                        .filter(|ranges| ranges[0].is_some_and(|(begin, _)| begin == start));
                    if parts.bytes().is_some() && subject.iter().all(|unit| *unit <= 0xff) {
                        let bytes: Vec<u8> = subject.iter().map(|unit| *unit as u8).collect();
                        for (only_start, expected) in [(false, &expected), (true, &sticky)] {
                            let mut slots = [-1; FAST_CAPTURE_SLOTS];
                            let groups = exec_bytes(&parts, only_start, &bytes, start, &mut slots);
                            let found =
                                (groups != 0).then(|| capture_ranges(&slots, groups as usize));
                            assert_eq!(
                                found.as_ref(),
                                expected.as_ref(),
                                "{pattern} on Latin-1 {subject:?} from {start}"
                            );
                        }
                    }
                    // What a trial declines, the general program finds.
                    if fast.preferred {
                        continue;
                    }
                    assert_eq!(
                        fast_match_ranges(fast, &subject[..], start),
                        expected,
                        "{pattern} on {subject:?} from {start}"
                    );
                    assert_eq!(
                        fast_search_ranges(fast, &subject[..], start, true),
                        sticky,
                        "{pattern} sticky on {subject:?} from {start}"
                    );
                }
            }
        }
    }

    #[test]
    fn representative_patterns_keep_their_search_plans() {
        let cases = [
            (r"[ \t]\n|\n[ \t]", 0, "tree"),
            (r"^([a-z]+)([0-9]{2})$", 0, "linear"),
            (r"\p{Letter}+", FLAG_UNICODE, "scalar run"),
            (r"^(?=a)a+$", FLAG_UNICODE, "whole input"),
            (r".[/:]", 0, "second unit"),
            (r"abc", 0, "literal"),
            (r"[a-c]{2,3}", 0, "repeat"),
            (r"\s+", 0, "run"),
            (r"(?=$|/)", 0, "end or class"),
        ];
        for (pattern, flags, expected) in cases {
            let parts = compile_pattern(&utf16(pattern), flags).unwrap();
            let kind = parts.fast().map(|plan| match &plan.program {
                FastProgram::Tree(_) if !plan.preferred => "tree",
                FastProgram::Tree(_) => "preferred tree",
                FastProgram::Linear(_) => "linear",
                FastProgram::ScalarRun(_) => "scalar run",
                FastProgram::WholeInput(_) => "whole input",
                FastProgram::Second(_) => "second unit",
                FastProgram::Literal(_) => "literal",
                FastProgram::Repeat { .. } => "repeat",
                FastProgram::Run { .. } => "run",
                FastProgram::EndOrClass(_) => "end or class",
            });
            assert_eq!(kind, Some(expected), "{pattern}");
        }
    }

    fn assert_boundary_match(pattern: &str, flags: u32, hit: &str, miss: &str, captures: &[i32]) {
        let compiled = unsafe { handle(&utf16(pattern), flags) };
        let mut slots = [0; FAST_CAPTURE_SLOTS];
        for (text, expected) in [(hit, captures), (miss, &[][..])] {
            let subject = utf16(text);
            let groups = unsafe {
                mal_regexp_exec(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    0,
                    core::ptr::null(),
                    0,
                    0,
                    slots.as_mut_ptr(),
                    slots.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            assert_eq!(groups as usize * 2, expected.len(), "{pattern} on {text:?}");
            assert_eq!(&slots[..expected.len()], expected, "{pattern} on {text:?}");
        }
        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn whole_input_matches_at_and_beyond_table_limits() {
        for size in [63, 64] {
            let hit = "a".repeat(size);
            let pattern = format!("^(?=a){hit}$");
            assert_boundary_match(&pattern, FLAG_UNICODE, &hit, &hit[1..], &[0, size as i32]);
        }
        for size in [47, 48] {
            let set: String = (0..size)
                .map(|index| char::from_u32(0x4e00 + 2 * index).unwrap())
                .collect();
            let last = set.chars().last().unwrap().to_string();
            assert_boundary_match(
                &format!("^(?=[{set}])[{set}]+$"),
                FLAG_UNICODE,
                &last,
                "丁",
                &[0, 1],
            );
        }
        for count in [4, 5] {
            let hit = "ab".repeat(count);
            assert_boundary_match(
                &format!("^(?=a)(?:ab){{{count}}}$"),
                FLAG_UNICODE,
                &hit,
                &hit[2..],
                &[0, hit.len() as i32],
            );
        }
        for size in [2048, 2049] {
            let pattern = format!("^(?=a)[^{}]*$", "b".repeat(size - "^(?=a)[^]*$".len()));
            assert_boundary_match(&pattern, FLAG_UNICODE, "a😀", "ab", &[0, 3]);
        }
    }

    #[test]
    fn word_matches_at_and_beyond_table_limits() {
        for width in [16, 17] {
            let hit = "a".repeat(width);
            assert_boundary_match(
                &format!("^(?:{hit}|b)$"),
                0,
                &hit,
                &hit[1..],
                &[0, width as i32],
            );
        }
        for count in [64, 65] {
            let words: Vec<_> = (0..count).map(|id| format!("w{id:02}")).collect();
            assert_boundary_match(
                &format!("^(?:{})$", words.join("|")),
                0,
                &words[count - 1],
                "w99",
                &[0, 3],
            );
        }
        for size in [1024, 1025] {
            let mut words: Vec<_> = (0..63).map(|id| format!("w{id:02}abcdefghijkl")).collect();
            let last = "z".repeat(size - words.join("|").len() - "^(?:|)$".len());
            words.push(last.clone());
            assert_boundary_match(
                &format!("^(?:{})$", words.join("|")),
                0,
                &last,
                &last[1..],
                &[0, last.len() as i32],
            );
        }
    }

    #[test]
    fn captures_survive_the_dispatch_table_and_program_limits() {
        for width in [64, 65] {
            let last = char::from_u32(0x30 + width - 1).unwrap();
            assert_boundary_match(
                &format!("^(0a|{last}b|[5-9]+)(c)$"),
                0,
                &format!("{last}bc"),
                &format!("{last}ac"),
                &[0, 3, 0, 2, 2, 3],
            );
        }
        for total in [126, 127] {
            let mut pattern = String::from("^(k)");
            let mut hit = String::from("k");
            for start in (0..total).step_by(26) {
                let arms: Vec<_> = (0..(total - start).min(26))
                    .map(|offset| format!("{}x", (b'a' + offset as u8) as char))
                    .collect();
                pattern.push_str(&format!("(?:{})", arms.join("|")));
                hit.push_str(arms.last().unwrap());
            }
            pattern.push('$');
            assert_boundary_match(
                &pattern,
                0,
                &hit,
                &hit[..hit.len() - 1],
                &[0, hit.len() as i32, 0, 1],
            );
        }
    }

    #[test]
    fn fast_literal_candidate_scan_covers_unaligned_blocks_and_scalar_tails() {
        for target in 0..13 {
            let mut subject = vec![b'x' as u16; 13];
            subject[target] = b'v' as u16;
            assert_eq!(find_unit(&subject, 0, b'v' as u16), Some(target));
            assert_eq!(find_unit(&subject, target + 1, b'v' as u16), None);
        }

        let subject = utf16("x---v---");
        assert_eq!(find_unit(&subject, 1, b'v' as u16), Some(4));
        assert_eq!(find_unit(&subject, 1, b'z' as u16), None);
    }

    #[test]
    fn repeated_non_ascii_subjects_remain_on_utf16_without_rescanning() {
        clear_cache();
        let pattern = utf16(".|^$");
        let subject = utf16("é");
        let compiled = unsafe { handle(&pattern, 0) };
        let mut caps = [-1; 2];
        let mut flags = 0;

        for expected_flags in [EXEC_CACHE_FILL, EXEC_CACHE_FILL, EXEC_CACHE_HIT] {
            assert_eq!(
                unsafe {
                    mal_regexp_exec(
                        compiled,
                        subject.as_ptr(),
                        subject.len(),
                        0,
                        subject.as_ptr().cast(),
                        11,
                        7,
                        caps.as_mut_ptr(),
                        caps.len() as i32,
                        &mut flags,
                    )
                },
                1
            );
            assert_eq!(flags, expected_flags);
            assert_eq!(caps, [0, 1]);
        }

        unsafe { mal_regexp_release(compiled) };
    }

    unsafe fn exec_latin1(
        compiled: *mut core::ffi::c_void,
        subject: &[u8],
        identity: usize,
        epoch: u32,
        caps: &mut [i32],
        flags: &mut u32,
    ) -> i32 {
        unsafe {
            mal_regexp_exec_latin1(
                compiled,
                subject.as_ptr(),
                subject.len(),
                0,
                identity as *const core::ffi::c_void,
                11,
                epoch,
                caps.as_mut_ptr(),
                caps.len() as i32,
                flags,
            )
        }
    }

    #[test]
    fn an_overlapping_suffix_can_require_a_shorter_capture() {
        for (pattern, subject, expected) in [
            (r"^(\d*x|\d+)x$", "12x", [0, 3, 0, 2]),
            (r"^([^]{1,2})(?:bc)?$", "abc", [0, 3, 0, 1]),
            (r"^([^]+?)(?:bc)?$", "abc", [0, 3, 0, 1]),
        ] {
            let compiled = unsafe { handle(&utf16(pattern), 0) };
            let mut caps = [-1; 4];
            let count =
                unsafe { exec_latin1(compiled, subject.as_bytes(), 1, 0, &mut caps, &mut 0) };
            assert_eq!(count, 2, "{pattern} on {subject}");
            assert_eq!(caps, expected, "{pattern} on {subject}");
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn a_failed_greedy_group_cannot_skip_a_participating_capture() {
        let pattern = utf16(r"^(?:(a?)a)?(a*)$");
        let compiled = unsafe { handle(&pattern, 0) };
        let mut slots = [-1; FAST_CAPTURE_SLOTS];
        for (subject, expected) in [
            ("a", [0, 1, 0, 0, 1, 1]),
            ("", [0, 0, -1, -1, 0, 0]),
            ("aaa", [0, 3, 0, 1, 2, 3]),
        ] {
            let bytes = subject.as_bytes();
            let mut count = unsafe {
                mal_regexp_exec_fast_latin1(
                    compiled,
                    bytes.as_ptr(),
                    bytes.len(),
                    0,
                    slots.as_mut_ptr(),
                )
            };
            if count == EXEC_NO_FAST_PLAN {
                count = unsafe {
                    exec_latin1(
                        compiled,
                        bytes,
                        bytes.as_ptr() as usize,
                        0,
                        &mut slots,
                        &mut 0,
                    )
                };
            }
            assert_eq!(count, 3);
            assert_eq!(slots[..6], expected, "{subject:?}");
        }
        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn a_back_reference_ignores_the_case_of_latin1_subjects() {
        clear_cache();
        // A back-reference folds subject units while matching.
        let pattern = utf16(r"(\w)\1x");
        let compiled = unsafe { handle(&pattern, FLAG_IGNORE_CASE) };
        let mut caps = [-1; 4];
        let mut flags = 0;

        assert_eq!(
            unsafe { exec_latin1(compiled, b"ab aAX", 1, 7, &mut caps, &mut flags) },
            2
        );
        assert_eq!(caps, [3, 6, 3, 4]);

        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn bytes_above_ascii_are_no_digits_or_letters_of_the_pattern() {
        clear_cache();
        let pattern = utf16("id=([0-9]+);");
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(unsafe { &*(compiled as *const CompiledPattern) }
            .built
            .bytes()
            .is_some());
        let subject = b"\xe9\xe9\xe9id=\xb9;id=314;";
        let mut caps = [-1; 4];
        let mut flags = 0;

        assert_eq!(
            unsafe { exec_latin1(compiled, subject, 1, 7, &mut caps, &mut flags) },
            2
        );
        assert_eq!(flags, EXEC_FAST | EXEC_LATIN1);
        assert_eq!(caps, [8, 15, 11, 14]);

        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn subject_cache_entries_do_not_answer_for_another_encoding() {
        clear_cache();
        let pattern = utf16(r"(b)\1|^$");
        let compiled = unsafe { handle(&pattern, FLAG_IGNORE_CASE) };
        // Only the general program folds a back-reference, so both entries go through the cache.
        assert!(unsafe { &*(compiled as *const CompiledPattern) }
            .built
            .bytes()
            .is_none());
        let subject = "abBa";
        let wide = utf16(subject);
        let mut caps = [-1; 4];
        let mut flags = 0;

        assert_eq!(
            unsafe { exec_latin1(compiled, subject.as_bytes(), 5, 7, &mut caps, &mut flags) },
            2
        );
        assert_eq!(flags, EXEC_LATIN1 | EXEC_CACHE_FILL);
        assert_eq!(
            unsafe {
                mal_regexp_exec(
                    compiled,
                    wide.as_ptr(),
                    wide.len(),
                    0,
                    5 as *const core::ffi::c_void,
                    11,
                    7,
                    caps.as_mut_ptr(),
                    caps.len() as i32,
                    &mut flags,
                )
            },
            2
        );
        assert_eq!(flags & (EXEC_FAST | EXEC_LATIN1), 0);
        assert_eq!(caps, [1, 3, 1, 2]);

        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn compile_flags_are_part_of_the_cache_key() {
        clear_cache();
        let pattern = utf16("a");
        let plain = compile_pattern(&pattern, 0).unwrap();
        let ignore_case = compile_pattern(&pattern, FLAG_IGNORE_CASE).unwrap();

        assert!(!Rc::ptr_eq(&plain, &ignore_case));
        assert_eq!(cache_len(), 2);
        assert!(plain
            .general()
            .find_from_ucs2(&utf16("A"), 0)
            .next()
            .is_none());
        assert!(ignore_case
            .general()
            .find_from_ucs2(&utf16("A"), 0)
            .next()
            .is_some());
    }

    #[test]
    fn invalid_patterns_are_not_cached() {
        clear_cache();
        let pattern = utf16("(");

        assert!(compile_pattern(&pattern, 0).is_err());
        assert!(check_pattern(&pattern, 0).is_err());
        assert_eq!(cache_len(), 0);
    }

    #[test]
    fn checking_a_pattern_leaves_its_program_unchanged() {
        clear_cache();
        let pattern = utf16("(?<word>b+)c");
        assert!(check_pattern(&pattern, 0).is_ok());
        let first = compile_pattern(&pattern, 0).unwrap();
        assert!(check_pattern(&pattern, 0).is_ok());
        let second = compile_pattern(&pattern, 0).unwrap();

        assert!(Rc::ptr_eq(&first, &second));
        assert_eq!(cache_len(), 1);
        assert_eq!(
            first
                .general()
                .find_from_ucs2(&utf16("abbc"), 0)
                .next()
                .unwrap()
                .range(),
            1..4
        );
    }

    #[test]
    fn checked_patterns_wait_in_a_bounded_cache_of_their_own() {
        clear_cache();
        let program = utf16("used");
        let first = compile_pattern(&program, 0).unwrap();
        for index in 0..=PARSED_CACHE_CAPACITY {
            assert!(check_pattern(&utf16(&format!("defined-{index}")), 0)
                .unwrap()
                .is_none());
        }

        assert_eq!(cache_len(), PARSED_CACHE_CAPACITY + 1);
        assert!(Rc::ptr_eq(&first, &compile_pattern(&program, 0).unwrap()));
    }

    #[test]
    fn cache_is_bounded_and_evicts_the_least_recent_pattern() {
        clear_cache();
        let first_pattern = utf16("pattern-0");
        let first = compile_pattern(&first_pattern, 0).unwrap();

        for index in 1..=PATTERN_CACHE_CAPACITY {
            let pattern = utf16(&format!("pattern-{index}"));
            assert!(compile_pattern(&pattern, 0).is_ok());
        }
        assert_eq!(cache_len(), PATTERN_CACHE_CAPACITY);

        let recompiled = compile_pattern(&first_pattern, 0).unwrap();
        assert!(!Rc::ptr_eq(&first, &recompiled));
        assert_eq!(cache_len(), PATTERN_CACHE_CAPACITY);
    }
}
