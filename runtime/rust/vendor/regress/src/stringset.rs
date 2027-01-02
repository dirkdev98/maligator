//! Alternatives between strings, as a tree of what they have in common.

use crate::{
    codepointset::{CodePoint, CodePointSet},
    ir::{Node, make_alt, make_cat},
    types::BracketContents,
    unicode,
};
#[cfg(not(feature = "std"))]
use alloc::{boxed::Box, vec, vec::Vec};

/// A place inside the strings: whether one ends there, and the next place per code point.
#[derive(Default, PartialEq, Eq)]
struct Place {
    ends: bool,
    ways: Vec<(CodePoint, usize)>,
}

/// The places, each after those it goes on to. Strings that end alike share them.
struct Places {
    places: Vec<Place>,
    /// The last place per hash, and for each place the one before it with the same hash, as its
    /// index past one. A map type would be the only one of its kind in the program.
    last: [usize; 1024],
    earlier: Vec<usize>,
}

impl Places {
    fn add(&mut self, place: Place) -> usize {
        let mix = |hash: usize, part: usize| (hash ^ part).wrapping_mul(0x9e37_79b1);
        let hash = place
            .ways
            .iter()
            .fold(place.ends.into(), |hash, &(cp, next)| {
                mix(mix(hash, cp as usize), next)
            });
        let last = &mut self.last[(hash >> 7) % 1024];
        let mut at = *last;
        while at != 0 {
            if self.places[at - 1] == place {
                return at - 1;
            }
            at = self.earlier[at - 1];
        }
        self.places.push(place);
        self.earlier.push(*last);
        *last = self.places.len();
        *last - 1
    }

    /// The code points that go on to the same place together, with that place.
    fn groups(&self, place: &Place) -> Vec<(CodePointSet, usize)> {
        let mut groups: Vec<(CodePointSet, usize)> = Vec::new();
        for &(cp, next) in &place.ways {
            match groups.iter_mut().find(|group| group.1 == next) {
                Some((cps, _)) => cps.add_one(cp),
                None => {
                    let mut cps = CodePointSet::new();
                    cps.add_one(cp);
                    groups.push((cps, next));
                }
            }
        }
        groups
    }

    fn node(&self, mut at: usize, icase: bool, backwards: bool) -> Node {
        let mut parts = Vec::new();
        loop {
            let place = &self.places[at];
            let mut groups = self.groups(place);
            if !place.ends && groups.len() == 1 {
                let (cps, next) = groups.remove(0);
                parts.push(one_of(cps, icase));
                at = next;
                continue;
            }
            let mut ways = Vec::with_capacity(groups.len() + 1);
            for (cps, next) in groups {
                let mut way = vec![one_of(cps, icase), self.node(next, icase, backwards)];
                if backwards {
                    way.reverse();
                }
                ways.push(make_cat(way));
            }
            if place.ends {
                ways.push(Node::Empty);
            }
            parts.push(make_alt(ways));
            break;
        }
        if backwards {
            parts.reverse();
        }
        make_cat(parts)
    }
}

fn one_of(cps: CodePointSet, icase: bool) -> Node {
    Node::Bracket(BracketContents {
        invert: false,
        cps: if icase {
            unicode::add_icase_code_points(cps, true)
        } else {
            cps
        },
    })
}

/// A node for the longest of `strings` at a position, and after that for each shorter one. With
/// `icase` they have to be folded, so that no two of them match the same text. `backwards` is
/// for a lookbehind, where the longest one is found from its end.
pub(crate) fn longest_of(mut strings: Vec<Box<[CodePoint]>>, icase: bool, backwards: bool) -> Node {
    if backwards {
        strings.iter_mut().for_each(|string| string.reverse());
    }
    strings.sort_unstable();
    let mut places = Places {
        places: Vec::new(),
        last: [0; 1024],
        earlier: Vec::new(),
    };
    // The places on the way through the last string, which still get ways.
    let mut open = vec![Place::default()];
    let mut last: &[CodePoint] = &[];
    let close = |places: &mut Places, open: &mut Vec<Place>, last: &[CodePoint], to: usize| {
        for &cp in last[to..].iter().rev() {
            let place = open.pop().expect("a string has a place per code point");
            let next = places.add(place);
            open.last_mut()
                .expect("the first place stays")
                .ways
                .push((cp, next));
        }
    };
    for string in &strings {
        let shared = last
            .iter()
            .zip(string.iter())
            .take_while(|(a, b)| a == b)
            .count();
        close(&mut places, &mut open, last, shared);
        open.resize_with(string.len() + 1, Place::default);
        open[string.len()].ends = true;
        last = string;
    }
    close(&mut places, &mut open, last, 0);
    let first = places.add(open.pop().expect("the first place stays"));
    places.node(first, icase, backwards)
}
