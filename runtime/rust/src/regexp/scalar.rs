use super::{code_point_complement, code_point_intersection, code_point_ranges, FastClass};
use alloc::{boxed::Box, vec, vec::Vec};
use regress::ir::{AnchorType, Node, Quantifier};

const MAX_RANGES: usize = 1024;
const MAX_ALTERNATIVE_DEPTH: usize = 32;

#[derive(Debug)]
pub(super) struct ScalarRun {
    units: FastClass,
    astral: Box<[(u32, u32)]>,
    min: usize,
    max: usize,
    anchored_end: bool,
}

impl ScalarRun {
    pub(super) fn compile(syntax: &Node) -> Option<(Self, bool)> {
        let Node::Cat(nodes) = syntax else {
            return None;
        };
        let [body, Node::Goal] = nodes.as_slice() else {
            return None;
        };
        let mut nodes = if let Node::Cat(nodes) = body {
            nodes.as_slice()
        } else {
            core::slice::from_ref(body)
        };
        let anchored_start = matches!(
            nodes.first(),
            Some(Node::Anchor {
                anchor_type: AnchorType::StartOfLine,
                multiline: false
            })
        );
        let anchored_end = matches!(
            nodes.last(),
            Some(Node::Anchor {
                anchor_type: AnchorType::EndOfLine,
                multiline: false
            })
        );
        nodes = &nodes[usize::from(anchored_start)..nodes.len() - usize::from(anchored_end)];
        let [body] = nodes else { return None };
        let (atom, min, max) = match body {
            Node::Loop {
                loopee,
                quant:
                    Quantifier {
                        min,
                        max,
                        greedy: true,
                    },
                enclosed_groups,
            } if enclosed_groups.is_empty() => (loopee.as_ref(), *min, max.unwrap_or(usize::MAX)),
            _ => (body, 1, 1),
        };
        if min > u16::MAX as usize || (!anchored_start && anchored_end) {
            return None;
        }
        let set = scalar_set(atom, 0)?;
        let units = FastClass::from_ranges(
            set.iter()
                .filter(|&&(first, _)| first <= 0xffff)
                .map(|&(first, last)| (first as u16, last.min(0xffff) as u16))
                .collect(),
            false,
        );
        let astral = set
            .iter()
            .filter(|&&(_, last)| last >= 0x10000)
            .map(|&(first, last)| (first.max(0x10000), last))
            .collect();
        Some((
            Self {
                units,
                astral,
                min,
                max,
                anchored_end,
            },
            anchored_start,
        ))
    }

    pub(super) fn find(
        &self,
        subject: &[u16],
        start: usize,
        single: bool,
    ) -> Option<(usize, usize)> {
        let mut position = start;
        loop {
            let mut end = position;
            let mut count = 0;
            while end < subject.len() && count < self.max {
                let (point, width) = scalar_at(subject, end);
                let member = if let Ok(unit) = u16::try_from(point) {
                    self.units.contains(unit)
                } else {
                    let range = self.astral.partition_point(|&(_, last)| last < point);
                    self.astral
                        .get(range)
                        .is_some_and(|&(first, _)| first <= point)
                };
                if !member {
                    break;
                }
                end += width;
                count += 1;
            }
            if count >= self.min && (!self.anchored_end || end == subject.len()) {
                return Some((position, end));
            }
            if single || end == subject.len() {
                return None;
            }
            // A failed run stopped before its minimum. No later start inside the
            // same run can have more members, so skip the entire run and its stopper.
            position = end + scalar_at(subject, end).1;
        }
    }
}

pub(super) fn scalar_at(subject: &[u16], at: usize) -> (u32, usize) {
    let lead = subject[at];
    if let (0xd800..=0xdbff, Some(trail @ 0xdc00..=0xdfff)) = (lead, subject.get(at + 1).copied()) {
        (
            0x10000 + ((u32::from(lead) - 0xd800) << 10) + (u32::from(trail) - 0xdc00),
            2,
        )
    } else {
        (u32::from(lead), 1)
    }
}

/// The validated engine IR has already resolved escapes, Unicode properties and
/// scoped flags. Only atoms that consume exactly one code point are admitted.
pub(super) fn scalar_set(node: &Node, depth: usize) -> Option<Vec<(u32, u32)>> {
    if depth >= MAX_ALTERNATIVE_DEPTH {
        return None;
    }
    let set = match node {
        Node::Char { c } => vec![(*c, *c)],
        Node::MatchAny => vec![(0, 0x10ffff)],
        Node::MatchAnyExceptLineTerminator => {
            vec![(0, 9), (11, 12), (14, 0x2027), (0x202a, 0x10ffff)]
        }
        Node::Bracket(bracket) => {
            let ranges = bracket.ranges();
            if ranges.len() > MAX_RANGES {
                return None;
            }
            let ranges: Vec<_> = ranges.collect();
            if bracket.invert {
                code_point_complement(&ranges)
            } else {
                ranges
            }
        }
        Node::Alt(left, right) => {
            let mut left = scalar_set(left, depth + 1)?;
            let right = scalar_set(right, depth + 1)?;
            left.extend(right);
            code_point_ranges(left)
        }
        Node::Cat(nodes) => {
            let (atom, assertions) = nodes.split_last()?;
            let mut set = scalar_set(atom, depth + 1)?;
            for assertion in assertions {
                let Node::LookaroundAssertion {
                    negate,
                    backwards: false,
                    contents,
                    start_group,
                    end_group,
                } = assertion
                else {
                    return None;
                };
                if start_group != end_group {
                    return None;
                }
                let tested = scalar_set(contents, depth + 1)?;
                let tested = if *negate {
                    code_point_complement(&tested)
                } else {
                    tested
                };
                set = code_point_intersection(&set, &tested);
            }
            set
        }
        _ => return None,
    };
    (set.len() <= MAX_RANGES).then_some(set)
}
