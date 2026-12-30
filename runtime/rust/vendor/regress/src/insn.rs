//! Bytecode instructions for a compiled regex

#[cfg(not(feature = "std"))]
use alloc::{boxed::Box, vec::Vec};

use crate::api;
use crate::bytesearch::{AsciiBitmap, ByteArraySet, ByteBitmap, ByteSearcher, ByteSet};
use crate::quickcheck::{QuickCheck, QuickCheckId, Switch};
use crate::types::{BracketContents, CaptureGroupID, LoopID};
extern crate memchr;
use memchr::memmem;

type JumpTarget = u32;

/// The maximum size of a byte sequence instruction.
pub const MAX_BYTE_SEQ_LENGTH: usize = 16;

/// The maximum size of an array-type-charset instruction.
/// This also happens to be the maximum number of characters in case-insensitive
/// equivalence classes.
pub const MAX_CHAR_SET_LENGTH: usize = 4;

#[derive(Debug, Clone)]
pub struct LoopFields {
    pub loop_id: LoopID,
    pub min_iters: usize,
    pub max_iters: usize,
    pub greedy: bool,
    pub exit: JumpTarget,
    /// Admits the positions where an iteration may begin.
    pub body_check: QuickCheckId,
    /// Admits the positions where the loop may be left.
    pub exit_check: QuickCheckId,
    /// The ASCII characters that are an iteration of their own and leave no other way
    /// to match: one alternative of the body takes them, and nothing else in the body
    /// or after the loop starts with them.
    pub ascii_run: Option<AsciiScan>,
    /// An iteration starts by clearing the captures of the body.
    pub clears_captures: bool,
}

/// How a single-character loop finds the end of its run in ASCII text.
#[derive(Debug, Clone, Copy)]
pub enum AsciiScan {
    /// Every ASCII character belongs to the run.
    All,
    /// Every ASCII character but these, repeated to fill the array, belongs to it.
    Stops([u8; 3]),
    /// The ASCII characters that belong to it.
    Class(AsciiBitmap),
}

impl AsciiScan {
    /// The length of the run at the start of ASCII `text`, at most `max`.
    #[inline(always)]
    pub(crate) fn run(&self, text: &[u8], max: usize) -> usize {
        let text = &text[..text.len().min(max)];
        match self {
            AsciiScan::All => text.len(),
            AsciiScan::Stops(stops) => stops.find_in(text).unwrap_or(text.len()),
            AsciiScan::Class(class) => class.run_in(text),
        }
    }
}

/// A bracket with its answers for ASCII, inversion applied, which spare most
/// characters the search through the intervals.
#[derive(Debug, Clone)]
pub struct Bracket {
    pub ascii: AsciiBitmap,
    pub contents: BracketContents,
}

impl Bracket {
    pub fn new(contents: BracketContents) -> Self {
        let mut ascii = AsciiBitmap::default();
        for c in 0..128u8 {
            if contents.cps.contains(u32::from(c)) != contents.invert {
                ascii.set(c);
            }
        }
        Self { ascii, contents }
    }
}

/// The list of bytecode instructions. A tag of its own, rather than one hidden in the
/// spare values of a field, keeps the matcher's dispatch to a load and a jump.
#[derive(Debug, Clone)]
#[repr(u8)]
pub enum Insn {
    /// The match was successful.
    Goal,

    /// The body of an inline `Lookahead` was successful.
    LookaheadGoal,

    /// Match a single char.
    Char(u32),

    /// Match the start of a line (if multiline); emitted by '^'
    StartOfLine {
        multiline: bool,
    },

    /// Match the end of a line; emitted by '$'
    EndOfLine {
        multiline: bool,
    },

    /// Match any character except a line terminator; emitted by '.' only when
    /// the dot_all flag is set to true.
    MatchAny,

    /// Match any character except a line terminator; emitted by '.'
    MatchAnyExceptLineTerminator,

    /// Enter a loop from "outside".
    EnterLoop(LoopFields),

    /// Re-enter a loop.
    LoopAgain {
        begin: JumpTarget,
    },

    /// The next instruction is a "1Char" instruction which always matches one
    /// character. Attempt to match it [min, max] times.
    Loop1CharBody {
        min_iters: usize,
        max_iters: usize,
        greedy: bool,
        /// Admits the positions where the instruction after the body may match.
        continuation_check: QuickCheckId,
        /// Earlier exits cannot match because the body and continuation start disjointly.
        disjoint_exit: bool,
        /// The body's ASCII characters, for loops that read forwards.
        ascii_scan: Option<AsciiScan>,
    },

    /// Set the IP to a new value.
    Jump {
        target: JumpTarget,
    },

    /// The next instruction is the primary branch.
    /// If it fails to match, jump to secondary.
    Alt {
        secondary: JumpTarget,
    },

    /// An `Alt` that reads forwards, with the later `Alt`s its secondary branches
    /// form a chain with. The switch at `index` picks the branches worth trying.
    Switch {
        secondary: JumpTarget,
        index: u32,
    },

    /// Enter a capture group.
    BeginCaptureGroup(CaptureGroupID),

    /// Exit a capture group.
    EndCaptureGroup(CaptureGroupID),

    /// Clear a capture group.
    ResetCaptureGroup(CaptureGroupID),

    /// Perform a backreference match.
    BackRef {
        group: u32,
        icase: bool,
    },

    /// Match the next character against the bracket contents, stored at the given index in the CompiledRegex.
    Bracket(usize),

    /// A simple bitmap bracket for ASCII.
    /// It contains a bitmap of the range [0, 127].
    AsciiBracket(AsciiBitmap),

    /// Perform a lookahead assertion.
    Lookahead {
        negate: bool,
        start_group: CaptureGroupID,
        end_group: CaptureGroupID,
        continuation: JumpTarget,
        /// Admits the positions where the body may match.
        body_check: QuickCheckId,
        /// The body has no captures to restore and the assertion itself runs forwards,
        /// so the body can run in the enclosing match's loop, ending at `LookaheadGoal`.
        inline: bool,
    },

    /// Perform a lookbehind assertion.
    Lookbehind {
        negate: bool,
        start_group: CaptureGroupID,
        end_group: CaptureGroupID,
        continuation: JumpTarget,
    },

    /// \w or \W word boundaries.
    WordBoundary {
        invert: bool,
    },

    /// \w or \W word boundaries in Unicode case-insensitive mode.
    /// This considers characters that fold to ASCII word chars as word chars,
    /// per ES9 21.2.2.6.1.
    WordBoundaryUnicodeICase {
        invert: bool,
    },

    /// Match any of the contained chars
    /// There is no length field; characters are simply duplicated as necessary.
    CharSet([u32; MAX_CHAR_SET_LENGTH]),

    /// Match the next byte against some possibilities.
    ByteSet2(ByteArraySet<[u8; 2]>),
    ByteSet3(ByteArraySet<[u8; 3]>),
    ByteSet4(ByteArraySet<[u8; 4]>),

    /// Match a sequence of literal bytes.
    ByteSeq1([u8; 1]),
    ByteSeq2([u8; 2]),
    ByteSeq3([u8; 3]),
    ByteSeq4([u8; 4]),
    ByteSeq5([u8; 5]),
    ByteSeq6([u8; 6]),
    ByteSeq7([u8; 7]),
    ByteSeq8([u8; 8]),
    ByteSeq9([u8; 9]),
    ByteSeq10([u8; 10]),
    ByteSeq11([u8; 11]),
    ByteSeq12([u8; 12]),
    ByteSeq13([u8; 13]),
    ByteSeq14([u8; 14]),
    ByteSeq15([u8; 15]),
    ByteSeq16([u8; 16]),

    /// An instruction that always fails, which may be produced in weird cases
    /// like an inverted bracket which matches everything.
    JustFail,
}

/// The peeled prefix start predicate.
/// This is a fast way of locating the first potential match.
#[derive(Debug, Clone)]
pub enum StartPredicate {
    /// May match an arbitrary sequence.
    Arbitrary,

    /// Look for the first instance of any of the given bytes.
    ByteSet1([u8; 1]),
    ByteSet2([u8; 2]),
    ByteSet3([u8; 3]),

    /// Look for a byte sequence.
    ByteSeq(Box<memmem::Finder<'static>>),

    /// Look for a byte which matches the bitmap.
    ByteBracket(ByteBitmap),

    /// The regex is anchored to the start of the line/string.
    /// This avoids string searching entirely and only tries matching at the beginning.
    StartAnchored,

    /// Every match contains a literal a bounded number of code units after its start.
    InnerLiteral(Box<InnerLiteral>),
}

/// A literal that every match contains between `min_offset` and `max_offset` code
/// units after its start. Only non-Unicode patterns have one, where each character
/// the pattern consumes is exactly one code unit. Its units are `Char` nodes, which
/// the matcher compares exactly even under ignore-case: folding expands a character
/// with case variants into a character set instead.
#[derive(Debug, Clone)]
pub struct InnerLiteral {
    pub units: Box<[u16]>,
    /// The same literal for byte inputs, when every unit is ASCII.
    pub ascii: Option<memmem::Finder<'static>>,
    pub min_offset: usize,
    pub max_offset: usize,
}

impl StartPredicate {
    /// Only the first byte is needed for a conservative scalar-position filter.
    pub(crate) fn first_byte_bitmap(&self) -> Option<ByteBitmap> {
        let bytes: &[u8] = match self {
            Self::ByteSet1(bytes) => bytes,
            Self::ByteSet2(bytes) => bytes,
            Self::ByteSet3(bytes) => bytes,
            Self::ByteSeq(bytes) => bytes.needle().get(..1)?,
            Self::ByteBracket(bitmap) => return Some(*bitmap),
            Self::Arbitrary | Self::StartAnchored | Self::InnerLiteral(_) => return None,
        };
        Some(ByteBitmap::new(bytes))
    }
}

#[derive(Debug, Clone)]
pub struct CompiledRegex {
    // Sequence of instructions.
    pub insns: Vec<Insn>,

    // The bracket contents, indexed by the value of the `Bracket` instruction.
    pub brackets: Vec<Bracket>,

    // Predicate to rapidly find the first potential match.
    pub start_pred: StartPredicate,

    // ASCII units that every successful consuming path ends with at input end.
    pub end_literal: Box<[u8]>,

    // The ASCII characters of an unbounded loop that opens the program. A match that
    // fails from the start of a run of them fails from every start inside it, because
    // the loop could have reached every place where the later one leaves it.
    pub start_run: Option<AsciiScan>,

    // Number of loops, used to populate loop data.
    pub loops: u32,

    // Number of capture groups, used to populate capture group data.
    pub groups: u32,

    // A list of capture group names. This is either:
    //   - Empty, if there were no named capture groups.
    //   - A list of names with length `groups`, corresponding to the capture
    //     group names in order. Groups without names have an empty string.
    pub group_names: crate::types::GroupNames,

    // Flags controlling matching.
    pub flags: api::Flags,

    // Quick checks, indexed by the instructions that carry them.
    pub quick_checks: Vec<QuickCheck>,

    // The switches, indexed by the instructions that carry them.
    pub switches: Vec<Switch>,

    // The quick check of the program entry, for searches that try one position.
    pub start_check: QuickCheckId,
}
