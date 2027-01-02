//! A backtracking matcher over the code units of a text, single bytes or UTF-16.
//!
//! The program is made from the validated syntax and knows for each place in it which two units
//! can come next. So an alternative that can't match is never tried, a repetition stops only
//! where what follows can start, and a choice is remembered only when more than one way is open.
//! Everything between two units, such as captures and the choice of an alternative, is one look
//! in a table. Most patterns run from their start to their end without going back at all.

use alloc::{boxed::Box, rc::Rc, vec, vec::Vec};
use core::cell::{Cell, RefCell};
use core::mem::MaybeUninit;
use regress::ir::{walk, AnchorType, Node, Quantifier};
use regress::{find_byte, find_unit};

use super::FAST_CAPTURE_SLOTS;

mod automaton;
use automaton::{Automaton, Glance, Left, TooMany};

/// The place of the end of the text in a set, and that of the start where a set tells what
/// comes before a position.
const EDGE: usize = 256;
/// The places of units past a byte. A pattern tells few kinds of those apart.
const WIDE: usize = EDGE + 1;
const KINDS: usize = 7;
const PLACES: usize = WIDE + KINDS;
/// The place of a surrogate in a pattern about code points, which stands for everything past
/// the units. A set has it when it may have any of that.
const SURROGATE: usize = PLACES - 1;
const MAX_OPS: usize = 2048;
const MAX_DEPTH: usize = 64;
/// The prefixes that one place in the program tells apart.
const MAX_PREFIXES: usize = 8;
const MAX_BITS: usize = 16;
const MAX_BEHIND: usize = 8;
/// What a repetition looks at by itself before it searches in blocks.
const SHORT_RUN: usize = 16;
/// The most bytes that stop a repetition for which that search pays.
const SPARSE: u32 = 64;

/// Places of units, and `EDGE`.
#[derive(Clone, Copy)]
pub(super) struct Set([u64; 5]);

impl PartialEq for Set {
    /// The units that patterns tell apart most are in the second word.
    fn eq(&self, other: &Self) -> bool {
        [1, 0, 2, 3, 4].iter().all(|&at| self.0[at] == other.0[at])
    }
}

impl Set {
    const NONE: Self = Self([0; 5]);
    const BYTES: Self = Self([u64::MAX, u64::MAX, u64::MAX, u64::MAX, 0]);
    const UNITS: Self = Self([u64::MAX, u64::MAX, u64::MAX, u64::MAX, 0xfe]);
    const ALL: Self = Self([u64::MAX, u64::MAX, u64::MAX, u64::MAX, 0xff]);
    const ONLY_EDGE: Self = Self([0, 0, 0, 0, 1]);

    fn range(mut self, first: u32, last: u32) -> Self {
        for place in first..=last.min(255) {
            self.0[place as usize / 64] |= 1 << (place % 64);
        }
        self
    }

    fn or(self, other: Self) -> Self {
        Self(core::array::from_fn(|at| self.0[at] | other.0[at]))
    }

    fn and(self, other: Self) -> Self {
        Self(core::array::from_fn(|at| self.0[at] & other.0[at]))
    }

    fn without(self, other: Self) -> Self {
        Self(core::array::from_fn(|at| self.0[at] & !other.0[at]))
    }

    fn has(&self, place: usize) -> bool {
        self.0[place / 64] & (1 << (place % 64)) != 0
    }

    fn is_empty(&self) -> bool {
        *self == Self::NONE
    }

    fn hash(&self) -> usize {
        let mix = |hash: u64, &word: &u64| (hash ^ word).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        (self.0.iter().fold(0, mix) >> 32) as usize
    }

    /// Its places, in order.
    fn places(self) -> impl Iterator<Item = usize> {
        (0..).zip(self.0).flat_map(|(index, mut word)| {
            core::iter::from_fn(move || {
                let at = word.trailing_zeros() as usize;
                let some = word != 0;
                word &= word.wrapping_sub(1);
                some.then_some(64 * index + at)
            })
        })
    }

    fn count(&self) -> u32 {
        self.0.iter().map(|word| word.count_ones()).sum()
    }

    pub(super) fn bytes(self) -> impl Iterator<Item = u8> {
        (0..=255u8).filter(move |&byte| self.has(byte.into()))
    }

    /// The bytes for `find_byte`.
    fn bits(&self) -> [u8; 32] {
        core::array::from_fn(|at| (self.0[at / 8] >> (at % 8 * 8)) as u8)
    }
}

/// The places of the units past a byte.
pub(super) struct Kinds {
    /// The first unit of each stretch of one kind, with its place. Empty for byte text.
    starts: Vec<(u16, u16)>,
    /// A unit of each kind. Those that the pattern has no use for are like the first.
    samples: [u32; KINDS],
    /// The pattern is about code points, and `SURROGATE` takes the last place.
    unicode: bool,
}

impl Kinds {
    /// The last code point is only in sets that leave out a few units.
    pub(super) const NONE: Self = Self {
        starts: Vec::new(),
        samples: [0x10_ffff; KINDS],
        unicode: false,
    };

    /// None for a pattern that tells too many kinds apart.
    pub(super) fn of(node: &Node, unicode: bool) -> Option<Self> {
        let mut starts = vec![(256u16, 0u16)];
        let mut count = 1;
        walk(false, false, node, &mut |node, _| match node {
            Node::Char { c } => cut(&mut starts, &mut count, &[(*c, *c)]),
            Node::CharSet(points) => {
                for &point in points {
                    cut(&mut starts, &mut count, &[(point, point)]);
                }
            }
            Node::Bracket(bracket) => {
                let wide = bracket.ranges().filter(|&(_, last)| last > 255);
                cut(&mut starts, &mut count, &wide.collect::<Vec<_>>());
            }
            Node::MatchAnyExceptLineTerminator
            | Node::Anchor {
                multiline: true, ..
            } => cut(&mut starts, &mut count, &LINE_ENDS[2..]),
            Node::WordBoundary {
                unicode_icase: true,
                ..
            } => cut(&mut starts, &mut count, &FOLDED_LETTERS),
            _ => {}
        });
        if count > MAX_CUTS {
            return None;
        }
        let mut samples = Vec::new();
        let mut places = vec![None; count];
        for (first, kind) in &mut starts {
            let place = *places[usize::from(*kind)].get_or_insert_with(|| {
                samples.push(u32::from(*first));
                WIDE + samples.len() - 1
            });
            *kind = place as u16;
        }
        starts.dedup_by_key(|start| start.1);
        (samples.len() <= KINDS - usize::from(unicode)).then(|| Self {
            starts,
            unicode,
            samples: core::array::from_fn(|at| *samples.get(at).unwrap_or(&samples[0])),
        })
    }

    fn set(&self, ranges: impl IntoIterator<Item = (u32, u32)>) -> Set {
        let mut set = Set::NONE;
        let mut add = |place: usize, is: bool| set.0[4] |= u64::from(is) << (place % 64);
        let mut low = Set::NONE;
        for (first, last) in ranges {
            if first <= 255 {
                low = low.range(first, last);
            }
            if last > 255 {
                for (at, sample) in self.samples.iter().enumerate() {
                    if !self.unicode || WIDE + at != SURROGATE {
                        add(WIDE + at, (first..=last).contains(sample));
                    }
                }
                if self.unicode {
                    add(
                        SURROGATE,
                        last > 0xffff || first <= 0xdfff && last >= 0xd800,
                    );
                }
            }
        }
        set.or(low)
    }

    /// Everything in `all` but `set`. That may still have a code point past the units.
    fn except(&self, all: Set, set: Set) -> Set {
        let mut left = all.without(set);
        left.0[4] |= u64::from(self.unicode) << (SURROGATE % 64);
        left
    }
}

const LINE_ENDS: [(u32, u32); 3] = [(10, 10), (13, 13), (0x2028, 0x2029)];
/// What folds to a letter that `\w` has.
const FOLDED_LETTERS: [(u32, u32); 2] = [(0x17f, 0x17f), (0x212a, 0x212a)];
/// The kinds to keep apart before those that came to nothing are dropped.
const MAX_CUTS: usize = 64;

/// Gives the units in `ranges`, which are in order, kinds of their own.
fn cut(starts: &mut Vec<(u16, u16)>, count: &mut usize, ranges: &[(u32, u32)]) {
    if *count > MAX_CUTS || ranges.iter().all(|&(_, last)| last <= 255) {
        return;
    }
    let mut renamed = vec![None; *count];
    let mut made = Vec::with_capacity(starts.len() + 2 * ranges.len());
    let mut ranges = ranges.iter().copied().peekable();
    for (index, &(first, kind)) in starts.iter().enumerate() {
        let end = starts
            .get(index + 1)
            .map_or(0x1_0000, |next| u32::from(next.0));
        let mut at = u32::from(first);
        while at < end {
            while ranges.next_if(|&(_, last)| last < at).is_some() {}
            let (to, kind) = match ranges.peek() {
                Some(&(first, last)) if first <= at => {
                    let own = *renamed[usize::from(kind)].get_or_insert_with(|| {
                        *count += 1;
                        *count as u16 - 1
                    });
                    (last + 1, own)
                }
                Some(&(first, _)) => (first, kind),
                None => (end, kind),
            };
            made.push((at as u16, kind));
            at = to.min(end);
        }
    }
    *starts = made;
}

/// What a position sees: the unit before it, the next one and the one after that.
type Window = [Set; 3];

impl Kinds {
    /// The units of a part that is a single one and nothing else.
    pub(super) fn unit_of(&self, node: &Node) -> Option<Set> {
        Some(match node {
            Node::Char { c } => self.set([(*c, *c)]),
            Node::CharSet(points) => self.set(points.iter().map(|&point| (point, point))),
            Node::MatchAny => Set::UNITS,
            Node::MatchAnyExceptLineTerminator => self.except(Set::UNITS, self.set(LINE_ENDS)),
            Node::Bracket(bracket) => {
                let set = self.set(bracket.ranges());
                if bracket.invert {
                    self.except(Set::UNITS, set)
                } else {
                    set
                }
            }
            Node::Alt(left, right) => self.unit_of(left)?.or(self.unit_of(right)?),
            _ => return None,
        })
    }

    /// The units of a part that always takes exactly one, with what it asserts about it.
    fn set_of(&self, node: &Node) -> Option<Set> {
        Some(match node {
            Node::Alt(left, right) => self.set_of(left)?.or(self.set_of(right)?),
            Node::Cat(nodes) => {
                let (atom, tests) = nodes.split_last()?;
                let mut set = self.set_of(atom)?;
                for test in tests {
                    let Node::LookaroundAssertion {
                        backwards: false, ..
                    } = test
                    else {
                        return None;
                    };
                    set = set.and(self.edge_test(test)?);
                }
                set
            }
            _ => self.unit_of(node)?,
        })
    }

    /// What has to come next for a part that takes nothing and looks one unit ahead at most.
    fn next_test(&self, node: &Node) -> Option<Set> {
        Some(match node {
            Node::Empty => Set::ALL,
            Node::Anchor {
                anchor_type: AnchorType::EndOfLine,
                multiline,
            } => self.line_edge(*multiline),
            Node::Alt(left, right) => self.next_test(left)?.or(self.next_test(right)?),
            Node::Cat(nodes) => nodes
                .iter()
                .try_fold(Set::ALL, |set, node| Some(set.and(self.next_test(node)?)))?,
            Node::LookaroundAssertion {
                backwards: false, ..
            } => self.edge_test(node)?,
            _ => return None,
        })
    }

    fn line_edge(&self, multiline: bool) -> Set {
        if multiline {
            Set::ONLY_EDGE.or(self.set(LINE_ENDS))
        } else {
            Set::ONLY_EDGE
        }
    }

    /// An assertion that one unit next to the position decides.
    fn edge_test(&self, node: &Node) -> Option<Set> {
        let Node::LookaroundAssertion {
            negate,
            backwards,
            contents,
            start_group,
            end_group,
        } = node
        else {
            return None;
        };
        if start_group != end_group {
            return None;
        }
        let set = self.side(contents, *backwards)?;
        Some(if *negate {
            self.except(Set::ALL, set)
        } else {
            set
        })
    }

    fn side(&self, node: &Node, backwards: bool) -> Option<Set> {
        // The syntax holds the body of a lookbehind back to front.
        let unit = if backwards {
            self.unit_of(node)
        } else {
            self.set_of(node)
        };
        if unit.is_some() {
            return unit;
        }
        match node {
            Node::Alt(left, right) => {
                Some(self.side(left, backwards)?.or(self.side(right, backwards)?))
            }
            Node::Cat(nodes) if nodes.len() == 1 => self.side(&nodes[0], backwards),
            Node::Anchor {
                anchor_type: AnchorType::StartOfLine,
                multiline,
            } if backwards => Some(self.line_edge(*multiline)),
            _ if backwards => None,
            _ => self.next_test(node),
        }
    }

    /// Goes on from windows of which that many units are taken, where `node` looks at nothing else.
    fn see(&self, node: &Node, from: Vec<(Window, usize)>) -> Option<Vec<(Window, usize)>> {
        let narrow = |mut from: Vec<(Window, usize)>, side: usize, set: Set, taken: usize| {
            for (window, at) in &mut from {
                let seen = window.get_mut(*at + side)?;
                *seen = seen.and(set);
                *at += taken;
            }
            Some(from)
        };
        let mut made = if let Some(set) = self.set_of(node) {
            narrow(from, 1, set, 1)?
        } else if let Some(set) = self.next_test(node) {
            narrow(from, 1, set, 0)?
        } else {
            match node {
                Node::Cat(nodes) => nodes
                    .iter()
                    .try_fold(from, |from, node| self.see(node, from))?,
                Node::Alt(left, right) => {
                    let mut made = self.see(left, from.clone())?;
                    made.extend(self.see(right, from)?);
                    made
                }
                Node::Anchor {
                    anchor_type: AnchorType::StartOfLine,
                    multiline,
                } => narrow(from, 0, self.line_edge(*multiline), 0)?,
                Node::WordBoundary {
                    invert,
                    unicode_icase,
                } => {
                    let mut word = self.set([(48, 57), (65, 90), (95, 95), (97, 122)]);
                    if *unicode_icase {
                        word = word.or(self.set(FOLDED_LETTERS));
                    }
                    let other = Set::ALL.without(word);
                    let (one, two) = if *invert {
                        (word, other)
                    } else {
                        (other, word)
                    };
                    let mut made = narrow(narrow(from.clone(), 0, word, 0)?, 1, one, 0)?;
                    made.extend(narrow(narrow(from, 0, other, 0)?, 1, two, 0)?);
                    made
                }
                Node::LookaroundAssertion {
                    backwards: true, ..
                } => narrow(from, 0, self.edge_test(node)?, 0)?,
                _ => return None,
            }
        };
        made.retain(|(window, _)| window.iter().all(|set| !set.is_empty()));
        (made.len() <= MAX_PREFIXES).then_some(made)
    }

    /// The windows in which a part that takes nothing holds, or doesn't hold for `true`.
    fn window_test(&self, node: &Node) -> Option<(Vec<Window>, bool)> {
        let everywhere = vec![([Set::ALL; 3], 0)];
        let (made, negate) = match node {
            Node::LookaroundAssertion {
                negate,
                backwards: false,
                contents,
                start_group,
                end_group,
            } if start_group == end_group => (self.see(contents, everywhere)?, *negate),
            _ => {
                let made = self.see(node, everywhere)?;
                if made.iter().any(|&(_, taken)| taken != 0) {
                    return None;
                }
                (made, false)
            }
        };
        Some((made.into_iter().map(|(window, _)| window).collect(), negate))
    }

    /// A part that is a single unit, unless the position sees one of the windows.
    fn guarded_unit(&self, node: &Node) -> Option<(Set, Vec<Window>)> {
        if let Some(set) = self.set_of(node) {
            return Some((set, Vec::new()));
        }
        let Node::Cat(nodes) = node else {
            return None;
        };
        let [test, unit] = nodes.as_slice() else {
            return None;
        };
        match self.window_test(test)? {
            (windows, true) => Some((self.set_of(unit)?, windows)),
            _ => None,
        }
    }

    /// The units that `node` can start with, and whether it can take none at all.
    fn heads(&self, node: &Node) -> (Set, bool) {
        if let Some(set) = self.set_of(node) {
            return (set, false);
        }
        match node {
            Node::Cat(nodes) => {
                let mut all = Set::NONE;
                for node in nodes {
                    let (set, empty) = self.heads(node);
                    all = all.or(set);
                    if !empty {
                        return (all, false);
                    }
                }
                (all, true)
            }
            Node::Alt(left, right) => {
                let (left, right) = (self.heads(left), self.heads(right));
                (left.0.or(right.0), left.1 || right.1)
            }
            Node::CaptureGroup { contents, .. } => self.heads(contents),
            Node::Loop { loopee, quant, .. } => {
                let (set, empty) = self.heads(loopee);
                (set, empty || quant.min == 0)
            }
            Node::BackRef { .. } => (Set::UNITS, true),
            _ => (Set::NONE, true),
        }
    }
}

/// The next unit and the one after it, for each way on. They admit everything that can match
/// and perhaps more.
#[derive(Clone)]
struct Ahead(Vec<(Set, Set)>);

impl Ahead {
    fn any() -> Self {
        Self(vec![(Set::ALL, Set::ALL)])
    }

    fn first(&self) -> Set {
        self.0.iter().fold(Set::NONE, |set, way| set.or(way.0))
    }

    fn second(&self) -> Set {
        self.0.iter().fold(Set::NONE, |set, way| set.or(way.1))
    }

    fn never(&self) -> bool {
        self.0.is_empty()
    }

    fn merge(&mut self) {
        if self.0.len() > 1 {
            self.0 = vec![(self.first(), self.second())];
        }
    }

    fn or(mut self, other: &Self) -> Self {
        for way in &other.0 {
            if let Some(same) = self.0.iter_mut().find(|known| known.0 == way.0) {
                same.1 = same.1.or(way.1);
            } else {
                self.0.push(*way);
            }
        }
        if self.0.len() > MAX_PREFIXES {
            self.merge();
        }
        self
    }

    fn narrow(mut self, first: Set) -> Self {
        for way in &mut self.0 {
            way.0 = way.0.and(first);
        }
        self.0.retain(|way| !way.0.is_empty());
        self
    }

    /// Both hold at the same place.
    fn and(&self, other: &Self) -> Self {
        let mut both = Self(Vec::new());
        for a in &self.0 {
            for b in &other.0 {
                let way = (a.0.and(b.0), a.1.and(b.1));
                if !way.0.is_empty() && !way.1.is_empty() {
                    both = both.or(&Self(vec![way]));
                }
            }
        }
        both
    }

    fn after(&self, set: Set) -> Self {
        if set.is_empty() || self.never() {
            Self(Vec::new())
        } else {
            Self(vec![(set, self.first())])
        }
    }
}

/// Bits in three tables next to each other: for the next unit, the one after it and the one
/// before it. Only a test of windows sets the last.
#[derive(Clone, Copy, Default, PartialEq)]
struct Bits {
    table: u16,
    mask: u16,
}

#[derive(Clone, Copy)]
enum Op {
    Byte(u8),
    Text {
        at: u16,
        length: u16,
    },
    Unit(Bits),
    /// The position sees one of the windows, or none of them.
    Sees {
        windows: Bits,
        negate: bool,
    },
    Behind {
        at: u8,
        end: u8,
        negate: bool,
    },
    Clear {
        from: u8,
        to: u8,
    },
    /// Fails an iteration that took nothing since `Mark`.
    Moved(u8),
    Same(u8),
    /// Takes all it can and never gives any back.
    Take {
        bits: Bits,
        min: u8,
        max: Option<u16>,
    },
    /// The same, of a kind that needs more than that.
    Run(u16),
    Greedy(u16),
    Lazy(u16),
    Ahead {
        look: u8,
    },
    /// The body of a lookahead has matched.
    Found {
        look: u8,
    },
    Accept,
    Fail,
    /// The class of the next unit gives the moves, at this place in `Program::steps`.
    Step(u32),
    // What follows takes no units and only exists until the steps are made.
    /// `x?` where what follows can't start with an `x`.
    Maybe,
    /// The next unit, or the end, is a member and stays.
    Next,
    Open(u8),
    Close(u8),
    /// Remembers where an iteration starts.
    Mark(u8),
    /// The ways on, in order.
    Ways {
        from: u16,
        to: u16,
    },
    Jump(u16),
}

/// What the builder knows about an operation: the units that it takes or admits, and what can
/// come at its place.
struct Known {
    set: Set,
    ahead: Ahead,
}

impl Op {
    /// The operation in the word that the search reads: its tag in the lowest byte, then an
    /// operand of 8, one of 16 and one of 31 bits. `last` is the label of the first operation.
    fn word(self, places: &Places, looks: &[Look], last: u16) -> u64 {
        let word = |tag: u8, a: u8, b: u16, c: usize| {
            u64::from(tag) | u64::from(a) << 8 | u64::from(b) << 16 | (c as u64) << 32
        };
        let sign = |look: Look| look.slot | u8::from(look.negate) * NEGATES;
        match self {
            Self::Step(from) => STEP | (places.steps + from as usize) as u64,
            Self::Byte(byte) => word(tag::BYTE, byte, 0, 0),
            Self::Text { at, length } => {
                word(tag::TEXT, 0, length, 8 * places.text + usize::from(at))
            }
            Self::Unit(Bits { table, mask }) => word(tag::UNIT, 0, table, mask.into()),
            Self::Sees {
                windows: Bits { table, mask },
                negate,
            } => word(tag::SEES, negate.into(), table, mask.into()),
            Self::Behind { at, end, negate } => {
                word(tag::BEHIND, negate.into(), at.into(), end.into())
            }
            Self::Clear { from, to } => word(tag::CLEAR, from, to.into(), 0),
            Self::Moved(slot) => word(tag::MOVED, slot, 0, 0),
            Self::Same(group) => word(tag::SAME, group, 0, 0),
            Self::Take {
                bits: Bits { table, mask },
                min,
                max,
            } => match max {
                None => word(tag::TAKE, min, table, mask.into()),
                Some(max) => word(
                    tag::SOME,
                    min,
                    table,
                    usize::from(mask) | usize::from(max) << 16,
                ),
            },
            Self::Run(index) => word(tag::RUN, 0, 0, places.repeat(index)),
            Self::Greedy(index) => word(tag::GREEDY, 0, 0, places.repeat(index)),
            Self::Lazy(index) => word(tag::LAZY, 0, 0, places.repeat(index)),
            Self::Ahead { look } => {
                let look = looks[usize::from(look)];
                let end = places.ops + usize::from(last - look.end);
                let Bits { table, mask } = look.bits;
                word(tag::AHEAD, sign(look), table, usize::from(mask) | end << 16)
            }
            Self::Found { look } => word(tag::FOUND, sign(looks[usize::from(look)]), 0, 0),
            Self::Accept => word(tag::ACCEPT, 0, 0, 0),
            // Steps took the place of the others.
            Self::Fail
            | Self::Maybe
            | Self::Next
            | Self::Open(_)
            | Self::Close(_)
            | Self::Mark(_)
            | Self::Ways { .. }
            | Self::Jump(_) => word(tag::FAIL, 0, 0, 0),
        }
    }
}

/// With the slot of a lookahead.
const NEGATES: u8 = 64;

/// Marks the word of a step, the most common operation, so that it is seen without a jump.
const STEP: u64 = 1 << 63;

/// Small and without gaps, for a dense jump.
mod tag {
    pub(super) const BYTE: u8 = 0;
    pub(super) const TEXT: u8 = 1;
    pub(super) const UNIT: u8 = 2;
    pub(super) const SEES: u8 = 3;
    pub(super) const BEHIND: u8 = 4;
    pub(super) const CLEAR: u8 = 5;
    pub(super) const MOVED: u8 = 6;
    pub(super) const SAME: u8 = 7;
    pub(super) const TAKE: u8 = 8;
    pub(super) const SOME: u8 = 9;
    pub(super) const RUN: u8 = 10;
    pub(super) const GREEDY: u8 = 11;
    pub(super) const LAZY: u8 = 12;
    pub(super) const AHEAD: u8 = 13;
    pub(super) const FOUND: u8 = 14;
    pub(super) const ACCEPT: u8 = 15;
    pub(super) const FAIL: u8 = 16;
}

/// What to do before the next unit, in a word: where to go on in the lowest 16 bits, whether to
/// take the unit, and the flags below. The upper half sets up to four slots, a byte each: to the
/// position, to the one after the unit with `ACT_AFTER`, or to -1 with `ACT_CLEAR`. A move with
/// none of the flags and nothing to set is the common one, so these are all above `MOVE_TAKES`.
type Move = u64;

const MOVE_TAKES: u32 = 16;
/// The match ends after it.
const MOVE_ACCEPTS: Move = 1 << 17;
/// More than one way is open. The upper half is the place of the first in `Program::choices`.
const MOVE_CHOICE: Move = 1 << 18;
/// No way is open.
const MOVE_FAILS: Move = 1 << 19;

/// A move that is one of more, and the units that can come after the next one.
#[derive(Clone, Copy, PartialEq)]
struct Choice {
    way: Move,
    after: Bits,
    last: bool,
}

const ACT_AFTER: u32 = 0x40;
const ACT_CLEAR: u32 = 0x80;
const MAX_ACTS: u32 = 4;
const MAX_PATHS: usize = 64;

/// A way from a place in the program over operations that take nothing.
#[derive(Clone, Copy)]
struct Path {
    first: Set,
    acts: u32,
    to: u16,
    takes: bool,
}

/// Without padding, as it goes into the block of the program.
#[repr(C)]
#[derive(Clone, Copy)]
struct Repeat {
    table: u16,
    /// The bits of a unit, of the windows in which it isn't taken, and of what can follow.
    unit: u16,
    refused: u16,
    next: u16,
    min: u32,
    max: u32,
    /// Bytes at which a search in blocks stops, which pays when they are rare.
    stops: [u8; 32],
    sparse: u64,
}

#[derive(Clone, Copy)]
struct Look {
    bits: Bits,
    end: u16,
    /// Where the height of the stack at the start is kept.
    slot: u8,
    negate: bool,
}

/// The places in `Program::code` of what comes before the tables. Everything else has a place of
/// its own, which the operations hold.
mod place {
    use super::{Bits, PLACES};

    /// Bytes, and the end of the text, that no part of the pattern tells apart: a byte each.
    pub(super) const CLASSES: usize = 0;
    /// An operation that fails.
    pub(super) const FAIL: usize = CLASSES + PLACES.div_ceil(8);
    /// `Bits` for the two units a match starts with, and for units of which a run that opens a
    /// failed match fails from every start inside it.
    pub(super) const START: usize = FAIL + 1;
    /// The first units of `START` for a search in blocks, when a match can't start at the end and
    /// the first unit rules out enough. Before it whether there are any, or `ONE` for a pattern
    /// that matches one of them and nothing else.
    pub(super) const HAS_STARTS: usize = START + 1;
    pub(super) const ONE: u64 = 2;
    pub(super) const STARTS: usize = HAS_STARTS + 1;
    pub(super) const TABLES: usize = STARTS + 4;

    pub(super) fn of_bits(bits: Bits) -> u64 {
        u64::from(bits.table) | u64::from(bits.mask) << 16
    }
}

/// Where the parts that follow the tables start, in words.
struct Places {
    ops: usize,
    steps: usize,
    choices: usize,
    repeats: usize,
    text: usize,
}

impl Places {
    fn repeat(&self, index: u16) -> usize {
        self.repeats + usize::from(index) * (size_of::<Repeat>() / 8)
    }

    /// A move with the places of the block instead of those in the lists of the builder.
    fn to(&self, step: Move) -> Move {
        if step & MOVE_CHOICE != 0 {
            step + ((self.choices as u64 + (step >> 32)) << 32)
        } else if step & MOVE_FAILS != 0 {
            step
        } else {
            step + self.ops as u64
        }
    }
}

/// Where a match in byte text can begin.
#[derive(Debug, Clone, Copy)]
pub(super) struct Starts {
    /// Its first bytes, as a set of bits.
    pub(super) set: [u64; 4],
    /// Only where the text does.
    pub(super) anchored: bool,
    /// Also at the end of the text.
    pub(super) at_end: bool,
}

/// Everything that a search reads is in one block, so that it only has to load where that is.
pub(super) struct Program {
    code: Box<[u64]>,
    kinds: Kinds,
    /// The first operation.
    entry: usize,
    behind: Box<[Box<[Bits]>]>,
    groups: usize,
    anchored: bool,
    /// Every match ends with this at the end of the text.
    tail: Box<[u8]>,
    /// The places tried since the last look at whether the pattern should have an automaton.
    tries: Cell<u32>,
    /// What the automaton is made from, until then.
    syntax: RefCell<Option<Rc<regress::ir::Regex>>>,
    automaton: RefCell<Option<Box<Automaton>>>,
}

/// What an automaton saves over this many tries is about what it takes to make the parts of it
/// that a pattern uses.
const MANY_TRIES: u32 = if cfg!(test) { 20 } else { 1024 };

/// Adds a list whose items have no padding, and gives its place.
fn append<T: Copy>(code: &mut Vec<u64>, list: &[T]) -> usize {
    let place = code.len();
    let size = size_of_val(list);
    code.resize(place + size.div_ceil(8), 0);
    // SAFETY: the room was just made.
    unsafe {
        let to = code.as_mut_ptr().add(place).cast::<u8>();
        core::ptr::copy_nonoverlapping(list.as_ptr().cast::<u8>(), to, size);
    }
    place
}

#[derive(Clone)]
struct Then {
    /// Counted from the end of the program, which is made backwards.
    label: u16,
    ahead: Ahead,
    /// Nothing that follows can fail.
    sure: bool,
}

fn mask(at: usize, count: usize) -> u16 {
    (((1u32 << count) - 1) << at) as u16
}

struct Builder {
    kinds: Kinds,
    ops: Vec<Op>,
    known: Vec<Known>,
    /// From the start of the block, so that a place in it is one in the program.
    tables: Vec<u16>,
    used: Vec<(Set, Bits)>,
    free: usize,
    text: Vec<u8>,
    ways: Vec<u16>,
    repeats: Vec<Repeat>,
    looks: Vec<Look>,
    behind: Vec<Box<[Bits]>>,
    open: Vec<u16>,
    slots: usize,
    refers: bool,
    depth: usize,
    /// Parts visited. Counted groups visit theirs again for each pass.
    visits: usize,
}

impl Builder {
    /// Adds an operation where `ahead` can come, and which takes or admits the units of `set`.
    fn emit(&mut self, op: Op, set: Set, ahead: Ahead) -> Option<Then> {
        if self.ops.len() == MAX_OPS {
            return None;
        }
        self.ops.push(op);
        self.known.push(Known {
            set,
            ahead: ahead.clone(),
        });
        Some(Then {
            label: self.ops.len() as u16 - 1,
            ahead,
            sure: false,
        })
    }

    /// Makes the next operation emitted run on into `label`.
    fn lead_to(&mut self, label: u16) -> Option<()> {
        if usize::from(label) + 1 != self.ops.len() {
            let ahead = self.known[usize::from(label)].ahead.clone();
            self.emit(Op::Jump(label), Set::NONE, ahead)?;
        }
        Some(())
    }

    /// `op` before `then`, where now `ahead` can come.
    fn before(&mut self, op: Op, set: Set, then: &Then, ahead: Ahead) -> Option<Then> {
        if ahead.never() {
            return self.never();
        }
        self.lead_to(then.label)?;
        self.emit(op, set, ahead)
    }

    fn slot(&mut self) -> Option<u8> {
        if self.slots == FAST_CAPTURE_SLOTS {
            return None;
        }
        self.slots += 1;
        Some(self.slots as u8 - 1)
    }

    /// Room for `count` bits next to each other in one group of tables.
    fn place(&mut self, count: usize) -> Option<(usize, usize)> {
        if self.free + count > MAX_BITS {
            if self.tables.len() + 3 * PLACES > usize::from(u16::MAX) {
                return None;
            }
            self.tables.resize(self.tables.len() + 3 * PLACES, 0);
            self.free = 0;
        }
        let at = self.free;
        self.free += count;
        Some((self.tables.len() - 3 * PLACES, at))
    }

    fn fill(&mut self, table: usize, bit: usize, sets: &[Set]) {
        for (index, set) in sets.iter().enumerate() {
            let from = table + index * PLACES;
            for (index, &word) in set.0.iter().enumerate() {
                let cells = &mut self.tables[from + 64 * index..]
                    [..if index == 4 { 1 + KINDS } else { 64 }];
                if word == u64::MAX {
                    cells.iter_mut().for_each(|cell| *cell |= 1 << bit);
                } else {
                    let mut left = word;
                    while left != 0 {
                        cells[left.trailing_zeros() as usize] |= 1 << bit;
                        left &= left - 1;
                    }
                }
            }
        }
    }

    fn is_wide(&self) -> bool {
        !self.kinds.starts.is_empty()
    }

    /// The members of `set` for a search in blocks. That takes a unit past a byte for the last
    /// byte and stops at it in any case, as the kind of it may matter.
    fn blocks(&self, set: Set) -> [u8; 32] {
        let mut bits = set.bits();
        if self.is_wide() {
            bits[31] |= 0x80;
        }
        bits
    }

    fn windows(&mut self, windows: &[Window]) -> Option<Bits> {
        let (table, at) = self.place(windows.len())?;
        for (index, [before, next, after]) in windows.iter().enumerate() {
            self.fill(table, at + index, &[*next, *after, *before]);
        }
        Some(Bits {
            table: table as u16,
            mask: mask(at, windows.len()),
        })
    }

    fn set_bits(&mut self, set: Set) -> Option<Bits> {
        if let Some((_, bits)) = self.used.iter().find(|(known, _)| *known == set) {
            return Some(*bits);
        }
        let (table, at) = self.place(1)?;
        self.fill(table, at, &[set]);
        let bits = Bits {
            table: table as u16,
            mask: 1 << at,
        };
        self.used.push((set, bits));
        Some(bits)
    }

    fn unit(&mut self, set: Set, then: Then) -> Option<Then> {
        let ahead = then.ahead.after(set);
        let only = set.bytes().next().filter(|_| set.count() == 1);
        let op = match only {
            Some(byte) => Op::Byte(byte),
            None => Op::Unit(self.set_bits(set)?),
        };
        self.before(op, set, &then, ahead)
    }

    fn never(&mut self) -> Option<Then> {
        self.emit(Op::Fail, Set::NONE, Ahead(Vec::new()))
    }

    fn sequence(&mut self, nodes: &[Node], mut then: Then) -> Option<Then> {
        let mut end = nodes.len();
        while end > 0 {
            let letter = |node: &Node| match node {
                Node::Char { c } => u8::try_from(*c).ok(),
                _ => None,
            };
            let start = nodes[..end]
                .iter()
                .rposition(|node| letter(node).is_none())
                .map_or(0, |at| at + 1);
            if end - start >= 2 && !then.ahead.never() {
                let at = self.text.len();
                self.text
                    .extend(nodes[start..end].iter().filter_map(letter));
                let only = |byte: u8| Set::NONE.range(byte.into(), byte.into());
                let ahead = Ahead(vec![(only(self.text[at]), only(self.text[at + 1]))]);
                let op = Op::Text {
                    at: u16::try_from(at).ok()?,
                    length: u16::try_from(end - start).ok()?,
                };
                then = self.before(op, Set::NONE, &then, ahead)?;
                end = start;
            } else {
                end -= 1;
                then = self.node(&nodes[end], then)?;
            }
        }
        Some(then)
    }

    fn node(&mut self, node: &Node, then: Then) -> Option<Then> {
        if then.ahead.never() {
            return Some(then);
        }
        self.visits += 1;
        if self.depth == MAX_DEPTH || self.visits > 4 * MAX_OPS {
            return None;
        }
        self.depth += 1;
        let made = self.part(node, then);
        self.depth -= 1;
        made
    }

    fn part(&mut self, node: &Node, then: Then) -> Option<Then> {
        if let Some(set) = self.kinds.set_of(node) {
            return self.unit(set, then);
        }
        if let Some(set) = self.kinds.next_test(node) {
            if set == Set::ALL {
                return Some(then);
            }
            let ahead = then.ahead.clone().narrow(set);
            return self.before(Op::Next, set, &then, ahead);
        }
        if let Some((windows, negate)) = self.kinds.window_test(node) {
            return if windows.is_empty() {
                if negate {
                    Some(then)
                } else {
                    self.never()
                }
            } else {
                let op = Op::Sees {
                    windows: self.windows(&windows)?,
                    negate,
                };
                let ahead = if negate {
                    then.ahead.clone()
                } else {
                    let ways = windows.iter().map(|&[_, next, after]| (next, after));
                    then.ahead.and(&Ahead(ways.collect()))
                };
                self.before(op, Set::NONE, &then, ahead)
            };
        }
        match node {
            Node::Goal => Some(then),
            Node::Cat(nodes) => self.sequence(nodes, then),
            Node::Alt(..) => {
                let mut list = Vec::new();
                let mut rest = node;
                while let Node::Alt(left, right) = rest {
                    list.push(left.as_ref());
                    rest = right;
                }
                list.push(rest);
                self.choice(&list, then)
            }
            Node::CaptureGroup { id, contents, .. } => {
                let group = *id as u8 + 1;
                let ahead = then.ahead.clone();
                let close = Then {
                    sure: then.sure,
                    ..self.before(Op::Close(group), Set::NONE, &then, ahead)?
                };
                self.open.push(*id + 1);
                let body = self.node(contents, close)?;
                self.open.pop();
                let ahead = body.ahead.clone();
                Some(Then {
                    sure: body.sure,
                    ..self.before(Op::Open(group), Set::NONE, &body, ahead)?
                })
            }
            Node::Loop {
                loopee,
                quant,
                enclosed_groups,
            } => self.repeat(loopee, *quant, enclosed_groups, then),
            Node::LookaroundAssertion {
                negate,
                backwards: false,
                contents,
                ..
            } => self.lookahead(contents, *negate, then),
            Node::LookaroundAssertion {
                negate,
                backwards: true,
                contents,
                start_group,
                end_group,
            } if start_group == end_group => {
                let ahead = then.ahead.clone();
                let at = u8::try_from(self.behind.len()).ok()?;
                self.behind(contents)?;
                let op = Op::Behind {
                    at,
                    end: u8::try_from(self.behind.len()).ok()?,
                    negate: *negate,
                };
                self.before(op, Set::NONE, &then, ahead)
            }
            Node::BackRef {
                group,
                icase: false,
            } => {
                let group = *group as u16;
                // The group has captured nothing while it is open.
                if self.open.contains(&group) {
                    return Some(then);
                }
                self.refers = true;
                self.before(Op::Same(group as u8), Set::NONE, &then, Ahead::any())
            }
            _ => None,
        }
    }

    /// Leaves out the `^` that an anchored pattern starts with: a search looks for it at the
    /// start of the text only.
    fn from_start(&mut self, node: &Node, then: Then) -> Option<Then> {
        match node {
            Node::Cat(nodes) => {
                let (first, rest) = nodes.split_first()?;
                let then = self.sequence(rest, then)?;
                self.from_start(first, then)
            }
            Node::Anchor { .. } => Some(then),
            _ => self.node(node, then),
        }
    }

    /// The sequences of single units that a lookbehind tells apart.
    fn behind(&mut self, node: &Node) -> Option<()> {
        if let Node::Alt(left, right) = node {
            self.behind(left)?;
            return self.behind(right);
        }
        let nodes = match node {
            Node::Cat(nodes) => nodes.as_slice(),
            Node::Empty => &[],
            _ => core::slice::from_ref(node),
        };
        if nodes.len() > MAX_BEHIND {
            return None;
        }
        let units = nodes
            .iter()
            .rev()
            .map(|node| self.set_bits(self.kinds.unit_of(node)?))
            .collect::<Option<Box<[Bits]>>>()?;
        self.behind.push(units);
        Some(())
    }

    fn lookahead(&mut self, contents: &Node, negate: bool, then: Then) -> Option<Then> {
        let slot = self.slot()?;
        let look = u8::try_from(self.looks.len()).ok()?;
        self.looks.push(Look {
            bits: Bits::default(),
            end: then.label,
            slot,
            negate,
        });
        let found = Then {
            sure: true,
            ..self.before(Op::Found { look }, Set::NONE, &then, Ahead::any())?
        };
        let body = self.node(contents, found)?;
        let ahead = if negate {
            then.ahead.clone()
        } else {
            then.ahead.and(&body.ahead)
        };
        if body.ahead.never() {
            // A refusal of what can't be there always holds.
            return if negate {
                self.emit(Op::Jump(then.label), Set::NONE, ahead)
            } else {
                self.never()
            };
        }
        let (table, at) = self.place(body.ahead.0.len())?;
        for (index, way) in body.ahead.0.iter().enumerate() {
            self.fill(table, at + index, &[way.0, way.1]);
        }
        self.looks[usize::from(look)].bits = Bits {
            table: table as u16,
            mask: mask(at, body.ahead.0.len()),
        };
        self.before(Op::Ahead { look }, Set::NONE, &body, ahead)
    }

    fn choice(&mut self, list: &[&Node], then: Then) -> Option<Then> {
        let ways = list
            .iter()
            .map(|node| self.node(node, then.clone()))
            .collect::<Option<Vec<_>>>()?;
        self.ways(ways)
    }

    /// Tries `ways` in order.
    fn ways(&mut self, mut ways: Vec<Then>) -> Option<Then> {
        ways.retain(|way| !way.ahead.never());
        if ways.len() < 2 {
            return match ways.pop() {
                Some(way) => Some(way),
                None => self.never(),
            };
        }
        let ahead = ways
            .iter()
            .fold(Ahead(Vec::new()), |all, way| all.or(&way.ahead));
        let from = u16::try_from(self.ways.len()).ok()?;
        self.ways.extend(ways.iter().map(|way| way.label));
        let to = u16::try_from(self.ways.len()).ok()?;
        self.emit(Op::Ways { from, to }, Set::NONE, ahead)
    }

    fn repeat(
        &mut self,
        body: &Node,
        quant: Quantifier,
        groups: &core::ops::Range<u16>,
        mut then: Then,
    ) -> Option<Then> {
        if quant.max == Some(0) {
            return Some(then);
        }
        if let Some((set, refused)) = self.kinds.guarded_unit(body) {
            return self.run(set, &refused, quant, then);
        }
        let clear = (!groups.is_empty()).then(|| Op::Clear {
            from: 2 * (groups.start as u8 + 1),
            to: 2 * (groups.end as u8 + 1),
        });
        if quant.min > 8 || quant.max.is_some_and(|max| max - quant.min > 8) {
            return None;
        }
        let (starts, empty) = self.kinds.heads(body);
        let mark = if empty { Some(self.slot()?) } else { None };
        let pass = |this: &mut Self, then: Then, first: bool, optional: bool| {
            let mark = mark.filter(|_| optional);
            let mut made = then;
            if let Some(slot) = mark {
                let ahead = made.ahead.clone();
                made = this.before(Op::Moved(slot), Set::NONE, &made, ahead)?;
            }
            made = this.node(body, made)?;
            let clear = clear.filter(|_| !first);
            for op in [mark.map(Op::Mark), clear].into_iter().flatten() {
                let ahead = made.ahead.clone();
                made = this.before(op, Set::NONE, &made, ahead)?;
            }
            Some(made)
        };
        let order = |taken: Then, left: Then| {
            if quant.greedy {
                vec![taken, left]
            } else {
                vec![left, taken]
            }
        };
        match quant.max {
            Some(max) => {
                let exit = then.clone();
                for index in (quant.min..max).rev() {
                    let taken = pass(self, then, index == 0, true)?;
                    then = self.ways(order(taken, exit.clone()))?;
                }
            }
            None => {
                // A pass ends where another one can start or the loop can be left.
                let ahead = then.ahead.clone().or(&Ahead(vec![(starts, Set::ALL)]));
                let around = self.emit(Op::Jump(0), Set::NONE, ahead)?;
                let again = around.label;
                let taken = pass(self, around, false, true)?;
                then = self.ways(order(taken, then))?;
                self.ops[usize::from(again)] = Op::Jump(then.label);
            }
        }
        for index in (0..quant.min).rev() {
            then = pass(self, then, index == 0, false)?;
        }
        Some(then)
    }

    fn run(&mut self, set: Set, refused: &[Window], quant: Quantifier, then: Then) -> Option<Then> {
        if set.is_empty() {
            return if quant.min == 0 {
                Some(then)
            } else {
                self.never()
            };
        }
        let min = u32::try_from(quant.min).ok()?;
        let max = quant
            .max
            .map_or(u32::MAX, |max| u32::try_from(max).unwrap_or(u32::MAX));
        if min == 1 && max == 1 && refused.is_empty() {
            return self.unit(set, then);
        }
        let first = then.ahead.first();
        let keeps = set.and(first).is_empty() || then.sure && quant.greedy;
        let more = Ahead(vec![(set, if max == 1 { first } else { set.or(first) })]);
        let ahead = if min == 0 {
            if quant.greedy {
                more.or(&then.ahead)
            } else {
                then.ahead.clone().or(&more)
            }
        } else if min == 1 {
            more
        } else {
            Ahead(vec![(set, set)])
        };
        let outside = Set::UNITS.without(set);
        let op = if keeps && min == 0 && max == 1 && refused.is_empty() {
            Op::Maybe
        } else if keeps
            && refused.is_empty()
            && outside.count() > SPARSE
            && min <= 255
            && (max < 1 << 15 || max == u32::MAX)
        {
            Op::Take {
                bits: self.set_bits(set)?,
                min: min as u8,
                max: (max != u32::MAX).then_some(max as u16),
            }
        } else {
            let at = u16::try_from(self.repeats.len()).ok()?;
            let (op, stops) = if keeps {
                (Op::Run(at), outside)
            } else if quant.greedy {
                (Op::Greedy(at), outside)
            } else {
                (Op::Lazy(at), outside.or(first))
            };
            // All that a pass looks at is in one cell of the table.
            let mut next = then.ahead.clone();
            if 1 + refused.len() + next.0.len() > MAX_BITS {
                next.merge();
            }
            let ways = if keeps { 0 } else { next.0.len() };
            let (table, unit) = self.place(1 + refused.len() + ways)?;
            self.fill(table, unit, &[set]);
            for (index, [before, next, after]) in refused.iter().enumerate() {
                self.fill(table, unit + 1 + index, &[*next, *after, *before]);
            }
            let from = unit + 1 + refused.len();
            for (index, way) in next.0[..ways].iter().enumerate() {
                self.fill(table, from + index, &[way.0, way.1]);
            }
            self.repeats.push(Repeat {
                table: table as u16,
                unit: 1 << unit,
                refused: mask(unit + 1, refused.len()),
                next: mask(from, ways),
                stops: self.blocks(stops),
                sparse: (stops.count() <= SPARSE && refused.is_empty()).into(),
                min,
                max,
            });
            op
        };
        Some(Then {
            sure: then.sure && min == 0 && quant.greedy,
            ..self.before(op, set, &then, ahead)?
        })
    }

    /// The ways from `label` to the next operation that looks at the text in its own way.
    fn follow(&self, label: u16, first: Set, acts: u32, paths: &mut Vec<Path>) -> Option<()> {
        let at = usize::from(label);
        let Known { set, ahead } = &self.known[at];
        let first = first.and(ahead.first());
        if first.is_empty() {
            return Some(());
        }
        if paths.len() == MAX_PATHS {
            return None;
        }
        // The program is made backwards, so an operation runs on into the one below it.
        let take = || {
            let (to, acts) = self.glide(label - 1, acts);
            Path {
                first: first.and(*set),
                acts,
                to,
                takes: true,
            }
        };
        match self.ops[at] {
            Op::Fail => {}
            Op::Byte(_) | Op::Unit(_) => paths.push(take()),
            Op::Maybe => {
                paths.push(take());
                self.follow(label - 1, first.without(*set), acts, paths)?;
            }
            Op::Next => self.follow(label - 1, first.and(*set), acts, paths)?,
            Op::Ways { from, to } => {
                for &way in &self.ways[from.into()..to.into()] {
                    self.follow(way, first, acts, paths)?;
                }
            }
            // The same position as at its mark.
            Op::Moved(slot) if (0..MAX_ACTS).any(|at| acts >> (8 * at) & 0xff == slot.into()) => {}
            op => match self.slide(op, label, acts, 0) {
                Some((to, acts)) => self.follow(to, first, acts, paths)?,
                None => paths.push(Path {
                    first,
                    acts,
                    to: label,
                    takes: false,
                }),
            },
        }
        Some(())
    }

    /// Where an operation that only sets slots leads, and what there is to set by then. `place`
    /// is 0 or `ACT_AFTER`.
    fn slide(&self, op: Op, label: u16, acts: u32, place: u32) -> Option<(u16, u32)> {
        // The first one to do is in the lowest byte.
        let count = (u32::BITS - acts.leading_zeros()).div_ceil(8);
        let set =
            |slot: u8| (count < MAX_ACTS).then(|| acts | (place | u32::from(slot)) << (8 * count));
        Some(match op {
            Op::Jump(to) => (to, acts),
            Op::Open(group) => (label - 1, set(2 * group)?),
            Op::Close(group) => (label - 1, set(2 * group + 1)?),
            Op::Mark(slot) => (label - 1, set(slot)?),
            Op::Clear { from, to } if count + u32::from(to - from) <= MAX_ACTS => {
                let clear =
                    (from..to).fold(0, |clear, slot| clear << 8 | ACT_CLEAR | u32::from(slot));
                (label - 1, acts | clear.checked_shl(8 * count).unwrap_or(0))
            }
            _ => return None,
        })
    }

    /// The same for all such operations after a unit that was taken.
    fn glide(&self, mut label: u16, mut acts: u32) -> (u16, u32) {
        while let Some(next) = self.slide(self.ops[usize::from(label)], label, acts, ACT_AFTER) {
            (label, acts) = next;
        }
        (label, acts)
    }

    /// Replaces what takes nothing by steps, from `entry` on.
    fn steps(&mut self, entry: u16) -> Option<([u8; PLACES], Vec<Move>, Vec<Choice>)> {
        // Many operations have the same sets ahead, and a set that has split the places once has
        // nothing left to split.
        let mut parts = vec![if self.is_wide() {
            Set::ALL
        } else {
            Set::BYTES.or(Set::ONLY_EDGE)
        }];
        let mut recent = [Set::NONE; 64];
        for known in &self.known {
            let ways = known.ahead.0.iter().flat_map(|way| [way.0, way.1]);
            for set in core::iter::once(known.set).chain(ways) {
                let slot = &mut recent[set.hash() % 64];
                if *slot != set {
                    *slot = set;
                    partition(&mut parts, [&set]);
                }
            }
        }
        let (classes, places) = classes(&parts)?;
        let mut steps = Vec::new();
        let mut choices: Vec<Choice> = Vec::new();
        let last = self.ops.len() as u16 - 1;
        let mut made: Vec<(u16, Op)> = Vec::new();
        let mut seen = vec![false; self.ops.len()];
        let mut open = vec![entry];
        let mut paths = Vec::new();
        while let Some(label) = open.pop() {
            if core::mem::replace(&mut seen[usize::from(label)], true) {
                continue;
            }
            if !self.is_step(label) {
                match self.ops[usize::from(label)] {
                    Op::Accept | Op::Fail => continue,
                    Op::Ahead { look } => open.push(self.looks[usize::from(look)].end),
                    _ => {}
                }
                open.push(label - 1);
                continue;
            }
            paths.clear();
            self.follow(label, Set::ALL, 0, &mut paths)?;
            made.push((label, Op::Step(steps.len() as u32)));
            let own = choices.len();
            for &place in &places {
                let from = choices.len();
                for path in paths.iter().filter(|path| path.first.has(place)) {
                    let accepts = matches!(self.ops[usize::from(path.to)], Op::Accept);
                    let to = u64::from(last - path.to) | u64::from(path.takes) << MOVE_TAKES;
                    choices.push(Choice {
                        way: to | u64::from(accepts) * MOVE_ACCEPTS | u64::from(path.acts) << 32,
                        after: Bits::default(),
                        last: false,
                    });
                    // Nothing comes after a match.
                    if accepts {
                        break;
                    }
                }
                let count = choices.len() - from;
                if count < 2 {
                    steps.push(choices.get(from).map_or(MOVE_FAILS, |only| only.way));
                    choices.truncate(from);
                    continue;
                }
                choices[from + count - 1].last = true;
                let open = paths.iter().filter(|path| path.first.has(place));
                for (index, path) in open.take(count).enumerate() {
                    let to = &self.known[usize::from(path.to)].ahead;
                    let after = if path.takes {
                        to.first()
                    } else {
                        let ways = to.0.iter().filter(|way| way.0.has(place));
                        ways.fold(Set::NONE, |all, way| all.or(way.1))
                    };
                    if after != Set::ALL {
                        choices[from + index].after = self.set_bits(after)?;
                    }
                }
                let same = (own..(from + 1).saturating_sub(count))
                    .find(|&at| choices[at..at + count] == choices[from..]);
                steps.push(MOVE_CHOICE | (same.unwrap_or(from) as u64) << 32);
                if same.is_some() {
                    choices.truncate(from);
                }
            }
            open.extend(paths.iter().map(|path| path.to));
        }
        for (label, step) in made {
            self.ops[usize::from(label)] = step;
        }
        Some((classes, steps, choices))
    }

    fn is_step(&self, label: u16) -> bool {
        match self.ops[usize::from(label)] {
            Op::Clear { from, to } => u32::from(to - from) <= MAX_ACTS,
            Op::Maybe
            | Op::Next
            | Op::Open(_)
            | Op::Close(_)
            | Op::Mark(_)
            | Op::Ways { .. }
            | Op::Jump(_) => true,
            _ => false,
        }
    }
}

/// Splits the parts until each of the sets has all of a part or nothing of it.
fn partition<'a>(parts: &mut Vec<Set>, sets: impl IntoIterator<Item = &'a Set>) {
    for set in sets {
        for at in 0..parts.len() {
            let inside = parts[at].and(*set);
            if !inside.is_empty() && inside != parts[at] {
                parts[at] = parts[at].without(*set);
                parts.push(inside);
            }
        }
    }
}

/// The class of each place, and a place of each class.
fn classes(parts: &[Set]) -> Option<([u8; PLACES], Vec<usize>)> {
    let mut classes = [0; PLACES];
    let mut places = vec![0; parts.len()];
    for (class, part) in parts.iter().enumerate() {
        for place in part.places() {
            classes[place] = u8::try_from(class).ok()?;
            places[class] = place;
        }
    }
    Some((classes, places))
}

fn is_anchored(node: &Node) -> bool {
    match node {
        Node::Anchor {
            anchor_type: AnchorType::StartOfLine,
            multiline: false,
        } => true,
        Node::Cat(nodes) => nodes.first().is_some_and(is_anchored),
        Node::Alt(left, right) => is_anchored(left) && is_anchored(right),
        Node::CaptureGroup { contents, .. } => is_anchored(contents),
        _ => false,
    }
}

impl Kinds {
    /// The repetition without an end that every match opens with.
    fn leading_set(&self, node: &Node) -> Option<Set> {
        match node {
            Node::Cat(nodes) => self.leading_set(nodes.first()?),
            Node::CaptureGroup { contents, .. } => self.leading_set(contents),
            Node::Loop {
                loopee,
                quant: Quantifier { max: None, .. },
                ..
            } => self.set_of(loopee),
            _ => None,
        }
    }
}

fn ending(node: &Node) -> Vec<u8> {
    let mut text = Vec::new();
    let mut nodes = core::slice::from_ref(node);
    while let [.., Node::Cat(inner)] | [.., Node::Cat(inner), Node::Goal] = nodes {
        nodes = inner;
    }
    if let [before @ .., Node::Anchor {
        anchor_type: AnchorType::EndOfLine,
        multiline: false,
    }] = nodes
    {
        for node in before.iter().rev() {
            match node {
                Node::Char { c } if *c < 128 => text.push(*c as u8),
                _ => break,
            }
        }
    }
    text.reverse();
    text
}

impl Program {
    /// None for a pattern with a part that only the general engine knows.
    pub(super) fn compile(syntax: &Rc<regress::ir::Regex>, kinds: Kinds) -> Option<Self> {
        let node = &syntax.node;
        let mut groups = 0;
        walk(false, false, node, &mut |node, _| {
            groups += usize::from(matches!(node, Node::CaptureGroup { .. }));
        });
        if 2 * (groups + 1) > FAST_CAPTURE_SLOTS {
            return None;
        }
        let mut made = Builder {
            kinds,
            ops: Vec::new(),
            known: Vec::new(),
            tables: vec![0; 4 * place::TABLES],
            used: Vec::new(),
            // No table yet.
            free: MAX_BITS + 1,
            text: Vec::new(),
            ways: Vec::new(),
            repeats: Vec::new(),
            looks: Vec::new(),
            behind: Vec::new(),
            open: Vec::new(),
            slots: 2 * (groups + 1),
            refers: false,
            depth: 0,
            visits: 0,
        };
        made.emit(Op::Fail, Set::NONE, Ahead(Vec::new()))?;
        let accept = Then {
            sure: true,
            ..made.emit(Op::Accept, Set::NONE, Ahead::any())?
        };
        let anchored = is_anchored(node);
        let entry = if anchored {
            made.from_start(node, accept)?
        } else {
            made.node(node, accept)?
        };
        made.lead_to(entry.label)?;
        let entry = Then {
            label: made.ops.len() as u16 - 1,
            ..entry
        };
        let (table, at) = made.place(entry.ahead.0.len())?;
        for (index, way) in entry.ahead.0.iter().enumerate() {
            made.fill(table, at + index, &[way.0, way.1]);
        }
        let start = Bits {
            table: table as u16,
            mask: mask(at, entry.ahead.0.len()),
        };
        let first = entry.ahead.first();
        let leading = match made.kinds.leading_set(node) {
            Some(set) if !made.refers => made.set_bits(set)?,
            _ => Bits::default(),
        };
        let (classes, steps, choices) = made.steps(entry.label)?;
        let mut code = Vec::new();
        append(&mut code, &classes);
        code.push(tag::FAIL.into());
        code.push(place::of_bits(start) | place::of_bits(leading) << 32);
        let whole = match node {
            Node::Cat(nodes) => match &nodes[..] {
                [whole, Node::Goal] => whole,
                _ => node,
            },
            _ => node,
        };
        code.push(if made.kinds.set_of(whole).is_some() {
            place::ONE
        } else {
            (!first.has(EDGE) && first.count() <= 128).into()
        });
        append(&mut code, &made.blocks(first));
        append(&mut code, &made.tables[4 * place::TABLES..]);
        let ops = code.len();
        code.resize(ops + made.ops.len(), 0);
        let places = Places {
            ops,
            steps: ops + made.ops.len(),
            choices: ops + made.ops.len() + steps.len(),
            repeats: append(&mut code, &steps) + steps.len() + 2 * choices.len(),
            text: 0,
        };
        for choice in &choices {
            let after = place::of_bits(choice.after);
            code.extend([places.to(choice.way), after | u64::from(choice.last) << 32]);
        }
        append(&mut code, &made.repeats);
        let places = Places {
            text: append(&mut code, &made.text),
            ..places
        };
        for step in &mut code[places.steps..places.choices] {
            *step = places.to(*step);
        }
        // The program was made from its end to its start.
        let last = made.ops.len() as u16 - 1;
        for (word, op) in code[ops..].iter_mut().zip(made.ops.iter().rev()) {
            *word = op.word(&places, &made.looks, last);
        }
        Some(Self {
            code: code.into(),
            kinds: made.kinds,
            entry: ops,
            behind: made.behind.into(),
            groups,
            anchored,
            tail: ending(node).into(),
            tries: Cell::new(0),
            syntax: RefCell::new(Some(syntax.clone())),
            automaton: RefCell::new(None),
        })
    }
}

/// What to do when the text can't go on: try another way, or put a slot back.
#[derive(Clone, Copy)]
struct Point {
    /// The operation to go on with, `OTHER` with a move or `UNDO` with a slot.
    what: u32,
    at: u32,
    extra: u32,
}

const UNDO: u32 = 1 << 31;
const OTHER: u32 = 1 << 30;
const INLINE_POINTS: usize = 48;

/// The points of a search. Most matches leave a few at a time, which fit in its frame.
#[derive(Clone, Copy)]
struct Points {
    base: *mut Point,
    top: *mut Point,
    end: *mut Point,
}

impl Points {
    #[inline(always)]
    fn clear(&mut self) {
        self.top = self.base;
    }

    #[inline(always)]
    fn push(&mut self, spilled: &mut Vec<Point>, point: Point) {
        if self.top == self.end {
            *self = self.grow(spilled);
        }
        // SAFETY: the top is below the end of the room.
        unsafe {
            self.top.write(point);
            self.top = self.top.add(1);
        }
    }

    #[inline(always)]
    fn pop(&mut self) -> Option<Point> {
        if self.top == self.base {
            return None;
        }
        // SAFETY: everything below the top has been written.
        unsafe {
            self.top = self.top.sub(1);
            Some(self.top.read())
        }
    }

    #[inline(always)]
    fn height(&self) -> usize {
        // SAFETY: both point into the same room.
        unsafe { self.top.offset_from(self.base) as usize }
    }

    #[cold]
    #[inline(never)]
    fn grow(self, spilled: &mut Vec<Point>) -> Self {
        let height = self.height();
        let mut wider: Vec<Point> = Vec::with_capacity(4 * height);
        let base = wider.as_mut_ptr();
        // SAFETY: `height` points have been written, and `wider` has room for them. The old
        // storage stays alive until the last line.
        let grown = unsafe {
            core::ptr::copy_nonoverlapping(self.base, base, height);
            Self {
                base,
                top: base.add(height),
                end: base.add(wider.capacity()),
            }
        };
        *spilled = wider;
        grown
    }

    /// Leaves a lookahead that started at the height `floor`.
    #[inline(never)]
    fn leave(mut self, floor: usize, keep: bool, slots: &mut [i32; FAST_CAPTURE_SLOTS]) -> Self {
        if keep {
            // Another way around the lookahead still has to put its captures back.
            let mut kept = floor;
            for at in floor + 1..self.height() {
                // SAFETY: both are below the height.
                unsafe {
                    let point = self.base.add(at).read();
                    if point.what & UNDO != 0 && floor != 0 {
                        self.base.add(kept).write(point);
                        kept += 1;
                    }
                }
            }
            // SAFETY: what is kept is below the old top.
            self.top = unsafe { self.base.add(kept) };
        } else {
            while self.height() > floor {
                if let Some(point) = self.pop() {
                    if point.what & UNDO != 0 {
                        slots[point.what as usize % FAST_CAPTURE_SLOTS] = point.extra as i32;
                    }
                }
            }
        }
        self
    }
}

/// A code unit of a text.
pub(super) trait Unit: Copy + PartialEq + From<u8> {
    /// What a search needs to place a unit past a byte.
    type Wide<'a>: Copy;

    /// A search in blocks finds only units that it looks for.
    const EXACT: bool;

    fn wide<'a>(past: &'a Past<'a>) -> Self::Wide<'a>;

    fn place(self, wide: Self::Wide<'_>) -> usize;

    /// The first unit that is in `stops`, which `Builder::blocks` made.
    fn find(stops: &[u8; 32], text: &[Self]) -> Option<usize>;
}

impl Unit for u8 {
    type Wide<'a> = ();

    const EXACT: bool = true;

    #[inline(always)]
    fn wide<'a>(_: &'a Past<'a>) {}

    #[inline(always)]
    fn place(self, (): ()) -> usize {
        self.into()
    }

    /// Out of line, as its loop over blocks takes more registers than a search has left.
    #[inline(never)]
    fn find(stops: &[u8; 32], text: &[Self]) -> Option<usize> {
        find_byte(stops, true, text)
    }
}

impl Unit for u16 {
    type Wide<'a> = &'a Past<'a>;

    const EXACT: bool = false;

    #[inline(always)]
    fn wide<'a>(past: &'a Past<'a>) -> &'a Past<'a> {
        past
    }

    #[inline(always)]
    fn place(self, past: &Past<'_>) -> usize {
        if self < 256 {
            self.into()
        } else {
            past.place(self)
        }
    }

    #[inline(never)]
    fn find(stops: &[u8; 32], text: &[Self]) -> Option<usize> {
        find_unit(stops, text)
    }
}

/// The units past a byte, as a program tells them apart.
pub(super) struct Past<'a> {
    kinds: &'a [(u16, u16)],
    /// The program is about code points, for which a surrogate isn't a character.
    unicode: bool,
    /// The search met a surrogate there, so what it found means nothing.
    strange: Cell<bool>,
}

impl Past<'_> {
    #[inline(never)]
    fn place(&self, unit: u16) -> usize {
        if self.unicode && matches!(unit, 0xd800..=0xdfff) {
            self.strange.set(true);
            return SURROGATE;
        }
        let after = self.kinds.partition_point(|&(first, _)| first <= unit);
        self.kinds[after - 1].1.into()
    }
}

/// An entry of a table of the program that the builder has filled.
///
/// # Safety
///
/// `at` is a place that the builder made, or `PLACES` more than that for a pair of tables.
#[inline(always)]
unsafe fn made<T: Copy>(list: &[T], at: usize) -> T {
    debug_assert!(at < list.len());
    unsafe { *list.get_unchecked(at) }
}

#[derive(Clone, Copy)]
struct Search<'a, U: Unit> {
    code: &'a [u64],
    text: &'a [U],
    wide: U::Wide<'a>,
}

impl<'a, U: Unit> Search<'a, U> {
    #[inline(always)]
    fn next(self, at: usize) -> usize {
        self.text.get(at).map_or(EDGE, |unit| unit.place(self.wide))
    }

    #[inline(always)]
    fn before(self, at: usize) -> usize {
        self.next(at.wrapping_sub(1))
    }

    /// A word of the program.
    #[inline(always)]
    fn word(self, at: usize) -> u64 {
        // SAFETY: the builder made the place.
        unsafe { made(self.code, at) }
    }

    /// An item of one of the lists in the program, from its start.
    ///
    /// # Safety
    ///
    /// The list has items of this kind, and one at `index`.
    #[inline(always)]
    unsafe fn item<T>(self, place: usize, index: usize) -> &'a T {
        debug_assert!(8 * place + (index + 1) * size_of::<T>() <= size_of_val(self.code));
        unsafe { &*self.code.as_ptr().add(place).cast::<T>().add(index) }
    }

    #[inline(always)]
    fn entry(self, table: usize, place: usize) -> u16 {
        // SAFETY: a table of the program has `PLACES` entries and comes in threes, and both
        // `next` and a byte are below that.
        unsafe { *self.item(0, table + place) }
    }

    #[inline(always)]
    fn repeat(self, op: u64) -> &'a Repeat {
        // SAFETY: the operation holds the place of one.
        unsafe { self.item((op >> 32) as usize, 0) }
    }

    #[inline(always)]
    fn bits(self, word: u64) -> Bits {
        Bits {
            table: word as u16,
            mask: (word >> 16) as u16,
        }
    }

    #[inline(always)]
    fn is(self, bits: Bits, place: usize) -> bool {
        self.entry(bits.table.into(), place) & bits.mask != 0
    }

    /// The bits of the ways that the next two units admit.
    #[inline(always)]
    fn open(self, bits: Bits, at: usize) -> u16 {
        let table = usize::from(bits.table);
        let first = self.entry(table, self.next(at)) & bits.mask;
        if first == 0 {
            return 0;
        }
        first & self.entry(table + PLACES, self.next(at + 1))
    }

    /// Whether the position sees one of the windows.
    #[inline(always)]
    fn sees(self, windows: Bits, at: usize) -> bool {
        let table = usize::from(windows.table);
        self.open(windows, at) & self.entry(table + 2 * PLACES, self.before(at)) != 0
    }

    /// Whether the repetition takes the unit at `at`, of which `cell` is the entry.
    #[inline(always)]
    fn takes(self, repeat: &Repeat, cell: u16, at: usize) -> bool {
        cell & repeat.unit != 0
            && (cell & repeat.refused == 0
                || !self.sees(
                    Bits {
                        table: repeat.table,
                        mask: repeat.refused,
                    },
                    at,
                ))
    }

    #[inline(always)]
    fn takes_at(self, repeat: &Repeat, at: usize) -> bool {
        self.takes(repeat, self.entry(repeat.table.into(), self.next(at)), at)
    }

    /// Whether what follows the repetition can start at `at`, of which `cell` is the entry.
    #[inline(always)]
    fn leaves(self, repeat: &Repeat, cell: u16, at: usize) -> bool {
        let first = cell & repeat.next;
        first != 0 && first & self.entry(usize::from(repeat.table) + PLACES, self.next(at + 1)) != 0
    }

    /// The end of the run from `at`, at most at `limit`.
    #[inline(always)]
    fn run_end(self, repeat: &Repeat, mut at: usize, limit: usize) -> usize {
        let table = usize::from(repeat.table);
        let care = repeat.unit | repeat.refused;
        let mut blocks = if repeat.sparse != 0 {
            limit.min(at + SHORT_RUN)
        } else {
            limit
        };
        loop {
            while at < blocks {
                // SAFETY: the limit is at most the length of the text.
                let cell = self.entry(table, unsafe { made(self.text, at) }.place(self.wide));
                if cell & care != repeat.unit && !self.takes(repeat, cell, at) {
                    return at;
                }
                at += 1;
            }
            if at == limit {
                return at;
            }
            match U::find(&repeat.stops, &self.text[at..limit]) {
                Some(length) => at += length,
                None => return limit,
            }
            if U::EXACT {
                return at;
            }
            blocks = at + 1;
        }
    }

    /// The first place from `at` where a lazy repetition can stop.
    #[inline(always)]
    fn stop(self, repeat: &Repeat, mut at: usize, limit: usize) -> Option<usize> {
        let table = usize::from(repeat.table);
        let care = repeat.unit | repeat.refused | repeat.next;
        let mut blocks = if repeat.sparse != 0 {
            limit.min(at + SHORT_RUN)
        } else {
            limit
        };
        loop {
            while at < blocks {
                // SAFETY: the limit is at most the length of the text.
                let cell = self.entry(table, unsafe { made(self.text, at) }.place(self.wide));
                if cell & care != repeat.unit {
                    if self.leaves(repeat, cell, at) {
                        return Some(at);
                    }
                    if !self.takes(repeat, cell, at) {
                        return None;
                    }
                }
                at += 1;
            }
            if at == limit {
                let cell = self.entry(table, self.next(at));
                return self.leaves(repeat, cell, at).then_some(at);
            }
            at += U::find(&repeat.stops, &self.text[at..limit]).unwrap_or(limit - at);
            blocks = limit.min(at + 2);
        }
    }

    /// The last place from `at` back to `least` where what follows can start.
    #[inline(always)]
    fn retreat(self, repeat: &Repeat, mut at: usize, least: usize) -> Option<usize> {
        loop {
            let cell = self.entry(repeat.table.into(), self.next(at));
            if self.leaves(repeat, cell, at) {
                return Some(at);
            }
            if at == least {
                return None;
            }
            at -= 1;
        }
    }

    #[inline(always)]
    fn limit(self, at: usize, max: u32) -> usize {
        if max == u32::MAX {
            self.text.len()
        } else {
            self.text.len().min(at + max as usize)
        }
    }

    #[inline(never)]
    fn is_behind(self, program: &Program, op: u64, at: usize) -> bool {
        let paths = &program.behind[usize::from((op >> 16) as u16)..(op >> 32) as usize];
        paths.iter().any(|units| {
            at.checked_sub(units.len()).is_some_and(|from| {
                let text = &self.text[from..at];
                units
                    .iter()
                    .zip(text)
                    .all(|(bits, unit)| self.is(*bits, unit.place(self.wide)))
            })
        })
    }

    /// The first place from `at` where the first two units of a match can be.
    #[inline(always)]
    fn start(self, mut at: usize) -> Option<usize> {
        while self.open(self.bits(self.word(place::START)), at) == 0 {
            at += 1;
            if at > self.text.len() {
                return None;
            }
            if self.word(place::HAS_STARTS) != 0 {
                // SAFETY: the bits of the first units are there.
                at += U::find(unsafe { self.item(place::STARTS, 0) }, &self.text[at..])?;
            }
        }
        Some(at)
    }

    /// The first unit from `at` that a pattern of one unit matches.
    #[inline(never)]
    fn one(self, mut at: usize) -> Option<usize> {
        loop {
            // SAFETY: the bits of the first units are there.
            at += U::find(unsafe { self.item(place::STARTS, 0) }, self.text.get(at..)?)?;
            if U::EXACT || self.open(self.bits(self.word(place::START)), at) != 0 {
                return Some(at);
            }
            at += 1;
        }
    }

    /// The end of the match that starts at `at`.
    #[inline(always)]
    fn run(
        self,
        program: &Program,
        mut at: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        points: &mut Points,
        spilled: &mut Vec<Point>,
    ) -> Option<usize> {
        // Remembers the value of a slot that another way may still need, and sets it.
        macro_rules! set {
            ($slot:expr, $value:expr) => {
                let slot = $slot as usize % FAST_CAPTURE_SLOTS;
                if points.top != points.base {
                    let point = Point {
                        what: UNDO | slot as u32,
                        at: 0,
                        extra: slots[slot] as u32,
                    };
                    points.push(spilled, point);
                }
                slots[slot] = $value;
            };
        }
        let mut next = program.entry;
        'next: loop {
            // Every operation but `Accept`, `Step` and `Fail` has another one after it, and the
            // targets were labels of the same program.
            let op = self.word(next);
            next += 1;
            // Each operand is read where it is used, which keeps the jump short.
            macro_rules! small {
                () => {
                    (op >> 8) as u8
                };
            }
            macro_rules! middle {
                () => {
                    (op >> 16) as u16
                };
            }
            macro_rules! large {
                () => {
                    (op >> 32) as u32
                };
            }
            let mut step: Move = 'step: {
                let goes_on = if op & STEP != 0 {
                    // SAFETY: a step has a cell for each class.
                    let class: u8 = unsafe { *self.item(place::CLASSES, self.next(at)) };
                    let step = self.word(op as u32 as usize + usize::from(class));
                    if step >> (MOVE_TAKES + 1) == 0 {
                        at += (step >> MOVE_TAKES) as usize;
                        next = usize::from(step as u16);
                        continue 'next;
                    }
                    if step & MOVE_FAILS == 0 {
                        break 'step step;
                    }
                    false
                } else {
                    match op as u8 {
                        tag::BYTE => {
                            let is = self.text.get(at) == Some(&U::from((op >> 8) as u8));
                            at += 1;
                            is
                        }
                        tag::TEXT => {
                            // SAFETY: the text of the operation is there.
                            let word: &[u8] = unsafe {
                                let first: *const u8 = self.item(0, large!() as usize);
                                core::slice::from_raw_parts(first, middle!().into())
                            };
                            let is = self.text.get(at..).is_some_and(|text| {
                                text.len() >= word.len()
                                    && word
                                        .iter()
                                        .zip(text)
                                        .all(|(&byte, &unit)| U::from(byte) == unit)
                            });
                            at += word.len();
                            is
                        }
                        tag::UNIT => {
                            let bits = Bits {
                                table: middle!(),
                                mask: large!() as u16,
                            };
                            let is = self.is(bits, self.next(at));
                            at += 1;
                            is
                        }
                        tag::SEES => {
                            let windows = Bits {
                                table: middle!(),
                                mask: large!() as u16,
                            };
                            self.sees(windows, at) != (small!() != 0)
                        }
                        tag::BEHIND => self.is_behind(program, op, at) != (small!() != 0),
                        tag::CLEAR => {
                            for slot in u16::from(small!())..middle!() {
                                if slots[usize::from(slot) % FAST_CAPTURE_SLOTS] != -1 {
                                    set!(slot, -1);
                                }
                            }
                            true
                        }
                        tag::MOVED => {
                            slots[usize::from(small!()) % FAST_CAPTURE_SLOTS] != at as i32
                        }
                        tag::SAME => {
                            let slot = 2 * usize::from(small!()) % FAST_CAPTURE_SLOTS;
                            let (from, to) = (slots[slot], slots[slot + 1]);
                            if to < 0 {
                                true
                            } else {
                                let word = &self.text[from as usize..to as usize];
                                let is = self.text[at..].starts_with(word);
                                at += word.len();
                                is
                            }
                        }
                        tag::TAKE => {
                            let least = at + usize::from(small!());
                            let (table, unit) = (usize::from(middle!()), large!() as u16);
                            while let Some(next) = self.text.get(at) {
                                if self.entry(table, next.place(self.wide)) & unit == 0 {
                                    break;
                                }
                                at += 1;
                            }
                            at >= least
                        }
                        tag::SOME => {
                            let least = at + usize::from(small!());
                            let limit = self.limit(at, large!() >> 16);
                            let (table, unit) = (usize::from(middle!()), large!() as u16);
                            // SAFETY: the limit is at most the length of the text.
                            while at < limit
                                && self
                                    .entry(table, unsafe { made(self.text, at) }.place(self.wide))
                                    & unit
                                    != 0
                            {
                                at += 1;
                            }
                            at >= least
                        }
                        tag::RUN => {
                            let repeat = self.repeat(op);
                            let end = self.run_end(repeat, at, self.limit(at, repeat.max));
                            let is = end - at >= repeat.min as usize;
                            at = end;
                            is
                        }
                        tag::GREEDY => {
                            let repeat = self.repeat(op);
                            let end = self.run_end(repeat, at, self.limit(at, repeat.max));
                            let least = at + repeat.min as usize;
                            let stop = if end < least {
                                None
                            } else {
                                self.retreat(repeat, end, least)
                            };
                            if let Some(stop) = stop {
                                at = stop;
                                if at > least {
                                    let point = Point {
                                        what: next as u32,
                                        at: at as u32,
                                        extra: least as u32,
                                    };
                                    points.push(spilled, point);
                                }
                            }
                            stop.is_some()
                        }
                        tag::LAZY => {
                            let repeat = self.repeat(op);
                            let limit = self.limit(at, repeat.max);
                            let least = at + repeat.min as usize;
                            let stop = if least <= limit
                                && (at..least).all(|place| self.takes_at(repeat, place))
                            {
                                self.stop(repeat, least, limit)
                            } else {
                                None
                            };
                            if let Some(stop) = stop {
                                at = stop;
                                if at < limit {
                                    let point = Point {
                                        what: next as u32,
                                        at: at as u32,
                                        extra: limit as u32,
                                    };
                                    points.push(spilled, point);
                                }
                            }
                            stop.is_some()
                        }
                        tag::AHEAD => {
                            let (slot, negate) = (small!() % NEGATES, small!() & NEGATES != 0);
                            let bits = Bits {
                                table: middle!(),
                                mask: large!() as u16,
                            };
                            if self.open(bits, at) != 0 {
                                slots[usize::from(slot)] = points.height() as i32;
                                let point = Point {
                                    what: next as u32,
                                    at: at as u32,
                                    extra: 0,
                                };
                                points.push(spilled, point);
                                true
                            } else {
                                next = (op >> 48) as usize;
                                negate
                            }
                        }
                        tag::FOUND => {
                            let (slot, negate) = (small!() % NEGATES, small!() & NEGATES != 0);
                            let floor = slots[usize::from(slot)] as usize;
                            // SAFETY: the point of the lookahead is still at its floor.
                            at = unsafe { points.base.add(floor).read() }.at as usize;
                            *points = points.leave(floor, !negate, slots);
                            !negate
                        }
                        tag::ACCEPT => return Some(at),
                        tag::FAIL => false,
                        // SAFETY: `Op::word` gives no other tag.
                        _ => unsafe { core::hint::unreachable_unchecked() },
                    }
                };
                if goes_on {
                    continue 'next;
                }
                loop {
                    let point = points.pop()?;
                    if point.what & UNDO != 0 {
                        slots[point.what as usize % FAST_CAPTURE_SLOTS] = point.extra as i32;
                        continue;
                    }
                    at = point.at as usize;
                    if point.what & OTHER != 0 {
                        break 'step MOVE_CHOICE | u64::from(point.what & !OTHER) << 32;
                    }
                    next = point.what as usize;
                    let op = self.word(next - 1);
                    match op as u8 {
                        tag::GREEDY => {
                            let repeat = self.repeat(op);
                            let least = point.extra as usize;
                            if let Some(stop) = self.retreat(repeat, at - 1, least) {
                                at = stop;
                                if at > least {
                                    let at = at as u32;
                                    points.push(spilled, Point { at, ..point });
                                }
                                continue 'next;
                            }
                        }
                        tag::LAZY => {
                            let repeat = self.repeat(op);
                            let limit = point.extra as usize;
                            if self.takes_at(repeat, at) {
                                if let Some(stop) = self.stop(repeat, at + 1, limit) {
                                    at = stop;
                                    if at < limit {
                                        let at = at as u32;
                                        points.push(spilled, Point { at, ..point });
                                    }
                                    continue 'next;
                                }
                            }
                        }
                        tag::AHEAD => {
                            if (op >> 8) as u8 & NEGATES != 0 {
                                next = (op >> 48) as usize;
                                continue 'next;
                            }
                        }
                        _ => unreachable!(),
                    }
                }
            };
            if step & MOVE_CHOICE != 0 {
                // Two words each: the way, and the units that can come after the next one.
                let after = self.next(at + 1);
                let opens = |more: u64| {
                    let bits = self.bits(more);
                    bits.mask == 0 || self.is(bits, after)
                };
                let mut index = (step >> 32) as usize;
                let mut more = self.word(index + 1);
                while !opens(more) && more >> 32 == 0 {
                    index += 2;
                    more = self.word(index + 1);
                }
                if !opens(more) {
                    next = place::FAIL;
                    continue;
                }
                let way = self.word(index);
                while more >> 32 == 0 {
                    index += 2;
                    more = self.word(index + 1);
                    if opens(more) {
                        let point = Point {
                            what: OTHER | index as u32,
                            at: at as u32,
                            extra: 0,
                        };
                        points.push(spilled, point);
                        break;
                    }
                }
                step = way;
            }
            let mut acts = (step >> 32) as u32;
            while acts != 0 {
                let value = if acts & ACT_CLEAR != 0 {
                    -1
                } else {
                    (at + (acts / ACT_AFTER % 2) as usize) as i32
                };
                set!(acts % 64, value);
                acts >>= 8;
            }
            at += (step >> MOVE_TAKES & 1) as usize;
            if step & MOVE_ACCEPTS != 0 {
                return Some(at);
            }
            next = usize::from(step as u16);
        }
    }
}

/// Where the matches of a whole text go, a row each.
struct Rows<'a> {
    rows: &'a mut [i32],
    filled: usize,
    /// Where the next search starts, which is past the text when there is none.
    next: usize,
    searches: usize,
}

impl Rows<'_> {
    /// Adds a match and says whether there is room for another.
    #[inline(always)]
    fn add(&mut self, row: &[i32]) -> bool {
        let to = &mut self.rows[self.filled..][..row.len()];
        for (to, &slot) in to.iter_mut().zip(row) {
            *to = slot;
        }
        self.filled += row.len();
        self.searches += 1;
        self.rows.len() - self.filled >= row.len()
    }
}

impl Program {
    /// The number of groups of the first match from `start`, with their places in `slots`, or 0.
    /// `slots` past them hold nothing a caller may read. None when it takes the general engine.
    #[inline]
    pub(super) fn search<U: Unit>(
        &self,
        text: &[U],
        start: usize,
        only_start: bool,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
    ) -> Option<i32> {
        let past = self.past();
        let search = self.in_text(text, &past);
        // Most searches of one place end at its first two units, which takes no frame.
        let groups = if self.anchored || only_start {
            if self.can_start(search, start) {
                self.find_at(text, search.wide, start, slots, Left::START)
            } else {
                0
            }
        } else if search.word(place::HAS_STARTS) == place::ONE {
            self.find_one(text, search.wide, start, slots)
        } else if self.tail.is_empty() && self.can_start(search, start) {
            self.find(text, search.wide, start, false, slots, None)
        } else {
            self.find_later(text, search.wide, start, slots)
        };
        (!past.strange.get()).then_some(groups)
    }

    /// What `search` gives for a match that can only start at `at`, mostly without a frame.
    #[inline(always)]
    pub(super) fn search_at(
        &self,
        text: &[u8],
        at: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
    ) -> i32 {
        if self.anchored && at != 0 {
            return 0;
        }
        // SAFETY: each search is over before the next one starts, and lends the automaton to
        // nothing that outlives it.
        let left = match unsafe { &*self.automaton.as_ptr() } {
            Some(made) => match made.glance(text, at) {
                Glance::None => return 0,
                Glance::Ends(end) => {
                    (slots[0], slots[1]) = (at as i32, end as i32);
                    return 1;
                }
                Glance::Left(left) => left,
            },
            None => Left::START,
        };
        self.find_at(text, (), at, slots, left)
    }

    // The searches below take the parts of a `Search`, which fit in registers, so that `search`
    // needs no frame for the whole.

    /// The first match from `at` of a pattern for which each unit in a set is a match.
    #[inline(never)]
    fn find_one<'a, U: Unit>(
        &'a self,
        text: &'a [U],
        wide: U::Wide<'a>,
        at: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
    ) -> i32 {
        let Some(at) = self.over(text, wide).one(at) else {
            return 0;
        };
        (slots[0], slots[1]) = (at as i32, at as i32 + 1);
        1
    }

    /// The first match from `at`, where none may be able to start.
    #[inline(never)]
    fn find_later<'a, U: Unit>(
        &'a self,
        text: &'a [U],
        wide: U::Wide<'a>,
        at: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
    ) -> i32 {
        self.first(text, wide, at)
            .map_or(0, |at| self.find(text, wide, at, false, slots, None))
    }

    /// The first place from `at` where a match can start, as far as its first two units and the
    /// end of the text tell. Most texts have none, and then this is all that a search takes.
    #[inline(never)]
    fn first<'a, U: Unit>(&'a self, text: &'a [U], wide: U::Wide<'a>, at: usize) -> Option<usize> {
        if !self.can_end(text) {
            return None;
        }
        self.over(text, wide).start(at)
    }

    #[inline(always)]
    fn can_end<U: Unit>(&self, text: &[U]) -> bool {
        text.len() >= self.tail.len()
            && self
                .tail
                .iter()
                .rev()
                .zip(text.iter().rev())
                .all(|(&byte, &unit)| U::from(byte) == unit)
    }

    /// The match that starts at `at`, which the caller has looked at as far as `left`.
    #[inline(never)]
    fn find_at<'a, U: Unit>(
        &'a self,
        text: &'a [U],
        wide: U::Wide<'a>,
        at: usize,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        left: Left,
    ) -> i32 {
        let search = self.over(text, wide);
        let mut automaton = self.automaton.borrow_mut();
        if let Some(made) = &mut *automaton {
            let mut registers = automaton::NO_REGISTERS;
            match made.run(search.text, search.wide, at, left, &mut registers, slots) {
                Ok(None) => return 0,
                Ok(Some(end)) => {
                    (slots[0], slots[1]) = (at as i32, end as i32);
                    return self.groups();
                }
                Err(TooMany) => *automaton = None,
            }
        }
        drop(automaton);
        if !self.can_end(search.text) {
            return 0;
        }
        self.find_back(search, at, true, slots, None)
    }

    #[inline(always)]
    fn past(&self) -> Past<'_> {
        Past {
            kinds: &self.kinds.starts,
            unicode: self.kinds.unicode,
            strange: Cell::new(false),
        }
    }

    #[inline(always)]
    fn in_text<'a, U: Unit>(&'a self, text: &'a [U], past: &'a Past<'a>) -> Search<'a, U> {
        self.over(text, U::wide(past))
    }

    #[inline(always)]
    fn over<'a, U: Unit>(&'a self, text: &'a [U], wide: U::Wide<'a>) -> Search<'a, U> {
        Search {
            code: &self.code,
            text,
            wide,
        }
    }

    /// The bytes that a match can begin with.
    pub(super) fn starts(&self) -> Starts {
        let past = self.past();
        let search = self.in_text::<u8>(&[], &past);
        let bits = search.bits(search.word(place::START));
        let mut set = [0; 4];
        for byte in 0..256 {
            set[byte / 64] |= u64::from(search.is(bits, byte)) << (byte % 64);
        }
        Starts {
            set,
            anchored: self.anchored,
            at_end: search.is(bits, EDGE),
        }
    }

    /// Whether a match can start at `at`, as far as its first two units tell.
    #[inline(always)]
    fn can_start<U: Unit>(&self, search: Search<'_, U>, at: usize) -> bool {
        (at == 0 || !self.anchored) && search.open(search.bits(search.word(place::START)), at) != 0
    }

    /// The first match from `at`, which can start one, in a text that can end one. With
    /// `rows` all matches, as long as there is room, and then the result means nothing.
    #[inline(never)]
    fn find<'a, U: Unit>(
        &'a self,
        text: &'a [U],
        wide: U::Wide<'a>,
        at: usize,
        only_start: bool,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        mut rows: Option<&mut Rows>,
    ) -> i32 {
        let search = self.over(text, wide);
        let mut automaton = self.automaton.borrow_mut();
        if let Some(made) = &mut *automaton {
            match self.find_once(made, search, at, only_start, slots, rows.as_deref_mut()) {
                Ok(groups) => return groups,
                Err(TooMany) => *automaton = None,
            }
        }
        drop(automaton);
        self.find_back(search, at, only_start, slots, rows)
    }

    /// With the automaton, which passes each unit once.
    #[inline(always)]
    fn find_once<U: Unit>(
        &self,
        automaton: &mut Automaton,
        search: Search<'_, U>,
        at: usize,
        only_start: bool,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        rows: Option<&mut Rows>,
    ) -> Result<i32, TooMany> {
        let mut registers = automaton::NO_REGISTERS;
        self.scan(search, at, only_start, slots, rows, |at, slots| {
            automaton.run(
                search.text,
                search.wide,
                at,
                Left::START,
                &mut registers,
                slots,
            )
        })
    }

    /// With the program, which goes back to try another way.
    #[inline(never)]
    fn find_back<U: Unit>(
        &self,
        search: Search<'_, U>,
        at: usize,
        only_start: bool,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        mut rows: Option<&mut Rows>,
    ) -> i32 {
        if let Some(rows) = rows.as_deref_mut() {
            // The automaton may have given up after some of them.
            (rows.filled, rows.searches) = (0, 0);
        }
        let groups = self.groups;
        let mut inline = [const { MaybeUninit::<Point>::uninit() }; INLINE_POINTS];
        let mut spilled = Vec::new();
        let base: *mut Point = inline.as_mut_ptr().cast();
        let mut points = Points {
            base,
            top: base,
            // SAFETY: the end of the array.
            end: unsafe { base.add(INLINE_POINTS) },
        };
        let mut tries = self.tries.get();
        let found = self.scan(search, at, only_start, slots, rows, |at, slots| {
            tries += 1;
            if groups != 0 {
                // A count that the compiler knows needs no call.
                *slots[2..]
                    .first_chunk_mut::<16>()
                    .expect("room for eight groups") = [-1; 16];
                if groups > 8 {
                    slots[18..2 * (groups + 1)].fill(-1);
                }
            }
            points.clear();
            Ok(search.run(self, at, slots, &mut points, &mut spilled))
        });
        self.tries.set(tries);
        if tries > MANY_TRIES {
            self.make_automaton();
        }
        found.unwrap_or(0)
    }

    #[cold]
    #[inline(never)]
    fn make_automaton(&self) {
        self.tries.set(0);
        // Without the syntax it has had its chance.
        *self.automaton.borrow_mut() = self.syntax.take().and_then(|syntax| {
            let made = Automaton::compile(&syntax.node, &self.kinds, self.groups, self.anchored)?;
            Some(Box::new(made))
        });
    }

    /// Tries `at` and the places after it where a match can start. `run` gives the end of a match
    /// from a place.
    #[inline(always)]
    fn scan<U: Unit>(
        &self,
        search: Search<'_, U>,
        mut at: usize,
        only_start: bool,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
        mut rows: Option<&mut Rows>,
        mut run: impl FnMut(usize, &mut [i32; FAST_CAPTURE_SLOTS]) -> Result<Option<usize>, TooMany>,
    ) -> Result<i32, TooMany> {
        let length = search.text.len();
        let single = self.anchored || only_start;
        let groups = self.groups;
        loop {
            if let Some(end) = run(at, slots)? {
                slots[0] = at as i32;
                slots[1] = end as i32;
                let Some(rows) = rows.as_deref_mut() else {
                    return Ok(groups as i32 + 1);
                };
                // A step past one half of a pair looks at that half.
                search.next(at);
                at = end.max(at + 1);
                let room = rows.add(&slots[..2 * (groups + 1)]);
                // An empty match leaves the next search where it is.
                if !room || at > length {
                    rows.next = at;
                    return Ok(0);
                }
            } else if single {
                break;
            } else {
                let tried = at;
                let leading = search.bits(search.word(place::START) >> 32);
                if leading.mask != 0 {
                    while search.is(leading, search.next(at)) {
                        at += 1;
                    }
                }
                at += usize::from(at == tried);
                if at > length {
                    break;
                }
            }
            if single {
                if !self.can_start(search, at) {
                    break;
                }
            } else {
                match search.start(at) {
                    Some(start) => at = start,
                    None => break,
                }
            }
        }
        if let Some(rows) = rows {
            rows.searches += 1;
            rows.next = length + 1;
        }
        Ok(0)
    }

    /// Whether no part of `text` can start a match.
    pub(super) fn lacks_start(&self, text: &[u8]) -> bool {
        let past = self.past();
        let search = self.in_text(text, &past);
        // SAFETY: the bits of the first units are there.
        search.word(place::HAS_STARTS) != 0
            && u8::find(unsafe { search.item(place::STARTS, 0) }, text).is_none()
    }

    pub(super) fn groups(&self) -> i32 {
        self.groups as i32 + 1
    }

    /// Fills `rows` with the places of one match after the other. Returns how many slots it
    /// filled, where the next search starts, which is past the text when there is none, and how
    /// often it searched. None when it takes the general engine.
    pub(super) fn collect<U: Unit>(
        &self,
        text: &[U],
        start: usize,
        only_start: bool,
        rows: &mut [i32],
    ) -> Option<(usize, usize, usize)> {
        let past = self.past();
        let search = self.in_text(text, &past);
        let mut slots = [0; FAST_CAPTURE_SLOTS];
        let mut rows = Rows {
            rows,
            filled: 0,
            next: start,
            searches: 0,
        };
        if rows.rows.len() >= 2 * (self.groups + 1) && start <= text.len() {
            let first = if self.anchored || only_start {
                (self.can_end(text) && self.can_start(search, start)).then_some(start)
            } else {
                self.first(text, search.wide, start)
            };
            let Some(mut at) = first else {
                return (!past.strange.get()).then_some((0, text.len() + 1, 1));
            };
            if !only_start && search.word(place::HAS_STARTS) == place::ONE {
                while rows.add(&[at as i32, at as i32 + 1]) {
                    match search.one(at + 1) {
                        Some(next) => at = next,
                        None => {
                            rows.searches += 1;
                            at = text.len();
                            break;
                        }
                    }
                }
                rows.next = at + 1;
            } else {
                let wide = search.wide;
                self.find(text, wide, at, only_start, &mut slots, Some(&mut rows));
            }
        }
        (!past.strange.get()).then_some((rows.filled, rows.next, rows.searches))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use regress::{Flags, Regex, WideScratch};

    struct Random(u64);

    impl Random {
        fn below(&mut self, count: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 >> 20) as usize % count
        }

        fn pick<'a>(&mut self, list: &[&'a str]) -> &'a str {
            list[self.below(list.len())]
        }
    }

    fn atom(random: &mut Random) -> &'static str {
        random.pick(&[
            "a",
            "b",
            "c",
            "ab",
            "abc",
            "-",
            r"\n",
            ".",
            r"\w",
            r"\s",
            "[ab]",
            "[^a]",
            "[^]",
            "[b-d-]",
            r"\xe9",
            "[^\\n]",
            "",
            "x",
            r"\u0100",
            "[]",
            "k",
            "S",
            r"\u212a",
            r"\u017f",
            r"\u0178",
            r"\u039c",
            r"\xc9",
            r"\xb5",
            "[^k]",
            r"[\u0170-\u0180]",
            r"[\u2000-\uffff]",
            r"[^\u0100\u2028]",
            r"\W",
            r"\S",
            r"\ud83d",
            "\u{1f600}",
            "[\u{1f600}a]",
            "[^\u{1f600}]",
            "[\u{1f601}b]",
        ])
    }

    /// `depth` bounds the nesting, and `groups` counts the capturing groups opened so far.
    fn pattern(random: &mut Random, depth: usize, groups: &mut usize) -> String {
        let parts = 1 + random.below(3);
        let mut made = String::new();
        for _ in 0..parts {
            let kind = if depth == 0 { 0 } else { random.below(13) };
            let part = match kind {
                0..=4 => atom(random).to_string(),
                5 => {
                    *groups += 1;
                    format!("({})", pattern(random, depth - 1, groups))
                }
                6 => format!("(?:{})", pattern(random, depth - 1, groups)),
                7 | 8 => {
                    let left = pattern(random, depth - 1, groups);
                    let right = pattern(random, depth - 1, groups);
                    format!("(?:{left}|{right})")
                }
                9 => {
                    let open = random.pick(&["(?=", "(?!"]);
                    format!("{open}{})", pattern(random, depth - 1, groups))
                }
                10 => {
                    let open = random.pick(&["(?<=", "(?<!"]);
                    let (left, right) = (atom(random), atom(random));
                    match random.below(3) {
                        0 => format!("{open}{right})"),
                        1 => format!("{open}^|{right})"),
                        _ => format!("{open}{left}|{right}{left})"),
                    }
                }
                11 if random.below(2) == 0 => {
                    let refused =
                        random.pick(&[r"(?:^|a)b", r"\bb", "a", "ab", "b$", r"(?:^|a)\b", "ab|b"]);
                    format!("(?:(?!{refused}).)")
                }
                11 => random.pick(&["^", "$", r"\b", r"\B"]).to_string(),
                _ if *groups > 0 => format!("(?:\\{})", 1 + random.below(*groups)),
                _ => atom(random).to_string(),
            };
            let simple = part.chars().count() == 1
                || part.starts_with(['[', '('])
                || part.len() == 2 && part.starts_with('\\');
            let repeats = simple
                && !part.is_empty()
                && !["^", "$", r"\b", r"\B"].contains(&part.as_str())
                && !["(?=", "(?!", "(?<"]
                    .iter()
                    .any(|open| part.starts_with(open));
            made += &part;
            if repeats && random.below(2) == 0 {
                let few = ["?", "?", "*", "{2}"];
                let all = ["*", "+", "?", "{2}", "{1,3}", "{0,2}", "{2,}", "{3,20}"];
                made += random.pick(if depth > 1 { &few } else { &all });
                made += random.pick(&["", "", "?"]);
            }
        }
        made
    }

    fn subject(random: &mut Random, long: bool) -> Vec<u16> {
        let length = random.below(if long { 70 } else { 7 });
        let letters = match random.below(5) {
            0 if long => "aaaaaaa\u{100}-\n",
            1..=4 if long => "aaaaaaab-\n",
            0 => "aAbk\u{c9}\u{e9}\u{b5}\u{ff}sS",
            1 => "ab \u{100}\u{178}\u{17f}\u{212a}\u{2028}\u{39c}\u{feff}\n",
            2 => "ab-\u{1f600}\u{100}",
            _ => "abcab-x \n\u{e9}",
        };
        let letters: Vec<u16> = letters.encode_utf16().collect();
        (0..length)
            .map(|_| letters[random.below(letters.len())])
            .collect()
    }

    /// Collection, in batches that end with and without spare room, finds what searches find.
    fn collection_agrees<U: Unit>(source: &str, program: &Program, text: &[U]) {
        let stride = 2 * program.groups() as usize;
        for sticky in [false, true] {
            let (mut expected, mut start) = (Vec::new(), 0);
            while start <= text.len() {
                let mut slots = [77; FAST_CAPTURE_SLOTS];
                match program.search(text, start, sticky, &mut slots) {
                    None => return,
                    Some(0) => break,
                    Some(_) => expected.extend_from_slice(&slots[..stride]),
                }
                start = slots[1] as usize + usize::from(slots[0] == slots[1]);
            }
            for capacity in [stride, 3 * stride + 1, 200] {
                let (mut found, mut start) = (Vec::new(), 0);
                while start <= text.len() {
                    let mut rows = vec![77; capacity];
                    let Some((filled, next, _)) = program.collect(text, start, sticky, &mut rows)
                    else {
                        return;
                    };
                    found.extend_from_slice(&rows[..filled]);
                    start = next;
                }
                assert_eq!(found, expected, "/{source}/ {sticky} {capacity}");
            }
        }
    }

    /// Every search of the text gives what the general engine finds in its UTF-16 form.
    fn searches_agree<U: Unit>(
        source: &str,
        program: &Program,
        re: &Regex,
        text: &[U],
        wide: &[u16],
    ) {
        let mut scratch = WideScratch::default();
        let is = |at: usize, kind: u16| wide.get(at).is_some_and(|unit| unit & 0xfc00 == kind);
        for start in 0..=text.len() {
            if program.kinds.unicode && start > 0 && is(start - 1, 0xd800) && is(start, 0xdc00) {
                continue;
            }
            for sticky in [false, true] {
                let mut slots = [77; FAST_CAPTURE_SLOTS];
                let Some(count) = program.search(text, start, sticky, &mut slots) else {
                    assert!(
                        program.kinds.unicode
                            && (0..wide.len()).any(|at| is(at, 0xd800) || is(at, 0xdc00))
                    );
                    continue;
                };
                let mut expected = [-1; FAST_CAPTURE_SLOTS];
                let found =
                    re.search_utf16(wide, start, sticky, &mut scratch, 32768, &mut expected);
                let groups = if found { re.group_count() + 1 } else { 0 };
                let text = String::from_utf16_lossy(wide);
                assert_eq!(count, groups as i32, "/{source}/ {text:?} {start} {sticky}");
                assert_eq!(
                    slots[..2 * groups],
                    expected[..2 * groups],
                    "/{source}/ {text:?} {start} {sticky}"
                );
            }
        }
    }

    /// Every match begins where the pattern says that one can.
    fn starts_agree(source: &str, program: &Program, text: &[u8]) {
        let starts = program.starts();
        for start in 0..=text.len() {
            for sticky in [false, true] {
                let mut slots = [0; FAST_CAPTURE_SLOTS];
                if program.search(text, start, sticky, &mut slots) == Some(0) {
                    continue;
                }
                let at = slots[0] as usize;
                let begins = text.get(at).map_or(starts.at_end, |&byte| {
                    starts.set[usize::from(byte) / 64] >> (byte % 64) & 1 != 0
                });
                assert!(
                    begins && (at == 0 || !starts.anchored),
                    "/{source}/ {text:?} {start}"
                );
            }
        }
    }

    /// A search of one place gives the same with and without the check that it can start there.
    fn places_agree(source: &str, program: &Program, text: &[u8]) {
        for start in 0..=text.len() {
            let [mut slots, mut expected] = [[77; FAST_CAPTURE_SLOTS]; 2];
            let count = program.search_at(text, start, &mut slots);
            assert_eq!(
                Some(count),
                program.search(text, start, true, &mut expected),
                "/{source}/ {text:?} {start}"
            );
            let groups = 2 * count as usize;
            assert_eq!(
                slots[..groups],
                expected[..groups],
                "/{source}/ {text:?} {start}"
            );
        }
    }

    /// Whether the pattern has a program for each kind of text, after every search of every
    /// subject gave what the general engine finds.
    fn agrees(source: &str, flags: &str, subjects: &[Vec<u16>]) -> bool {
        let flags = Flags::from(flags);
        let parsed = Regex::parse(source.chars().map(u32::from), flags);
        let syntax = Rc::new(parsed.unwrap_or_else(|error| panic!("{source}: {error}")));
        let re = Regex::with_flags(source, flags).unwrap();
        let program = |kinds| Program::compile(&syntax, kinds);
        let bytes = program(Kinds::NONE);
        let wide = Kinds::of(&syntax.node, flags.unicode).and_then(program);
        for text in subjects {
            let narrow = text.iter().map(|&unit| u8::try_from(unit).ok());
            if let (Some(program), Some(narrow)) = (&bytes, narrow.collect::<Option<Vec<_>>>()) {
                collection_agrees(source, program, &narrow);
                starts_agree(source, program, &narrow);
                places_agree(source, program, &narrow);
                searches_agree(source, program, &re, &narrow, text);
            }
            if let Some(program) = &wide {
                collection_agrees(source, program, text);
                searches_agree(source, program, &re, text, text);
            }
        }
        bytes.is_some() && wide.is_some()
    }

    #[test]
    fn listed_patterns_agree_with_the_general_engine() {
        for (source, flags, text) in [
            (r"(?:.?^bb)c{2}?", "", "bbabcc"),
            (r"(?:b.)c{2}?", "", "bbabcc"),
            (r"c{2}?", "", "bbabcc"),
            (r"(?:x|b.)cc", "", "bbabcc"),
            (r"(?:x|.?^b.)cc", "", "bbabcc"),
        ] {
            assert!(
                agrees(source, flags, &[text.encode_utf16().collect()]),
                "{source}"
            );
        }
    }

    /// More ways back than a search keeps in its frame, with captures to put back.
    #[test]
    fn long_texts_agree_with_the_general_engine() {
        let mut random = Random(0x2545_f491_4f6c_dd1d);
        let subjects = [60, 110].map(|length| {
            (0..length)
                .map(|_| u16::from(b"aaab-"[random.below(5)]))
                .collect()
        });
        for source in [
            "(a|b)*",
            "(a|b)*-$",
            "(?:(a)|(b)|-)*?$",
            "(?=(a|b)*)(a)",
            "(?:(?=(a|(b))*)[ab-])*-",
            "(?!(a|b)*$)(a|b)",
            "(?:(a)(?=(b|-)*)|(b)|(-))+a$",
            r"(?:(a)|(b)|(-)\3?)*b$",
            "((a|b)+?)*?-a",
            "(?:(?!(a|b)*aa-)(a|b|-))*",
            "[ab-]*(a)[ab-]{9}b",
        ] {
            assert!(agrees(source, "", &subjects), "{source}");
        }
    }

    #[test]
    fn random_patterns_agree_with_the_general_engine() {
        let rounds = 2000;
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        let mut made = 0;
        for round in 0..rounds {
            let mut groups = 0;
            // Nested repetitions take exponential time on a long text, here as in every engine.
            let long = round % 4 == 0;
            let source = pattern(&mut random, if long { 0 } else { 3 }, &mut groups);
            let flags = random.pick(&["", "", "i", "m", "s", "u", "iu"]);
            let subjects: Vec<_> = (0..12).map(|_| subject(&mut random, long)).collect();
            made += usize::from(agrees(&source, flags, &subjects));
        }
        assert!(made > rounds / 2, "{made} of {rounds}");
    }
}
