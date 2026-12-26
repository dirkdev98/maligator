//! Classical backtracking execution engine

use crate::api::Match;
use crate::bytesearch::{self, ByteSet};
use crate::cursor;
use crate::cursor::{Backward, Direction, Forward};
use crate::exec;
use crate::indexing::{AsciiInput, ElementType, InputIndexer, Utf8Input};
use crate::insn::{AsciiScan, CompiledRegex, Insn, LoopFields};
use crate::insn::{InnerLiteral, StartPredicate};
use crate::matchers;
use crate::matchers::CharProperties;
use crate::position::PositionType;
use crate::quickcheck::{QuickCheck, QuickCheckId, NO_QUICK_CHECK};
use crate::scm;
use crate::scm::SingleCharMatcher;
use crate::types::{CaptureGroupID, GroupData, LoopData, LoopID, IP, MAX_CAPTURE_GROUPS};
use crate::util::DebugCheckIndex;
#[cfg(not(feature = "std"))]
use alloc::vec::Vec;
use core::ops::Range;

#[derive(Clone, Debug)]
enum BacktrackInsn<Position: PositionType> {
    /// Nothing more to backtrack.
    /// This "backstops" our stack.
    Exhausted,

    /// Restore the IP and position.
    SetPosition { ip: IP, pos: Position },

    SetLoopData {
        id: LoopID,
        data: LoopData<Position>,
    },

    SetCaptureGroup {
        id: CaptureGroupID,
        data: GroupData<Position>,
    },

    EnterNonGreedyLoop {
        // The IP of the loop.
        // This is guaranteed to point to an EnterLoopInsn.
        ip: IP,
        // The input position of the loop before entering it.
        // This is used to set up backtracking that restores this position.
        orig_pos: Position,
        data: LoopData<Position>,
    },

    GreedyLoop1Char {
        continuation: IP,
        min: Position,
        max: Position,
    },

    NonGreedyLoop1Char {
        continuation: IP,
        pos: Position,
        remaining: usize,
    },

    /// The branches of the switch at `ip` that are still to be tried, as prefixes.
    Branches { ip: IP, pos: Position, viable: u16 },

    /// Below the alternatives of a lookahead body that runs in the enclosing
    /// match's loop. Backtracking reaches it when the body has failed.
    LookaheadBarrier { ip: IP, pos: Position },
}

#[derive(Debug, Default)]
struct State<Position: PositionType> {
    loops: Vec<LoopData<Position>>,
    groups: Vec<GroupData<Position>>,
}

#[derive(Debug)]
pub(crate) struct Scratch<Position: PositionType> {
    bts: Vec<BacktrackInsn<Position>>,
    loops: Vec<LoopData<Position>>,
    groups: Vec<GroupData<Position>>,
}
impl<Position: PositionType> Default for Scratch<Position> {
    fn default() -> Self {
        Self {
            bts: Vec::new(),
            loops: Vec::new(),
            groups: Vec::new(),
        }
    }
}
impl<Position: PositionType> Scratch<Position> {
    fn retained_bytes(&self) -> usize {
        self.bts
            .capacity()
            .saturating_mul(core::mem::size_of::<BacktrackInsn<Position>>())
            .saturating_add(
                self.loops
                    .capacity()
                    .saturating_mul(core::mem::size_of::<LoopData<Position>>()),
            )
            .saturating_add(
                self.groups
                    .capacity()
                    .saturating_mul(core::mem::size_of::<GroupData<Position>>()),
            )
    }
    fn clear_and_limit(&mut self, maximum: usize) {
        self.bts.clear();
        self.loops.clear();
        self.groups.clear();
        if self.retained_bytes() > maximum {
            *self = Self::default();
        }
    }
}

/// Empty allocation capacity that can be rebound to an independent byte subject.
#[derive(Debug, Default)]
pub struct AsciiScratch(Scratch<crate::position::DefPosition<'static>>);
impl AsciiScratch {
    pub fn retained_bytes(&self) -> usize {
        self.0.retained_bytes()
    }
    pub(crate) fn bind<'t>(self) -> Scratch<crate::position::DefPosition<'t>> {
        self.0
    }
    pub(crate) fn from_bound<'t>(
        mut state: Scratch<crate::position::DefPosition<'t>>,
        maximum: usize,
    ) -> Self {
        state.clear_and_limit(maximum);
        debug_assert!(state.bts.is_empty() && state.loops.is_empty() && state.groups.is_empty());
        // All initialized positions are gone; only allocation capacity crosses this lifetime boundary.
        Self(unsafe {
            core::mem::transmute::<
                Scratch<crate::position::DefPosition<'t>>,
                Scratch<crate::position::DefPosition<'static>>,
            >(state)
        })
    }
}

/// Empty allocation capacity shared by code-unit and Unicode UTF-16 execution.
#[cfg(feature = "utf16")]
#[derive(Debug, Default)]
pub struct WideScratch(Scratch<crate::position::IndexPosition<'static>>);
#[cfg(feature = "utf16")]
impl WideScratch {
    pub fn retained_bytes(&self) -> usize {
        self.0.retained_bytes()
    }
    pub(crate) fn bind<'t>(self) -> Scratch<crate::position::IndexPosition<'t>> {
        self.0
    }
    pub(crate) fn from_bound<'t>(
        mut state: Scratch<crate::position::IndexPosition<'t>>,
        maximum: usize,
    ) -> Self {
        state.clear_and_limit(maximum);
        debug_assert!(state.bts.is_empty() && state.loops.is_empty() && state.groups.is_empty());
        // Empty vectors retain no initialized subject positions, and the position layout is unchanged.
        Self(unsafe {
            core::mem::transmute::<
                Scratch<crate::position::IndexPosition<'t>>,
                Scratch<crate::position::IndexPosition<'static>>,
            >(state)
        })
    }
}

/// Whether the quick check `id`, if any, admits a forward match at `pos`.
#[inline(always)]
fn check_admits<Input: InputIndexer>(
    re: &CompiledRegex,
    id: QuickCheckId,
    input: &Input,
    pos: Input::Position,
) -> bool {
    id == NO_QUICK_CHECK || re.quick_checks.iat(id as usize).admits(input, pos)
}

/// The quick check of a single-character loop's continuation.
#[inline(always)]
fn continuation_check(re: &CompiledRegex, loop_ip: IP) -> Option<&QuickCheck> {
    match re.insns.iat(loop_ip) {
        &Insn::Loop1CharBody {
            continuation_check, ..
        } if continuation_check != NO_QUICK_CHECK => {
            Some(re.quick_checks.iat(continuation_check as usize))
        }
        Insn::Loop1CharBody { .. } => None,
        _ => rs_unreachable!("Expected a single-character loop"),
    }
}

/// An operation over the matcher of a single-character instruction, so that
/// loops over many characters dispatch on the instruction only once.
trait ScmOperation<Input: InputIndexer, Dir: Direction> {
    type Output;
    fn run<Scm: SingleCharMatcher<Input, Dir>>(
        self,
        input: &Input,
        dir: Dir,
        scm: Scm,
    ) -> Self::Output;
}

/// Match a single-character loop body between `min` and `max` times, as
/// `run_scm_loop_impl` does.
struct DriveScmLoop<Position> {
    pos: Position,
    min: usize,
    max: usize,
}

impl<Input: InputIndexer, Dir: Direction> ScmOperation<Input, Dir>
    for DriveScmLoop<Input::Position>
{
    type Output = Option<(Input::Position, Input::Position)>;
    #[inline(always)]
    fn run<Scm: SingleCharMatcher<Input, Dir>>(
        self,
        input: &Input,
        dir: Dir,
        scm: Scm,
    ) -> Self::Output {
        MatchAttempter::<Input>::run_scm_loop_impl(input, self.pos, self.min, self.max, dir, scm)
    }
}

/// Advance a lazy single-character loop to the next position its continuation's
/// quick check admits. Unless `step_first`, `pos` itself is a candidate. The
/// output is that position and the iterations left there, or None if the body
/// stops matching or the iterations run out first.
struct AdvanceLazyScmLoop<'c, Position> {
    pos: Position,
    remaining: usize,
    check: &'c QuickCheck,
    step_first: bool,
}

impl<Input: InputIndexer, Dir: Direction> ScmOperation<Input, Dir>
    for AdvanceLazyScmLoop<'_, Input::Position>
{
    type Output = Option<(Input::Position, usize)>;
    #[inline(always)]
    fn run<Scm: SingleCharMatcher<Input, Dir>>(
        self,
        input: &Input,
        dir: Dir,
        scm: Scm,
    ) -> Self::Output {
        let mut pos = self.pos;
        let mut remaining = self.remaining;
        if !self.step_first && self.check.admits(input, pos) {
            return Some((pos, remaining));
        }
        loop {
            if remaining == 0 || !scm.matches(input, dir, &mut pos) {
                return None;
            }
            remaining -= 1;
            if self.check.admits(input, pos) {
                return Some((pos, remaining));
            }
        }
    }
}

#[derive(Debug)]
pub(crate) struct MatchAttempter<'a, Input: InputIndexer> {
    re: &'a CompiledRegex,
    bts: Vec<BacktrackInsn<Input::Position>>,
    s: State<Input::Position>,
}

impl<'a, Input: InputIndexer> MatchAttempter<'a, Input> {
    pub(crate) fn new(re: &'a CompiledRegex, entry: Input::Position) -> Self {
        Self {
            re,
            bts: vec![BacktrackInsn::Exhausted],
            s: State {
                loops: vec![LoopData::new(entry); re.loops as usize],
                groups: vec![GroupData::new(); re.groups as usize],
            },
        }
    }

    pub(crate) fn with_scratch(
        re: &'a CompiledRegex,
        entry: Input::Position,
        mut scratch: Scratch<Input::Position>,
    ) -> Self {
        debug_assert!(
            scratch.bts.is_empty() && scratch.loops.is_empty() && scratch.groups.is_empty()
        );
        scratch.bts.push(BacktrackInsn::Exhausted);
        scratch
            .loops
            .resize(re.loops as usize, LoopData::new(entry));
        scratch.groups.resize(re.groups as usize, GroupData::new());
        Self {
            re,
            bts: scratch.bts,
            s: State {
                loops: scratch.loops,
                groups: scratch.groups,
            },
        }
    }
    fn into_scratch(self) -> Scratch<Input::Position> {
        Scratch {
            bts: self.bts,
            loops: self.s.loops,
            groups: self.s.groups,
        }
    }

    #[inline(always)]
    fn push_backtrack(&mut self, bt: BacktrackInsn<Input::Position>) {
        self.bts.push(bt)
    }

    #[inline(always)]
    fn pop_backtrack(&mut self) {
        // Note we never pop the last instruction so this will never be empty.
        debug_assert!(!self.bts.is_empty());
        if cfg!(feature = "prohibit-unsafe") {
            self.bts.pop();
        } else {
            unsafe { self.bts.set_len(self.bts.len() - 1) }
        }
    }

    fn prepare_to_enter_loop(
        bts: &mut Vec<BacktrackInsn<Input::Position>>,
        pos: Input::Position,
        loop_fields: &LoopFields,
        loop_data: &mut LoopData<Input::Position>,
        count: usize,
    ) {
        // Backtracking runs no instruction between two adjacent undo entries, so
        // when the newest one already restores this loop, the state this entry
        // would restore is never observed. Iterations that leave no alternative
        // then grow the stack by nothing.
        let restored = matches!(
            bts.last(),
            Some(BacktrackInsn::SetLoopData { id, .. }) if *id == loop_fields.loop_id
        );
        if !restored {
            bts.push(BacktrackInsn::SetLoopData {
                id: loop_fields.loop_id,
                data: *loop_data,
            });
        }
        loop_data.iters += count;
        loop_data.entry = pos;
    }

    fn run_loop<Dir: Direction>(
        &mut self,
        input: &Input,
        loop_fields: &'a LoopFields,
        pos: &mut Input::Position,
        ip: IP,
    ) -> Option<IP> {
        let loop_data = &mut self.s.loops[loop_fields.loop_id as usize];
        let mut iteration = loop_data.iters;
        // An empty iteration above the minimum fails before its continuation.
        if loop_data.entry == *pos && iteration > loop_fields.min_iters {
            return None;
        }
        if Dir::FORWARD {
            if let Some(scan) = &loop_fields.ascii_run {
                let limit = loop_fields.max_iters - iteration;
                let mut count = input.ascii_run_from(*pos, limit, scan);
                // The last iteration clears the captures for all of them.
                if loop_fields.clears_captures {
                    count = count.saturating_sub(1);
                }
                if count != 0 {
                    Self::prepare_to_enter_loop(
                        &mut self.bts,
                        *pos + (count - 1),
                        loop_fields,
                        loop_data,
                        count,
                    );
                    *pos += count;
                    iteration += count;
                }
            }
        }

        let mut do_taken = iteration < loop_fields.max_iters;
        let mut do_not_taken = iteration >= loop_fields.min_iters;
        // An arm whose quick check rejects this position would fail at once, so
        // it is neither taken nor left for backtracking.
        if Dir::FORWARD {
            do_taken = do_taken && check_admits(self.re, loop_fields.body_check, input, *pos);
            do_not_taken =
                do_not_taken && check_admits(self.re, loop_fields.exit_check, input, *pos);
        }

        let loop_taken_ip = ip + 1;
        let loop_not_taken_ip = loop_fields.exit as IP;

        match (do_taken, do_not_taken) {
            (false, false) => {
                // No arms viable.
                None
            }
            (false, true) => {
                // Only skipping is viable.
                Some(loop_not_taken_ip)
            }
            (true, false) => {
                // Only entering is viable.
                MatchAttempter::<Input>::prepare_to_enter_loop(
                    &mut self.bts,
                    *pos,
                    loop_fields,
                    loop_data,
                    1,
                );
                Some(loop_taken_ip)
            }
            (true, true) if !loop_fields.greedy => {
                // Both arms are viable; backtrack into the loop.
                let orig_pos = loop_data.entry;
                loop_data.entry = *pos;
                self.bts.push(BacktrackInsn::EnterNonGreedyLoop {
                    ip,
                    orig_pos,
                    data: *loop_data,
                });
                Some(loop_not_taken_ip)
            }
            (true, true) => {
                debug_assert!(loop_fields.greedy, "Should be greedy");
                // Both arms are viable; backtrack out of the loop.
                self.bts.push(BacktrackInsn::SetPosition {
                    ip: loop_not_taken_ip,
                    pos: *pos,
                });
                MatchAttempter::<Input>::prepare_to_enter_loop(
                    &mut self.bts,
                    *pos,
                    loop_fields,
                    loop_data,
                    1,
                );
                Some(loop_taken_ip)
            }
        }
    }

    // Drive the loop up to \p max times.
    // \return the position (min, max), or None on failure.
    #[inline(always)]
    fn run_scm_loop_impl<Dir: Direction, Scm: SingleCharMatcher<Input, Dir>>(
        input: &Input,
        mut pos: Input::Position,
        min: usize,
        max: usize,
        dir: Dir,
        matcher: Scm,
    ) -> Option<(Input::Position, Input::Position)> {
        debug_assert!(min <= max, "min should be <= max");
        // Drive the iteration min times.
        // That tells us the min position.
        for _ in 0..min {
            if !matcher.matches(input, dir, &mut pos) {
                return None;
            }
        }
        let min_pos = pos;

        // Drive it up to the max.
        for _ in 0..(max - min) {
            let saved = pos;
            if !matcher.matches(input, dir, &mut pos) {
                pos = saved;
                break;
            }
        }
        let max_pos = pos;
        Some((min_pos, max_pos))
    }

    // Drive the single-character loop at `ip` between `min` and `max` times.
    fn with_scm_loop_impl<Dir: Direction>(
        re: &CompiledRegex,
        input: &Input,
        pos: Input::Position,
        min: usize,
        max: usize,
        dir: Dir,
        ip: IP,
    ) -> Option<(Input::Position, Input::Position)> {
        Self::with_scm(re, input, dir, ip + 1, DriveScmLoop { pos, min, max })
    }

    // Run `op` with the matcher of the single-character instruction at `ip`.
    // This extracts the duplicated match blocks that handle different instruction
    // types with different matcher functions, which significantly reduces code
    // duplication and compile times.
    fn with_scm<Dir: Direction, Op: ScmOperation<Input, Dir>>(
        re: &CompiledRegex,
        input: &Input,
        dir: Dir,
        ip: IP,
        op: Op,
    ) -> Op::Output {
        match re.insns.iat(ip) {
            &Insn::Char(c) => {
                match <<Input as InputIndexer>::Element as ElementType>::try_from(c) {
                    Some(c) => op.run(input, dir, scm::Char { c }),
                    // A loop over a character the input cannot hold still matches zero times.
                    None => op.run(input, dir, scm::Nothing),
                }
            }
            &Insn::Bracket(idx) => {
                let bracket = &re.brackets[idx];
                op.run(input, dir, scm::Bracket { bracket })
            }
            Insn::AsciiBracket(bitmap) => op.run(input, dir, scm::MatchByteSet { bytes: bitmap }),
            Insn::MatchAny => op.run(input, dir, scm::MatchAny::new()),
            Insn::MatchAnyExceptLineTerminator => {
                op.run(input, dir, scm::MatchAnyExceptLineTerminator::new())
            }
            Insn::CharSet(chars) => op.run(input, dir, scm::CharSet { chars }),
            &Insn::ByteSet2(bytes) => op.run(input, dir, scm::MatchByteArraySet(bytes)),
            &Insn::ByteSet3(bytes) => op.run(input, dir, scm::MatchByteArraySet(bytes)),
            &Insn::ByteSet4(bytes) => op.run(input, dir, scm::MatchByteArraySet(bytes)),
            Insn::ByteSeq1(bytes) => op.run(input, dir, scm::MatchByteSeq(bytes)),
            Insn::ByteSeq2(bytes) => op.run(input, dir, scm::MatchByteSeq(bytes)),
            Insn::ByteSeq3(bytes) => op.run(input, dir, scm::MatchByteSeq(bytes)),
            Insn::ByteSeq4(bytes) => op.run(input, dir, scm::MatchByteSeq(bytes)),
            Insn::ByteSeq5(bytes) => op.run(input, dir, scm::MatchByteSeq(bytes)),
            Insn::ByteSeq6(bytes) => op.run(input, dir, scm::MatchByteSeq(bytes)),
            _ => {
                unreachable!("Missing SCM: {:?}", re.insns.iat(ip));
            }
        }
    }

    // Given that ip points at a loop whose body matches exactly one character, run
    // a "single character loop". The big idea here is that we don't need to save
    // our position every iteration: we know that our loop body matches a single
    // character so we can backtrack by matching a character backwards.
    // \return the next IP, or None if the loop failed.
    #[allow(clippy::too_many_arguments)]
    fn run_scm_loop<Dir: Direction>(
        &mut self,
        input: &Input,
        dir: Dir,
        pos: &mut Input::Position,
        min: usize,
        max: usize,
        ip: IP,
        greedy: bool,
        disjoint_exit: bool,
        ascii_scan: Option<&AsciiScan>,
    ) -> Option<IP> {
        let continuation = ip + 2;
        let check = if Dir::FORWARD {
            continuation_check(self.re, ip)
        } else {
            None
        };
        if greedy {
            let (min_pos, mut max_pos) = match (ascii_scan, input.ascii_text_from(*pos)) {
                (Some(scan), Some(text)) => {
                    let run = scan.run(text, max);
                    if run < min {
                        return None;
                    }
                    (*pos + min, *pos + run)
                }
                _ => Self::with_scm_loop_impl(self.re, input, *pos, min, max, dir, ip)?,
            };
            if disjoint_exit {
                if check.is_some_and(|check| !check.admits(input, max_pos)) {
                    return None;
                }
                *pos = max_pos;
                return Some(continuation);
            }
            if let Some(check) = check {
                max_pos = Self::retreat_greedy(input, check, min_pos, max_pos)?;
            }
            if min_pos != max_pos {
                self.bts.push(BacktrackInsn::GreedyLoop1Char {
                    continuation,
                    min: min_pos,
                    max: max_pos,
                });
            }
            *pos = max_pos;
        } else {
            // The continuation may succeed close to the start of a long subject.
            // Test each optional character only if the continuation fails.
            let mut next = *pos;
            if min != 0 {
                (next, _) = Self::with_scm_loop_impl(self.re, input, *pos, min, min, dir, ip)?;
            }
            let mut remaining = max - min;
            if let Some(check) = check {
                (next, remaining) =
                    Self::advance_lazy(self.re, input, dir, ip, next, remaining, check, false)?;
            }
            if remaining > 0 {
                self.bts.push(BacktrackInsn::NonGreedyLoop1Char {
                    continuation,
                    pos: next,
                    remaining,
                });
            }
            *pos = next;
        }
        Some(continuation)
    }

    /// The next position of the lazy single-character loop at `ip` that its
    /// continuation's check admits, with the iterations left there.
    #[allow(clippy::too_many_arguments)]
    #[inline(always)]
    fn advance_lazy<Dir: Direction>(
        re: &CompiledRegex,
        input: &Input,
        dir: Dir,
        ip: IP,
        pos: Input::Position,
        remaining: usize,
        check: &QuickCheck,
        step_first: bool,
    ) -> Option<(Input::Position, usize)> {
        let scan = match re.insns.iat(ip) {
            Insn::Loop1CharBody { ascii_scan, .. } => ascii_scan.as_ref(),
            _ => rs_unreachable!("Expected a single-character loop"),
        };
        let (Some(scan), Some(text)) = (scan, input.ascii_text_from(pos)) else {
            let advance = AdvanceLazyScmLoop {
                pos,
                remaining,
                check,
                step_first,
            };
            return Self::with_scm(re, input, dir, ip + 1, advance);
        };
        // Choosing the scan here keeps the choice out of the loop over the text.
        let advanced = match scan {
            AsciiScan::All => check.find_through_ascii(text, step_first, remaining, |_| true),
            AsciiScan::Stops(stops) => {
                check.find_through_ascii(text, step_first, remaining, |c| !stops.contains(&c))
            }
            AsciiScan::Class(class) => {
                check.find_through_ascii(text, step_first, remaining, |c| class.contains(c))
            }
        }?;
        Some((pos + advanced, remaining - advanced))
    }

    /// The last position from `max` back to `min` that `check` admits, or None.
    /// Every position between them ends a run of matched loop characters.
    #[inline(always)]
    fn retreat_greedy(
        input: &Input,
        check: &QuickCheck,
        min: Input::Position,
        mut max: Input::Position,
    ) -> Option<Input::Position> {
        loop {
            if check.admits(input, max) {
                return Some(max);
            }
            if max == min {
                return None;
            }
            max = input.next_left_pos(max)?;
        }
    }

    // Run a lookaround instruction, which is either forwards or backwards
    // (according to Direction). The half-open range
    // start_group..end_group is the range of contained capture groups.
    // \return whether we matched and negate was false, or did not match but negate
    // is true.
    fn run_lookaround<Dir: Direction>(
        &mut self,
        input: &Input,
        ip: IP,
        pos: Input::Position,
        start_group: CaptureGroupID,
        end_group: CaptureGroupID,
        negate: bool,
    ) -> bool {
        let range = (start_group as usize)..(end_group as usize);
        let saved_groups = self.s.groups.iat(range.clone()).to_vec();

        // Assertions are atomic. A sentinel isolates their alternatives even
        // when they run in the same vector as the enclosing alternatives.
        self.bts.push(BacktrackInsn::Exhausted);
        let matched = self.try_at_pos(*input, ip, pos, Dir::new()).is_some();
        self.pop_backtrack();

        if matched && !negate {
            for (idx, data) in range.zip(saved_groups) {
                debug_assert!(idx < MAX_CAPTURE_GROUPS);
                self.push_backtrack(BacktrackInsn::SetCaptureGroup {
                    id: idx as CaptureGroupID,
                    data,
                });
            }
        } else {
            self.s.groups[range].copy_from_slice(&saved_groups);
        }
        matched != negate
    }

    /// Attempt to backtrack.
    /// \return true if we backtracked, false if we exhaust the backtrack stack.
    fn try_backtrack<Dir: Direction>(
        &mut self,
        input: &Input,
        ip: &mut IP,
        pos: &mut Input::Position,
        dir: Dir,
    ) -> bool {
        loop {
            // The current match has an Exhausted sentinel below its alternatives.
            debug_assert!(!self.bts.is_empty(), "Backtrack stack should not be empty");
            let bt = match self.bts.last_mut() {
                Some(bt) => bt,
                None => rs_unreachable!("BT stack should never be empty"),
            };
            match bt {
                BacktrackInsn::Exhausted => return false,

                BacktrackInsn::SetPosition {
                    ip: saved_ip,
                    pos: saved_pos,
                } => {
                    *ip = *saved_ip;
                    *pos = *saved_pos;
                    self.pop_backtrack();
                    return true;
                }
                BacktrackInsn::Branches {
                    ip: switch_ip,
                    pos: saved_pos,
                    viable,
                } => {
                    let switch = match self.re.insns.iat(*switch_ip) {
                        Insn::Switch { index, .. } => self.re.switches.iat(*index as usize),
                        _ => rs_unreachable!("Branches must point at a switch"),
                    };
                    let (branch, rest) = switch.pick(*viable);
                    *ip = branch;
                    *pos = *saved_pos;
                    if rest != 0 {
                        *viable = rest;
                    } else {
                        self.pop_backtrack();
                    }
                    return true;
                }
                BacktrackInsn::SetLoopData { id, data } => {
                    *self.s.loops.mat(*id as usize) = *data;
                    self.pop_backtrack();
                }
                BacktrackInsn::LookaheadBarrier {
                    ip: lookahead,
                    pos: saved_pos,
                } => {
                    let (negate, continuation) = match self.re.insns.iat(*lookahead) {
                        Insn::Lookahead {
                            negate,
                            continuation,
                            ..
                        } => (*negate, *continuation),
                        _ => rs_unreachable!("A barrier must point at its lookahead"),
                    };
                    let saved_pos = *saved_pos;
                    self.pop_backtrack();
                    if negate {
                        *ip = continuation as IP;
                        *pos = saved_pos;
                        return true;
                    }
                }
                BacktrackInsn::SetCaptureGroup { id, data } => {
                    *self.s.groups.mat(*id as usize) = *data;
                    self.pop_backtrack();
                }

                &mut BacktrackInsn::EnterNonGreedyLoop {
                    ip: loop_ip,
                    orig_pos,
                    data,
                } => {
                    *ip = loop_ip + 1;
                    *pos = data.entry;
                    let loop_fields = match &self.re.insns.iat(loop_ip) {
                        Insn::EnterLoop(loop_fields) => loop_fields,
                        _ => rs_unreachable!("EnterNonGreedyLoop must point at a loop instruction"),
                    };
                    let loop_data = self.s.loops.mat(loop_fields.loop_id as usize);
                    // Need to restore the position should we backtrack out of the loop (#131).
                    *bt = BacktrackInsn::SetLoopData {
                        id: loop_fields.loop_id,
                        data: LoopData {
                            entry: orig_pos,
                            ..data
                        },
                    };
                    *loop_data = data;
                    MatchAttempter::<Input>::prepare_to_enter_loop(
                        &mut self.bts,
                        *pos,
                        loop_fields,
                        loop_data,
                        1,
                    );
                    return true;
                }

                BacktrackInsn::GreedyLoop1Char {
                    continuation,
                    min,
                    max,
                } => {
                    // The match failed at the max location.
                    debug_assert!(
                        if Dir::FORWARD { max >= min } else { max <= min },
                        "max should be >= min (or <= if tracking backwards)"
                    );
                    // If min is equal to max, there is no more backtracking to be done;
                    // otherwise move opposite the direction of the cursor.
                    if *max == *min {
                        // We have backtracked this loop as far as possible.
                        self.bts.pop();
                        continue;
                    }
                    let newmax = if Dir::FORWARD {
                        input.next_left_pos(*max)
                    } else {
                        input.next_right_pos(*max)
                    };
                    let Some(mut newmax) = newmax else {
                        rs_unreachable!("Should always be able to advance since min != max")
                    };
                    if Dir::FORWARD {
                        if let Some(check) = continuation_check(self.re, *continuation - 2) {
                            match Self::retreat_greedy(input, check, *min, newmax) {
                                Some(admitted) => newmax = admitted,
                                None => {
                                    self.bts.pop();
                                    continue;
                                }
                            }
                        }
                    }
                    *pos = newmax;
                    *max = newmax;
                    *ip = *continuation;
                    return true;
                }

                BacktrackInsn::NonGreedyLoop1Char {
                    continuation,
                    pos: loop_pos,
                    remaining,
                } => {
                    let loop_ip = *continuation - 2;
                    let check = if Dir::FORWARD {
                        continuation_check(self.re, loop_ip)
                    } else {
                        None
                    };
                    let advanced = match check {
                        Some(check) => Self::advance_lazy(
                            self.re, input, dir, loop_ip, *loop_pos, *remaining, check, true,
                        ),
                        None if *remaining != 0 => {
                            Self::with_scm_loop_impl(self.re, input, *loop_pos, 1, 1, dir, loop_ip)
                                .map(|(next, _)| (next, *remaining - 1))
                        }
                        None => None,
                    };
                    if let Some((next, left)) = advanced {
                        *remaining = left;
                        *loop_pos = next;
                        *pos = next;
                        *ip = *continuation;
                        return true;
                    }
                    self.bts.pop();
                }
            }
        }
    }

    /// Attempt to match at a given IP and position.
    fn try_at_pos<Dir: Direction>(
        &mut self,
        inp: Input,
        mut ip: IP,
        mut pos: Input::Position,
        dir: Dir,
    ) -> Option<Input::Position> {
        let stack_start = self.bts.len();
        debug_assert!(matches!(self.bts.last(), Some(BacktrackInsn::Exhausted)));
        // Calls take copies of `ip` and `pos`, which then stay in registers here.
        // TODO: we are inconsistent about passing Input by reference or value.
        let input = &inp;
        let re = self.re;
        let insns = re.insns.as_slice();
        // These are not really loops, they are just labels that we effectively 'goto'
        // to.
        #[allow(clippy::never_loop)]
        'nextinsn: loop {
            'backtrack: loop {
                // Helper macro to either increment ip and go to the next insn, or backtrack.
                macro_rules! next_or_bt {
                    ($e:expr) => {
                        if $e {
                            ip += 1;
                            continue 'nextinsn;
                        } else {
                            break 'backtrack;
                        }
                    };
                }

                match insns.iat(ip) {
                    &Insn::Char(c) => {
                        let m = match <<Input as InputIndexer>::Element as ElementType>::try_from(c)
                        {
                            Some(c) => scm::Char { c }.matches(input, dir, &mut pos),
                            None => false,
                        };
                        next_or_bt!(m);
                    }

                    Insn::CharSet(chars) => {
                        let m = scm::CharSet { chars }.matches(input, dir, &mut pos);
                        next_or_bt!(m);
                    }

                    &Insn::ByteSet2(bytes) => {
                        next_or_bt!(scm::MatchByteArraySet(bytes).matches(input, dir, &mut pos))
                    }
                    &Insn::ByteSet3(bytes) => {
                        next_or_bt!(scm::MatchByteArraySet(bytes).matches(input, dir, &mut pos))
                    }
                    &Insn::ByteSet4(bytes) => {
                        next_or_bt!(scm::MatchByteArraySet(bytes).matches(input, dir, &mut pos))
                    }

                    Insn::ByteSeq1(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq2(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq3(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq4(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq5(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq6(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq7(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq8(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq9(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq10(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq11(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq12(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq13(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq14(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq15(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }
                    Insn::ByteSeq16(v) => {
                        next_or_bt!(cursor::try_match_lit(input, dir, &mut pos, v))
                    }

                    Insn::AsciiBracket(bitmap) => next_or_bt!(
                        scm::MatchByteSet { bytes: bitmap }.matches(input, dir, &mut pos)
                    ),

                    &Insn::Bracket(idx) => {
                        next_or_bt!(scm::Bracket {
                            bracket: &self.re.brackets[idx]
                        }
                        .matches(input, dir, &mut pos))
                    }

                    Insn::MatchAny => {
                        next_or_bt!(scm::MatchAny::new().matches(input, dir, &mut pos))
                    }

                    Insn::MatchAnyExceptLineTerminator => {
                        next_or_bt!(
                            scm::MatchAnyExceptLineTerminator::new().matches(input, dir, &mut pos)
                        )
                    }

                    &Insn::WordBoundary { invert } => {
                        // Copy the positions since these destructively move them.
                        let prev_wordchar = input
                            .peek_left(pos)
                            .is_some_and(Input::CharProps::is_word_char);
                        let curr_wordchar = input
                            .peek_right(pos)
                            .is_some_and(Input::CharProps::is_word_char);
                        let is_boundary = prev_wordchar != curr_wordchar;
                        next_or_bt!(is_boundary != invert)
                    }

                    &Insn::WordBoundaryUnicodeICase { invert } => {
                        let prev_wordchar = input
                            .peek_left(pos)
                            .is_some_and(Input::CharProps::is_word_char_unicode_icase);
                        let curr_wordchar = input
                            .peek_right(pos)
                            .is_some_and(Input::CharProps::is_word_char_unicode_icase);
                        let is_boundary = prev_wordchar != curr_wordchar;
                        next_or_bt!(is_boundary != invert)
                    }

                    Insn::StartOfLine { multiline } => {
                        let multiline = *multiline;
                        let matches = match input.peek_left(pos) {
                            None => true,
                            Some(c) if multiline && Input::CharProps::is_line_terminator(c) => true,
                            _ => false,
                        };
                        next_or_bt!(matches)
                    }
                    Insn::EndOfLine { multiline } => {
                        let multiline = *multiline;
                        let matches = match input.peek_right(pos) {
                            None => true, // we're at the right of the string
                            Some(c) if multiline && Input::CharProps::is_line_terminator(c) => true,
                            _ => false,
                        };
                        next_or_bt!(matches)
                    }

                    &Insn::Jump { target } => {
                        ip = target as usize;
                        continue 'nextinsn;
                    }

                    &Insn::BeginCaptureGroup(cg_idx) => {
                        let cg = self.s.groups.mat(cg_idx as usize);
                        self.bts.push(BacktrackInsn::SetCaptureGroup {
                            id: cg_idx,
                            data: *cg,
                        });
                        if Dir::FORWARD {
                            cg.start = Some(pos);
                            debug_assert!(
                                cg.end.is_none(),
                                "Should not have already exited capture group we are entering"
                            )
                        } else {
                            cg.end = Some(pos);
                            debug_assert!(
                                cg.start.is_none(),
                                "Should not have already exited capture group we are entering"
                            )
                        }
                        next_or_bt!(true)
                    }

                    &Insn::EndCaptureGroup(cg_idx) => {
                        let cg = self.s.groups.mat(cg_idx as usize);
                        if Dir::FORWARD {
                            debug_assert!(
                                cg.start_matched(),
                                "Capture group should have been entered"
                            );
                            cg.end = Some(pos);
                        } else {
                            debug_assert!(
                                cg.end_matched(),
                                "Capture group should have been entered"
                            );
                            cg.start = Some(pos)
                        }
                        next_or_bt!(true)
                    }

                    &Insn::ResetCaptureGroup(cg_idx) => {
                        let cg = self.s.groups.mat(cg_idx as usize);
                        self.bts.push(BacktrackInsn::SetCaptureGroup {
                            id: cg_idx,
                            data: *cg,
                        });
                        cg.reset();
                        next_or_bt!(true)
                    }

                    &Insn::BackRef {
                        group: cg_idx,
                        icase,
                    } => {
                        let cg = self.s.groups.mat(cg_idx as usize);
                        // Backreferences to a capture group that did not match always succeed (ES5
                        // 15.10.2.9).
                        // Note we may be in the capture group we are examining, e.g. /(abc\1)/.
                        let matched;
                        if let Some(orig_range) = cg.as_range() {
                            if icase {
                                matched = matchers::backref_icase(input, dir, orig_range, &mut pos);
                            } else {
                                matched = matchers::backref(input, dir, orig_range, &mut pos);
                            }
                        } else {
                            // This group has not been exited and so the match succeeds (ES6
                            // 21.2.2.9).
                            matched = true;
                        }
                        next_or_bt!(matched)
                    }

                    &Insn::Lookahead {
                        negate,
                        start_group,
                        end_group,
                        continuation,
                        body_check,
                        inline,
                    } => {
                        // The body always runs forwards, whatever this assertion's direction.
                        let holds = if check_admits(re, body_check, input, pos) {
                            if inline {
                                self.bts.push(BacktrackInsn::LookaheadBarrier { ip, pos });
                                ip += 1;
                                continue 'nextinsn;
                            }
                            self.run_lookaround::<Forward>(
                                input,
                                ip + 1,
                                pos,
                                start_group,
                                end_group,
                                negate,
                            )
                        } else {
                            negate
                        };
                        if holds {
                            ip = continuation as IP;
                            continue 'nextinsn;
                        } else {
                            break 'backtrack;
                        }
                    }

                    &Insn::Lookbehind {
                        negate,
                        start_group,
                        end_group,
                        continuation,
                    } => {
                        if self.run_lookaround::<Backward>(
                            input,
                            ip + 1,
                            pos,
                            start_group,
                            end_group,
                            negate,
                        ) {
                            ip = continuation as IP;
                            continue 'nextinsn;
                        } else {
                            break 'backtrack;
                        }
                    }

                    &Insn::Alt { secondary } => {
                        self.push_backtrack(BacktrackInsn::SetPosition {
                            ip: secondary as IP,
                            pos,
                        });
                        next_or_bt!(true);
                    }

                    &Insn::Switch { index, .. } => {
                        let switch = re.switches.iat(index as usize);
                        let viable = switch.viable(input, pos);
                        if viable == 0 {
                            break 'backtrack;
                        }
                        let (branch, rest) = switch.pick(viable);
                        if rest != 0 {
                            self.push_backtrack(BacktrackInsn::Branches {
                                ip,
                                pos,
                                viable: rest,
                            });
                        }
                        ip = branch;
                        continue 'nextinsn;
                    }

                    Insn::EnterLoop(fields) => {
                        // Entering a loop, not re-entering it. An alternative inside an
                        // earlier pass, from an iteration of an outer loop, counts on
                        // from the state that pass left.
                        let loop_data = self.s.loops.mat(fields.loop_id as usize);
                        if loop_data.iters != 0 {
                            self.bts.push(BacktrackInsn::SetLoopData {
                                id: fields.loop_id,
                                data: *loop_data,
                            });
                            loop_data.iters = 0;
                        }
                        let mut next_pos = pos;
                        match self.run_loop::<Dir>(input, fields, &mut next_pos, ip) {
                            Some(next_ip) => {
                                ip = next_ip;
                                pos = next_pos;
                                continue 'nextinsn;
                            }
                            None => {
                                break 'backtrack;
                            }
                        }
                    }

                    &Insn::LoopAgain { begin } => {
                        let mut next_pos = pos;
                        let act = match insns.iat(begin as IP) {
                            Insn::EnterLoop(fields) => {
                                self.run_loop::<Dir>(input, fields, &mut next_pos, begin as IP)
                            }
                            _ => rs_unreachable!("EnterLoop should always refer to loop field"),
                        };
                        match act {
                            Some(next_ip) => {
                                ip = next_ip;
                                pos = next_pos;
                                continue 'nextinsn;
                            }
                            None => break 'backtrack,
                        }
                    }

                    &Insn::Loop1CharBody {
                        min_iters,
                        max_iters,
                        greedy,
                        disjoint_exit,
                        ref ascii_scan,
                        ..
                    } => {
                        let mut next_pos = pos;
                        if let Some(next_ip) = self.run_scm_loop(
                            input,
                            dir,
                            &mut next_pos,
                            min_iters,
                            max_iters,
                            ip,
                            greedy,
                            disjoint_exit,
                            ascii_scan.as_ref(),
                        ) {
                            ip = next_ip;
                            pos = next_pos;
                            continue 'nextinsn;
                        } else {
                            break 'backtrack;
                        }
                    }

                    Insn::Goal => {
                        self.bts.truncate(stack_start);
                        return Some(pos);
                    }

                    Insn::LookaheadGoal => {
                        // An assertion is atomic, so its alternatives go. Bodies
                        // nest, so the newest barrier is this body's.
                        let (lookahead, saved_pos) = loop {
                            match self.bts.pop() {
                                Some(BacktrackInsn::LookaheadBarrier { ip, pos }) => {
                                    break (ip, pos);
                                }
                                Some(_) => {}
                                None => rs_unreachable!("A lookahead body runs above its barrier"),
                            }
                        };
                        match *re.insns.iat(lookahead) {
                            Insn::Lookahead { negate: true, .. } => break 'backtrack,
                            Insn::Lookahead { continuation, .. } => {
                                ip = continuation as IP;
                                pos = saved_pos;
                                continue 'nextinsn;
                            }
                            _ => rs_unreachable!("A barrier must point at its lookahead"),
                        }
                    }

                    Insn::JustFail => {
                        break 'backtrack;
                    }
                }
            }

            // This after the backtrack loop.
            // A break 'backtrack will jump here.
            let (mut next_ip, mut next_pos) = (ip, pos);
            if self.try_backtrack(input, &mut next_ip, &mut next_pos, dir) {
                (ip, pos) = (next_ip, next_pos);
                continue 'nextinsn;
            } else {
                // We have exhausted the backtracking stack.
                debug_assert_eq!(self.bts.len(), stack_start);
                return None;
            }
        }

        // This is outside the nextinsn loop.
        // It is an error to get here.
        // Every instruction should either continue 'nextinsn, or break 'backtrack.
        {
            #![allow(unreachable_code)]
            rs_unreachable!("Should not fall to end of nextinsn loop")
        }
    }
}

#[derive(Debug)]
pub struct BacktrackExecutor<'r, Input: InputIndexer> {
    input: Input,
    matcher: MatchAttempter<'r, Input>,
    at_start_only: bool,
}

impl<'r, Input: InputIndexer> BacktrackExecutor<'r, Input> {
    pub(crate) fn new(
        input: Input,
        matcher: MatchAttempter<'r, Input>,
        at_start_only: bool,
    ) -> Self {
        Self {
            input,
            matcher,
            at_start_only,
        }
    }
}

impl<Input: InputIndexer> BacktrackExecutor<'_, Input> {
    pub(crate) fn into_scratch(self) -> Scratch<Input::Position> {
        self.matcher.into_scratch()
    }

    /// Search from offset `start` and write the match's range and then each group's
    /// into `slots` as pairs of offsets, -1 for a group that did not participate.
    /// \return whether there is a match.
    pub(crate) fn search_into(&mut self, start: usize, slots: &mut [i32]) -> bool {
        let found = self
            .input
            .try_move_right(self.input.left_end(), start)
            .and_then(|pos| self.search(pos));
        let Some(range) = found else {
            return false;
        };
        let groups = self.matcher.s.groups.iter().map(GroupData::as_range);
        for (pair, range) in slots
            .chunks_exact_mut(2)
            .zip(core::iter::once(Some(range)).chain(groups))
        {
            (pair[0], pair[1]) = match range {
                Some(range) => (
                    self.input.pos_to_offset(range.start) as i32,
                    self.input.pos_to_offset(range.end) as i32,
                ),
                None => (-1, -1),
            };
        }
        true
    }

    fn successful_match(&mut self, range: Range<Input::Position>) -> Match {
        // We want to simultaneously map our groups to offsets, and clear the groups.
        // A for loop is the easiest way to do this while satisfying the borrow checker.
        let mut captures = Vec::new();
        captures.reserve_exact(self.matcher.s.groups.len());
        for gd in self.matcher.s.groups.iter_mut() {
            captures.push(match gd.as_range() {
                Some(r) => Some(Range {
                    start: self.input.pos_to_offset(r.start),
                    end: self.input.pos_to_offset(r.end),
                }),
                None => None,
            });
            gd.start = None;
            gd.end = None;
        }
        Match {
            range: self.input.pos_to_offset(range.start)..self.input.pos_to_offset(range.end),
            captures,
            group_names: self.matcher.re.group_names.clone(),
        }
    }

    /// \return the range of a match that starts at \p pos.
    #[inline(always)]
    fn match_at(&mut self, pos: Input::Position) -> Option<Range<Input::Position>> {
        let end = self
            .matcher
            .try_at_pos(self.input, 0, pos, Forward::new())?;
        Some(pos..end)
    }

    /// The next position to try after no match starts at `failed`.
    #[inline(always)]
    fn next_start(&self, failed: Input::Position) -> Option<Input::Position> {
        if let Some(scan) = &self.matcher.re.start_run {
            let run = self.input.ascii_run_from(failed, usize::MAX, scan);
            if run > 1 {
                return Some(failed + run);
            }
        }
        self.input.next_right_pos(failed)
    }

    /// \return the next match, searching the remaining bytes using the given
    /// prefix searcher to quickly find the first potential match location.
    fn search_with_prefix_search<PrefixSearch: bytesearch::ByteSearcher>(
        &mut self,
        mut pos: Input::Position,
        prefix_search: &PrefixSearch,
    ) -> Option<Range<Input::Position>> {
        let inp = self.input;
        loop {
            // Find the next start location, or None if none.
            // Don't try this unless CODE_UNITS_ARE_BYTES - i.e. don't do byte searches
            // on UTF-16 or UCS2.
            if Input::CODE_UNITS_ARE_BYTES {
                pos = inp.find_bytes(pos, prefix_search)?;
            }
            if let Some(found) = self.match_at(pos) {
                return Some(found);
            }
            pos = self.next_start(pos)?;
        }
    }

    fn search_with_scalar_predicate<const ASCII_ONLY: bool>(
        &mut self,
        mut pos: Input::Position,
        bitmap: bytesearch::ByteBitmap,
    ) -> Option<Range<Input::Position>> {
        let inp = self.input;
        let mut unskipped_attempts = 0u8;
        loop {
            let mut next = pos;
            let candidate = inp.next_right(&mut next)?.as_u32();
            let admitted = if ASCII_ONLY {
                candidate < 128 && bitmap.contains(candidate as u8)
            } else {
                bitmap.contains(crate::util::utf8_first_byte(candidate))
            };
            if admitted {
                if let Some(found) = self.match_at(pos) {
                    return Some(found);
                }
                next = self.next_start(pos)?;
                unskipped_attempts += 1;
                // A coarse predicate can admit every position in a subject. Bound
                // its overhead before returning to the ordinary ordered search.
                if unskipped_attempts == 8 {
                    return self.search_with_prefix_search(next, &bytesearch::EmptyString {});
                }
            } else {
                unskipped_attempts = 0;
            }
            pos = next;
        }
    }

    /// Search for the literal every match contains and try only the starts that
    /// place it within the literal's offset range, in ascending order. A start
    /// before that range would need an earlier occurrence, and a start after it a
    /// later one, which the next search finds. Each start is tried at most once.
    #[inline(never)]
    fn search_with_inner_literal(
        &mut self,
        mut pos: Input::Position,
        literal: &InnerLiteral,
    ) -> Option<Range<Input::Position>> {
        let inp = self.input;
        let mut unskipped_searches = 0u8;
        loop {
            let from = inp.pos_to_offset(pos);
            let found = inp.find_inner_literal(from.checked_add(literal.min_offset)?, literal)?;
            let first = found.saturating_sub(literal.max_offset).max(from);
            let last = found - literal.min_offset;
            if first == from {
                unskipped_searches += 1;
                // A literal at nearly every position skips nothing. Bound the
                // search overhead before returning to the ordinary ordered search.
                if unskipped_searches == 8 {
                    return self.search_with_prefix_search(pos, &bytesearch::EmptyString {});
                }
            } else {
                unskipped_searches = 0;
            }
            let mut candidate = inp.try_move_right(pos, first - from)?;
            loop {
                if let Some(found) = self.match_at(candidate) {
                    return Some(found);
                }
                candidate = self.next_start(candidate)?;
                if inp.pos_to_offset(candidate) > last {
                    break;
                }
            }
            pos = candidate;
        }
    }

    // Keep bitmap setup out of the common unpredicated dispatcher.
    #[inline(never)]
    fn search_with_wide_predicate(
        &mut self,
        pos: Input::Position,
    ) -> Option<Range<Input::Position>> {
        match self.matcher.re.start_pred.first_byte_bitmap() {
            Some(bitmap) if bitmap.is_ascii() => {
                self.search_with_scalar_predicate::<true>(pos, bitmap)
            }
            Some(bitmap) => self.search_with_scalar_predicate::<false>(pos, bitmap),
            None => self.search_with_prefix_search(pos, &bytesearch::EmptyString {}),
        }
    }
}

impl<Input: InputIndexer> exec::MatchProducer for BacktrackExecutor<'_, Input> {
    type Position = Input::Position;

    fn initial_position(&self, offset: usize) -> Option<Self::Position> {
        self.input.try_move_right(self.input.left_end(), offset)
    }

    fn next_match(
        &mut self,
        pos: Input::Position,
        next_start: &mut Option<Input::Position>,
    ) -> Option<Match> {
        let found = self.search(pos)?;
        // An empty match would be found again where it ends.
        *next_start = if found.end != found.start {
            Some(found.end)
        } else {
            self.input.next_right_pos(found.end)
        };
        Some(self.successful_match(found))
    }
}

impl<Input: InputIndexer> BacktrackExecutor<'_, Input> {
    /// \return the range of the first match at or after \p pos.
    fn search(&mut self, pos: Input::Position) -> Option<Range<Input::Position>> {
        if self.at_start_only {
            return self.match_at(pos);
        }
        // Map decoded scalars through the same first-byte mapping as the predicate
        // builder. InputIndexer preserves Unicode pairs and raw UCS-2 positions.
        match &self.matcher.re.start_pred {
            StartPredicate::StartAnchored => self.match_at(pos),
            StartPredicate::Arbitrary => {
                self.search_with_prefix_search(pos, &bytesearch::EmptyString {})
            }
            StartPredicate::InnerLiteral(literal) => {
                if self.input.searches_inner_literal(literal) {
                    self.search_with_inner_literal(pos, literal)
                } else {
                    self.search_with_prefix_search(pos, &bytesearch::EmptyString {})
                }
            }
            _ if !Input::CODE_UNITS_ARE_BYTES => self.search_with_wide_predicate(pos),
            _ => self.search_with_byte_predicate(pos),
        }
    }
}

impl<Input: InputIndexer> BacktrackExecutor<'_, Input> {
    // Out of line so the unpredicated dispatch above stays small enough to inline
    // into match iteration.
    #[inline(never)]
    fn search_with_byte_predicate(
        &mut self,
        pos: Input::Position,
    ) -> Option<Range<Input::Position>> {
        match &self.matcher.re.start_pred {
            StartPredicate::ByteSet1(bytes) => self.search_with_prefix_search(pos, bytes),
            StartPredicate::ByteSet2(bytes) => self.search_with_prefix_search(pos, bytes),
            StartPredicate::ByteSet3(bytes) => self.search_with_prefix_search(pos, bytes),
            StartPredicate::ByteSeq(bytes) => self.search_with_prefix_search(pos, bytes.as_ref()),
            StartPredicate::ByteBracket(bitmap) => self.search_with_prefix_search(pos, bitmap),
            StartPredicate::Arbitrary
            | StartPredicate::StartAnchored
            | StartPredicate::InnerLiteral(_) => {
                self.search_with_prefix_search(pos, &bytesearch::EmptyString {})
            }
        }
    }
}

impl<'r, 't> exec::Executor<'r, 't> for BacktrackExecutor<'r, Utf8Input<'t>> {
    type AsAscii = BacktrackExecutor<'r, AsciiInput<'t>>;

    fn new(re: &'r CompiledRegex, text: &'t str) -> Self {
        let input = Utf8Input::new(text, re.flags.unicode);
        Self {
            input,
            matcher: MatchAttempter::new(re, input.left_end()),
            at_start_only: false,
        }
    }
}

impl<'r, 't> exec::Executor<'r, 't> for BacktrackExecutor<'r, AsciiInput<'t>> {
    type AsAscii = BacktrackExecutor<'r, AsciiInput<'t>>;

    fn new(re: &'r CompiledRegex, text: &'t str) -> Self {
        let input = AsciiInput::new(text, re.flags.unicode);
        Self {
            input,
            matcher: MatchAttempter::new(re, input.left_end()),
            at_start_only: false,
        }
    }
}
