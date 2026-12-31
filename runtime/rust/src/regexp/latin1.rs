use super::{dfa::WholeInputDfa, scalar::scalar_set};
use alloc::{boxed::Box, rc::Rc, vec, vec::Vec};
use regress::ir::{AnchorType, Node};

const MAX_PATHS: usize = 12;
const MAX_WINDOW: i8 = 12;
const MAX_DEPTH: usize = 24;
const MAX_WINDOW_VISITS: usize = 160;
const MAX_FILTER_SUBJECT: usize = 128;
const FILTER_MISS_BUDGET: u8 = 16;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Bytes([u8; 32]);

impl Bytes {
    const ALL: Self = Self([u8::MAX; 32]);

    fn from_node(node: &Node) -> Option<Self> {
        let mut bytes = Self::default();
        if let Node::CharSet(points) = node {
            for byte in points.iter().filter_map(|&point| u8::try_from(point).ok()) {
                bytes.0[usize::from(byte >> 3)] |= 1 << (byte & 7);
            }
            return Some(bytes);
        }
        for (start, end) in scalar_set(node, 0)? {
            for byte in start..=end.min(255) {
                bytes.0[(byte >> 3) as usize] |= 1 << (byte & 7);
            }
        }
        Some(bytes)
    }

    fn intersect(self, other: Self) -> Self {
        Self(core::array::from_fn(|i| self.0[i] & other.0[i]))
    }

    fn union(self, other: Self) -> Self {
        Self(core::array::from_fn(|i| self.0[i] | other.0[i]))
    }

    #[inline]
    fn contains(&self, byte: u8) -> bool {
        self.0[usize::from(byte >> 3)] & (1 << (byte & 7)) != 0
    }

    fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

#[derive(Clone, Debug)]
enum Check {
    Byte(Bytes),
    Start(bool),
    End(bool),
    Boundary(bool),
    Look { paths: Rc<[Path]>, negate: bool },
}

#[derive(Clone, Debug)]
struct Test {
    offset: i8,
    check: Check,
}

impl Test {
    fn holds(&self, subject: &[u8], position: usize) -> bool {
        let Some(at) = position.checked_add_signed(isize::from(self.offset)) else {
            return false;
        };
        match &self.check {
            Check::Byte(bytes) => subject.get(at).is_some_and(|&byte| bytes.contains(byte)),
            Check::Start(multiline) => {
                at == 0
                    || (*multiline && at > 0 && matches!(subject.get(at - 1), Some(b'\r' | b'\n')))
            }
            Check::End(multiline) => {
                at == subject.len()
                    || (*multiline && matches!(subject.get(at), Some(b'\r' | b'\n')))
            }
            Check::Boundary(invert) => {
                let word = |byte: &u8| byte.is_ascii_alphanumeric() || *byte == b'_';
                let left = at > 0 && subject.get(at - 1).is_some_and(word);
                let right = subject.get(at).is_some_and(word);
                (left != right) != *invert
            }
            Check::Look { paths, negate } => {
                paths.iter().any(|path| path.holds(subject, at)) != *negate
            }
        }
    }
}

#[derive(Clone, Debug)]
struct Path {
    tests: Vec<Test>,
    end: i8,
}

impl Path {
    fn holds(&self, subject: &[u8], position: usize) -> bool {
        self.tests.iter().all(|test| test.holds(subject, position))
    }
}

/// A window observes only existence. Its choices may be combined when no
/// capture survives and every accepted consuming path has the same extent.
struct Windows {
    visits: usize,
}

impl Windows {
    fn lower(&mut self, node: &Node, at: i8, backwards: bool, depth: usize) -> Option<Vec<Path>> {
        if at.abs() > MAX_WINDOW || depth >= MAX_DEPTH || self.visits == MAX_WINDOW_VISITS {
            return None;
        }
        self.visits += 1;
        let empty = || Path {
            tests: Vec::new(),
            end: at,
        };
        let single = |offset, check, end| {
            vec![Path {
                tests: vec![Test { offset, check }],
                end,
            }]
        };
        match node {
            Node::Empty | Node::Goal => Some(vec![empty()]),
            Node::Anchor {
                anchor_type,
                multiline,
            } => Some(single(
                at,
                match anchor_type {
                    AnchorType::StartOfLine => Check::Start(*multiline),
                    AnchorType::EndOfLine => Check::End(*multiline),
                },
                at,
            )),
            Node::WordBoundary { invert, .. } => Some(single(at, Check::Boundary(*invert), at)),
            Node::Cat(nodes) => {
                let mut paths = vec![empty()];
                for child in nodes {
                    paths = self.follow(paths, child, backwards, depth)?;
                }
                Some(paths)
            }
            Node::Alt(left, right) => {
                let mut paths = self.lower(left, at, backwards, depth + 1)?;
                paths.extend(self.lower(right, at, backwards, depth + 1)?);
                (paths.len() <= MAX_PATHS).then_some(paths)
            }
            Node::LookaroundAssertion {
                negate,
                backwards,
                start_group,
                end_group,
                contents,
            } if start_group == end_group => {
                let paths = self.lower(contents, 0, *backwards, depth + 1)?;
                Some(single(
                    at,
                    Check::Look {
                        paths: paths.into(),
                        negate: *negate,
                    },
                    at,
                ))
            }
            Node::Loop {
                loopee,
                quant,
                enclosed_groups,
            } if enclosed_groups.is_empty() => {
                let max = quant.max.filter(|max| *max <= 3)?;
                let mut paths = vec![empty()];
                let mut exits = Vec::new();
                for count in 0..=max {
                    if count >= quant.min {
                        exits.extend(paths.iter().cloned());
                        if exits.len() > MAX_PATHS {
                            return None;
                        }
                    }
                    if count < max {
                        paths = self.follow(paths, loopee, backwards, depth)?;
                    }
                }
                Some(exits)
            }
            Node::Char { .. }
            | Node::CharSet(_)
            | Node::Bracket(_)
            | Node::MatchAny
            | Node::MatchAnyExceptLineTerminator => {
                let bytes = Bytes::from_node(node)?;
                if bytes.is_empty() {
                    return Some(Vec::new());
                }
                let end = at + if backwards { -1 } else { 1 };
                Some(single(at.min(end), Check::Byte(bytes), end))
            }
            _ => None,
        }
    }

    fn follow(
        &mut self,
        paths: Vec<Path>,
        next: &Node,
        backwards: bool,
        depth: usize,
    ) -> Option<Vec<Path>> {
        let mut result = Vec::new();
        for path in paths {
            for mut tail in self.lower(next, path.end, backwards, depth + 1)? {
                let mut tests = path.tests.clone();
                tests.append(&mut tail.tests);
                if tests.len() > MAX_WINDOW as usize || result.len() == MAX_PATHS {
                    return None;
                }
                result.push(Path {
                    tests,
                    end: tail.end,
                });
            }
        }
        Some(result)
    }
}

#[derive(Debug)]
struct Guard {
    first: Bytes,
    tests: Box<[Test]>,
}

#[derive(Debug)]
struct Atom {
    first: Bytes,
    direct: Bytes,
    guarded: Box<[Guard]>,
}

impl Atom {
    fn compile(node: &Node) -> Option<Self> {
        let paths = Windows { visits: 0 }.lower(node, 0, false, 0)?;
        let mut first = Bytes::default();
        let mut direct = Bytes::default();
        let mut guarded = Vec::new();
        for path in paths {
            if path.end != 1 {
                return None;
            }
            let mut here = Bytes::ALL;
            let mut tests = Vec::new();
            for test in path.tests {
                match (test.offset, &test.check) {
                    (0, Check::Byte(bytes)) => here = here.intersect(*bytes),
                    _ => tests.push(test),
                }
            }
            if here.is_empty() {
                continue;
            }
            first = first.union(here);
            if tests.is_empty() {
                direct = direct.union(here);
            } else {
                guarded.push(Guard {
                    first: here,
                    tests: tests.into(),
                });
            }
        }
        Some(Self {
            first,
            direct,
            guarded: guarded.into(),
        })
    }

    #[inline]
    fn admits(&self, subject: &[u8], position: usize, byte: u8) -> bool {
        self.direct.contains(byte)
            || self.guarded.iter().any(|guard| {
                guard.first.contains(byte)
                    && guard.tests.iter().all(|test| test.holds(subject, position))
            })
    }

    fn search(&self, subject: &[u8], mut position: usize, sticky: bool) -> Option<usize> {
        if sticky {
            return subject
                .get(position)
                .filter(|&&byte| self.admits(subject, position, byte))
                .map(|_| position);
        }
        if self.first.is_empty() {
            return None;
        }
        loop {
            position += regress::find_byte(&self.first.0, true, &subject[position..])?;
            if self.guarded.is_empty() || self.admits(subject, position, subject[position]) {
                return Some(position);
            }
            position += 1;
        }
    }
}

#[derive(Debug)]
pub(super) struct Plan(Program);

#[derive(Debug)]
enum Program {
    Byte(Atom),
    Filter {
        dfa: WholeInputDfa,
        consecutive_fallbacks: u8,
    },
}

impl Plan {
    pub(super) fn compile(node: &Node, groups: usize) -> Option<Self> {
        if groups == 0 {
            if let Some(atom) = Atom::compile(node) {
                return Some(Self(Program::Byte(atom)));
            }
        }
        let dfa = WholeInputDfa::compile_latin1_filter(node)?;
        Some(Self(Program::Filter {
            dfa,
            consecutive_fallbacks: 0,
        }))
    }

    pub(super) fn search(
        &mut self,
        subject: &[u8],
        start: usize,
        sticky: bool,
        slots: &mut [i32],
    ) -> Option<i32> {
        match &mut self.0 {
            Program::Byte(atom) => {
                let Some(at) = atom.search(subject, start, sticky) else {
                    return Some(0);
                };
                slots[0] = at as i32;
                slots[1] = (at + 1) as i32;
                Some(1)
            }
            Program::Filter {
                dfa,
                consecutive_fallbacks,
            } => {
                // A positive answer leaves ordered captures and assertions for
                // the engine. Stop paying for a filter that seldom rules one out.
                if *consecutive_fallbacks == FILTER_MISS_BUDGET {
                    return None;
                }
                if start != 0 {
                    return Some(0);
                }
                if subject.len() > MAX_FILTER_SUBJECT {
                    return None;
                }
                if dfa.matches(subject) {
                    *consecutive_fallbacks += 1;
                    None
                } else {
                    *consecutive_fallbacks = 0;
                    Some(0)
                }
            }
        }
    }

    pub(super) fn exhausted(&self) -> bool {
        matches!(
            &self.0,
            Program::Filter {
                consecutive_fallbacks: FILTER_MISS_BUDGET,
                ..
            }
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use regress::{Flags, Regex, WideScratch};

    fn compare(source: &str, flags: Flags, complete: bool) {
        let re = Regex::with_flags(source, flags).unwrap();
        let syntax = Regex::parse(source.chars().map(u32::from), flags).unwrap();
        let mut plan = Plan::compile(&syntax.node, re.group_count()).expect(source);
        let mut scratch = WideScratch::default();
        let alphabet = *b"abc./:;*\r\n\x85\xff";
        let mut random = 0x3521_52af_u32;
        let mut rejected = false;

        for round in 0..4096 {
            let input: Vec<u8> = (0..round % 13)
                .map(|_| {
                    random = random.wrapping_mul(1664525).wrapping_add(1013904223);
                    alphabet[(random >> 16) as usize % alphabet.len()]
                })
                .collect();
            let subject: &[u8] = match round % 31 {
                0 => b"a/babc",
                1 => b"ccab",
                2 => b"q/abc/def;",
                _ => input.as_slice(),
            };
            let wide: Vec<_> = subject.iter().copied().map(u16::from).collect();
            for start in 0..=subject.len() {
                for sticky in [false, true] {
                    let mut capture = [-1; 64];
                    let verdict = plan.search(subject, start, sticky, &mut capture);
                    let mut expected = [-1; 64];
                    let found =
                        re.search_utf16(&wide, start, sticky, &mut scratch, 32768, &mut expected);

                    if complete {
                        assert_eq!(
                            verdict,
                            Some(i32::from(found)),
                            "{source} {subject:?} {start}"
                        );
                        if found {
                            assert_eq!(
                                &capture[..2],
                                &expected[..2],
                                "{source} {subject:?} {start}"
                            );
                        }
                    } else if let Some(count) = verdict {
                        assert_eq!(count, 0);
                        assert!(!found, "{source} {subject:?} {start}");
                        rejected |= start == 0;
                    }
                }
            }
        }
        assert!(complete || rejected, "{source}");
    }

    #[test]
    fn one_byte_search_agrees_with_general_execution_at_every_start() {
        for (source, flags) in [
            (r"[;:]|/(?=\*)", ""),
            (r"[^\x20-\xff]|\uD800(?!\uDC00)|(?:^|[^x])\uDC00", "u"),
            (r"(?<=ac?)[a-c]|[d]$(?!b)", "i"),
            (r"[a-c](?=(?:a|ab)c)|(?<!x)[;]", ""),
            (r"\b[a-c]|\Ba(?=[bc]{1,2})", "iu"),
            (r"\n|[;](?=$)|^:", "m"),
        ] {
            compare(source, Flags::from(flags), true);
        }
    }

    #[test]
    fn relaxed_whole_input_filter_cannot_reject_a_general_match() {
        for source in [
            r"^(?:(?:(?!(?:^|/)\.).)*?/)?((a)|(b))+c$",
            r"^(?:(?<one>a)(?=cd)c|(?<two>ab))$",
            r"^((?:[\s\S]*?(?=a))?b)(?:c|a*)$",
        ] {
            compare(source, Flags::default(), false);
        }
    }
}
