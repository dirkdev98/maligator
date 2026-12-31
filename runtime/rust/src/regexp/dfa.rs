use super::scalar::{scalar_at, scalar_set};
use super::SubjectUnit;
use alloc::{boxed::Box, vec, vec::Vec};
use regress::ir::{AnchorType, Node};

const MAX_INSTRUCTIONS: usize = 128;
const MAX_STATES: usize = 64;
const MAX_SYMBOLS: usize = 96;
const DEAD: u8 = u8::MAX;

type Ranges = Vec<(u32, u32)>;

#[derive(Debug)]
pub(super) struct WholeInputDfa {
    bytes: Box<[u8; 256]>,
    edges: Box<[u32]>,
    transitions: Box<[u8]>,
    accepting: u64,
}

/// These states have no observable captures and only accept at end of input.
/// A lookahead of one scalar is an epsilon edge that tests the current symbol.
enum Nfa {
    Accept,
    Fork(u8, u8),
    Consume(u8, u8),
    Assert { class: u8, negate: bool, next: u8 },
}

struct Builder {
    instructions: Vec<Nfa>,
    classes: Vec<Ranges>,
    assertions: usize,
    latin1_filter: bool,
    relaxed: bool,
}

impl Builder {
    fn add(&mut self, instruction: Nfa) -> Option<u8> {
        let at = self.instructions.len();
        if at == MAX_INSTRUCTIONS {
            return None;
        }
        self.instructions.push(instruction);
        Some(at as u8)
    }

    fn class(&mut self, mut ranges: Ranges) -> Option<u8> {
        if self.latin1_filter {
            ranges.retain(|&(first, _)| first <= 255);
            for (_, last) in &mut ranges {
                *last = (*last).min(255);
            }
        }
        if ranges.len() >= MAX_SYMBOLS {
            return None;
        }
        if let Some(index) = self.classes.iter().position(|class| *class == ranges) {
            return Some(index as u8);
        }
        let index = u8::try_from(self.classes.len()).ok()?;
        self.classes.push(ranges);
        Some(index)
    }

    fn lower(&mut self, syntax: &Node, next: u8, depth: usize) -> Option<u8> {
        if depth == 32 {
            return None;
        }
        match syntax {
            Node::Empty => Some(next),
            Node::Cat(nodes) => nodes
                .iter()
                .rev()
                .try_fold(next, |next, node| self.lower(node, next, depth + 1)),
            Node::Alt(left, right) => {
                let left = self.lower(left, next, depth + 1)?;
                let right = self.lower(right, next, depth + 1)?;
                self.add(Nfa::Fork(left, right))
            }
            Node::CaptureGroup { contents, .. } if self.latin1_filter => {
                self.relaxed = true;
                self.lower(contents, next, depth + 1)
            }
            Node::LookaroundAssertion { .. } | Node::Anchor { .. } | Node::WordBoundary { .. }
                if self.latin1_filter =>
            {
                self.relaxed = true;
                Some(next)
            }
            Node::Loop {
                loopee,
                quant,
                enclosed_groups,
            } if (enclosed_groups.is_empty() || self.latin1_filter) && quant.min <= 4 => {
                let mut next = next;
                if let Some(max) = quant.max {
                    if max > 4 {
                        return None;
                    }
                    let end = next;
                    for _ in quant.min..max {
                        let body = self.lower(loopee, next, depth + 1)?;
                        next = self.add(Nfa::Fork(body, end))?;
                    }
                } else {
                    let loop_entry = self.add(Nfa::Accept)?;
                    let body = self.lower(loopee, loop_entry, depth + 1)?;
                    self.instructions[usize::from(loop_entry)] = Nfa::Fork(body, next);
                    next = loop_entry;
                }
                for _ in 0..quant.min {
                    next = self.lower(loopee, next, depth + 1)?;
                }
                Some(next)
            }
            Node::LookaroundAssertion {
                negate,
                backwards: false,
                contents,
                start_group,
                end_group,
            } if start_group == end_group => {
                let class = self.class(scalar_set(contents, 0)?)?;
                self.assertions += 1;
                self.add(Nfa::Assert {
                    class,
                    negate: *negate,
                    next,
                })
            }
            atom => {
                let class = self.class(scalar_set(atom, 0)?)?;
                self.add(Nfa::Consume(class, next))
            }
        }
    }

    fn edges(&self) -> Option<Vec<u32>> {
        let mut edges = vec![0];
        for class in &self.classes {
            for &(first, last) in class {
                for edge in [first, last + 1] {
                    if edge <= 0x10ffff && !edges.contains(&edge) {
                        if edges.len() == MAX_SYMBOLS {
                            return None;
                        }
                        edges.push(edge);
                    }
                }
            }
        }
        edges.sort_unstable();
        Some(edges)
    }

    fn step(&self, mut pending: u128, members: u128) -> (u128, bool) {
        let mut visited = 0;
        let mut next = 0;
        let mut accepting = false;
        while pending != 0 {
            let at = pending.trailing_zeros() as usize;
            let bit = 1u128 << at;
            pending &= !bit;
            if visited & bit != 0 {
                continue;
            }
            visited |= bit;
            match self.instructions[at] {
                Nfa::Accept => accepting = true,
                Nfa::Fork(left, right) => pending |= (1u128 << left) | (1u128 << right),
                Nfa::Consume(class, to) => {
                    if members & (1u128 << class) != 0 {
                        next |= 1u128 << to;
                    }
                }
                Nfa::Assert {
                    class,
                    negate,
                    next,
                } => {
                    if (members & (1u128 << class) != 0) != negate {
                        pending |= 1u128 << next;
                    }
                }
            }
        }
        (next, accepting)
    }
}

impl WholeInputDfa {
    pub(super) fn compile(syntax: &Node) -> Option<Self> {
        Self::build(syntax, false)
    }

    /// The absolute endpoints still hold when captures and internal assertions
    /// are erased. A rejected projection therefore cannot conceal an engine hit.
    pub(super) fn compile_latin1_filter(syntax: &Node) -> Option<Self> {
        Self::build(syntax, true)
    }

    fn build(syntax: &Node, latin1_filter: bool) -> Option<Self> {
        let Node::Cat(root) = syntax else { return None };
        let [Node::Cat(nodes), Node::Goal] = root.as_slice() else {
            return None;
        };
        let [Node::Anchor {
            anchor_type: AnchorType::StartOfLine,
            multiline: false,
        }, body @ .., Node::Anchor {
            anchor_type: AnchorType::EndOfLine,
            multiline: false,
        }] = nodes.as_slice()
        else {
            return None;
        };
        let mut builder = Builder {
            instructions: vec![Nfa::Accept],
            classes: Vec::new(),
            assertions: 0,
            latin1_filter,
            relaxed: false,
        };
        let entry = body
            .iter()
            .rev()
            .try_fold(0, |next, node| builder.lower(node, next, 0))?;
        if if latin1_filter {
            !builder.relaxed
        } else {
            builder.assertions == 0
        } {
            return None;
        }
        let edges = builder.edges()?;
        let members: Vec<u128> = edges
            .iter()
            .map(|&point| {
                builder
                    .classes
                    .iter()
                    .enumerate()
                    .fold(0, |mask, (index, class)| {
                        let range = class.partition_point(|&(_, last)| last < point);
                        mask | (u128::from(
                            class.get(range).is_some_and(|&(first, _)| first <= point),
                        ) << index)
                    })
            })
            .collect();
        let mut states = vec![1u128 << entry];
        let mut transitions = Vec::new();
        let mut accepting = 0;
        let mut state = 0;
        while state < states.len() {
            let current = states[state];
            if builder.step(current, 0).1 {
                accepting |= 1u64 << state;
            }
            for &members in &members {
                let (next, _) = builder.step(current, members);
                if next == 0 {
                    transitions.push(DEAD);
                } else if let Some(target) = states.iter().position(|&bits| bits == next) {
                    transitions.push(target as u8);
                } else {
                    if states.len() == MAX_STATES {
                        return None;
                    }
                    transitions.push(states.len() as u8);
                    states.push(next);
                }
            }
            state += 1;
        }
        let mut bytes = Box::new([0; 256]);
        for (byte, symbol) in bytes.iter_mut().enumerate() {
            *symbol = (edges.partition_point(|&first| first <= byte as u32) - 1) as u8;
        }
        Some(Self {
            bytes,
            edges: edges.into(),
            transitions: transitions.into(),
            accepting,
        })
    }

    pub(super) fn matches<U: SubjectUnit>(&self, subject: &[U]) -> bool {
        let mut state = 0;
        let mut at = 0;
        while at < subject.len() {
            let (point, width) = scalar_at(subject, at);
            let symbol = if let Ok(byte) = u8::try_from(point) {
                usize::from(self.bytes[usize::from(byte)])
            } else {
                self.edges.partition_point(|&first| first <= point) - 1
            };
            state = self.transitions[usize::from(state) * self.edges.len() + symbol];
            if state == DEAD {
                return false;
            }
            at += width;
        }
        self.accepting & (1u64 << state) != 0
    }
}
