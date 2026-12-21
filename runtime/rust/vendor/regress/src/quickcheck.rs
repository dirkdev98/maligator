//! Quick checks: necessary conditions on the next one or two characters.
//!
//! Every way of matching from an instruction starts with one of a few prefixes,
//! each a class for the first character and a class for the second. The matcher
//! tests the subject against them before it pushes an alternative, runs a
//! lookahead or tries a loop's continuation, and skips the work when no prefix
//! admits the position. A check only ever rejects positions where the code it
//! guards would fail, so matching never depends on it.

use crate::bytesearch::{ByteBitmap, ByteSet};
use crate::indexing::{ElementType, InputIndexer};
use crate::insn::{CompiledRegex, Insn, StartPredicate};
use crate::types::{BracketContents, IP};
#[cfg(not(feature = "std"))]
use alloc::vec::Vec;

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
    #[inline(always)]
    fn of(&self, c: u32) -> u8 {
        if c < 128 {
            self.ascii[c as usize]
        } else {
            self.other
        }
    }
}

/// A compiled quick check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickCheck {
    first: PositionMasks,
    second: PositionMasks,
    /// Prefixes whose second class admits every character.
    second_any: u8,
}

impl QuickCheck {
    /// Whether a match may start at `pos`, read forwards.
    #[inline(always)]
    pub(crate) fn admits<Input: InputIndexer>(
        &self,
        input: &Input,
        mut pos: Input::Position,
    ) -> bool {
        let first = input.next_right(&mut pos).map(ElementType::as_u32);
        self.admits_chars(first, || {
            input.next_right(&mut pos).map(ElementType::as_u32)
        })
    }

    /// Whether a match may start with the characters `first` and `second()`, where
    /// None is the end of the subject. `second` is read only when needed.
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
}

impl Prefix {
    const ANY: Prefix = Prefix {
        first: Class::ANY,
        second: Class::ANY,
    };

    fn is_impossible(self) -> bool {
        self.first.is_empty() || (self.second.is_empty() && !self.first.end)
    }
}

/// Merge prefixes that share a class, then fold the rest into one prefix if
/// they still exceed the mask width. Both steps only admit more.
fn normalize(prefixes: &mut Vec<Prefix>) {
    prefixes.retain(|p| !p.is_impossible());
    let mut merged: Vec<Prefix> = Vec::with_capacity(prefixes.len());
    for p in prefixes.drain(..) {
        if let Some(q) = merged.iter_mut().find(|q| q.second == p.second) {
            q.first = q.first.union(p.first);
        } else if let Some(q) = merged.iter_mut().find(|q| q.first == p.first) {
            q.second = q.second.union(p.second);
        } else {
            merged.push(p);
        }
    }
    if merged.len() > MAX_PREFIXES {
        let all = merged.iter().fold(
            Prefix {
                first: Class::NONE,
                second: Class::NONE,
            },
            |acc, p| Prefix {
                first: acc.first.union(p.first),
                second: acc.second.union(p.second),
            },
        );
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

impl Analyzer<'_> {
    /// The class of a single-character instruction, or None for any other.
    fn single_char_class(&self, insn: &Insn) -> Option<Class> {
        Some(match insn {
            &Insn::Char(c) => Class::code_point(c),
            Insn::CharSet(chars) => chars
                .iter()
                .fold(Class::NONE, |acc, &c| acc.union(Class::code_point(c))),
            &Insn::Bracket(idx) => Class::bracket(&self.re.brackets[idx]),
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
            Insn::Goal | Insn::BackRef { .. } => Class::ANY,
            Insn::JustFail => Class::NONE,
            Insn::Jump { target } => self.first(target as IP, path),
            Insn::Alt { secondary, .. } => {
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
            return vec![Prefix { first, second }];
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
            }];
        }
        path.push(ip);
        let mut result = match *insn {
            Insn::Goal | Insn::BackRef { .. } => vec![Prefix::ANY],
            Insn::JustFail => Vec::new(),
            Insn::Jump { target } => self.prefixes(target as IP, path),
            Insn::Alt { secondary, .. } => {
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
                    let body = self.prefixes(ip + 1, &mut Vec::new());
                    intersect(body, rest)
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
        first: PositionMasks {
            ascii: [0; 128],
            other: 0,
            end: 0,
        },
        second: PositionMasks {
            ascii: [0; 128],
            other: 0,
            end: 0,
        },
        second_any: 0,
    };
    for (i, p) in prefixes.iter().enumerate() {
        let bit = 1u8 << i;
        for (masks, class) in [(&mut check.first, p.first), (&mut check.second, p.second)] {
            for c in 0..128 {
                if class.ascii & (1 << c) != 0 {
                    masks.ascii[c] |= bit;
                }
            }
            if class.other {
                masks.other |= bit;
            }
            if class.end {
                masks.end |= bit;
            }
        }
        if p.second.admits_every_char() {
            check.second_any |= bit;
        }
    }
    Some(check)
}

/// A run of the primary arm can be consumed without backtracking when each
/// ASCII character matches the whole arm and rules out both the secondary arm
/// and the loop exit at that position.
fn ascii_loop_stops(re: &CompiledRegex, ip: IP, exit: IP) -> Option<[u8; 3]> {
    let [Insn::Alt { secondary, .. }, body, Insn::Jump { target }, .., Insn::LoopAgain { begin }] =
        &re.insns[ip + 1..exit]
    else {
        return None;
    };
    if *secondary as IP != ip + 4 || *target as IP != exit - 1 || *begin as IP != ip {
        return None;
    }
    let mut analyzer = Analyzer {
        re,
        fuel: ANALYSIS_FUEL,
    };
    let body = analyzer.single_char_class(body)?;
    let alternatives = analyzer.first(*secondary as IP, &mut Vec::new());
    let exit = analyzer.first(exit, &mut Vec::new());
    let mut stops = !body.ascii | alternatives.ascii | exit.ascii;
    if !(1..=3).contains(&stops.count_ones()) {
        return None;
    }
    let mut bytes = [stops.trailing_zeros() as u8; 3];
    for byte in &mut bytes {
        if stops != 0 {
            *byte = stops.trailing_zeros() as u8;
            stops &= stops - 1;
        }
    }
    Some(bytes)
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
    let mut check_for = |re: &CompiledRegex, ip: IP| -> QuickCheckId {
        let mut analyzer = Analyzer {
            re,
            fuel: ANALYSIS_FUEL,
        };
        let prefixes = analyzer.prefixes(ip, &mut Vec::new());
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

    re.start_check = check_for(re, 0);
    for ip in 0..re.insns.len() {
        // A lookahead's body always runs forwards, whatever direction the
        // assertion itself sits in.
        if let Insn::Lookahead { .. } = re.insns[ip] {
            let id = check_for(re, ip + 1);
            if let Insn::Lookahead { body_check, .. } = &mut re.insns[ip] {
                *body_check = id;
            }
            continue;
        }
        if !forward[ip] {
            continue;
        }
        match re.insns[ip] {
            Insn::Alt { secondary, .. } => {
                let primary = check_for(re, ip + 1);
                let secondary = check_for(re, secondary as IP);
                if let Insn::Alt {
                    primary_check,
                    secondary_check,
                    ..
                } = &mut re.insns[ip]
                {
                    *primary_check = primary;
                    *secondary_check = secondary;
                }
            }
            Insn::EnterLoop(ref fields) => {
                let exit = fields.exit as IP;
                let ascii_stops = ascii_loop_stops(re, ip, exit);
                let body = check_for(re, ip + 1);
                let exit = check_for(re, exit);
                if let Insn::EnterLoop(fields) = &mut re.insns[ip] {
                    fields.body_check = body;
                    fields.exit_check = exit;
                    fields.ascii_stops = ascii_stops;
                }
            }
            Insn::Loop1CharBody { greedy, .. } => {
                let id = check_for(re, ip + 2);
                let mut analyzer = Analyzer {
                    re,
                    fuel: ANALYSIS_FUEL,
                };
                let disjoint = greedy
                    && analyzer
                        .single_char_class(&re.insns[ip + 1])
                        .is_some_and(|body| {
                            body.intersect(analyzer.first(ip + 2, &mut Vec::new()))
                                .is_empty()
                        });
                if let Insn::Loop1CharBody {
                    continuation_check,
                    disjoint_exit,
                    ..
                } = &mut re.insns[ip]
                {
                    *continuation_check = id;
                    *disjoint_exit = disjoint;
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
    re.quick_checks = checks;
}

/// The UTF-8 first bytes of every match's first character, for a start
/// predicate, when a match cannot be empty at the end of the subject and the
/// bytes exclude most others.
fn start_bytes(re: &CompiledRegex) -> Option<ByteBitmap> {
    let mut analyzer = Analyzer {
        re,
        fuel: ANALYSIS_FUEL,
    };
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
