//! Building a formatter searches and decodes locale data, which costs far more than
//! formatting does, and programs format in loops with the same locale and options
//! (`toLocaleString("en-GB")`). A formatter never changes and owns no JavaScript
//! references, so each thread shares the last few it built.

use alloc::{boxed::Box, collections::VecDeque, rc::Rc};
use core::cell::RefCell;

const CAPACITY: usize = 16;

struct Entry<T> {
    texts: Box<[Box<[u8]>]>,
    codes: Box<[i32]>,
    value: Rc<T>,
}

/// The formatters of one kind by the texts and codes they were built from, the most
/// recent one last.
pub(crate) struct Recent<T>(RefCell<VecDeque<Entry<T>>>);

impl<T> Recent<T> {
    pub(crate) const fn new() -> Self {
        Self(RefCell::new(VecDeque::new()))
    }

    pub(crate) fn find(&self, texts: &[&[u8]], codes: &[i32]) -> Option<Rc<T>> {
        let mut entries = self.0.borrow_mut();
        let index = entries.iter().rposition(|entry| {
            *entry.codes == *codes && entry.texts.iter().map(|text| &**text).eq(texts.iter().copied())
        })?;
        if index + 1 != entries.len() {
            let entry = entries.remove(index)?;
            entries.push_back(entry);
        }
        entries.back().map(|entry| entry.value.clone())
    }

    pub(crate) fn find_or_build(
        &self,
        texts: &[&[u8]],
        codes: &[i32],
        build: impl FnOnce() -> Option<T>,
    ) -> Option<Rc<T>> {
        if let Some(value) = self.find(texts, codes) {
            return Some(value);
        }
        let value = Rc::new(build()?);
        let mut entries = self.0.borrow_mut();
        if entries.len() == CAPACITY {
            entries.pop_front();
        }
        entries.push_back(Entry {
            texts: texts.iter().map(|text| Box::from(*text)).collect(),
            codes: codes.into(),
            value: value.clone(),
        });
        Some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_formatters_used_last() {
        let recent = Recent::new();
        let build = |code: i32| *recent.find_or_build(&[b"en"], &[code], || Some(code)).unwrap();
        for code in 0..CAPACITY as i32 {
            build(code);
        }
        build(0);
        build(CAPACITY as i32);
        assert_eq!(recent.find(&[b"en"], &[0]).as_deref(), Some(&0));
        assert!(recent.find(&[b"en"], &[1]).is_none());
        assert!(recent.find(&[b"nl"], &[0]).is_none());
    }
}
