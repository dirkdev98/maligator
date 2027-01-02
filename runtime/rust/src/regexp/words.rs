use super::units::{Kinds, Starts};
use alloc::{boxed::Box, vec::Vec};
use regress::ir::{AnchorType, Node, Quantifier};

const PART: usize = 8;
const MAX_LENGTH: usize = 2 * PART;
const MAX_WORDS: usize = 64;

/// The words that a pattern such as `^(?:get|post)$` lists. Every one of them ends at the same
/// place and sets no captures, so choosing by length and one byte can't change the match.
#[derive(Debug)]
pub(super) struct Words {
    lengths: Box<[WordLength]>,
    words: Box<[[Part; 2]]>,
    starts: Starts,
}

/// The low nibble of one byte gives a range of words to compare with.
#[derive(Debug)]
struct WordLength {
    at: u8,
    ends: [u8; 17],
}

/// A byte `b` is the letter when `b | fold == byte`. The fold is 0, or 0x20 for a letter in both
/// cases, so a letter has one low nibble.
#[derive(Clone, Copy, Default)]
struct Letter {
    byte: u8,
    fold: u8,
}

/// Up to eight bytes to compare at once. The mask leaves out the folds.
#[derive(Debug, Clone, Copy, Default)]
struct Part {
    mask: u64,
    expected: u64,
}

impl Part {
    fn new(letters: &[Letter]) -> Self {
        let mut part = Self::default();
        for (at, letter) in letters.iter().enumerate() {
            part.mask |= u64::from(!letter.fold) << (8 * at);
            part.expected |= u64::from(letter.byte & !letter.fold) << (8 * at);
        }
        part
    }
}

fn letter(node: &Node) -> Option<Letter> {
    let set = Kinds::NONE.unit_of(node)?;
    let first = set.bytes().next()?;
    let last = set.bytes().last()?;
    match set.bytes().count() {
        1 => Some(Letter {
            byte: first,
            fold: 0,
        }),
        2 if first | 0x20 == last => Some(Letter {
            byte: last,
            fold: 0x20,
        }),
        _ => None,
    }
}

fn word(node: &Node) -> Option<Vec<Letter>> {
    match node {
        Node::Empty => Some(Vec::new()),
        Node::Cat(nodes) if nodes.len() <= MAX_LENGTH => nodes.iter().map(letter).collect(),
        Node::Cat(_) => None,
        _ => letter(node).map(|letter| [letter].into()),
    }
}

impl Words {
    pub(super) fn compile(syntax: &Node) -> Option<Self> {
        let Node::Cat(root) = syntax else { return None };
        let [Node::Cat(nodes), Node::Goal] = root.as_slice() else {
            return None;
        };
        let [Node::Anchor {
            anchor_type: AnchorType::StartOfLine,
            multiline: false,
        }, body, Node::Anchor {
            anchor_type: AnchorType::EndOfLine,
            multiline: false,
        }] = nodes.as_slice()
        else {
            return None;
        };
        let mut words = Vec::new();
        let mut rest = match body {
            Node::Loop {
                loopee,
                quant:
                    Quantifier {
                        min: 0,
                        max: Some(1),
                        ..
                    },
                enclosed_groups,
            } if enclosed_groups.is_empty() => {
                words.push(Vec::new());
                loopee.as_ref()
            }
            _ => body,
        };
        if !matches!(rest, Node::Alt(..)) {
            return None;
        }
        while let Node::Alt(first, others) = rest {
            words.push(word(first)?);
            rest = others;
        }
        words.push(word(rest)?);
        (words.len() <= MAX_WORDS).then(|| Self::new(&words))
    }

    fn new(words: &[Vec<Letter>]) -> Self {
        let longest = words.iter().map(Vec::len).max().unwrap_or(0);
        let nibble = |word: &[Letter], at: usize| {
            word.get(at)
                .map_or(0, |letter| usize::from(letter.byte & 15))
        };
        let mut starts = Starts {
            set: [0; 4],
            anchored: true,
            at_end: false,
        };
        for word in words {
            match word.first() {
                Some(letter) => {
                    for byte in [letter.byte, letter.byte & !letter.fold] {
                        starts.set[usize::from(byte) / 64] |= 1 << (byte % 64);
                    }
                }
                None => starts.at_end = true,
            }
        }
        let mut lengths = Vec::with_capacity(longest + 1);
        let mut parts = Vec::with_capacity(words.len());
        for length in 0..=longest {
            let mut these: Vec<&[Letter]> = words
                .iter()
                .map(Vec::as_slice)
                .filter(|word| word.len() == length)
                .collect();
            let spread = |&at: &usize| {
                let used = these
                    .iter()
                    .fold(0u16, |used, word| used | 1 << nibble(word, at));
                used.count_ones()
            };
            let at = (0..length).max_by_key(spread).unwrap_or(0);
            these.sort_by_key(|word| nibble(word, at));
            let ends = core::array::from_fn(|end| {
                let before = these.iter().filter(|word| nibble(word, at) < end).count();
                (parts.len() + before) as u8
            });
            parts.extend(these.iter().map(|word| {
                let (head, tail) = word.split_at(length.min(PART));
                [Part::new(head), Part::new(tail)]
            }));
            lengths.push(WordLength { at: at as u8, ends });
        }
        Self {
            lengths: lengths.into(),
            words: parts.into(),
            starts,
        }
    }

    pub(super) fn starts(&self) -> Starts {
        self.starts
    }

    #[inline]
    pub(super) fn lists(&self, text: &[u8]) -> bool {
        let Some(length) = self.lengths.get(text.len()) else {
            return false;
        };
        let nibble = text
            .get(usize::from(length.at))
            .map_or(0, |byte| usize::from(byte & 15));
        let (from, to) = (length.ends[nibble].into(), length.ends[nibble + 1].into());
        if from == to {
            return false;
        }
        let (head, tail) = text.split_at(text.len().min(PART));
        let (head, tail) = (pack(head), pack(tail));
        self.words[from..to].iter().any(|[first, last]| {
            head & first.mask == first.expected && tail & last.mask == last.expected
        })
    }
}

/// At most eight bytes as a number.
#[inline(always)]
fn pack(bytes: &[u8]) -> u64 {
    if let Some(all) = bytes.first_chunk::<8>() {
        return u64::from_le_bytes(*all);
    }
    // Four to seven bytes are two reads that overlap.
    if let (Some(head), Some(tail)) = (bytes.first_chunk::<4>(), bytes.last_chunk::<4>()) {
        let tail = u64::from(u32::from_le_bytes(*tail)) << (8 * (bytes.len() - 4));
        return u64::from(u32::from_le_bytes(*head)) | tail;
    }
    bytes
        .iter()
        .rev()
        .fold(0, |word, &byte| word << 8 | u64::from(byte))
}
