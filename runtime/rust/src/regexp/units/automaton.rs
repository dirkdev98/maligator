//! An automaton for the patterns of `units` that run often.
//!
//! A state is what the matcher could still be doing at a position: the ways on through the
//! pattern in the order in which it would try them, each with the registers that hold its
//! captures. So one pass over a text finds what trying each way after the other would find.
//! States and the moves between them are made when a text first needs them. One that needs too
//! many makes the pattern fall back to `units`, as do references to captures.

use alloc::{boxed::Box, vec, vec::Vec};
use core::cell::{Cell as Shared, RefCell};
use core::mem::MaybeUninit;
use core::ops::Range;
use regress::ir::{AnchorType, Node, Quantifier};

use super::{
    classes, partition, Kinds, Set, Unit, Window, EDGE, FAST_CAPTURE_SLOTS, PLACES, SHORT_RUN,
    SPARSE,
};

const MAX_PARTS: usize = 4096;
const MAX_CLASSES: usize = 64;
const MAX_DEPTH: usize = 64;
/// The places that one move looks at. Nested repetitions can reach the same one in many ways.
const MAX_WALKS: usize = 256;
/// Those of all moves together, which bounds what making an automaton can cost.
const MAX_ALL_WALKS: usize = 1 << 18;
/// Few enough in a test that some of its patterns need more.
const MAX_STATES: usize = if cfg!(test) { 48 } else { 1024 };
const MAX_WAYS: usize = 64;
/// Those of all states together, which take most of the room of a large automaton.
const MAX_ALL_WAYS: usize = 1 << 14;
const MAX_LOOKS: usize = 1024;
/// The cells of all states, of 4 bytes each.
const MAX_CELLS: usize = 1 << 15;

type Label = u16;

/// A part of the pattern, with the part that follows it.
#[derive(Clone, Copy)]
enum Part {
    Fail,
    Accept,
    Unit {
        set: u16,
        then: Label,
    },
    /// The position sees one of the windows, or none of them.
    Sees {
        from: u16,
        to: u16,
        negate: bool,
        then: Label,
    },
    /// A lookahead, which goes along with the way until it is decided.
    Look {
        negate: bool,
        body: Label,
        then: Label,
    },
    Either(Label, Label),
    /// Sets a slot to the position.
    Mark {
        slot: u8,
        then: Label,
    },
    Clear {
        from: u8,
        to: u8,
        then: Label,
    },
    /// An iteration of a loop starts.
    Enter {
        bit: u8,
        then: Label,
    },
    /// It ends, which fails when it took nothing.
    Leave {
        bit: u8,
        then: Label,
    },
    /// A repetition of a single unit, of which a way holds the count.
    Count {
        min: u16,
        max: u16,
        greedy: bool,
        body: Label,
        then: Label,
    },
}

const FAIL: Label = 0;
const ACCEPT: Label = 1;
/// A way that ended, if the unit after its end is one that it admits.
const ENDED: Label = Label::MAX;
const NO_MAX: u16 = u16::MAX;
/// All classes.
const ANY: u64 = u64::MAX;

/// Registers with a meaning of their own: the position, the one after the next unit, no
/// position, and one that a cycle of moves takes. Those before `AT` are where a search left off
/// to have a cell made.
const LEFT_AT: u8 = 58;
const LEFT_STATE: u8 = 59;
const AT: u8 = 60;
const AFTER: u8 = 61;
const UNSET: u8 = 62;
const SPARE: u8 = 63;
const REGISTERS: usize = 64;
/// A cell with 0 there sets none.
const FIRST_REGISTER: u8 = 1;

struct Builder<'a> {
    kinds: &'a Kinds,
    parts: Vec<Part>,
    sets: Vec<Set>,
    windows: Vec<[u16; 3]>,
    loops: u8,
    depth: usize,
}

impl Builder<'_> {
    fn add(&mut self, part: Part) -> Option<Label> {
        (self.parts.len() < MAX_PARTS).then(|| {
            self.parts.push(part);
            self.parts.len() as Label - 1
        })
    }

    fn set(&mut self, set: Set) -> u16 {
        let known = self.sets.iter().position(|known| *known == set);
        known.unwrap_or_else(|| {
            self.sets.push(set);
            self.sets.len() - 1
        }) as u16
    }

    fn sees(&mut self, windows: &[Window], negate: bool, then: Label) -> Option<Label> {
        if windows.is_empty() {
            return Some(if negate { then } else { FAIL });
        }
        let from = u16::try_from(self.windows.len()).ok()?;
        for window in windows {
            let sets = window.map(|set| self.set(set));
            self.windows.push(sets);
        }
        let to = u16::try_from(self.windows.len()).ok()?;
        self.add(Part::Sees {
            from,
            to,
            negate,
            then,
        })
    }

    fn unit(&mut self, set: Set, refused: &[Window], then: Label) -> Option<Label> {
        let set = self.set(set);
        let unit = self.add(Part::Unit { set, then })?;
        self.sees(refused, true, unit)
    }

    fn sequence(&mut self, nodes: &[Node], then: Label) -> Option<Label> {
        nodes
            .iter()
            .rev()
            .try_fold(then, |then, node| self.node(node, then))
    }

    /// Leaves out the `^` that an anchored pattern starts with, as in `units`.
    fn from_start(&mut self, node: &Node, then: Label) -> Option<Label> {
        match node {
            Node::Cat(nodes) => {
                let (first, rest) = nodes.split_first()?;
                let then = self.sequence(rest, then)?;
                self.from_start(first, then)
            }
            Node::Anchor {
                anchor_type: AnchorType::StartOfLine,
                ..
            } => Some(then),
            _ => self.node(node, then),
        }
    }

    fn node(&mut self, node: &Node, then: Label) -> Option<Label> {
        if self.depth == MAX_DEPTH {
            return None;
        }
        self.depth += 1;
        let made = self.part(node, then);
        self.depth -= 1;
        made
    }

    fn part(&mut self, node: &Node, then: Label) -> Option<Label> {
        if let Some(set) = self.kinds.set_of(node) {
            return self.unit(set, &[], then);
        }
        if let Some(set) = self.kinds.next_test(node) {
            return if set == Set::ALL {
                Some(then)
            } else {
                self.sees(&[[Set::ALL, set, Set::ALL]], false, then)
            };
        }
        if let Some((windows, negate)) = self.kinds.window_test(node) {
            return self.sees(&windows, negate, then);
        }
        match node {
            Node::Goal => Some(then),
            Node::Cat(nodes) => self.sequence(nodes, then),
            Node::Alt(..) => {
                // A list of alternatives nests to the right, as deep as it is long.
                let mut ways = Vec::new();
                let mut rest = node;
                while let Node::Alt(left, right) = rest {
                    ways.push(self.node(left, then)?);
                    rest = right;
                }
                let last = self.node(rest, then)?;
                ways.into_iter()
                    .rev()
                    .try_fold(last, |rest, way| self.add(Part::Either(way, rest)))
            }
            Node::CaptureGroup { id, contents, .. } => {
                let slot = 2 * (*id as u8 + 1);
                let close = Part::Mark {
                    slot: slot + 1,
                    then,
                };
                let close = self.add(close)?;
                let body = self.node(contents, close)?;
                self.add(Part::Mark { slot, then: body })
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
                start_group,
                end_group,
                // What it captures is gone once it has failed.
            } if *negate || start_group == end_group => {
                let body = self.node(contents, ACCEPT)?;
                self.add(Part::Look {
                    negate: *negate,
                    body,
                    then,
                })
            }
            _ => None,
        }
    }

    fn either(&mut self, quant: Quantifier, taken: Label, left: Label) -> Part {
        if quant.greedy {
            Part::Either(taken, left)
        } else {
            Part::Either(left, taken)
        }
    }

    fn repeat(
        &mut self,
        body: &Node,
        quant: Quantifier,
        groups: &Range<u16>,
        mut then: Label,
    ) -> Option<Label> {
        if quant.max == Some(0) {
            return Some(then);
        }
        if let Some((set, refused)) = self.kinds.guarded_unit(body) {
            return self.run(set, &refused, quant, then);
        }
        if quant.min > 8 || quant.max.is_some_and(|max| max - quant.min > 8) {
            return None;
        }
        let bit = if self.kinds.heads(body).1 {
            self.loops += 1;
            Some((self.loops <= 32).then(|| self.loops - 1)?)
        } else {
            None
        };
        let pass = |this: &mut Self, mut then: Label, first: bool, optional: bool| {
            let bit = bit.filter(|_| optional);
            if let Some(bit) = bit {
                then = this.add(Part::Leave { bit, then })?;
            }
            then = this.node(body, then)?;
            if let Some(bit) = bit {
                then = this.add(Part::Enter { bit, then })?;
            }
            if !first && !groups.is_empty() {
                then = this.add(Part::Clear {
                    from: 2 * (groups.start as u8 + 1),
                    to: 2 * (groups.end as u8 + 1),
                    then,
                })?;
            }
            Some(then)
        };
        match quant.max {
            Some(max) => {
                let exit = then;
                for index in (quant.min..max).rev() {
                    let taken = pass(self, then, index == 0, true)?;
                    let part = self.either(quant, taken, exit);
                    then = self.add(part)?;
                }
            }
            None => {
                let around = self.add(Part::Fail)?;
                let taken = pass(self, around, false, true)?;
                self.parts[usize::from(around)] = self.either(quant, taken, then);
                then = around;
            }
        }
        for index in (0..quant.min).rev() {
            then = pass(self, then, index == 0, false)?;
        }
        Some(then)
    }

    fn run(
        &mut self,
        set: Set,
        refused: &[Window],
        quant: Quantifier,
        then: Label,
    ) -> Option<Label> {
        match (quant.min, quant.max) {
            (1, Some(1)) => self.unit(set, refused, then),
            (0, Some(1)) => {
                let taken = self.unit(set, refused, then)?;
                let part = self.either(quant, taken, then);
                self.add(part)
            }
            (min @ 0..=1, None) => {
                let around = self.add(Part::Fail)?;
                let taken = self.unit(set, refused, around)?;
                self.parts[usize::from(around)] = self.either(quant, taken, then);
                Some(if min == 0 { around } else { taken })
            }
            (min, max) => {
                let min = u16::try_from(min).ok().filter(|&min| min < NO_MAX)?;
                let max = max.map_or(Some(NO_MAX), |max| {
                    u16::try_from(max).ok().filter(|&max| max < NO_MAX)
                })?;
                let around = self.add(Part::Fail)?;
                let body = self.unit(set, refused, around)?;
                self.parts[usize::from(around)] = Part::Count {
                    min,
                    max,
                    greedy: quant.greedy,
                    body,
                    then,
                };
                Some(around)
            }
        }
    }
}

/// A way on through the pattern.
#[derive(Clone)]
struct Way {
    spot: Spot,
    /// The register of each slot.
    slots: [u8; FAST_CAPTURE_SLOTS],
}

/// All of a way that tells what it can still match.
#[derive(Clone, Copy, PartialEq)]
struct Spot {
    label: Label,
    count: u16,
    /// The lookaheads that are undecided, as a place in `Automaton::looks`.
    looks: u16,
    /// The classes that the next unit can have.
    next: u64,
}

impl Spot {
    fn at(label: Label) -> Self {
        Self {
            label,
            count: 0,
            looks: 0,
            next: ANY,
        }
    }

    /// Nothing but the parts from here decides how it goes on.
    fn is_free(&self) -> bool {
        self.next == ANY && self.looks == 0 && self.label != ENDED
    }
}

/// The spots that a walk has been at, each with the loops that started there.
struct Seen {
    /// A bit for each part that was reached with nothing else to tell.
    plain: [u64; MAX_PARTS / 64],
    others: Vec<(Spot, u32)>,
    count: usize,
}

impl Seen {
    fn new() -> Self {
        Self {
            plain: [0; MAX_PARTS / 64],
            others: Vec::new(),
            count: 0,
        }
    }

    /// Whether the walk hasn't been there.
    fn add(&mut self, spot: Spot, fresh: u32) -> bool {
        let label = usize::from(spot.label);
        let is_new = if spot == Spot::at(spot.label) && fresh == 0 {
            let word = &mut self.plain[label / 64];
            let was = *word;
            *word |= 1 << (label % 64);
            *word != was
        } else if self.others.contains(&(spot, fresh)) {
            false
        } else {
            self.others.push((spot, fresh));
            true
        };
        self.count += usize::from(is_new);
        is_new
    }
}

/// A lookahead that started before the position and goes on from `spots`.
#[derive(Clone, PartialEq)]
struct Look {
    negate: bool,
    spots: Vec<Spot>,
}

/// A way before the next unit is taken.
#[derive(Clone)]
struct Walk {
    way: Way,
    /// The loops of which an iteration started at this position.
    fresh: u32,
}

struct State {
    /// The kind of the unit before the position.
    before: u8,
    ways: Vec<Way>,
    /// The bytes that leave the state, if its cells say `STAYS`.
    stops: [u8; 32],
}

/// More than what fits in a cell.
#[derive(Clone, Copy)]
struct Act {
    /// Where the registers of a match are in `Automaton::ends`, or `NO_END`.
    end: u32,
    /// The moves between registers, as pairs of bytes in `Automaton::moves`.
    from: u32,
    count: u16,
    kind: u16,
}

const NO_END: u32 = u32::MAX;
const GOES_ON: u16 = 0;
const STOPS: u16 = 1;

/// What the matcher does at a unit: the place of the cells of the next state in the lowest 15
/// bits. The highest bit tells that there is more to do, which the 16 bits between them name:
/// a register to set to the position, one of the values below, or an `Act` from `FIRST_ACT`.
type Cell = u32;
const PLACE: u32 = MAX_CELLS as u32 - 1;
const DEAD: u32 = 59;
/// The match ends here or after the unit, without captures and with the last way.
const ENDS_AT: u32 = 60;
const ENDS_AFTER: u32 = 61;
/// The state stays the same for most units, so that a search in blocks pays.
const STAYS: u32 = 62;
const FIRST_ACT: u32 = 64;
const UNMADE: u32 = 0xffff;

fn cell_with(act: u32, next: u32) -> Cell {
    1 << 31 | act << 15 | next
}

fn act_of(cell: Cell) -> u32 {
    cell >> 15 & 0xffff
}
const NO_START: u16 = u16::MAX;

pub(super) struct Automaton {
    cells: Vec<Cell>,
    /// The class of each place, with that of the end of the text first.
    classes: [u8; PLACES],
    /// The place of the cells of the state in which a match starts, for each kind of unit before.
    starts: Vec<u16>,
    /// The kind of each class as the unit before a position.
    before: [u8; MAX_CLASSES],
    /// The unit before a match matters, if only because it can be a surrogate.
    looks_back: bool,
    acts: Vec<Act>,
    moves: Vec<[u8; 2]>,
    ends: Vec<u8>,
    /// The sets of lookaheads that ways have. The first has none.
    looks: RefCell<Vec<Vec<Look>>>,
    walks: Shared<usize>,
    /// The slots of a match, with the start of it.
    slots: usize,
    count: usize,
    entry: Label,
    parts: Box<[Part]>,
    /// The classes in each set.
    sets: Box<[u64]>,
    windows: Box<[[u16; 3]]>,
    states: Vec<State>,
    /// The ways of all states together.
    ways: usize,
}

/// The pattern has to do without an automaton.
pub(super) struct TooMany;

impl Automaton {
    pub(super) fn compile(
        node: &Node,
        kinds: &Kinds,
        groups: usize,
        anchored: bool,
    ) -> Option<Self> {
        let mut made = Builder {
            kinds,
            parts: vec![Part::Fail, Part::Accept],
            sets: Vec::new(),
            windows: Vec::new(),
            loops: 0,
            depth: 0,
        };
        let unicode = kinds.unicode;
        let entry = if anchored {
            made.from_start(node, ACCEPT)?
        } else {
            made.node(node, ACCEPT)?
        };
        // The end of the text has a class of its own, the first.
        let mut parts = vec![Set::ONLY_EDGE, Set::UNITS];
        partition(&mut parts, &made.sets);
        if parts.len() > MAX_CLASSES {
            return None;
        }
        let (classes, _) = classes(&parts)?;
        let mut kinds = vec![Set::ALL];
        let before = made
            .windows
            .iter()
            .map(|window| &made.sets[usize::from(window[0])]);
        partition(&mut kinds, before);
        let classes_in = |set: Set| {
            let inside = parts
                .iter()
                .enumerate()
                .filter(|(_, part)| !part.and(set).is_empty());
            inside.fold(0, |all, (class, _)| all | 1u64 << class)
        };
        let sets = made.sets.iter().map(|&set| classes_in(set)).collect();
        let mut before = [0; MAX_CLASSES];
        for (kind, set) in kinds.iter().enumerate() {
            for (class, part) in parts.iter().enumerate() {
                if !part.and(*set).is_empty() {
                    before[class] = kind as u8;
                }
            }
        }
        Some(Self {
            cells: Vec::new(),
            classes,
            starts: vec![NO_START; kinds.len()],
            before,
            looks_back: kinds.len() > 1 || unicode && !made.windows.is_empty(),
            acts: Vec::new(),
            moves: Vec::new(),
            ends: Vec::new(),
            looks: RefCell::new(vec![Vec::new()]),
            walks: Shared::new(0),
            slots: 2 * (groups + 1),
            count: parts.len(),
            entry,
            parts: made.parts.into(),
            sets,
            windows: made.windows.into(),
            states: Vec::new(),
            ways: 0,
        })
    }

    /// Takes a way to the units it takes, in the order in which the matcher tries them. Returns
    /// the registers of the match if it got to the end of the pattern, after which no other way
    /// counts.
    fn walk(
        &self,
        way: &Way,
        class: usize,
        before: u8,
        seen: &mut Seen,
        ways: &mut Vec<Way>,
    ) -> Result<Option<[u8; FAST_CAPTURE_SLOTS]>, TooMany> {
        if !has(way.spot.next, class) {
            return Ok(None);
        }
        let mut way = way.clone();
        way.spot.next = ANY;
        let looks = self.looks.borrow()[usize::from(way.spot.looks)].clone();
        way.spot.looks = 0;
        for look in looks {
            if !self.look(&mut way.spot, &look, class, before)? {
                return Ok(None);
            }
        }
        if way.spot.label == ENDED {
            if way.spot.looks == 0 {
                return Ok(Some(way.slots));
            }
            add(ways, way)?;
            return Ok(None);
        }
        let mut stack = vec![Walk { way, fresh: 0 }];
        while let Some(mut walk) = stack.pop() {
            loop {
                if !seen.add(walk.way.spot, walk.fresh) {
                    break;
                }
                self.walks.set(self.walks.get() + 1);
                if seen.count > MAX_WALKS || self.walks.get() > MAX_ALL_WALKS {
                    return Err(TooMany);
                }
                let Way { spot, slots } = &mut walk.way;
                let next = match self.parts[usize::from(spot.label)] {
                    Part::Fail => break,
                    Part::Accept => {
                        slots[1] = AT;
                        // At the end of the text every lookahead is decided.
                        let sees = if class == 0 {
                            has(spot.next, 0)
                        } else {
                            spot.next == ANY
                        };
                        if sees && spot.looks == 0 {
                            return Ok(Some(*slots));
                        }
                        if class != 0 {
                            spot.label = ENDED;
                            add(ways, walk.way)?;
                        }
                        break;
                    }
                    Part::Unit { set, then } => {
                        if class != 0 && has(self.sets[usize::from(set)], class) {
                            spot.label = then;
                            add(ways, walk.way)?;
                        }
                        break;
                    }
                    Part::Sees {
                        from,
                        to,
                        negate,
                        then,
                    } => {
                        let after = self.windows[from.into()..to.into()]
                            .iter()
                            .filter(|window| {
                                self.is_before(window[0], before)
                                    && has(self.sets[usize::from(window[1])], class)
                            })
                            .fold(0, |after, window| after | self.sets[usize::from(window[2])]);
                        let after = if negate { !after } else { after };
                        spot.next = match spot.next & after & self.all() {
                            0 => break,
                            next if next == self.all() => ANY,
                            next => next,
                        };
                        then
                    }
                    Part::Look { negate, body, then } => {
                        let spots = vec![Spot::at(body)];
                        if !self.look(spot, &Look { negate, spots }, class, before)? {
                            break;
                        }
                        then
                    }
                    Part::Either(first, second) => {
                        let mut other = walk.clone();
                        other.way.spot.label = second;
                        stack.push(other);
                        first
                    }
                    Part::Mark { slot, then } => {
                        slots[usize::from(slot)] = AT;
                        then
                    }
                    Part::Clear { from, to, then } => {
                        slots[from.into()..to.into()].fill(UNSET);
                        then
                    }
                    Part::Enter { bit, then } => {
                        walk.fresh |= 1 << bit;
                        then
                    }
                    Part::Leave { bit, then } => {
                        if walk.fresh & 1 << bit != 0 {
                            break;
                        }
                        then
                    }
                    Part::Count {
                        min,
                        max,
                        greedy,
                        body,
                        then,
                    } => {
                        let count = spot.count;
                        let mut taken = (count < max).then(|| walk.clone());
                        if let Some(Walk { way, .. }) = &mut taken {
                            way.spot.label = body;
                            // Past the least number only the most matters.
                            way.spot.count = if max == NO_MAX {
                                min.min(count + 1)
                            } else {
                                count + 1
                            };
                        }
                        let left = (count >= min).then(|| {
                            let mut left = walk.clone();
                            left.way.spot.label = then;
                            left.way.spot.count = 0;
                            left
                        });
                        let (first, second) = if greedy { (taken, left) } else { (left, taken) };
                        stack.extend(second);
                        stack.extend(first);
                        break;
                    }
                };
                walk.way.spot.label = next;
            }
        }
        Ok(None)
    }

    /// Takes a lookahead over the next unit and, if that doesn't decide it, adds it to those of
    /// `spot`. Returns false when it fails.
    fn look(
        &self,
        spot: &mut Spot,
        look: &Look,
        class: usize,
        before: u8,
    ) -> Result<bool, TooMany> {
        let (mut seen, mut ways) = (Seen::new(), Vec::new());
        for &spot in &look.spots {
            let way = Way {
                spot,
                slots: [UNSET; FAST_CAPTURE_SLOTS],
            };
            if self
                .walk(&way, class, before, &mut seen, &mut ways)?
                .is_some()
            {
                return Ok(!look.negate);
            }
        }
        if ways.is_empty() {
            return Ok(look.negate);
        }
        let look = Look {
            negate: look.negate,
            spots: ways.iter().map(|way| way.spot).collect(),
        };
        let mut known = self.looks.borrow_mut();
        let mut all = known[usize::from(spot.looks)].clone();
        if !all.contains(&look) {
            all.push(look);
            let index = known.iter().position(|looks| *looks == all);
            if index.is_none() {
                if known.len() == MAX_LOOKS {
                    return Err(TooMany);
                }
                known.push(all);
            }
            spot.looks = index.unwrap_or(known.len() - 1) as u16;
        }
        Ok(true)
    }

    fn all(&self) -> u64 {
        ANY >> (64 - self.count)
    }

    /// Whether units of a kind before the position are in the set.
    fn is_before(&self, set: u16, kind: u8) -> bool {
        let classes = self.sets[usize::from(set)];
        (0..self.count).any(|class| self.before[class] == kind && classes >> class & 1 != 0)
    }

    /// The registers of the match when the next thing that the way does is to end.
    fn ends_next(&self, way: &Way) -> Option<[u8; FAST_CAPTURE_SLOTS]> {
        if !way.spot.is_free() {
            return None;
        }
        let (mut label, mut count, mut slots) = (way.spot.label, way.spot.count, way.slots);
        // Without a unit taken, a way that comes by a place again goes around in a loop.
        for _ in 0..MAX_DEPTH {
            label = match self.parts[usize::from(label)] {
                Part::Accept => {
                    slots[1] = AFTER;
                    return Some(slots);
                }
                Part::Mark { slot, then } => {
                    slots[usize::from(slot)] = AFTER;
                    then
                }
                Part::Clear { from, to, then } => {
                    slots[from.into()..to.into()].fill(UNSET);
                    then
                }
                Part::Either(first, _) => first,
                Part::Leave { then, .. } => then,
                Part::Count {
                    min,
                    max,
                    greedy,
                    then,
                    ..
                } if count >= min && (!greedy || count == max) => {
                    count = 0;
                    then
                }
                _ => return None,
            };
        }
        None
    }

    /// Whether a way can end at its place whatever follows, so that a shorter match of a way
    /// after it doesn't count.
    fn ends_anyway(&self, way: &Way) -> bool {
        if !way.spot.is_free() {
            return false;
        }
        let mut stack = vec![(way.spot.label, way.spot.count)];
        for _ in 0..MAX_DEPTH {
            let Some((label, count)) = stack.pop() else {
                return false;
            };
            match self.parts[usize::from(label)] {
                Part::Accept => return true,
                Part::Mark { then, .. } | Part::Leave { then, .. } => stack.push((then, count)),
                Part::Either(first, second) => stack.extend([(second, count), (first, count)]),
                Part::Count { min, then, .. } if count >= min => stack.push((then, 0)),
                _ => {}
            }
        }
        false
    }

    /// The start state for a match after a unit of that kind.
    pub(super) fn make_start(&mut self, before: u8) -> Result<u16, TooMany> {
        let way = Way {
            spot: Spot::at(self.entry),
            slots: [UNSET; FAST_CAPTURE_SLOTS],
        };
        let (place, _) = self.state(before, vec![way])?;
        self.starts[usize::from(before)] = place;
        Ok(place)
    }

    /// The place of the cells of a state and the moves that bring the registers of `ways` to
    /// where it has them.
    fn state(&mut self, before: u8, mut ways: Vec<Way>) -> Result<(u16, Vec<[u8; 2]>), TooMany> {
        let mut own = Vec::new();
        let mut free = (FIRST_REGISTER..LEFT_AT).collect::<Vec<_>>();
        for register in ways.iter().flat_map(|way| way.slots) {
            if register != UNSET && !own.contains(&register) {
                own.push(register);
                free.retain(|&other| other != register);
            }
        }
        let known = self.states.iter().position(|state| {
            state.before == before && state.ways.len() == ways.len() && {
                let mut moves = Vec::new();
                state
                    .ways
                    .iter()
                    .zip(&ways)
                    .all(|(to, from)| same_way(to, from, &mut moves))
            }
        });
        let mut moves = Vec::new();
        if let Some(index) = known {
            for (to, from) in self.states[index].ways.iter().zip(&ways) {
                same_way(to, from, &mut moves);
            }
            moves.retain(|[to, from]| to != from);
            return Ok(((index * self.count) as u16, in_order(moves)));
        }
        self.ways += ways.len();
        if self.states.len() == MAX_STATES
            || self.cells.len() + self.count > MAX_CELLS
            || self.ways > MAX_ALL_WAYS
        {
            return Err(TooMany);
        }
        if own.contains(&AT) {
            let to = *free.first().ok_or(TooMany)?;
            moves.push([to, AT]);
            for slot in ways.iter_mut().flat_map(|way| &mut way.slots) {
                if *slot == AT {
                    *slot = to;
                }
            }
        }
        ways.shrink_to_fit();
        self.states.push(State {
            before,
            ways,
            stops: [0; 32],
        });
        let place = self.cells.len();
        let unmade = cell_with(UNMADE, place as u32);
        self.cells.resize(place + self.count, unmade);
        Ok((place as u16, moves))
    }

    /// Makes the cell for a unit of `class` in the state at `place`.
    fn make(&mut self, place: u32, class: usize) -> Result<Cell, TooMany> {
        let known = self.cells[place as usize + class];
        if known != cell_with(UNMADE, place) {
            return Ok(known);
        }
        let state = &self.states[place as usize / self.count];
        let (mut seen, mut ways, mut end) = (Seen::new(), Vec::new(), None);
        for way in &state.ways {
            end = self.walk(way, class, state.before, &mut seen, &mut ways)?;
            if end.is_some() {
                break;
            }
        }
        if let Some(ended) = ways.first().and_then(|way| self.ends_next(way)) {
            end = Some(ended);
            ways.clear();
        } else if ways.iter().any(|way| self.ends_anyway(way)) {
            end = None;
        }
        let stops = ways.is_empty();
        let (next, moves) = if stops {
            (0, Vec::new())
        } else {
            self.state(self.before[class], ways)?
        };
        let next = u32::from(next);
        let act = match (&end, stops, moves.as_slice()) {
            (None, true, _) => Some(DEAD),
            (Some(registers), true, _) if self.slots == 2 && registers[1] == AT => Some(ENDS_AT),
            (Some(registers), true, _) if self.slots == 2 && registers[1] == AFTER => {
                Some(ENDS_AFTER)
            }
            (None, false, []) => None,
            (None, false, [[to, AT]]) => Some(u32::from(*to)),
            _ => {
                let from = self.moves.len() as u32;
                self.moves.extend(&moves);
                let end = end.map_or(NO_END, |registers| {
                    self.ends.extend_from_slice(&registers[1..self.slots]);
                    (self.ends.len() + 1 - self.slots) as u32
                });
                // Each cell has an act at most, so that their number fits.
                self.acts.push(Act {
                    end,
                    from,
                    count: moves.len() as u16,
                    kind: if stops { STOPS } else { GOES_ON },
                });
                Some(FIRST_ACT + self.acts.len() as u32 - 1)
            }
        };
        let cell = act.map_or(next, |act| cell_with(act, next));
        self.cells[place as usize + class] = cell;
        Ok(cell)
    }

    /// Makes the cell where a search left off, and the others of a state that few bytes leave.
    #[cold]
    #[inline(never)]
    fn go_on(&mut self, place: u32, class: usize) -> Result<(), TooMany> {
        let cell = self.make(place, class)?;
        // A pattern that names many letters has a class for each, so that a run that takes all
        // of them shows in a few.
        let cells = &self.cells[place as usize..][..self.count];
        let staying = |class: usize| cells[class] == place;
        let bytes = self.classes[..EDGE]
            .iter()
            .filter(|&&class| staying(class.into()));
        if cell != place
            || bytes.count() < 32 && (0..self.count).filter(|&class| staying(class)).count() < 4
        {
            return Ok(());
        }
        let mut stops = [0u8; 32];
        for at in 0..EDGE {
            if self.make(place, self.classes[at].into())? != place {
                stops[at / 8] |= 1 << (at % 8);
            }
        }
        if stops.iter().map(|byte| byte.count_ones()).sum::<u32>() > SPARSE {
            return Ok(());
        }
        // A unit past a byte counts as the last byte and is looked at by itself.
        stops[31] |= 0x80;
        self.states[place as usize / self.count].stops = stops;
        for cell in &mut self.cells[place as usize..][..self.count] {
            if *cell == place {
                *cell = cell_with(STAYS, place);
            }
        }
        Ok(())
    }
}

fn has(classes: u64, class: usize) -> bool {
    classes >> class & 1 != 0
}

/// Adds a way unless one before it does the same.
fn add(ways: &mut Vec<Way>, way: Way) -> Result<(), TooMany> {
    if ways.iter().any(|known| known.spot == way.spot) {
        return Ok(());
    }
    if ways.len() == MAX_WAYS {
        return Err(TooMany);
    }
    ways.push(way);
    Ok(())
}

/// Whether both ways are the same but for the registers they use, which `moves` tells.
fn same_way(to: &Way, from: &Way, moves: &mut Vec<[u8; 2]>) -> bool {
    to.spot == from.spot
        && to.slots.iter().zip(&from.slots).all(|(&to, &from)| {
            if to == UNSET || from == UNSET {
                return to == from;
            }
            let known = moves
                .iter()
                .find(|known| known[0] == to || known[1] == from);
            match known {
                Some(known) => *known == [to, from],
                None => {
                    moves.push([to, from]);
                    true
                }
            }
        })
}

/// An order in which no move overwrites what another one still needs.
fn in_order(mut left: Vec<[u8; 2]>) -> Vec<[u8; 2]> {
    let mut made = Vec::with_capacity(left.len() + 1);
    while !left.is_empty() {
        let free = left
            .iter()
            .position(|[to, _]| left.iter().all(|[_, from]| from != to));
        match free {
            Some(index) => made.push(left.swap_remove(index)),
            None => {
                let first = left[0][1];
                made.push([SPARE, first]);
                left[0][1] = SPARE;
            }
        }
    }
    made
}

/// What a search keeps next to its slots.
pub(super) type Registers = [MaybeUninit<i32>; REGISTERS];
pub(super) const NO_REGISTERS: Registers = [const { MaybeUninit::uninit() }; REGISTERS];

/// What `pass` returns instead of the end of a match: there is none, the cell where it left off
/// has to be made, or the state stays the same for long enough to search in blocks.
const NONE: i32 = -1;
const LEFT: i32 = -2;
const STAYED: i32 = -3;
const UNSTARTED: i32 = -4;

/// Where a glance left a search: a place in the text and the cell for the unit there, in one
/// register for the call that goes on with it.
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Left(u64);

impl Left {
    /// Nothing of the search is done.
    pub(super) const START: Self = Self(u64::MAX);
}

/// What a glance tells about the match at a place.
pub(super) enum Glance {
    None,
    /// It has no captures and ends here.
    Ends(usize),
    Left(Left),
}

impl Automaton {
    /// Follows the text from `at` as far as that takes no registers, which is to the end of
    /// most matches without captures and of most places that have none. So the caller needs a
    /// frame only for the others.
    #[inline(always)]
    pub(super) fn glance(&self, text: &[u8], at: usize) -> Glance {
        // SAFETY: there is a start for each kind of unit before.
        let state = unsafe { *self.starts.get_unchecked(0) };
        if self.looks_back || state == NO_START {
            return Glance::Left(Left::START);
        }
        let mut left = at as isize - text.len() as isize;
        let cell = self.skip(text, (), &mut left, state.into());
        let at = text.len().wrapping_add_signed(left);
        match act_of(cell) {
            DEAD => Glance::None,
            ENDS_AT => Glance::Ends(at),
            ENDS_AFTER => Glance::Ends(at + 1),
            _ => Glance::Left(Left((at as u64) << 32 | u64::from(cell))),
        }
    }

    /// Passes the units from `left` on that only lead from one state to another. Returns the
    /// cell for the first one with an act, where `left` is then. That counts up to zero at the
    /// end of the text, which takes an instruction less for each unit than a place does.
    #[inline(always)]
    fn skip<U: Unit>(
        &self,
        text: &[U],
        wide: U::Wide<'_>,
        left: &mut isize,
        mut state: u32,
    ) -> Cell {
        debug_assert!(*left <= 0 && left.unsigned_abs() <= text.len());
        let cells = self.cells.as_ptr();
        let end = text.as_ptr_range().end;
        // SAFETY: a state has a cell for each class, and a cell holds the place of a state.
        let cell_of =
            |state: u32, class: u8| unsafe { *cells.add(state as usize + usize::from(class)) };
        while *left != 0 {
            // SAFETY: `left` is not further from the end than the start is, and a place is
            // below `PLACES`.
            let class = unsafe { *self.classes.get_unchecked((*end.offset(*left)).place(wide)) };
            state = cell_of(state, class);
            if (state as i32) < 0 {
                return state;
            }
            *left += 1;
        }
        // The first class is that of the end, which no way takes.
        cell_of(state, 0)
    }

    /// The end of the match that starts at `at`, with its captures in `slots`, where a glance
    /// left it. The caller has the frame for it.
    #[inline(always)]
    pub(super) fn run<U: Unit>(
        &mut self,
        text: &[U],
        wide: U::Wide<'_>,
        at: usize,
        left: Left,
        registers: &mut Registers,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
    ) -> Result<Option<usize>, TooMany> {
        let from = if left != Left::START {
            Ok(((left.0 >> 32) as usize, left.0 as u32))
        } else {
            let before = if self.looks_back {
                let unit = text.get(at.wrapping_sub(1));
                self.before[usize::from(self.classes[unit.map_or(EDGE, |unit| unit.place(wide))])]
            } else {
                0
            };
            // SAFETY: there is a start for each kind of unit before.
            match unsafe { *self.starts.get_unchecked(usize::from(before)) } {
                NO_START => Err(before),
                state => Ok((at, state.into())),
            }
        };
        let end = match from {
            Ok((at, cell)) => self.pass(text, wide, at, cell, NONE, registers, slots),
            Err(before) => {
                registers[usize::from(LEFT_AT)].write(at as i32);
                registers[usize::from(LEFT_STATE)].write(before.into());
                UNSTARTED
            }
        };
        if end < NONE {
            return self.resume(text, wide, end, registers, slots);
        }
        Ok((end != NONE).then_some(end as usize))
    }

    /// Does what `pass` left for, and goes on with it until the end.
    #[inline(never)]
    fn resume<U: Unit>(
        &mut self,
        text: &[U],
        wide: U::Wide<'_>,
        mut why: i32,
        registers: &mut Registers,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
    ) -> Result<Option<usize>, TooMany> {
        while why < NONE {
            // SAFETY: what leaves writes both.
            let [at, state] = [LEFT_AT, LEFT_STATE]
                .map(|register| unsafe { registers[usize::from(register)].assume_init() });
            let (mut at, mut state) = (at as usize, state as u32);
            match why {
                UNSTARTED => state = self.make_start(state as u8)?.into(),
                STAYED => {
                    let stops = &self.states[state as usize / self.count].stops;
                    at += U::find(stops, &text[at..]).unwrap_or(text.len() - at);
                }
                _ => {
                    let class = text
                        .get(at)
                        .map_or(0, |unit| self.classes[unit.place(wide)]);
                    self.go_on(state, class.into())?;
                }
            }
            let end = if why == UNSTARTED { NONE } else { slots[1] };
            why = self.pass(text, wide, at, state, end, registers, slots);
        }
        Ok((why != NONE).then_some(why as usize))
    }

    /// Goes on from `at` with a cell for the unit there, or in a state. Returns the end of the
    /// match or why it left.
    #[inline(always)]
    fn pass<U: Unit>(
        &self,
        text: &[U],
        wide: U::Wide<'_>,
        at: usize,
        mut cell: Cell,
        mut end: i32,
        registers: &mut Registers,
        slots: &mut [i32; FAST_CAPTURE_SLOTS],
    ) -> i32 {
        debug_assert!(at <= text.len());
        let cells = self.cells.as_ptr();
        let tail = text.as_ptr_range().end;
        let mut left = at as isize - text.len() as isize;
        // SAFETY: `left` is below zero and not further from the end than the start is, a place is
        // below `PLACES`, a state has a cell for each class, a cell holds the place of a state,
        // and what an act names is there.
        let class_at =
            |left: isize| unsafe { *self.classes.get_unchecked((*tail.offset(left)).place(wide)) };
        let cell_of =
            |state: u32, class: u8| unsafe { *cells.add(state as usize + usize::from(class)) };
        loop {
            if (cell as i32) >= 0 {
                cell = self.skip(text, wide, &mut left, cell);
            }
            let at = text.len() as i32 + left as i32;
            let act = act_of(cell);
            let state = cell & PLACE;
            if act < DEAD {
                registers[act as usize].write(at);
                left += 1;
                cell = state;
                continue;
            }
            if act < FIRST_ACT {
                if act == STAYS {
                    let few = (left + SHORT_RUN as isize).min(0);
                    let mut more = left - few;
                    loop {
                        more += 1;
                        if more >= 0 || cell_of(state, class_at(few + more)) != cell {
                            break;
                        }
                    }
                    left = few + more;
                    if more < 0 || few == 0 {
                        cell = state;
                        continue;
                    }
                    slots[1] = end;
                    registers[usize::from(LEFT_AT)].write(text.len() as i32 + left as i32);
                    registers[usize::from(LEFT_STATE)].write(state as i32);
                    return STAYED;
                }
                if act == DEAD {
                    return end;
                }
                return at + i32::from(act == ENDS_AFTER);
            }
            if act == UNMADE {
                slots[1] = end;
                registers[usize::from(LEFT_AT)].write(at);
                registers[usize::from(LEFT_STATE)].write(state as i32);
                return LEFT;
            }
            // SAFETY: as above.
            let act = unsafe { self.acts.get_unchecked((act - FIRST_ACT) as usize) };
            registers[usize::from(AT)].write(at);
            registers[usize::from(AFTER)].write(at + 1);
            registers[usize::from(UNSET)].write(NONE);
            if act.end != NO_END {
                // SAFETY: as above, and a state only names registers that a move has set.
                let value_of = |index: usize| unsafe {
                    let register = *self.ends.get_unchecked(act.end as usize + index);
                    registers.get_unchecked(usize::from(register)).assume_init()
                };
                end = value_of(0);
                for index in 1..self.slots - 1 {
                    // SAFETY: as above.
                    unsafe { *slots.get_unchecked_mut(index + 1) = value_of(index) };
                }
            }
            if act.kind == STOPS {
                return end;
            }
            for index in act.from..act.from + u32::from(act.count) {
                // SAFETY: as above.
                unsafe {
                    let [to, from] = *self.moves.get_unchecked(index as usize);
                    let value = *registers.get_unchecked(usize::from(from));
                    *registers.get_unchecked_mut(usize::from(to)) = value;
                }
            }
            left += 1;
            cell = state;
        }
    }
}
