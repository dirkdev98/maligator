//! Quick checks: necessary conditions on the next few characters.
//!
//! Every way of matching from an instruction starts with one of a few prefixes,
//! each a class for the first character and a class for the second. The prefix of a
//! lookahead can also require a run of characters and one that ends it. The matcher
//! tests the subject against them before it pushes an alternative, runs a
//! lookahead or tries a loop's continuation, and skips the work when no prefix
//! admits the position. A check only ever rejects positions where the code it
//! guards would fail, so matching never depends on it.

use crate::bytesearch::{AsciiBitmap, ByteBitmap, ByteSet};
use crate::indexing::{ElementType, InputIndexer};
use crate::insn::{AsciiScan, CompiledRegex, Insn, LoopFields, StartPredicate};
use crate::types::{BracketContents, IP};
#[cfg(not(feature = "std"))]
use alloc::{boxed::Box, vec::Vec};

/// An index into `CompiledRegex::quick_checks`.
pub type QuickCheckId = u16;

/// The instruction has no quick check.
pub const NO_QUICK_CHECK: QuickCheckId = QuickCheckId::MAX;

/// Prefix masks are bytes, one bit per prefix.
const MAX_PREFIXES: usize = 8;

/// Positions a walk may visit for one check. Long zero-width chains and large
/// alternations exhaust it and get no check.
const ANALYSIS_FUEL: usize = 256;

/// A check that admits more than this share of ASCII character pairs costs more
/// than it saves.
const MAX_ADMITTED_PAIRS: usize = 128 * 128 * 3 / 4;

/// The masks of the prefixes that admit a character in one position. ASCII
/// characters index the table; every other character shares one mask, which
/// admits it if any prefix may.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PositionMasks {
    ascii: [u8; 128],
    other: u8,
    end: u8,
}

impl PositionMasks {
    const NONE: PositionMasks = PositionMasks {
        ascii: [0; 128],
        other: 0,
        end: 0,
    };

    #[inline(always)]
    fn of(&self, c: u32) -> u8 {
        if c < 128 {
            self.ascii[c as usize]
        } else {
            self.other
        }
    }

    fn admit(&mut self, class: Class, bit: u8) {
        for c in class.ascii_members() {
            self.ascii[c] |= bit;
        }
        if class.other {
            self.other |= bit;
        }
        if class.end {
            self.end |= bit;
        }
    }
}

/// The most characters a check reads after the first to follow a run. A longer run
/// leaves the prefix admitted, so a check stays constant work.
const MAX_RUN: usize = 16;

/// The runs that some prefixes require after their first character, one bit per
/// prefix.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RunMasks {
    member: PositionMasks,
    then: PositionMasks,
    /// The prefixes whose run is long enough after that many characters.
    long_enough: [u8; MAX_RUN],
}

/// A compiled quick check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickCheck {
    first: PositionMasks,
    second: PositionMasks,
    /// Prefixes whose second class admits every character.
    second_any: u8,
    /// Prefixes that `runs` can still reject.
    with_run: u8,
    runs: Option<Box<RunMasks>>,
}

impl QuickCheck {
    /// Whether a match may start at `pos`, read forwards.
    #[inline(always)]
    pub(crate) fn admits<Input: InputIndexer>(
        &self,
        input: &Input,
        mut pos: Input::Position,
    ) -> bool {
        let Some(first) = input.next_right(&mut pos) else {
            return self.first.end != 0;
        };
        let first = self.first.of(first.as_u32());
        if first & self.second_any & !self.with_run != 0 {
            return true;
        }
        if first == 0 {
            return false;
        }
        let after_first = pos;
        let second = match input.next_right(&mut pos) {
            Some(c) => self.second.of(c.as_u32()),
            None => self.second.end,
        };
        let viable = first & (second | self.second_any);
        if viable & self.with_run != viable || viable == 0 {
            return viable != 0;
        }
        pos = after_first;
        self.admits_run(viable, || {
            input.next_right(&mut pos).map(ElementType::as_u32)
        })
    }

    /// Whether the run of one of the prefixes `viable`, which all have one, may match
    /// the characters after the first, as `next` returns them.
    #[inline(never)]
    fn admits_run(&self, mut viable: u8, mut next: impl FnMut() -> Option<u32>) -> bool {
        let Some(runs) = &self.runs else {
            return true;
        };
        for long_enough in runs.long_enough {
            let Some(c) = next() else {
                return viable & long_enough & runs.then.end != 0;
            };
            if viable & long_enough & runs.then.of(c) != 0 {
                return true;
            }
            viable &= runs.member.of(c);
            if viable == 0 {
                return false;
            }
        }
        true
    }

    /// The first index at which a match may start in ASCII text whose index `limit` is
    /// the last a loop may reach, or None when the loop's `member` characters end first.
    /// With `step_first`, the loop has to take the first character.
    #[inline(always)]
    pub(crate) fn find_through_ascii(
        &self,
        text: &[u8],
        step_first: bool,
        limit: usize,
        member: impl Fn(u8) -> bool,
    ) -> Option<usize> {
        if step_first && (limit == 0 || !text.first().is_some_and(|&c| member(c))) {
            return None;
        }
        let last = text.len().min(limit.saturating_add(1));
        for at in usize::from(step_first)..last {
            let c = text[at];
            let first = self.first.ascii[usize::from(c & 0x7F)];
            if first != 0 && self.admits_ascii(first, &text[at + 1..]) {
                return Some(at);
            }
            if !member(c) {
                return None;
            }
        }
        (text.len() <= limit && self.first.end != 0).then_some(text.len())
    }

    /// Whether the prefixes `first`, which admit an ASCII character, admit the `rest`
    /// of the text after it.
    #[inline(always)]
    fn admits_ascii(&self, first: u8, rest: &[u8]) -> bool {
        let second = match rest.first() {
            Some(&c) => self.second.ascii[usize::from(c & 0x7F)],
            None => self.second.end,
        };
        let viable = first & (second | self.second_any);
        if viable & !self.with_run != 0 {
            return true;
        }
        let mut rest = rest.iter();
        viable != 0 && self.admits_run(viable, || rest.next().map(|&c| u32::from(c)))
    }

    /// Whether a match may start with the characters `first` and `second()`, where
    /// None is the end of the subject. `second` is read only when needed, and runs
    /// after them are not.
    #[inline(always)]
    pub(crate) fn admits_chars(
        &self,
        first: Option<u32>,
        second: impl FnOnce() -> Option<u32>,
    ) -> bool {
        let first = match first {
            Some(c) => self.first.of(c),
            None => return self.first.end != 0,
        };
        if first & self.second_any != 0 {
            return true;
        }
        if first == 0 {
            return false;
        }
        let second = match second() {
            Some(c) => self.second.of(c),
            None => self.second.end,
        };
        first & second != 0
    }
}

/// The branches a switch may choose between. A longer chain continues in the switch
/// that its last branch starts with.
const MAX_BRANCHES: usize = 16;

/// The masks of a switch's prefixes for one position, as `PositionMasks`.
#[derive(Debug, Clone)]
struct SwitchMasks {
    ascii: [u16; 128],
    other: u16,
    end: u16,
}

impl SwitchMasks {
    const NONE: SwitchMasks = SwitchMasks {
        ascii: [0; 128],
        other: 0,
        end: 0,
    };

    #[inline(always)]
    fn of(&self, c: Option<u32>) -> u16 {
        match c {
            Some(c) if c < 128 => self.ascii[c as usize],
            Some(_) => self.other,
            None => self.end,
        }
    }

    fn admit(&mut self, class: Class, bit: u16) {
        for c in class.ascii_members() {
            self.ascii[c] |= bit;
        }
        if class.other {
            self.other |= bit;
        }
        if class.end {
            self.end |= bit;
        }
    }
}

/// Picks the branches of a chain of alternatives that the next two characters admit
/// with one lookup, instead of testing a quick check per branch. Every prefix of
/// every branch has a bit, and earlier branches have lower bits.
#[derive(Debug, Clone)]
pub struct Switch {
    first: SwitchMasks,
    second: SwitchMasks,
    /// Where the branch of each prefix starts.
    targets: [u32; MAX_BRANCHES],
    /// The prefixes of the branches after each prefix's own.
    later: [u16; MAX_BRANCHES],
}

impl Switch {
    /// The prefixes a match may start with at `pos`, read forwards.
    #[inline(always)]
    pub(crate) fn viable<Input: InputIndexer>(
        &self,
        input: &Input,
        mut pos: Input::Position,
    ) -> u16 {
        let first = input.next_right(&mut pos).map(ElementType::as_u32);
        let viable = self.first.of(first);
        if viable == 0 || first.is_none() {
            return viable;
        }
        viable
            & self
                .second
                .of(input.next_right(&mut pos).map(ElementType::as_u32))
    }

    /// The first branch of the nonempty set `viable` and the prefixes of the rest.
    #[inline(always)]
    pub(crate) fn pick(&self, viable: u16) -> (IP, u16) {
        let prefix = viable.trailing_zeros() as usize & (MAX_BRANCHES - 1);
        (self.targets[prefix] as IP, viable & self.later[prefix])
    }

    fn new(mut branches: Vec<(IP, Vec<Prefix>)>) -> Self {
        debug_assert!(branches.len() <= MAX_BRANCHES);
        // Give up the detail of the branches with the most prefixes until all fit.
        while branches.iter().map(|(_, p)| p.len()).sum::<usize>() > MAX_BRANCHES {
            let (_, widest) = branches
                .iter_mut()
                .max_by_key(|(_, prefixes)| prefixes.len())
                .expect("a switch has branches");
            *widest = vec![fold(widest)];
        }
        let mut switch = Switch {
            first: SwitchMasks::NONE,
            second: SwitchMasks::NONE,
            targets: [0; MAX_BRANCHES],
            later: [0; MAX_BRANCHES],
        };
        let mut next = 0;
        for (target, prefixes) in &branches {
            let after = next + prefixes.len();
            for prefix in prefixes {
                let bit = 1u16 << next;
                switch.first.admit(prefix.first, bit);
                switch.second.admit(prefix.second, bit);
                switch.targets[next] = *target as u32;
                switch.later[next] = (!0u32 << after) as u16;
                next += 1;
            }
        }
        switch
    }
}

/// The characters a position may hold: ASCII exactly, every other character as
/// one member, and the end of the subject.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Class {
    ascii: u128,
    other: bool,
    end: bool,
}

impl Class {
    const NONE: Class = Class {
        ascii: 0,
        other: false,
        end: false,
    };
    const ANY: Class = Class {
        ascii: !0,
        other: true,
        end: true,
    };
    /// Line terminators, as `EndOfLine` and `MatchAnyExceptLineTerminator` see them.
    const LINE_TERMINATORS: Class = Class {
        ascii: (1 << b'\n') | (1 << b'\r'),
        other: true,
        end: false,
    };

    fn ascii_members(self) -> impl Iterator<Item = usize> {
        let mut rest = self.ascii;
        core::iter::from_fn(move || {
            let c = rest.trailing_zeros() as usize;
            rest &= rest.wrapping_sub(1);
            (c < 128).then_some(c)
        })
    }

    fn code_point(c: u32) -> Class {
        if c < 128 {
            Class {
                ascii: 1 << c,
                ..Class::NONE
            }
        } else {
            Class {
                other: true,
                ..Class::NONE
            }
        }
    }

    /// A byte from a byte instruction. Non-ASCII bytes only occur in UTF-8
    /// sequences, whose character is then non-ASCII.
    fn byte(b: u8) -> Class {
        Class::code_point(u32::from(b))
    }

    fn bracket(bc: &BracketContents) -> Class {
        let mut ascii = 0u128;
        for c in 0..128u32 {
            if bc.cps.contains(c) != bc.invert {
                ascii |= 1 << c;
            }
        }
        let other = if bc.invert {
            // Conservative: an inverted set admits a non-ASCII character unless
            // its intervals cover all of them, which this does not compute.
            true
        } else {
            bc.cps.intervals().iter().any(|iv| iv.last >= 128)
        };
        Class {
            ascii,
            other,
            end: false,
        }
    }

    fn union(self, rhs: Class) -> Class {
        Class {
            ascii: self.ascii | rhs.ascii,
            other: self.other | rhs.other,
            end: self.end | rhs.end,
        }
    }

    fn intersect(self, rhs: Class) -> Class {
        Class {
            ascii: self.ascii & rhs.ascii,
            other: self.other & rhs.other,
            end: self.end & rhs.end,
        }
    }

    fn is_empty(self) -> bool {
        self == Class::NONE
    }

    fn admits_every_char(self) -> bool {
        self.ascii == !0 && self.other
    }
}

/// A match starts with a first character in `first` and a second in `second`;
/// `second` is irrelevant when the first position is the end of the subject.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Prefix {
    first: Class,
    second: Class,
    /// What the characters after the first have to be besides.
    run: Option<Run>,
}

/// At least `min` characters of `member` and then one of `then`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Run {
    member: Class,
    min: usize,
    then: Class,
}

impl Prefix {
    const ANY: Prefix = Prefix {
        first: Class::ANY,
        second: Class::ANY,
        run: None,
    };

    fn is_impossible(self) -> bool {
        self.first.is_empty() || (self.second.is_empty() && !self.first.end)
    }
}

/// One prefix that admits everything `prefixes` do.
fn fold(prefixes: &[Prefix]) -> Prefix {
    prefixes.iter().fold(
        Prefix {
            first: Class::NONE,
            second: Class::NONE,
            run: None,
        },
        |all, p| Prefix {
            first: all.first.union(p.first),
            second: all.second.union(p.second),
            run: None,
        },
    )
}

/// Merge prefixes that share a run and a class.
fn merge(prefixes: &[Prefix]) -> Vec<Prefix> {
    let mut merged: Vec<Prefix> = Vec::with_capacity(prefixes.len());
    for &p in prefixes {
        let mut alike = merged.iter_mut().filter(|q| q.run == p.run);
        if let Some(q) = alike.find(|q| q.second == p.second) {
            q.first = q.first.union(p.first);
        } else if let Some(q) = merged
            .iter_mut()
            .find(|q| q.run == p.run && q.first == p.first)
        {
            q.second = q.second.union(p.second);
        } else {
            merged.push(p);
        }
    }
    merged
}

/// Merge prefixes. When they still exceed the mask width, give up their runs, and
/// then fold them into one prefix. Every step only admits more.
fn normalize(prefixes: &mut Vec<Prefix>) {
    prefixes.retain(|p| !p.is_impossible());
    let mut merged = merge(prefixes);
    if merged.len() > MAX_PREFIXES {
        for p in prefixes.iter_mut() {
            p.run = None;
        }
        merged = merge(prefixes);
    }
    if merged.len() > MAX_PREFIXES {
        let all = fold(&merged);
        merged.clear();
        merged.push(all);
    }
    *prefixes = merged;
}

/// Walks the program forwards from an instruction and collects the prefixes of
/// every way to match from it. Loop counts and capture state are ignored, which
/// only adds paths. A walk that revisits an instruction without consuming a
/// character contributes nothing new, and one that runs out of fuel gives up
/// with a prefix that admits everything.
struct Analyzer<'a> {
    re: &'a CompiledRegex,
    fuel: usize,
}

impl<'a> Analyzer<'a> {
    fn new(re: &'a CompiledRegex) -> Self {
        Analyzer {
            re,
            fuel: ANALYSIS_FUEL,
        }
    }

    /// The class of a single-character instruction, or None for any other.
    fn single_char_class(&self, insn: &Insn) -> Option<Class> {
        Some(match insn {
            &Insn::Char(c) => Class::code_point(c),
            Insn::CharSet(chars) => chars
                .iter()
                .fold(Class::NONE, |acc, &c| acc.union(Class::code_point(c))),
            &Insn::Bracket(idx) => Class::bracket(&self.re.brackets[idx].contents),
            Insn::AsciiBracket(bitmap) => {
                let mut ascii = 0u128;
                for c in 0..128u8 {
                    if bitmap.contains(c) {
                        ascii |= 1 << c;
                    }
                }
                Class {
                    ascii,
                    ..Class::NONE
                }
            }
            Insn::MatchAny => Class {
                end: false,
                ..Class::ANY
            },
            Insn::MatchAnyExceptLineTerminator => Class {
                ascii: !Class::LINE_TERMINATORS.ascii,
                other: true,
                end: false,
            },
            Insn::ByteSet2(set) => set
                .0
                .iter()
                .fold(Class::NONE, |a, &b| a.union(Class::byte(b))),
            Insn::ByteSet3(set) => set
                .0
                .iter()
                .fold(Class::NONE, |a, &b| a.union(Class::byte(b))),
            Insn::ByteSet4(set) => set
                .0
                .iter()
                .fold(Class::NONE, |a, &b| a.union(Class::byte(b))),
            _ => return None,
        })
    }

    /// The bytes of a literal byte sequence instruction.
    fn byte_sequence(insn: &Insn) -> Option<&[u8]> {
        Some(match insn {
            Insn::ByteSeq1(v) => v,
            Insn::ByteSeq2(v) => v,
            Insn::ByteSeq3(v) => v,
            Insn::ByteSeq4(v) => v,
            Insn::ByteSeq5(v) => v,
            Insn::ByteSeq6(v) => v,
            Insn::ByteSeq7(v) => v,
            Insn::ByteSeq8(v) => v,
            Insn::ByteSeq9(v) => v,
            Insn::ByteSeq10(v) => v,
            Insn::ByteSeq11(v) => v,
            Insn::ByteSeq12(v) => v,
            Insn::ByteSeq13(v) => v,
            Insn::ByteSeq14(v) => v,
            Insn::ByteSeq15(v) => v,
            Insn::ByteSeq16(v) => v,
            _ => return None,
        })
    }

    fn spend(&mut self) -> bool {
        if self.fuel == 0 {
            return false;
        }
        self.fuel -= 1;
        true
    }

    /// The class of the first character of every match from `ip`.
    fn first(&mut self, ip: IP, path: &mut Vec<IP>) -> Class {
        if !self.spend() {
            return Class::ANY;
        }
        if path.contains(&ip) {
            return Class::NONE;
        }
        let insn = &self.re.insns[ip];
        if let Some(class) = self.single_char_class(insn) {
            return class;
        }
        if let Some(bytes) = Self::byte_sequence(insn) {
            return Class::byte(bytes[0]);
        }
        path.push(ip);
        let result = match *insn {
            Insn::Goal | Insn::LookaheadGoal | Insn::BackRef { .. } => Class::ANY,
            Insn::JustFail => Class::NONE,
            Insn::Jump { target } => self.first(target as IP, path),
            Insn::Alt { secondary } | Insn::Switch { secondary, .. } => {
                let primary = self.first(ip + 1, path);
                primary.union(self.first(secondary as IP, path))
            }
            Insn::BeginCaptureGroup(_)
            | Insn::EndCaptureGroup(_)
            | Insn::ResetCaptureGroup(_)
            | Insn::StartOfLine { .. }
            | Insn::WordBoundary { .. }
            | Insn::WordBoundaryUnicodeICase { .. } => self.first(ip + 1, path),
            Insn::EndOfLine { multiline } => {
                self.first(ip + 1, path).intersect(end_of_line(multiline))
            }
            Insn::Lookahead {
                negate,
                continuation,
                ..
            } => {
                let rest = self.first(continuation as IP, path);
                if negate {
                    rest
                } else {
                    let mut body_path = Vec::new();
                    rest.intersect(self.first(ip + 1, &mut body_path))
                }
            }
            Insn::Lookbehind { continuation, .. } => self.first(continuation as IP, path),
            Insn::EnterLoop(ref fields) => {
                let mut class = Class::NONE;
                if fields.max_iters > 0 {
                    class = self.first(ip + 1, path);
                }
                if fields.min_iters == 0 {
                    class = class.union(self.first(fields.exit as IP, path));
                }
                class
            }
            Insn::LoopAgain { begin } => {
                let Insn::EnterLoop(ref fields) = self.re.insns[begin as IP] else {
                    unreachable!("LoopAgain must point at EnterLoop")
                };
                let body = self.first(begin as IP + 1, path);
                body.union(self.first(fields.exit as IP, path))
            }
            Insn::Loop1CharBody {
                min_iters,
                max_iters,
                ..
            } => {
                let body = self
                    .single_char_class(&self.re.insns[ip + 1])
                    .expect("Loop1CharBody must precede a single-character instruction");
                let mut class = Class::NONE;
                if max_iters > 0 {
                    class = body;
                }
                if min_iters == 0 {
                    class = class.union(self.first(ip + 2, path));
                }
                class
            }
            _ => unreachable!("single-character instructions were handled above"),
        };
        path.pop();
        result
    }

    /// The prefixes of every match from `ip`.
    fn prefixes(&mut self, ip: IP, path: &mut Vec<IP>) -> Vec<Prefix> {
        if !self.spend() {
            return vec![Prefix::ANY];
        }
        if path.contains(&ip) {
            return Vec::new();
        }
        let insn = &self.re.insns[ip];
        if let Some(first) = self.single_char_class(insn) {
            let second = self.first(ip + 1, &mut Vec::new());
            let run = self.asserted_run(ip + 1);
            return vec![Prefix { first, second, run }];
        }
        if let Some(bytes) = Self::byte_sequence(insn) {
            // The second byte is the second character only after an ASCII byte.
            let second = if bytes[0] >= 0x80 {
                Class::ANY
            } else if let Some(&b) = bytes.get(1) {
                Class::byte(b)
            } else {
                self.first(ip + 1, &mut Vec::new())
            };
            return vec![Prefix {
                first: Class::byte(bytes[0]),
                second,
                run: None,
            }];
        }
        path.push(ip);
        let mut result = match *insn {
            Insn::Goal | Insn::LookaheadGoal | Insn::BackRef { .. } => vec![Prefix::ANY],
            Insn::JustFail => Vec::new(),
            Insn::Jump { target } => self.prefixes(target as IP, path),
            Insn::Alt { secondary } | Insn::Switch { secondary, .. } => {
                let mut prefixes = self.prefixes(ip + 1, path);
                prefixes.extend(self.prefixes(secondary as IP, path));
                prefixes
            }
            Insn::BeginCaptureGroup(_)
            | Insn::EndCaptureGroup(_)
            | Insn::ResetCaptureGroup(_)
            | Insn::StartOfLine { .. }
            | Insn::WordBoundary { .. }
            | Insn::WordBoundaryUnicodeICase { .. } => self.prefixes(ip + 1, path),
            Insn::EndOfLine { multiline } => {
                let end = end_of_line(multiline);
                let mut prefixes = self.prefixes(ip + 1, path);
                for p in prefixes.iter_mut() {
                    p.first = p.first.intersect(end);
                }
                prefixes
            }
            Insn::Lookahead {
                negate,
                continuation,
                ..
            } => {
                let rest = self.prefixes(continuation as IP, path);
                if negate {
                    rest
                } else {
                    intersect(self.lookahead_prefixes(ip), rest)
                }
            }
            Insn::Lookbehind { continuation, .. } => self.prefixes(continuation as IP, path),
            Insn::EnterLoop(ref fields) => {
                let mut prefixes = Vec::new();
                if fields.max_iters > 0 {
                    prefixes = self.prefixes(ip + 1, path);
                }
                if fields.min_iters == 0 {
                    prefixes.extend(self.prefixes(fields.exit as IP, path));
                }
                prefixes
            }
            Insn::LoopAgain { begin } => {
                let Insn::EnterLoop(ref fields) = self.re.insns[begin as IP] else {
                    unreachable!("LoopAgain must point at EnterLoop")
                };
                let exit = fields.exit as IP;
                let mut prefixes = self.prefixes(begin as IP + 1, path);
                prefixes.extend(self.prefixes(exit, path));
                prefixes
            }
            Insn::Loop1CharBody {
                min_iters,
                max_iters,
                ..
            } => {
                let body = self
                    .single_char_class(&self.re.insns[ip + 1])
                    .expect("Loop1CharBody must precede a single-character instruction");
                let mut prefixes = Vec::new();
                if max_iters > 0 {
                    let mut second = if max_iters > 1 { body } else { Class::NONE };
                    if min_iters <= 1 {
                        second = second.union(self.first(ip + 2, &mut Vec::new()));
                    }
                    prefixes.push(Prefix {
                        first: body,
                        second,
                        run: None,
                    });
                }
                if min_iters == 0 {
                    prefixes.extend(self.prefixes(ip + 2, path));
                }
                prefixes
            }
            _ => unreachable!("single-character instructions were handled above"),
        };
        path.pop();
        normalize(&mut result);
        result
    }

    /// The prefixes of the body of the lookahead at `ip`.
    fn lookahead_prefixes(&mut self, ip: IP) -> Vec<Prefix> {
        let mut prefixes = self.prefixes(ip + 1, &mut Vec::new());
        if let Some(run) = self.required_run(ip + 1).filter(|run| run.min != 0) {
            for p in prefixes.iter_mut().filter(|p| p.run.is_none()) {
                p.run = Some(Run {
                    min: run.min - 1,
                    ..run
                });
            }
            normalize(&mut prefixes);
        }
        prefixes
    }

    /// The run that a positive lookahead requires at `ip`, before anything else there
    /// takes a character. Only a lookahead is worth a second scan: elsewhere the matcher
    /// takes the run itself.
    fn asserted_run(&self, mut ip: IP) -> Option<Run> {
        for _ in 0..MAX_RUN {
            ip = match self.re.insns[ip] {
                Insn::Lookahead { negate: false, .. } => return self.required_run(ip + 1),
                Insn::Lookahead { continuation, .. } | Insn::Lookbehind { continuation, .. } => {
                    continuation as IP
                }
                Insn::Jump { target } => target as IP,
                Insn::BeginCaptureGroup(_)
                | Insn::EndCaptureGroup(_)
                | Insn::ResetCaptureGroup(_)
                | Insn::WordBoundary { .. }
                | Insn::WordBoundaryUnicodeICase { .. } => ip + 1,
                _ => return None,
            }
        }
        None
    }

    /// The run that every match from `ip` starts with, if the character after it is
    /// never one of the run's. Otherwise the run itself soon admits the match, so
    /// following it rarely rejects one.
    fn required_run(&self, mut ip: IP) -> Option<Run> {
        let mut member = Class::NONE;
        let mut min = 0;
        while min < MAX_RUN {
            let insn = &self.re.insns[ip];
            if let Some(class) = self.single_char_class(insn) {
                member = member.union(class);
                min += 1;
            } else if let Some(bytes) = Self::byte_sequence(insn).filter(|b| b.is_ascii()) {
                // The optimizer puts the required iterations of a loop before it.
                member = bytes
                    .iter()
                    .fold(member, |all, &b| all.union(Class::byte(b)));
                min += bytes.len() - 1;
            } else {
                match *insn {
                    Insn::BeginCaptureGroup(_) => {}
                    // A maximum is not followed, which only admits more.
                    Insn::Loop1CharBody { min_iters, .. } => {
                        member = member.union(self.single_char_class(&self.re.insns[ip + 1])?);
                        min = min.saturating_add(min_iters);
                        // A budget of its own keeps the enclosing walk's prefixes the same.
                        let mut analyzer = Analyzer {
                            re: self.re,
                            fuel: MAX_RUN,
                        };
                        let then = analyzer.first(ip + 2, &mut Vec::new());
                        return (min < MAX_RUN && member.intersect(then).is_empty())
                            .then_some(Run { member, min, then });
                    }
                    _ => return None,
                }
            }
            ip += 1;
        }
        None
    }
}

fn end_of_line(multiline: bool) -> Class {
    let end = Class {
        end: true,
        ..Class::NONE
    };
    if multiline {
        end.union(Class::LINE_TERMINATORS)
    } else {
        end
    }
}

/// Prefixes that both a lookahead body and its continuation admit.
fn intersect(lhs: Vec<Prefix>, rhs: Vec<Prefix>) -> Vec<Prefix> {
    if rhs == [Prefix::ANY] {
        return lhs;
    }
    if lhs == [Prefix::ANY] || lhs.len() * rhs.len() > MAX_PREFIXES * MAX_PREFIXES {
        return rhs;
    }
    let mut result = Vec::with_capacity(lhs.len() * rhs.len());
    for l in &lhs {
        for r in &rhs {
            result.push(Prefix {
                first: l.first.intersect(r.first),
                second: l.second.intersect(r.second),
                run: l.run.or(r.run),
            });
        }
    }
    normalize(&mut result);
    result
}

/// Compile prefixes into a check, or None if it would admit too much to pay.
fn compile(prefixes: &[Prefix]) -> Option<QuickCheck> {
    debug_assert!(prefixes.len() <= MAX_PREFIXES);
    let mut admitted = 0usize;
    for p in prefixes {
        let second = if p.second.admits_every_char() {
            128
        } else {
            p.second.ascii.count_ones() as usize
        };
        admitted += p.first.ascii.count_ones() as usize * second;
    }
    if admitted > MAX_ADMITTED_PAIRS {
        return None;
    }
    let mut check = QuickCheck {
        first: PositionMasks::NONE,
        second: PositionMasks::NONE,
        second_any: 0,
        with_run: 0,
        runs: None,
    };
    for (i, p) in prefixes.iter().enumerate() {
        let bit = 1u8 << i;
        check.first.admit(p.first, bit);
        check.second.admit(p.second, bit);
        if p.second.admits_every_char() {
            check.second_any |= bit;
        }
        if let Some(run) = p.run {
            check.with_run |= bit;
            let runs = check.runs.get_or_insert_with(|| {
                Box::new(RunMasks {
                    member: PositionMasks::NONE,
                    then: PositionMasks::NONE,
                    long_enough: [0; MAX_RUN],
                })
            });
            runs.member.admit(run.member, bit);
            runs.then.admit(run.then, bit);
            for mask in &mut runs.long_enough[run.min..] {
                *mask |= bit;
            }
        }
    }
    Some(check)
}

/// The ASCII characters that start an iteration of a loop, by what else they allow.
#[derive(Clone, Copy)]
struct IterationStarts {
    /// Characters that an alternative takes as a whole iteration.
    whole: u128,
    /// Characters that an alternative may take, or refuse, in any other way.
    other: u128,
}

impl Analyzer<'_> {
    /// How the alternatives from `ip` start in the loop at `begin`.
    fn iteration_starts(&mut self, begin: IP, ip: IP) -> IterationStarts {
        if !self.spend() {
            return IterationStarts {
                whole: 0,
                other: !0,
            };
        }
        match self.re.insns[ip] {
            Insn::Alt { secondary } | Insn::Switch { secondary, .. } => {
                let primary = self.iteration_starts(begin, ip + 1);
                let rest = self.iteration_starts(begin, secondary as IP);
                IterationStarts {
                    whole: primary.whole | rest.whole,
                    other: primary.other | rest.other,
                }
            }
            // The rest runs where the body cannot even start.
            Insn::Lookahead {
                negate: true,
                continuation,
                ..
            } => {
                let refused = self.first(ip + 1, &mut Vec::new()).ascii;
                let rest = self.iteration_starts(begin, continuation as IP);
                IterationStarts {
                    whole: rest.whole,
                    other: rest.other | refused,
                }
            }
            ref insn => {
                let Some(class) = self.single_char_class(insn) else {
                    return IterationStarts {
                        whole: 0,
                        other: self.first(ip, &mut Vec::new()).ascii,
                    };
                };
                let mut next = ip + 1;
                while let Insn::Jump { target } = self.re.insns[next] {
                    next = target as IP;
                }
                match self.re.insns[next] {
                    Insn::LoopAgain { begin: again } if again as IP == begin => IterationStarts {
                        whole: class.ascii,
                        other: 0,
                    },
                    _ => IterationStarts {
                        whole: 0,
                        other: class.ascii,
                    },
                }
            }
        }
    }
}

/// Whether the code from `ip` matches everywhere. Nothing before it is tried again then.
fn always_matches(re: &CompiledRegex, mut ip: IP) -> bool {
    loop {
        ip = match re.insns[ip] {
            Insn::Goal | Insn::LookaheadGoal => return true,
            Insn::EndCaptureGroup(_) => ip + 1,
            Insn::Jump { target } => target as IP,
            _ => return false,
        }
    }
}

/// The characters that the loop at `ip` can take in one scan, and whether its
/// iterations clear captures. A character that is a whole iteration, and that neither
/// another alternative nor the code after the loop can start with, leaves nothing to
/// come back to. Neither does any place to leave a greedy loop but the last, when the
/// code after it always matches.
fn ascii_loop_run(re: &CompiledRegex, ip: IP, fields: &LoopFields) -> (Option<AsciiScan>, bool) {
    let mut body = ip + 1;
    while let Insn::ResetCaptureGroup(_) = re.insns[body] {
        body += 1;
    }
    let mut analyzer = Analyzer::new(re);
    let starts = analyzer.iteration_starts(ip, body);
    let exit = fields.exit as IP;
    let mut ascii = starts.whole & !starts.other;
    if !(fields.greedy && always_matches(re, exit)) {
        ascii &= !analyzer.first(exit, &mut Vec::new()).ascii;
    }
    let run = Class {
        ascii,
        ..Class::NONE
    };
    ((ascii != 0).then(|| ascii_scan(run)), body != ip + 1)
}

/// The ASCII scan of a loop over the characters of `class`.
fn ascii_scan(class: Class) -> AsciiScan {
    let stops = !class.ascii;
    match stops.count_ones() {
        0 => AsciiScan::All,
        1..=3 => AsciiScan::Stops(stop_bytes(stops)),
        _ => {
            let mut bitmap = AsciiBitmap::default();
            for c in 0..128u8 {
                if class.ascii & (1 << c) != 0 {
                    bitmap.set(c);
                }
            }
            AsciiScan::Class(bitmap)
        }
    }
}

/// One to three set bits as bytes, repeating the last to fill the array.
fn stop_bytes(mut stops: u128) -> [u8; 3] {
    let mut bytes = [0; 3];
    let mut last = 0;
    for byte in &mut bytes {
        if stops != 0 {
            last = stops.trailing_zeros() as u8;
            stops &= stops - 1;
        }
        *byte = last;
    }
    bytes
}

/// Add quick checks to the program entry, alternations, lookaheads and loops of
/// `re`, and a start predicate when the program's first characters exclude most
/// bytes.
pub(crate) fn annotate(re: &mut CompiledRegex) {
    // Lookbehind bodies match backwards; checks read forwards. Assertions nest,
    // so a later (inner) assertion overrides the direction its parent set.
    let mut forward = vec![true; re.insns.len()];
    for (ip, insn) in re.insns.iter().enumerate() {
        match *insn {
            Insn::Lookahead { continuation, .. } => forward[ip + 1..continuation as IP].fill(true),
            Insn::Lookbehind { continuation, .. } => {
                forward[ip + 1..continuation as IP].fill(false)
            }
            _ => {}
        }
    }

    let mut checks: Vec<QuickCheck> = Vec::new();
    let mut add_check = |prefixes: Vec<Prefix>| -> QuickCheckId {
        let Some(check) = compile(&prefixes) else {
            return NO_QUICK_CHECK;
        };
        if let Some(existing) = checks.iter().position(|c| *c == check) {
            return existing as QuickCheckId;
        }
        if checks.len() >= NO_QUICK_CHECK as usize {
            return NO_QUICK_CHECK;
        }
        checks.push(check);
        (checks.len() - 1) as QuickCheckId
    };

    re.start_check = add_check(Analyzer::new(re).prefixes(0, &mut Vec::new()));
    let mut switches = Vec::new();
    // The `Alt`s that an earlier one's switch has taken over and nothing else enters.
    let mut chained = vec![false; re.insns.len()];
    for ip in 0..re.insns.len() {
        // A lookahead's body always runs forwards, whatever direction the
        // assertion itself sits in.
        if let Insn::Lookahead { .. } = re.insns[ip] {
            let id = add_check(Analyzer::new(re).lookahead_prefixes(ip));
            if let Insn::Lookahead { body_check, .. } = &mut re.insns[ip] {
                *body_check = id;
            }
            continue;
        }
        if !forward[ip] {
            continue;
        }
        match re.insns[ip] {
            Insn::Alt { secondary } => {
                if chained[ip] {
                    continue;
                }
                let mut starts = vec![ip + 1];
                let mut last = secondary as IP;
                while starts.len() < MAX_BRANCHES - 1 {
                    let Insn::Alt { secondary } = re.insns[last] else {
                        break;
                    };
                    chained[last] = true;
                    starts.push(last + 1);
                    last = secondary as IP;
                }
                starts.push(last);
                let branches = starts
                    .into_iter()
                    .map(|start| {
                        let mut analyzer = Analyzer::new(re);
                        (start, analyzer.prefixes(start, &mut Vec::new()))
                    })
                    .collect();
                re.insns[ip] = Insn::Switch {
                    secondary,
                    index: switches.len() as u32,
                };
                switches.push(Switch::new(branches));
            }
            Insn::EnterLoop(ref fields) => {
                let exit = fields.exit as IP;
                let (ascii_run, clears_captures) = ascii_loop_run(re, ip, fields);
                let body = add_check(Analyzer::new(re).prefixes(ip + 1, &mut Vec::new()));
                let exit = add_check(Analyzer::new(re).prefixes(exit, &mut Vec::new()));
                if let Insn::EnterLoop(fields) = &mut re.insns[ip] {
                    fields.body_check = body;
                    fields.exit_check = exit;
                    fields.ascii_run = ascii_run;
                    fields.clears_captures = clears_captures;
                }
            }
            Insn::Loop1CharBody { greedy, .. } => {
                let id = add_check(Analyzer::new(re).prefixes(ip + 2, &mut Vec::new()));
                let mut analyzer = Analyzer::new(re);
                let body = analyzer
                    .single_char_class(&re.insns[ip + 1])
                    .expect("Loop1CharBody must precede a single-character instruction");
                let scan = ascii_scan(body);
                let disjoint = greedy
                    && (always_matches(re, ip + 2)
                        || body
                            .intersect(analyzer.first(ip + 2, &mut Vec::new()))
                            .is_empty());
                if let Insn::Loop1CharBody {
                    continuation_check,
                    disjoint_exit,
                    ascii_scan,
                    ..
                } = &mut re.insns[ip]
                {
                    *continuation_check = id;
                    *disjoint_exit = disjoint;
                    *ascii_scan = Some(scan);
                }
            }
            _ => {}
        }
    }

    if matches!(re.start_pred, StartPredicate::Arbitrary) {
        if let Some(bitmap) = start_bytes(re) {
            re.start_pred = StartPredicate::ByteBracket(bitmap);
        }
    }
    re.start_run = start_run(re);
    re.quick_checks = checks;
    re.switches = switches;
    thread_jumps(re);
}

/// Replace every jump to an instruction that only goes elsewhere by that instruction,
/// so a branch that ends its alternation or its match does so in one step. The analysis
/// reads the emitted order, so this comes after it.
fn thread_jumps(re: &mut CompiledRegex) {
    // Backwards, because most jumps lead to a later one.
    for ip in (0..re.insns.len()).rev() {
        if let Insn::Jump { target } = re.insns[ip] {
            let next = &re.insns[target as IP];
            if matches!(
                next,
                Insn::Jump { .. }
                    | Insn::LoopAgain { .. }
                    | Insn::Goal
                    | Insn::LookaheadGoal
                    | Insn::JustFail
            ) {
                re.insns[ip] = next.clone();
            }
        }
    }
}

/// The run at the start of the program whose starts all fail together, if any.
fn start_run(re: &CompiledRegex) -> Option<AsciiScan> {
    let analyzer = Analyzer { re, fuel: 0 };
    // The optimizer puts the required iterations of a loop before it.
    let mut required = Vec::new();
    let mut insns = re.insns.iter();
    let (scan, body) = loop {
        match insns.next()? {
            Insn::BeginCaptureGroup(_) => {}
            Insn::Loop1CharBody {
                max_iters: usize::MAX,
                ascii_scan,
                ..
            } => break ((*ascii_scan)?, analyzer.single_char_class(insns.next()?)?),
            insn => required.push(analyzer.single_char_class(insn)?),
        }
    };
    // Classes tell non-ASCII characters apart only by having any, and the second required
    // iteration can already reach the character after the run.
    let exact = required.len() <= 1 || !body.other;
    // A backreference sees where the match began through a capture.
    let backreference = |insn: &Insn| matches!(insn, Insn::BackRef { .. });
    (exact && required.iter().all(|class| *class == body) && !re.insns.iter().any(backreference))
        .then_some(scan)
}

/// The UTF-8 first bytes of every match's first character, for a start
/// predicate, when a match cannot be empty at the end of the subject and the
/// bytes exclude most others.
fn start_bytes(re: &CompiledRegex) -> Option<ByteBitmap> {
    let mut analyzer = Analyzer::new(re);
    let first = analyzer.first(0, &mut Vec::new());
    if first.end || first.ascii.count_ones() > 64 {
        return None;
    }
    let mut bitmap = ByteBitmap::default();
    for c in 0..128u8 {
        if first.ascii & (1 << c) != 0 {
            bitmap.set(c);
        }
    }
    if first.other {
        // Any non-ASCII character: every UTF-8 lead byte, which is also what the
        // wide searches map other code units to. Continuation bytes stay out, so
        // a byte search never stops inside a character.
        for b in 0xC0..=0xFFu8 {
            bitmap.set(b);
        }
    }
    Some(bitmap)
}
