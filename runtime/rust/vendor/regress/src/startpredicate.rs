//! Support for quickly finding potential match locations.
use crate::bytesearch::ByteBitmap;
use crate::codepointset;
use crate::insn::{InnerLiteral, StartPredicate};
use crate::ir;
use crate::ir::Node;
use crate::util::{add_utf8_first_bytes_to_bitmap, utf8_first_byte};
#[cfg(not(feature = "std"))]
use alloc::{boxed::Box, vec::Vec};
use memchr::memmem;

/// Check if a node is anchored to the start of the line/string.
/// Returns true if the node begins with a StartOfLine anchor.
fn is_start_anchored(n: &Node) -> bool {
    match n {
        Node::Anchor {
            anchor_type: ir::AnchorType::StartOfLine,
            multiline,
        } => !multiline,
        Node::Cat(nodes) => {
            // For concatenation, check if the first node is start-anchored
            nodes.first().is_some_and(is_start_anchored)
        }
        Node::CaptureGroup { contents, .. } => is_start_anchored(contents),
        // For alternation, both arms must be start-anchored
        Node::Alt(left, right) => is_start_anchored(left) && is_start_anchored(right),
        // Other nodes are not anchored
        _ => false,
    }
}

/// Convert the code point set to a first-byte bitmap.
/// That is, make a list of all of the possible first bytes of every contained
/// code point, and store that in a bitmap.
fn cps_to_first_byte_bitmap(input: &codepointset::CodePointSet) -> Box<ByteBitmap> {
    let mut bitmap = Box::<ByteBitmap>::default();
    for iv in input.intervals() {
        add_utf8_first_bytes_to_bitmap(*iv, &mut bitmap);
    }
    bitmap
}

/// The "IR" for a start predicate.
enum AbstractStartPredicate {
    /// No predicate.
    Arbitrary,

    /// Sequence of non-empty bytes.
    Sequence(Vec<u8>),

    /// Set of bytes.
    Set(Box<ByteBitmap>),
}

impl AbstractStartPredicate {
    /// \return the disjunction of two predicates.
    /// That is, a predicate that matches x OR y.
    fn disjunction(x: Self, y: Self) -> Self {
        match (x, y) {
            (Self::Arbitrary, _) => Self::Arbitrary,
            (_, Self::Arbitrary) => Self::Arbitrary,

            (Self::Sequence(s1), Self::Sequence(s2)) => {
                // Compute the length of the shared prefix.
                let shared_len = s1.iter().zip(s2.iter()).take_while(|(a, b)| a == b).count();
                debug_assert!(s1[..shared_len] == s2[..shared_len]);
                if shared_len > 0 {
                    // Use the shared prefix.
                    Self::Sequence(s1[..shared_len].to_vec())
                } else {
                    // Use a set of their first byte.
                    Self::Set(Box::new(ByteBitmap::new(&[s1[0], s2[0]])))
                }
            }

            (Self::Set(mut s1), Self::Set(s2)) => {
                s1.bitor(s2.as_ref());
                Self::Set(s1)
            }

            (Self::Set(mut s1), Self::Sequence(s2)) => {
                // Add first byte to set.
                s1.set(s2[0]);
                Self::Set(s1)
            }

            (Self::Sequence(s1), Self::Set(mut s2)) => {
                s2.set(s1[0]);
                Self::Set(s2)
            }
        }
    }

    /// Resolve ourselves to a concrete start predicate.
    fn resolve_to_insn(self) -> StartPredicate {
        match self {
            Self::Arbitrary => StartPredicate::Arbitrary,
            Self::Sequence(vals) => match vals.len() {
                0 => StartPredicate::Arbitrary,
                1 => StartPredicate::ByteSet1([vals[0]]),
                _ => StartPredicate::ByteSeq(Box::new(memmem::Finder::new(&vals).into_owned())),
            },
            Self::Set(bm) => match bm.count_bits() {
                0 => StartPredicate::Arbitrary,
                1 => StartPredicate::ByteSet1(bm.as_array()),
                2 => StartPredicate::ByteSet2(bm.as_array()),
                3 => StartPredicate::ByteSet3(bm.as_array()),
                _ => StartPredicate::ByteBracket(*bm),
            },
        }
    }
}

/// Compute any start-predicate for a node..
/// If this returns None, then the instruction is conceptually zero-width (e.g.
/// lookahead assertion) and does not contribute to the predicate.
/// If this returns StartPredicate::Arbitrary, then there is no predicate.
fn compute_start_predicate(n: &Node) -> Option<AbstractStartPredicate> {
    let arbitrary = Some(AbstractStartPredicate::Arbitrary);
    match n {
        Node::ByteSequence(bytevec) => Some(AbstractStartPredicate::Sequence(bytevec.clone())),
        Node::ByteSet(bytes) => Some(AbstractStartPredicate::Set(Box::new(ByteBitmap::new(
            bytes,
        )))),

        Node::Empty => arbitrary,
        Node::Goal => arbitrary,
        Node::BackRef { .. } => arbitrary,

        Node::CharSet(chars) => {
            // Pick the first bytes out.
            let bytes = chars
                .iter()
                .map(|&c| utf8_first_byte(c))
                .collect::<Vec<_>>();
            Some(AbstractStartPredicate::Set(Box::new(ByteBitmap::new(
                &bytes,
            ))))
        }

        // StringSets come from TC39 "sequence properties" and are very rare - not worth optimizing.
        Node::StringSet { .. } => arbitrary,

        Node::Char { c } => Some(AbstractStartPredicate::Set(Box::new(ByteBitmap::new(&[
            utf8_first_byte(*c),
        ])))),

        // Cats return the first non-None value, if any.
        Node::Cat(nodes) => nodes.iter().filter_map(compute_start_predicate).next(),

        // MatchAny (aka .) is too common to do a fast prefix search for.
        Node::MatchAny => arbitrary,

        // MatchAnyExceptLineTerminator (aka .) is too common to do a fast prefix search for.
        Node::MatchAnyExceptLineTerminator => arbitrary,

        // TODO: can probably exploit some of these.
        Node::Anchor { .. } => arbitrary,
        Node::WordBoundary { .. } => arbitrary,

        // Capture groups delegate to their contents.
        Node::CaptureGroup { contents, .. } => compute_start_predicate(contents),

        // Zero-width assertions are one of the few instructions that impose no start predicate.
        Node::LookaroundAssertion { .. } => None,

        Node::Loop { loopee, quant, .. } => {
            // TODO: we could try to join two predicates if the loop were optional.
            if quant.min > 0 {
                compute_start_predicate(loopee)
            } else {
                arbitrary
            }
        }

        Node::Loop1CharBody { loopee, quant } => {
            // TODO: we could try to join two predicates if the loop were optional.
            if quant.min > 0 {
                compute_start_predicate(loopee)
            } else {
                arbitrary
            }
        }

        // This one is interesting - we compute the disjunction of the predicates of our two arms.
        Node::Alt(left, right) => {
            if let (Some(x), Some(y)) = (
                compute_start_predicate(left),
                compute_start_predicate(right),
            ) {
                Some(AbstractStartPredicate::disjunction(x, y))
            } else {
                // This indicates that one of our branches could match the empty string.
                arbitrary
            }
        }

        // Brackets get a bitmap.
        Node::Bracket(bc) => {
            // If our bracket is inverted, construct the set of code points not contained.
            let storage;
            let cps = if bc.invert {
                storage = bc.cps.inverted();
                &storage
            } else {
                &bc.cps
            };
            let bitmap = cps_to_first_byte_bitmap(cps);
            Some(AbstractStartPredicate::Set(bitmap))
        }
    }
}

/// The code units a node consumes outside Unicode mode, as a minimum and an
/// optional maximum. None means the analysis cannot see past the node: its width
/// depends on what an earlier group captured, on string sets, or on code points
/// that do not fit one unit. Lookarounds also stop it, so that literals are only
/// taken from the plain consuming path.
fn unit_width(n: &Node) -> Option<(usize, Option<usize>)> {
    match n {
        Node::Empty | Node::Anchor { .. } | Node::WordBoundary { .. } => Some((0, Some(0))),
        Node::Char { c } => (*c <= 0xFFFF).then_some((1, Some(1))),
        Node::CharSet(chars) => chars.iter().all(|&c| c <= 0xFFFF).then_some((1, Some(1))),
        Node::Bracket(_) | Node::MatchAny | Node::MatchAnyExceptLineTerminator => {
            Some((1, Some(1)))
        }
        Node::CaptureGroup { contents, .. } => unit_width(contents),
        Node::Cat(nodes) => nodes
            .iter()
            .try_fold((0usize, Some(0usize)), |(lo, hi), node| {
                let (node_lo, node_hi) = unit_width(node)?;
                let hi = match (hi, node_hi) {
                    (Some(hi), Some(node_hi)) => hi.checked_add(node_hi),
                    _ => None,
                };
                Some((lo.checked_add(node_lo)?, hi))
            }),
        Node::Alt(left, right) => {
            let (left_lo, left_hi) = unit_width(left)?;
            let (right_lo, right_hi) = unit_width(right)?;
            Some((
                left_lo.min(right_lo),
                left_hi.zip(right_hi).map(|(l, r)| l.max(r)),
            ))
        }
        Node::Loop { loopee, quant, .. } | Node::Loop1CharBody { loopee, quant } => {
            let (lo, hi) = unit_width(loopee)?;
            let hi = match (quant.max, hi) {
                (Some(max), Some(hi)) => max.checked_mul(hi),
                _ => None,
            };
            Some((quant.min.checked_mul(lo)?, hi))
        }
        Node::Goal
        | Node::BackRef { .. }
        | Node::LookaroundAssertion { .. }
        | Node::StringSet { .. }
        | Node::ByteSequence(_)
        | Node::ByteSet(_) => None,
    }
}

/// Find the longest run of literal characters in the top-level sequence whose
/// distance from the match start is bounded, for patterns whose own first
/// characters give no usable start predicate. Unicode modes are excluded: there a
/// character may span two code units and match starts must stay on code point
/// boundaries. Lone surrogates never join a literal.
fn inner_literal(re: &ir::Regex) -> Option<InnerLiteral> {
    if re.flags.unicode || re.flags.unicode_sets {
        return None;
    }
    let nodes = match &re.node {
        Node::Cat(nodes) => nodes.as_slice(),
        node => core::slice::from_ref(node),
    };
    let mut offset = (0usize, 0usize);
    let mut run: Vec<u16> = Vec::new();
    let mut run_offset = offset;
    let mut best: Option<(Vec<u16>, (usize, usize))> = None;
    let mut keep_longest = |run: &mut Vec<u16>, at: (usize, usize)| {
        if !run.is_empty()
            && best
                .as_ref()
                .is_none_or(|(units, _)| run.len() > units.len())
        {
            best = Some((core::mem::take(run), at));
        }
        run.clear();
    };
    for node in nodes {
        if let Node::Char { c } = node {
            if *c <= 0xFFFF && !(0xD800..=0xDFFF).contains(c) {
                if run.is_empty() {
                    run_offset = offset;
                }
                run.push(*c as u16);
                offset = (offset.0.checked_add(1)?, offset.1.checked_add(1)?);
                continue;
            }
        }
        keep_longest(&mut run, run_offset);
        let Some((lo, Some(hi))) = unit_width(node) else {
            break;
        };
        let (Some(min), Some(max)) = (offset.0.checked_add(lo), offset.1.checked_add(hi)) else {
            break;
        };
        offset = (min, max);
    }
    keep_longest(&mut run, run_offset);
    let (units, (min_offset, max_offset)) = best?;
    let ascii = units.iter().all(|&unit| unit < 0x80).then(|| {
        let bytes = units.iter().map(|&unit| unit as u8).collect::<Vec<_>>();
        memmem::Finder::new(&bytes).into_owned()
    });
    Some(InnerLiteral {
        units: units.into_boxed_slice(),
        ascii,
        min_offset,
        max_offset,
    })
}

/// A short literal directly before an input-end assertion can reject the whole
/// subject. Only the consuming path is walked, so an end assertion inside a
/// lookaround, an optional arm, or a repeated group cannot establish the fact.
pub fn end_literal(re: &ir::Regex) -> Box<[u8]> {
    const LIMIT: usize = 8;

    fn tail(node: &Node, anchored: &mut bool, reversed: &mut Vec<u8>) -> bool {
        match node {
            Node::Goal
            | Node::Empty
            | Node::WordBoundary { .. }
            | Node::LookaroundAssertion { .. } => true,
            Node::Anchor {
                anchor_type: ir::AnchorType::EndOfLine,
                multiline: false,
            } if reversed.is_empty() => {
                *anchored = true;
                true
            }
            Node::Cat(nodes) => nodes
                .iter()
                .rev()
                .all(|node| tail(node, anchored, reversed)),
            Node::CaptureGroup { contents, .. } => tail(contents, anchored, reversed),
            Node::Char { c } if *anchored && *c < 0x80 && reversed.len() < LIMIT => {
                reversed.push(*c as u8);
                true
            }
            Node::ByteSequence(bytes) if *anchored => {
                for &byte in bytes.iter().rev() {
                    if !byte.is_ascii() || reversed.len() == LIMIT {
                        return false;
                    }
                    reversed.push(byte);
                }
                true
            }
            _ => false,
        }
    }

    if re.flags.no_opt {
        return Box::new([]);
    }
    let mut reversed = Vec::new();
    let mut anchored = false;
    tail(&re.node, &mut anchored, &mut reversed);
    if reversed.len() < 2 {
        return Box::new([]);
    }
    reversed.reverse();
    reversed.into_boxed_slice()
}

/// \return the start predicate for a Regex.
pub fn predicate_for_re(re: &ir::Regex) -> StartPredicate {
    // Check if the regex is anchored to the start - if so, we can optimize
    // by avoiding string searching entirely. However, only do this when
    // multiline mode is disabled, since in multiline mode ^ can match
    // at the beginning of any line, not just the string start.
    if is_start_anchored(&re.node) && !re.flags.multiline {
        return StartPredicate::StartAnchored;
    }

    match compute_start_predicate(&re.node)
        .unwrap_or(AbstractStartPredicate::Arbitrary)
        .resolve_to_insn()
    {
        StartPredicate::Arbitrary => inner_literal(re)
            .map(|literal| StartPredicate::InnerLiteral(Box::new(literal)))
            .unwrap_or(StartPredicate::Arbitrary),
        predicate => predicate,
    }
}
