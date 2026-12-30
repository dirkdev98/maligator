use super::{FastBytePrefix, FastNode, FastPrefixUnit, SubjectUnit, FAST_PREFIX_LIMIT};
use alloc::{boxed::Box, vec::Vec};

const MAX_UNITS: usize = 2 * FAST_PREFIX_LIMIT;
const MAX_WORDS: usize = 64;

#[derive(Debug)]
pub(super) struct FastWords {
    lengths: Box<[WordLength]>,
    words: Box<[[FastBytePrefix; 2]]>,
}

/// The selected unit's low nibble indexes a range of packed comparisons. A case
/// fold always changes bit 5, so both forms of a word take the same branch.
#[derive(Debug)]
struct WordLength {
    unit: u8,
    ends: [u8; 17],
}

fn nibble(word: &[FastPrefixUnit], unit: usize) -> usize {
    word.get(unit).map_or(0, |item| (item.unit & 15) as usize)
}

impl FastWords {
    pub(super) fn compile(nodes: &[FastNode]) -> Option<Self> {
        let (alternatives, empty) = match nodes {
            [FastNode::Alternation { alternatives }, FastNode::End] => (alternatives, false),
            [FastNode::Group {
                body,
                optional: true,
                ..
            }, FastNode::End] => match body.as_ref() {
                [FastNode::Alternation { alternatives }] => (alternatives, true),
                _ => return None,
            },
            _ => return None,
        };
        if alternatives.len() + usize::from(empty) > MAX_WORDS {
            return None;
        }
        let mut words = Vec::with_capacity(alternatives.len() + usize::from(empty));
        let blank = FastPrefixUnit { unit: 0, fold: 0 };
        if empty {
            words.push((0, [blank; MAX_UNITS]));
        }
        let mut longest = 0;
        for alternative in alternatives.iter() {
            let mut word = [blank; MAX_UNITS];
            let mut len = 0;
            for node in alternative.body.iter() {
                match node {
                    FastNode::Literal(units) => {
                        let end = len + units.len();
                        for (out, &unit) in word.get_mut(len..end)?.iter_mut().zip(units.iter()) {
                            u8::try_from(unit).ok()?;
                            *out = FastPrefixUnit { unit, fold: 0 };
                        }
                        len = end;
                    }
                    FastNode::Repeat {
                        class,
                        min: 1,
                        max: 1,
                        ..
                    } => {
                        *word.get_mut(len)? = FastPrefixUnit::of_class(class)?;
                        len += 1;
                    }
                    _ => return None,
                }
            }
            words.push((len, word));
            longest = longest.max(len);
        }
        let mut lengths = Vec::with_capacity(longest + 1);
        let mut packed = Vec::with_capacity(words.len());
        for len in 0..=longest {
            let mut used = [0u16; MAX_UNITS];
            for (_, word) in words.iter().filter(|(width, _)| *width == len) {
                for (unit, mask) in used[..len].iter_mut().enumerate() {
                    *mask |= 1 << nibble(word, unit);
                }
            }
            let unit = used[..len]
                .iter()
                .enumerate()
                .max_by_key(|(_, mask)| mask.count_ones())
                .map_or(0, |(unit, _)| unit);
            let same_width = || words.iter().filter(|(width, _)| *width == len);
            let mut ends = [0; 17];
            ends[0] = packed.len() as u8;
            for (_, word) in same_width() {
                ends[nibble(word, unit) + 1] += 1;
            }
            for index in 1..ends.len() {
                ends[index] += ends[index - 1];
            }
            let mut next = ends;
            packed.resize(
                usize::from(next[16]),
                [FastBytePrefix::default(), FastBytePrefix::default()],
            );
            for (_, word) in same_width() {
                let slot = &mut next[nibble(word, unit)];
                let (head, tail) = word[..len].split_at(len.min(FAST_PREFIX_LIMIT));
                packed[usize::from(*slot)] = [FastBytePrefix::new(head), FastBytePrefix::new(tail)];
                *slot += 1;
            }
            lengths.push(WordLength {
                unit: unit as u8,
                ends,
            });
        }
        Some(Self {
            lengths: lengths.into(),
            words: packed.into(),
        })
    }

    #[inline]
    pub(super) fn matches<U: SubjectUnit>(&self, subject: &[U]) -> bool {
        let Some(length) = self.lengths.get(subject.len()) else {
            return false;
        };
        let nibble = subject
            .get(usize::from(length.unit))
            .map_or(0, |unit| (unit.code_unit() & 15) as usize);
        let candidates =
            &self.words[usize::from(length.ends[nibble])..usize::from(length.ends[nibble + 1])];
        if candidates.is_empty() {
            return false;
        }
        let (head, tail) = subject.split_at(subject.len().min(FAST_PREFIX_LIMIT));
        let (Some(head), Some(tail)) = (pack(head), pack(tail)) else {
            return false;
        };
        candidates.iter().any(|[first, last]| {
            head & first.mask == first.expected && tail & last.mask == last.expected
        })
    }
}

#[inline(always)]
fn pack<U: SubjectUnit>(units: &[U]) -> Option<u64> {
    if let Some(word) = U::prefix_word(units) {
        return Some(word);
    }
    let mut bytes = [0; FAST_PREFIX_LIMIT];
    for (byte, unit) in bytes.iter_mut().zip(units) {
        *byte = u8::try_from(unit.code_unit()).ok()?;
    }
    Some(u64::from_le_bytes(bytes))
}
