//! RegExp match primitives over the `regress` ECMAScript engine.
//!
//! This module lives in the `mal_rust` crate rather than a crate of its own
//! because two Rust `staticlib`s cannot be linked into one binary — each bundles
//! its own copy of the std panic runtime, producing duplicate symbols
//! (`rust_eh_personality`, `EMPTY_PANIC`). So the runtime's Rust FFI lives in a
//! single staticlib; this module is the regexp half. C ABI is `mal_regexp.h`.
//!
//! Design contract (same as the i18n half): the C runtime owns the JS protocol
//! (flag parsing, lastIndex, result-array shaping, the
//! Symbol.* protocol, `$`-substitution, the `d`-flag indices array). This module
//! exposes only flat match primitives. Patterns and subjects cross as UTF-16
//! (`*const u16` + len), matching MalString; offsets are u16 code-unit indices.
//!
//! Encoding: a `u`/`v` pattern matches over code points (`find_from_utf16`,
//! combining surrogate pairs); everything else over code units
//! (`find_from_ucs2`). Positions are code-unit indices in both. C selects single
//! or global execution and owns lastIndex; the matcher in `units` can fill a batch
//! of nonoverlapping matches. Sticky matches start at the supplied position.

use alloc::collections::VecDeque;
use alloc::rc::Rc;
use alloc::{boxed::Box, vec, vec::Vec};
use core::cell::{OnceCell, RefCell};

use regress::{Flags, Regex, WideScratch};

use crate::ffi::{nullable_slice, nullable_u16_slice};

mod units;
mod words;
use words::Words;

/// Ownership and execution contract mirrored by `mal_regexp.h`.
pub const MAL_REGEXP_ABI_VERSION: u32 = 22;

const EXEC_FAST: u32 = 1 << 0;
const EXEC_LATIN1: u32 = 1 << 1;
const EXEC_CACHE_HIT: u32 = 1 << 2;
const EXEC_CACHE_FILL: u32 = 1 << 3;

// Flag bits, mirrored by MAL_REGEXP_FLAG_* in mal_regexp.h.
const FLAG_IGNORE_CASE: u32 = 1 << 0; // i
const FLAG_MULTILINE: u32 = 1 << 1; // m
const FLAG_DOT_ALL: u32 = 1 << 2; // s
const FLAG_UNICODE: u32 = 1 << 3; // u
const FLAG_UNICODE_SETS: u32 = 1 << 4; // v
const FLAG_STICKY: u32 = 1 << 5; // y, execution only
const COMPILE_FLAGS: u32 =
    FLAG_IGNORE_CASE | FLAG_MULTILINE | FLAG_DOT_ALL | FLAG_UNICODE | FLAG_UNICODE_SETS;

const PATTERN_CACHE_CAPACITY: usize = 24;
/// Only a pattern that isn't among the built ones looks here, which costs less than a parse.
const PARSED_CACHE_CAPACITY: usize = 128;
const LATIN1_WIDE_RETAINED_UNITS: usize = 64 * 1024;
const FAST_CAPTURE_CAPACITY: usize = 31;
const FAST_CAPTURE_SLOTS: usize = (FAST_CAPTURE_CAPACITY + 1) * 2;
// The fast exec entries' callers size their buffers by MAL_REGEXP_FAST_CAPTURE_SLOTS.
const _: () = assert!(FAST_CAPTURE_SLOTS == 64);

/// What matches byte text without allocating.
enum Bytes {
    Words(Words),
    Units(units::Program),
}

/// A pattern with what matches it. Each part is made when a text first needs it: most patterns
/// only ever see byte text, and making one part takes as long as many searches.
struct BuiltPattern {
    pattern: Box<[u16]>,
    compile_flags: u32,
    /// The parsed pattern, until the general program takes it.
    syntax: RefCell<Option<Rc<regress::ir::Regex>>>,
    groups: usize,
    /// The index and name of each named group, in the order of the pattern.
    names: Box<[(usize, Box<str>)]>,
    /// None inside for a pattern that only the general program matches.
    bytes: OnceCell<Option<Bytes>>,
    /// The same for UTF-16 text.
    wide: OnceCell<Option<units::Program>>,
    general: OnceCell<Regex>,
    /// Where a match can begin, once `bytes` can tell.
    starts: OnceCell<Option<units::Starts>>,
}

impl BuiltPattern {
    fn new(pattern: &[u16], compile_flags: u32, syntax: regress::ir::Regex) -> Self {
        let mut groups = 0;
        let mut names = Vec::new();
        regress::ir::walk(false, false, &syntax.node, &mut |node, _| {
            if let regress::ir::Node::CaptureGroup { id, name, .. } = node {
                groups += 1;
                if let Some(name) = name {
                    names.push((usize::from(*id) + 1, name.as_str().into()));
                }
            }
        });
        // A lookbehind holds its parts back to front.
        names.sort_by_key(|&(index, _): &(usize, Box<str>)| index);
        Self {
            pattern: pattern.into(),
            compile_flags,
            syntax: RefCell::new(Some(Rc::new(syntax))),
            groups,
            names: names.into(),
            bytes: OnceCell::new(),
            wide: OnceCell::new(),
            general: OnceCell::new(),
            starts: OnceCell::new(),
        }
    }

    fn is(&self, pattern: &[u16], compile_flags: u32) -> bool {
        self.compile_flags == compile_flags && self.pattern.as_ref() == pattern
    }

    /// `u` and `v` patterns match over code points, everything else over code units.
    fn is_unicode(&self) -> bool {
        self.compile_flags & (FLAG_UNICODE | FLAG_UNICODE_SETS) != 0
    }

    fn parse(&self) -> regress::ir::Regex {
        parse_pattern(&self.pattern, self.compile_flags).expect("the pattern parsed before")
    }

    fn syntax(&self) -> Rc<regress::ir::Regex> {
        let mut kept = self.syntax.borrow_mut();
        kept.get_or_insert_with(|| Rc::new(self.parse())).clone()
    }

    #[inline(always)]
    fn bytes(&self) -> Option<&Bytes> {
        self.bytes.get_or_init(|| self.build_bytes()).as_ref()
    }

    #[cold]
    #[inline(never)]
    fn build_bytes(&self) -> Option<Bytes> {
        let syntax = self.syntax();
        Words::compile(&syntax.node)
            .map(Bytes::Words)
            .or_else(|| units::Program::compile(&syntax, units::Kinds::NONE).map(Bytes::Units))
    }

    /// None while nothing has needed the matcher for byte text. Every RegExp made from the same
    /// text asks again.
    fn starts(&self) -> Option<units::Starts> {
        let bytes = self.bytes.get()?;
        *self.starts.get_or_init(|| {
            Some(match bytes.as_ref()? {
                Bytes::Words(words) => words.starts(),
                Bytes::Units(program) => program.starts(),
            })
        })
    }

    #[inline(always)]
    fn wide(&self) -> Option<&units::Program> {
        self.wide.get_or_init(|| self.build_wide()).as_ref()
    }

    #[cold]
    #[inline(never)]
    fn build_wide(&self) -> Option<units::Program> {
        let syntax = self.syntax();
        let kinds = units::Kinds::of(&syntax.node, self.is_unicode())?;
        units::Program::compile(&syntax, kinds)
    }

    #[inline(always)]
    fn general(&self) -> &Regex {
        self.general.get_or_init(|| self.build_general())
    }

    #[cold]
    #[inline(never)]
    fn build_general(&self) -> Regex {
        // A program for units may still need it for itself.
        let kept = self.syntax.take().and_then(Rc::into_inner);
        Regex::from_syntax(kept.unwrap_or_else(|| self.parse()))
    }
}

/// Most recently used first. A pattern is in one of the two at most.
struct PatternCache {
    built: VecDeque<Rc<BuiltPattern>>,
    /// What `check_pattern` accepted and nothing has matched with yet. A module that defines
    /// many patterns before it uses any would otherwise parse them all a second time.
    parsed: VecDeque<Rc<BuiltPattern>>,
}

crate::thread_local! {
    /// RegExp construction is thread-confined by the runtime, so a small local
    /// cache avoids synchronization while bounding retained patterns.
    static PATTERN_CACHE: RefCell<PatternCache> =
        const { RefCell::new(PatternCache { built: VecDeque::new(), parsed: VecDeque::new() }) };
}

/// A compiled pattern plus its most recent match. The C runtime drives one exec
/// at a time on a single thread and fully consumes each result before issuing the
/// next exec, so retaining the last captures here lets wide capture buffers be
/// copied without re-running the matcher. They are offsets and do not borrow the
/// subject, so they are safe to retain past the exec call. That same discipline lets RegExp
/// objects of one source and flags share a handle.
#[repr(C)]
struct CompiledPattern {
    first_bytes: FirstBytes,
    /// Owners on the handle's single mutator thread; the last release frees it.
    refs: u32,
    built: Rc<BuiltPattern>,
    sticky: bool,
    wide_scratch: WideScratch,
    accounted_scratch_bytes: usize,
    widened: Option<Widened>,
    /// Groups of the retained match, the whole match included; 0 without one.
    last_groups: i32,
    /// Offset pairs per group, with room for every group and for any plan's slots.
    last_captures: Box<[i32]>,
}

const SCRATCH_LIMIT: usize = 32 * 1024;
/// What a handle starts with, as `MalRegExpFirstBytes` in `mal_regexp.h`: callers look at it to
/// do without the call when a text surely has no match.
#[repr(C)]
struct FirstBytes {
    search: SearchBytes,
    place: u8,
    set: [u64; 4],
}

/// The signature of `mal_regexp_exec_fast_latin1`.
type SearchBytes =
    unsafe extern "C" fn(*mut core::ffi::c_void, *const u8, usize, usize, *mut i32) -> i32;

const STARTS_FIRST: u8 = 1;
const STARTS_ANYWHERE: u8 = 2;

impl CompiledPattern {
    fn fresh(built: Rc<BuiltPattern>, sticky: bool) -> Self {
        let slots = (2 * (built.groups + 1)).max(FAST_CAPTURE_SLOTS);
        let mut pattern = Self {
            first_bytes: FirstBytes {
                search: exec_first_bytes,
                place: 0,
                set: [0; 4],
            },
            refs: 1,
            built,
            sticky,
            wide_scratch: WideScratch::default(),
            accounted_scratch_bytes: 0,
            widened: None,
            last_groups: 0,
            last_captures: vec![-1; slots].into(),
        };
        pattern.tell_first_bytes();
        pattern
    }

    fn tell_first_bytes(&mut self) {
        let Some(bytes) = self.built.bytes.get() else {
            return;
        };
        self.first_bytes.search = mal_regexp_exec_fast_latin1;
        let Some(starts) = self.built.starts() else {
            return;
        };
        let place = if starts.anchored || self.sticky {
            if let Some(Bytes::Units(_)) = bytes {
                self.first_bytes.search = exec_bytes_at;
            }
            STARTS_FIRST
        } else if !starts.at_end {
            STARTS_ANYWHERE
        } else {
            return;
        };
        (self.first_bytes.place, self.first_bytes.set) = (place, starts.set);
    }
}

/// Byte text as UTF-16, for the general program.
struct Widened {
    heap_identity: u64,
    heap_epoch: u32,
    string_identity: usize,
    text: Vec<u16>,
}

impl Widened {
    fn is(&self, heap_identity: u64, heap_epoch: u32, string_identity: usize) -> bool {
        self.heap_identity == heap_identity
            && self.heap_epoch == heap_epoch
            && self.string_identity == string_identity
    }
}

/// Returns the ABI version baked into this archive.
#[no_mangle]
pub extern "C" fn mal_regexp_abi_version() -> u32 {
    MAL_REGEXP_ABI_VERSION
}

/// The characters of a pattern: code points in Unicode mode, with lone surrogates
/// as they are, and code units otherwise.
fn pattern_characters(units: &[u16], unicode_mode: bool) -> Vec<u32> {
    if !unicode_mode {
        return units.iter().copied().map(u32::from).collect();
    }
    let mut out = Vec::with_capacity(units.len());
    let mut i = 0;
    while i < units.len() {
        let u = units[i];
        if (0xD800..=0xDBFF).contains(&u)
            && i + 1 < units.len()
            && (0xDC00..=0xDFFF).contains(&units[i + 1])
        {
            let hi = u as u32;
            let lo = units[i + 1] as u32;
            out.push(0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00));
            i += 2;
        } else {
            out.push(u as u32);
            i += 1;
        }
    }
    out
}

fn regress_flags(bits: u32) -> Flags {
    let mut flags = Flags::default();
    flags.icase = bits & FLAG_IGNORE_CASE != 0;
    flags.multiline = bits & FLAG_MULTILINE != 0;
    flags.dot_all = bits & FLAG_DOT_ALL != 0;
    flags.unicode = bits & (FLAG_UNICODE | FLAG_UNICODE_SETS) != 0;
    flags.unicode_sets = bits & FLAG_UNICODE_SETS != 0;
    flags
}

/// Takes the pattern out of the cache, for `cache_pattern` to put back at the front.
fn cached_pattern(units: &[u16], semantic_flags: u32) -> Option<Rc<BuiltPattern>> {
    PATTERN_CACHE.with(|cache| {
        let built = &mut cache.borrow_mut().built;
        let index = built
            .iter()
            .position(|known| known.is(units, semantic_flags))?;
        let known = built.remove(index)?;
        built.push_front(known.clone());
        Some(known)
    })
}

fn take_parsed(units: &[u16], semantic_flags: u32) -> Option<Rc<BuiltPattern>> {
    PATTERN_CACHE.with(|cache| {
        let parsed = &mut cache.borrow_mut().parsed;
        let index = parsed
            .iter()
            .position(|known| known.is(units, semantic_flags))?;
        parsed.remove(index)
    })
}

fn parse_pattern(units: &[u16], semantic_flags: u32) -> Result<regress::ir::Regex, regress::Error> {
    let regress = regress_flags(semantic_flags);
    let characters = pattern_characters(units, regress.unicode || regress.unicode_sets);
    // The parser clones its input to look ahead, and an iterator that owns the characters would
    // copy all that are left.
    Regex::parse(characters.iter().copied(), regress)
}

/// The cached pattern, or a newly parsed one. Only the parse can reject a pattern.
fn parsed_pattern(units: &[u16], semantic_flags: u32) -> Result<Rc<BuiltPattern>, regress::Error> {
    if let Some(parsed) = take_parsed(units, semantic_flags) {
        return Ok(parsed);
    }
    let syntax = parse_pattern(units, semantic_flags)?;
    Ok(Rc::new(BuiltPattern::new(units, semantic_flags, syntax)))
}

/// Every evaluation of a regex literal constructs a new RegExp; what matches it depends only on
/// the pattern and semantic flags, so it is shared through the cache.
fn compile_pattern(units: &[u16], flags: u32) -> Result<Rc<BuiltPattern>, regress::Error> {
    let semantic_flags = flags & COMPILE_FLAGS;
    if let Some(known) = cached_pattern(units, semantic_flags) {
        return Ok(known);
    }
    let made = parsed_pattern(units, semantic_flags)?;
    PATTERN_CACHE.with(|cache| {
        let built = &mut cache.borrow_mut().built;
        built.push_front(made.clone());
        built.truncate(PATTERN_CACHE_CAPACITY);
    });
    Ok(made)
}

/// Accepts what `compile_pattern` does and leaves the syntax for it in the cache. A pattern that
/// has been compiled before comes back.
fn check_pattern(units: &[u16], flags: u32) -> Result<Option<Rc<BuiltPattern>>, regress::Error> {
    let semantic_flags = flags & COMPILE_FLAGS;
    if let Some(known) = cached_pattern(units, semantic_flags) {
        return Ok(Some(known));
    }
    let made = parsed_pattern(units, semantic_flags)?;
    PATTERN_CACHE.with(|cache| {
        let parsed = &mut cache.borrow_mut().parsed;
        parsed.push_front(made);
        parsed.truncate(PARSED_CACHE_CAPACITY);
    });
    Ok(None)
}

/// A handle with one reference, which the caller owns.
fn new_handle(built: Rc<BuiltPattern>, flags: u32) -> *mut core::ffi::c_void {
    let boxed = Box::new(CompiledPattern::fresh(built, flags & FLAG_STICKY != 0));
    Box::into_raw(boxed) as *mut core::ffi::c_void
}

/// Writes the NUL-terminated reason a pattern is invalid, cut off at `size` bytes.
unsafe fn write_reason(error: &regress::Error, reason: *mut u8, size: usize) {
    if size != 0 {
        let length = error.text.len().min(size - 1);
        unsafe {
            core::ptr::copy_nonoverlapping(error.text.as_ptr(), reason, length);
            reason.add(length).write(0);
        }
    }
}

/// Whether `mal_regexp_compile` accepts the pattern, without building what matches it. Stores
/// a handle as that returns when building takes no work, and null otherwise.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_check(
    pattern: *const u16,
    pattern_len: usize,
    flags: u32,
    handle: *mut *mut core::ffi::c_void,
    reason: *mut u8,
    reason_size: usize,
) -> bool {
    match check_pattern(unsafe { nullable_u16_slice(pattern, pattern_len) }, flags) {
        Ok(built) => {
            let made = built.map_or(core::ptr::null_mut(), |built| new_handle(built, flags));
            unsafe { handle.write(made) };
            true
        }
        Err(error) => {
            unsafe { write_reason(&error, reason, reason_size) };
            false
        }
    }
}

/// Compile a pattern (UTF-16) with the given flag bitmask. Returns an opaque,
/// leaked handle (a boxed `CompiledPattern`), or NULL if the pattern is invalid
/// — the C side maps NULL to a SyntaxError with the NUL-terminated `reason`, which has
/// room for `reason_size` bytes. The caller owns one reference.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_compile(
    pattern: *const u16,
    pattern_len: usize,
    flags: u32,
    reason: *mut u8,
    reason_size: usize,
) -> *mut core::ffi::c_void {
    // Keep raw code units here: compile_pattern deliberately preserves lone
    // surrogates as their numeric values instead of replacing them.
    let units = unsafe { nullable_u16_slice(pattern, pattern_len) };

    match compile_pattern(units, flags) {
        Ok(built) => new_handle(built, flags),
        Err(error) => {
            unsafe { write_reason(&error, reason, reason_size) };
            core::ptr::null_mut()
        }
    }
}

/// Add an owner to a live handle and return it; a null handle returns null.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_retain(
    handle: *mut core::ffi::c_void,
) -> *mut core::ffi::c_void {
    if !handle.is_null() {
        let pattern = unsafe { &mut *(handle as *mut CompiledPattern) };
        pattern.refs += 1;
    }
    handle
}

/// Drop one owner of a handle, freeing it with the last. Null-tolerant, so
/// the GC finalizer (which nulls the field after the call) is idempotent.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_release(handle: *mut core::ffi::c_void) -> usize {
    if handle.is_null() {
        return 0;
    }
    let pattern = unsafe { &mut *(handle as *mut CompiledPattern) };
    pattern.refs -= 1;
    if pattern.refs != 0 {
        return 0;
    }
    let bytes = pattern.accounted_scratch_bytes;
    drop(unsafe { Box::from_raw(handle as *mut CompiledPattern) });
    bytes
}

/// Drain the retained-capacity change once, for the owning VM's pressure account.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_scratch_delta(handle: *mut core::ffi::c_void) -> i64 {
    if handle.is_null() {
        return 0;
    }
    let pattern = unsafe { &mut *(handle as *mut CompiledPattern) };
    let bytes = pattern.wide_scratch.retained_bytes();
    let delta = bytes as i64 - pattern.accounted_scratch_bytes as i64;
    pattern.accounted_scratch_bytes = bytes;
    delta
}

/// Copies the first `groups` pairs of the retained slots `cached` into `out`, at most
/// `cap` slots of them, and returns `groups`.
unsafe fn copy_cached_captures(cached: &[i32], groups: i32, out: *mut i32, cap: i32) -> i32 {
    let slots = ((groups.max(0) as usize) * 2).min(cap.max(0) as usize);
    if !out.is_null() && slots > 0 {
        // Slots past the groups are scratch the caller never reads; copying a fixed
        // count avoids a memcpy call. The retained slots always number at least that.
        if slots == 2 {
            unsafe { core::ptr::copy_nonoverlapping(cached.as_ptr(), out, 2) };
        } else if slots <= 16 && cap >= 16 {
            let head = unsafe { cached.as_ptr().cast::<[i32; 16]>().read() };
            unsafe { out.cast::<[i32; 16]>().write_unaligned(head) };
        } else {
            unsafe { core::ptr::copy_nonoverlapping(cached.as_ptr(), out, slots) };
        }
    }
    groups
}

/// The slots a plan writes, which `CompiledPattern::fresh` allots at least.
#[inline(always)]
fn plan_slots(captures: &mut [i32]) -> &mut [i32; FAST_CAPTURE_SLOTS] {
    captures
        .first_chunk_mut()
        .expect("retained slots hold any plan's")
}

fn starts_surrogate_pair(subject: &[u16], index: usize) -> bool {
    subject
        .get(index)
        .is_some_and(|unit| (0xd800..=0xdbff).contains(&*unit))
        && subject
            .get(index + 1)
            .is_some_and(|unit| (0xdc00..=0xdfff).contains(&*unit))
}

/// The index a search from code unit `start` begins at. A Unicode-mode matcher reads
/// code points, and RegExpBuiltinExec starts it at the code point holding lastIndex,
/// so a start at the trail half of a surrogate pair moves back to the pair's lead,
/// sticky searches included. A match can then begin one unit before the caller's
/// start, as `mal_regexp.h` states. Latin-1 subjects hold no surrogates.
#[inline(always)]
fn code_point_start(built: &BuiltPattern, subject: &[u16], start: usize) -> usize {
    if built.is_unicode() && start != 0 && starts_surrogate_pair(subject, start - 1) {
        start - 1
    } else {
        start
    }
}

/// Whether no byte of the subject can start a match, so that a search needs no room for one.
/// False when that takes a search to find out.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_lacks_prefix_byte(
    handle: *const core::ffi::c_void,
    subject: *const u8,
    len: usize,
) -> bool {
    let pattern = unsafe { &*handle.cast::<CompiledPattern>() };
    let Some(Bytes::Units(program)) = pattern.built.bytes() else {
        return false;
    };
    program.lacks_start(unsafe { nullable_slice(subject, len) })
}

/// Advances past an empty match as AdvanceStringIndex does. The caller owns
/// protocol effects and consumes each batch before any reentry.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_collect_fast(
    handle: *mut core::ffi::c_void,
    subject: *const core::ffi::c_void,
    subject_len: usize,
    latin1: u32,
    start: usize,
    caps_out: *mut i32,
    caps_cap: usize,
    slots_out: *mut usize,
    next_start_out: *mut usize,
    attempts_out: *mut usize,
) -> i32 {
    if handle.is_null() {
        return 0;
    }
    let cp = unsafe { &mut *(handle as *mut CompiledPattern) };
    let output = if caps_cap == 0 {
        &mut []
    } else {
        unsafe { core::slice::from_raw_parts_mut(caps_out, caps_cap) }
    };
    let (groups, made) = if latin1 != 0 {
        if cp.first_bytes.place == 0 && cp.built.bytes().is_some() {
            cp.tell_first_bytes();
        }
        let Some(Bytes::Units(program)) = cp.built.bytes() else {
            return 0;
        };
        let units = unsafe { nullable_slice(subject.cast::<u8>(), subject_len) };
        (
            program.groups(),
            program.collect(units, start, cp.sticky, output),
        )
    } else {
        let Some(program) = cp.built.wide() else {
            return 0;
        };
        let units = unsafe { nullable_u16_slice(subject.cast::<u16>(), subject_len) };
        let start = code_point_start(&cp.built, units, start);
        (
            program.groups(),
            program.collect(units, start, cp.sticky, output),
        )
    };
    let Some((slots, next, attempts)) = made else {
        return 0;
    };
    cp.last_groups = 0;
    unsafe {
        *slots_out = slots;
        *next_start_out = next;
        *attempts_out = attempts;
    }
    groups
}

/// What the fast exec entries return when only the general program can tell.
const EXEC_NO_FAST_PLAN: i32 = -2;

/// Runs the program that needs no allocation from a `start` the caller has bounded by the
/// subject length. `caps_out` holds `FAST_CAPTURE_SLOTS` slots, which every such program's
/// groups fit. Unlike `mal_regexp_exec`, this entry takes no subject identity, reports no
/// execution flags and retains no match, so a hit reaches the program through one call.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_exec_fast(
    handle: *mut core::ffi::c_void,
    subject: *const u16,
    subject_len: usize,
    start: usize,
    caps_out: *mut i32,
) -> i32 {
    let Some(cp) = (unsafe { (handle as *mut CompiledPattern).as_mut() }) else {
        return EXEC_NO_FAST_PLAN;
    };
    debug_assert!(start <= subject_len && !caps_out.is_null());
    let subj = unsafe { nullable_u16_slice(subject, subject_len) };
    let slots = unsafe { &mut *caps_out.cast::<[i32; FAST_CAPTURE_SLOTS]>() };
    cp.last_groups = 0;
    exec_wide(
        &cp.built,
        cp.sticky,
        subj,
        code_point_start(&cp.built, subj, start),
        slots,
    )
}

/// What a pattern finds in UTF-16 text, as `exec_bytes` does.
#[inline(always)]
fn exec_wide(
    built: &BuiltPattern,
    sticky: bool,
    subject: &[u16],
    start: usize,
    slots: &mut [i32; FAST_CAPTURE_SLOTS],
) -> i32 {
    let program = built.wide();
    program
        .and_then(|program| program.search(subject, start, sticky, slots))
        .unwrap_or(EXEC_NO_FAST_PLAN)
}

/// What a pattern finds in byte text, in `slots`, or `EXEC_NO_FAST_PLAN` when only its general
/// program can tell.
#[inline(never)]
fn exec_bytes(
    built: &BuiltPattern,
    sticky: bool,
    subject: &[u8],
    start: usize,
    slots: &mut [i32; FAST_CAPTURE_SLOTS],
) -> i32 {
    match built.bytes() {
        Some(Bytes::Units(program)) => program
            .search(subject, start, sticky, slots)
            .unwrap_or(EXEC_NO_FAST_PLAN),
        Some(Bytes::Words(words)) => {
            if start != 0 || !words.lists(subject) {
                return 0;
            }
            slots[0] = 0;
            slots[1] = subject.len() as i32;
            1
        }
        None => EXEC_NO_FAST_PLAN,
    }
}

/// `mal_regexp_exec_fast` over compact Latin-1 bytes.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_exec_fast_latin1(
    handle: *mut core::ffi::c_void,
    subject: *const u8,
    subject_len: usize,
    start: usize,
    caps_out: *mut i32,
) -> i32 {
    let Some(cp) = (unsafe { (handle as *mut CompiledPattern).as_mut() }) else {
        return EXEC_NO_FAST_PLAN;
    };
    debug_assert!(start <= subject_len && !caps_out.is_null());
    let subj = unsafe { nullable_slice(subject, subject_len) };
    let slots = unsafe { &mut *caps_out.cast::<[i32; FAST_CAPTURE_SLOTS]>() };
    cp.last_groups = 0;
    match cp.built.bytes.get() {
        // The usual case without the call in between.
        Some(Some(Bytes::Units(program))) => program
            .search(subj, start, cp.sticky, slots)
            .unwrap_or(EXEC_NO_FAST_PLAN),
        Some(_) => exec_bytes(&cp.built, cp.sticky, subj, start, slots),
        None => unsafe { exec_first_bytes(handle, subject, subject_len, start, caps_out) },
    }
}

/// The first search of a byte text through a handle, which makes the matcher for those unless
/// another handle did. Apart, so that the searches after it need no frame for this.
#[cold]
#[inline(never)]
unsafe extern "C" fn exec_first_bytes(
    handle: *mut core::ffi::c_void,
    subject: *const u8,
    subject_len: usize,
    start: usize,
    caps_out: *mut i32,
) -> i32 {
    let cp = unsafe { &mut *handle.cast::<CompiledPattern>() };
    let subj = unsafe { nullable_slice(subject, subject_len) };
    let slots = unsafe { &mut *caps_out.cast::<[i32; FAST_CAPTURE_SLOTS]>() };
    cp.last_groups = 0;
    let groups = exec_bytes(&cp.built, cp.sticky, subj, start, slots);
    cp.tell_first_bytes();
    groups
}

/// The searches after that of a pattern that only matches where they start.
unsafe extern "C" fn exec_bytes_at(
    handle: *mut core::ffi::c_void,
    subject: *const u8,
    subject_len: usize,
    start: usize,
    caps_out: *mut i32,
) -> i32 {
    let cp = unsafe { &*handle.cast::<CompiledPattern>() };
    let Some(Some(Bytes::Units(program))) = cp.built.bytes.get() else {
        return EXEC_NO_FAST_PLAN;
    };
    let subj = unsafe { nullable_slice(subject, subject_len) };
    let slots = unsafe { &mut *caps_out.cast::<[i32; FAST_CAPTURE_SLOTS]>() };
    program.search_at(subj, start, slots)
}

/// Execute against `subject` (UTF-16) starting at code-unit index `start`.
/// Returns the group count (>= 1) on a match, 0 on no match, -1 on error.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_exec(
    handle: *mut core::ffi::c_void,
    subject: *const u16,
    subject_len: usize,
    start: usize,
    caps_out: *mut i32,
    caps_cap: i32,
    execution_flags_out: *mut u32,
) -> i32 {
    if !execution_flags_out.is_null() {
        unsafe { *execution_flags_out = 0 };
    }
    if handle.is_null() {
        return -1;
    }
    let cp = unsafe { &mut *(handle as *mut CompiledPattern) };
    if start > subject_len {
        cp.last_groups = 0;
        return 0;
    }
    let subj = unsafe { nullable_u16_slice(subject, subject_len) };
    let start = code_point_start(&cp.built, subj, start);
    let slots = plan_slots(&mut cp.last_captures);
    let groups = exec_wide(&cp.built, cp.sticky, subj, start, slots);
    if groups != EXEC_NO_FAST_PLAN {
        if !execution_flags_out.is_null() {
            unsafe { *execution_flags_out = EXEC_FAST };
        }
        cp.last_groups = groups;
        return unsafe { copy_cached_captures(&cp.last_captures, groups, caps_out, caps_cap) };
    }
    exec_general(cp, subj, start, caps_out, caps_cap)
}

/// The engine receives the original code units, so non-Unicode mode can match lone surrogates
/// and Unicode mode can apply its own pair handling.
#[inline(never)]
fn exec_general(
    cp: &mut CompiledPattern,
    subject: &[u16],
    start: usize,
    caps_out: *mut i32,
    caps_cap: i32,
) -> i32 {
    let found = cp.built.general().search_utf16(
        subject,
        start,
        cp.sticky,
        &mut cp.wide_scratch,
        SCRATCH_LIMIT,
        &mut cp.last_captures,
    );
    if !found {
        cp.last_groups = 0;
        return 0;
    }
    let groups = (cp.built.groups + 1) as i32;
    cp.last_groups = groups;
    unsafe { copy_cached_captures(&cp.last_captures, groups, caps_out, caps_cap) }
}

/// Execute against compact Latin-1 `subject` bytes. Positions remain UTF-16
/// code-unit indices because every Latin-1 byte is exactly one code unit.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_exec_latin1(
    handle: *mut core::ffi::c_void,
    subject: *const u8,
    subject_len: usize,
    start: usize,
    subject_identity: *const core::ffi::c_void,
    heap_identity: u64,
    heap_epoch: u32,
    caps_out: *mut i32,
    caps_cap: i32,
    execution_flags_out: *mut u32,
) -> i32 {
    if !execution_flags_out.is_null() {
        unsafe { *execution_flags_out = 0 };
    }
    if handle.is_null() {
        return -1;
    }
    let cp = unsafe { &mut *(handle as *mut CompiledPattern) };
    if start > subject_len {
        cp.last_groups = 0;
        return 0;
    }
    let subj = unsafe { nullable_slice(subject, subject_len) };
    let slots = plan_slots(&mut cp.last_captures);
    let groups = exec_bytes(&cp.built, cp.sticky, subj, start, slots);
    if groups != EXEC_NO_FAST_PLAN {
        if !execution_flags_out.is_null() {
            unsafe { *execution_flags_out = EXEC_FAST | EXEC_LATIN1 };
        }
        cp.last_groups = groups;
        return unsafe { copy_cached_captures(&cp.last_captures, groups, caps_out, caps_cap) };
    }

    let string_identity = subject_identity as usize;
    let mut widened = cp.widened.take().unwrap_or_else(|| Widened {
        heap_identity: 0,
        heap_epoch: 0,
        string_identity: 0,
        text: Vec::new(),
    });
    let cached = if string_identity != 0 && widened.is(heap_identity, heap_epoch, string_identity) {
        EXEC_CACHE_HIT
    } else {
        // One buffer per pattern, so that a loop over many short subjects doesn't allocate for
        // each of them.
        if widened.text.capacity() > LATIN1_WIDE_RETAINED_UNITS.max(subject_len.saturating_mul(4)) {
            widened.text = Vec::new();
        }
        widened.text.clear();
        widened
            .text
            .extend(subj.iter().map(|&unit| u16::from(unit)));
        EXEC_CACHE_FILL
    };
    if !execution_flags_out.is_null() {
        unsafe { *execution_flags_out = EXEC_LATIN1 | cached };
    }
    let groups = exec_general(cp, &widened.text, start, caps_out, caps_cap);
    cp.widened = Some(Widened {
        heap_identity,
        heap_epoch,
        string_identity,
        ..widened
    });
    groups
}

/// Copy the most recent successful match's capture pairs into caps_out without
/// re-matching. Returns the group count, or 0 if there is no retained match.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_copy_captures(
    handle: *mut core::ffi::c_void,
    caps_out: *mut i32,
    caps_cap: i32,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    let cp = unsafe { &*(handle as *const CompiledPattern) };
    unsafe { copy_cached_captures(&cp.last_captures, cp.last_groups, caps_out, caps_cap) }
}

/// Named captures in the compiled pattern, including duplicate names.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_capture_name_count(handle: *mut core::ffi::c_void) -> i32 {
    if handle.is_null() {
        return 0;
    }
    let cp = unsafe { &*(handle as *const CompiledPattern) };
    cp.built.names.len() as i32
}

/// Borrow a compiled capture name and its numeric group index. No match state is read.
#[no_mangle]
pub unsafe extern "C" fn mal_regexp_capture_name(
    handle: *mut core::ffi::c_void,
    index: i32,
    name_out: *mut *const u8,
    capture_out: *mut i32,
) -> i32 {
    if handle.is_null() || index < 0 {
        return -1;
    }
    let cp = unsafe { &*(handle as *const CompiledPattern) };
    let Some((capture, name)) = cp.built.names.get(index as usize) else {
        return -1;
    };
    if !name_out.is_null() {
        unsafe { *name_out = name.as_ptr() };
    }
    if !capture_out.is_null() {
        unsafe { *capture_out = *capture as i32 };
    }
    name.len() as i32
}

#[cfg(test)]
mod tests {
    use super::*;
    use regress::{find_byte, find_unit};

    #[test]
    fn collected_capture_rows_match_repeated_exec_across_buffer_boundaries() {
        for (pattern, subject, flags) in [
            (r"([a-z]+)=(\d+)", "oak=7;elm=12;é;ash=0;Σ", 0),
            (r"(a)?(b)", "ab b ab", 0),
            (r"\d*", "x1😀22", 0),
            (r"a(?=$|;)", "a;a;ab;a", 0),
            (r"[a-cx-z]+", "a xyz d é bc", 0),
            (r"[^\w]+", "a é 中 b", 0),
            (r"[a-z]+", "oak;elm", FLAG_STICKY),
            (r"^a", "aa", 0),
            (r"a{0}", "\u{100}😀", 0),
        ] {
            let pattern = utf16(pattern);
            let subject = utf16(subject);
            for latin1 in [false, true] {
                if latin1 && subject.iter().any(|unit| *unit > 255) {
                    continue;
                }
                let expected_handle = unsafe { handle(&pattern, flags) };
                let mut expected = Vec::new();
                let mut start = 0;
                while start <= subject.len() {
                    let mut caps = [-1; FAST_CAPTURE_SLOTS];
                    let groups = unsafe {
                        mal_regexp_exec(
                            expected_handle,
                            subject.as_ptr(),
                            subject.len(),
                            start,
                            caps.as_mut_ptr(),
                            caps.len() as i32,
                            core::ptr::null_mut(),
                        )
                    };
                    if groups == 0 {
                        break;
                    }
                    expected.extend_from_slice(&caps[..2 * groups as usize]);
                    start = caps[1] as usize + usize::from(caps[0] == caps[1]);
                }
                unsafe { mal_regexp_release(expected_handle) };
                for capacity in [2, 6, 16, 64] {
                    let compiled = unsafe { handle(&pattern, flags) };
                    let bytes: Vec<u8> = subject.iter().map(|unit| *unit as u8).collect();
                    let pointer = if latin1 {
                        bytes.as_ptr().cast()
                    } else {
                        subject.as_ptr().cast()
                    };
                    let mut output = vec![-1; capacity];
                    let mut actual = Vec::new();
                    let mut start = 0;
                    loop {
                        let (mut slots, mut next, mut attempts) = (0, 0, 0);
                        let groups = unsafe {
                            mal_regexp_collect_fast(
                                compiled,
                                pointer,
                                subject.len(),
                                u32::from(latin1),
                                start,
                                output.as_mut_ptr(),
                                output.len(),
                                &mut slots,
                                &mut next,
                                &mut attempts,
                            )
                        };
                        assert!(groups > 0);
                        actual.extend_from_slice(&output[..slots]);
                        if next > subject.len() {
                            break;
                        }
                        if next == start {
                            assert_eq!((slots, attempts), (0, 0));
                            output.resize(2 * groups as usize, -1);
                        }
                        start = next;
                    }
                    assert_eq!(
                        actual, expected,
                        "{pattern:?} capacity {capacity} Latin-1 {latin1}"
                    );
                    unsafe { mal_regexp_release(compiled) };
                }
            }
        }
    }

    #[test]
    fn batch_declines_patterns_without_a_plan_without_replacing_the_last_match() {
        for (pattern, flags) in [(r"(a)\1", FLAG_IGNORE_CASE), (r"(?<=a*)(a)", 0)] {
            let pattern = utf16(pattern);
            let compiled = unsafe { handle(&pattern, flags) };
            let subject = utf16("aaa");
            let mut captures = [-1; 4];
            let groups = unsafe {
                mal_regexp_exec(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    0,
                    captures.as_mut_ptr(),
                    captures.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            assert!(groups > 0);
            let (mut slots, mut next, mut attempts) = (99, 99, 99);
            assert_eq!(
                unsafe {
                    mal_regexp_collect_fast(
                        compiled,
                        subject.as_ptr().cast(),
                        subject.len(),
                        0,
                        0,
                        core::ptr::null_mut(),
                        0,
                        &mut slots,
                        &mut next,
                        &mut attempts,
                    )
                },
                0
            );
            assert_eq!((slots, next, attempts), (99, 99, 99));
            let mut retained = [-1; 4];
            assert_eq!(
                unsafe {
                    mal_regexp_copy_captures(compiled, retained.as_mut_ptr(), retained.len() as i32)
                },
                groups
            );
            assert_eq!(retained, captures);
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn compiled_capture_names_preserve_numeric_indices_without_a_match() {
        let pattern = utf16(r"(x)(?<leaf>a)|(?<leaf>b)(?<stem>c)?");
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(!compiled.is_null());
        let expected = [("leaf", 2), ("leaf", 3), ("stem", 4)];
        assert_eq!(
            unsafe { mal_regexp_capture_name_count(compiled) },
            expected.len() as i32
        );
        for (index, (expected_name, expected_capture)) in expected.iter().enumerate() {
            let mut name = core::ptr::null();
            let mut capture = -1;
            let length =
                unsafe { mal_regexp_capture_name(compiled, index as i32, &mut name, &mut capture) };
            assert_eq!(capture, *expected_capture);
            assert_eq!(
                unsafe { core::slice::from_raw_parts(name, length as usize) },
                expected_name.as_bytes()
            );
        }
        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn cached_fast_misses_clear_prior_capture_ranges() {
        let pattern = utf16(r"(?<key>[a-z]+)=(?<value>\d+)");
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(!compiled.is_null());
        let mut captures = [-1; 6];
        for subject in ["no match", "route=123", "no match", "field=234", "no match"] {
            let bytes = subject.as_bytes().to_vec();
            let groups = unsafe {
                mal_regexp_exec_latin1(
                    compiled,
                    bytes.as_ptr(),
                    bytes.len(),
                    0,
                    bytes.as_ptr().cast(),
                    1,
                    0,
                    captures.as_mut_ptr(),
                    captures.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            if subject == "no match" {
                assert_eq!(groups, 0);
                assert_eq!(
                    unsafe {
                        mal_regexp_copy_captures(
                            compiled,
                            captures.as_mut_ptr(),
                            captures.len() as i32,
                        )
                    },
                    0
                );
            } else {
                assert_eq!(groups, 3);
                assert_eq!(captures, [0, 9, 0, 5, 6, 9]);
            }
        }
        unsafe { mal_regexp_release(compiled) };
    }

    fn utf16(value: &str) -> Vec<u16> {
        value.encode_utf16().collect()
    }

    fn clear_cache() {
        PATTERN_CACHE.with(|cache| {
            let mut cache = cache.borrow_mut();
            cache.built.clear();
            cache.parsed.clear();
        });
    }

    fn cache_len() -> usize {
        PATTERN_CACHE.with(|cache| {
            let cache = cache.borrow();
            cache.built.len() + cache.parsed.len()
        })
    }

    unsafe fn handle(pattern: &[u16], flags: u32) -> *mut core::ffi::c_void {
        unsafe {
            mal_regexp_compile(
                pattern.as_ptr(),
                pattern.len(),
                flags,
                core::ptr::null_mut(),
                0,
            )
        }
    }

    #[test]
    fn byte_search_agrees_with_membership_at_every_length_and_place() {
        let mut bits = [0u8; 32];
        for b in [0u8, 7, 8, b'<', 0x7F, 0x80, 0xC3, 0xFF] {
            bits[usize::from(b >> 3)] |= 1 << (b & 7);
        }
        let contains = |b: u8| bits[usize::from(b >> 3)] >> (b & 7) & 1 != 0;
        for member in [true, false] {
            let filler = (0..=255u8).find(|&b| contains(b) != member).unwrap();
            for length in 0..40 {
                assert_eq!(find_byte(&bits, member, &[filler; 40][..length]), None);
                for place in 0..length {
                    for b in 0..=255u8 {
                        let mut bytes = [filler; 40];
                        bytes[place] = b;
                        let expected = (contains(b) == member).then_some(place);
                        assert_eq!(find_byte(&bits, member, &bytes[..length]), expected);
                        if member {
                            let units = bytes.map(u16::from);
                            assert_eq!(find_unit(&bits, &units[..length]), expected);
                        }
                    }
                    if member {
                        for unit in [0x100, 0x7FFF, 0x8000, 0xFFFF] {
                            let mut units = [u16::from(filler); 40];
                            units[place] = unit;
                            assert_eq!(find_unit(&bits, &units[..length]), Some(place));
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn sticky_execution_attempts_only_the_requested_position_on_the_full_subject() {
        for (pattern, subject, flags, start, expected) in [
            ("b", "ab", 0, 0, false),
            ("b", "ab", 0, 1, true),
            ("(?<=a)(b)", "ab", 0, 0, false),
            ("(?<=a)(b)", "ab", 0, 1, true),
            ("^b", "ab", 0, 1, false),
            ("^b", "a\nb", FLAG_MULTILINE, 2, true),
            ("(?<=é)b", "éb", 0, 1, true),
            ("(?<=😀)b", "😀b", FLAG_UNICODE, 2, true),
        ] {
            let compiled = unsafe { handle(&utf16(pattern), flags | FLAG_STICKY) };
            assert!(!compiled.is_null());
            let wide = utf16(subject);
            for _ in 0..2 {
                let mut caps = [-1; 8];
                let count = unsafe {
                    mal_regexp_exec(
                        compiled,
                        wide.as_ptr(),
                        wide.len(),
                        start,
                        caps.as_mut_ptr(),
                        caps.len() as i32,
                        core::ptr::null_mut(),
                    )
                };
                assert_eq!(count > 0, expected, "{pattern} on {subject} at {start}");
                if expected {
                    assert_eq!(caps[0], start as i32);
                }
            }
            if wide.iter().all(|unit| *unit <= 255) {
                let latin1: Vec<u8> = wide.iter().map(|unit| *unit as u8).collect();
                for _ in 0..2 {
                    let mut caps = [-1; 8];
                    let count = unsafe {
                        mal_regexp_exec_latin1(
                            compiled,
                            latin1.as_ptr(),
                            latin1.len(),
                            start,
                            latin1.as_ptr().cast(),
                            1,
                            0,
                            caps.as_mut_ptr(),
                            caps.len() as i32,
                            core::ptr::null_mut(),
                        )
                    };
                    assert_eq!(
                        count > 0,
                        expected,
                        "Latin-1 {pattern} on {subject} at {start}"
                    );
                    if expected {
                        assert_eq!(caps[0], start as i32);
                    }
                }
            }
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn retained_scratch_is_bounded_and_charged_once_per_shared_handle() {
        let pattern = utf16(r"(?<word>[a-z]+):\k<word>");
        // Only the general engine folds the case of a back-reference, and it needs scratch.
        let compiled = unsafe { handle(&pattern, FLAG_IGNORE_CASE) };
        assert!(!compiled.is_null());
        let shared = unsafe { mal_regexp_retain(compiled) };
        let mut charged = 0i64;
        for index in 0..8 {
            let word = "a".repeat(300 + index);
            let text = utf16(&format!("{word}:{word}"));
            let mut captures = [-1; 8];
            let count = unsafe {
                mal_regexp_exec(
                    compiled,
                    text.as_ptr(),
                    text.len(),
                    0,
                    captures.as_mut_ptr(),
                    captures.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            assert_eq!(count, 2);
            assert_eq!(
                &captures[..4],
                &[0, text.len() as i32, 0, word.len() as i32]
            );
            charged += unsafe { mal_regexp_scratch_delta(compiled) };
            assert!(charged > 0 && charged as usize <= SCRATCH_LIMIT * 2);
            assert_eq!(unsafe { mal_regexp_scratch_delta(shared) }, 0);
        }
        assert_eq!(unsafe { mal_regexp_release(compiled) }, 0);
        assert_eq!(unsafe { mal_regexp_release(shared) }, charged as usize);
    }

    #[test]
    fn oversized_execution_does_not_retain_its_scratch() {
        let pattern = utf16(&("(a)".repeat(1500) + r"\1"));
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(!compiled.is_null());
        let text = "a".repeat(1501);
        let mut captures = [-1; 4];
        for epoch in 0..2 {
            assert_eq!(
                unsafe {
                    mal_regexp_exec_latin1(
                        compiled,
                        text.as_ptr(),
                        text.len(),
                        0,
                        text.as_ptr().cast(),
                        1,
                        epoch,
                        captures.as_mut_ptr(),
                        4,
                        core::ptr::null_mut(),
                    )
                },
                1501
            );
            assert_eq!(unsafe { mal_regexp_scratch_delta(compiled) }, 0);
        }
        assert_eq!(unsafe { mal_regexp_release(compiled) }, 0);
    }

    #[test]
    fn repeated_compilation_shares_only_the_pattern() {
        clear_cache();
        let pattern = utf16("(a)(b)?");
        let first = unsafe { handle(&pattern, 0) };
        let second = unsafe { handle(&pattern, 0) };

        assert!(!first.is_null());
        assert!(!second.is_null());
        assert_ne!(first, second);
        let first_pattern = unsafe { &*(first as *const CompiledPattern) };
        let second_pattern = unsafe { &*(second as *const CompiledPattern) };
        assert!(Rc::ptr_eq(&first_pattern.built, &second_pattern.built));
        assert_eq!(first_pattern.last_groups, 0);
        assert_eq!(second_pattern.last_groups, 0);

        unsafe {
            mal_regexp_release(first);
            mal_regexp_release(second);
        }
    }

    #[test]
    fn retained_handle_outlives_all_but_its_last_release() {
        clear_cache();
        assert!(unsafe { mal_regexp_retain(core::ptr::null_mut()) }.is_null());
        let pattern = utf16("(a)(b)?");
        let source = unsafe { handle(&pattern, 0) };
        let shared = unsafe { mal_regexp_retain(source) };
        assert_eq!(source, shared);
        unsafe { mal_regexp_release(source) };
        let mut caps = [-1; 6];
        let mut flags = 0;
        assert_eq!(
            unsafe { exec_latin1(shared, b"zab", 1, 7, &mut caps, &mut flags) },
            3
        );
        assert_eq!(caps, [1, 3, 1, 2, 2, 3]);
        unsafe { mal_regexp_release(shared) };
    }

    #[test]
    fn shared_regex_handles_retain_independent_captures() {
        clear_cache();
        let pattern = utf16("(a)(b)?|^$");
        let first = unsafe { handle(&pattern, 0) };
        let second = unsafe { handle(&pattern, 0) };
        let first_subject = utf16("ab");
        let second_subject = utf16("a");
        let mut first_caps = [-1; 6];
        let mut second_caps = [-1; 6];
        let mut first_flags = 0;
        let mut second_flags = 0;

        assert_eq!(
            unsafe {
                mal_regexp_exec(
                    first,
                    first_subject.as_ptr(),
                    first_subject.len(),
                    0,
                    first_caps.as_mut_ptr(),
                    first_caps.len() as i32,
                    &mut first_flags,
                )
            },
            3
        );
        assert_eq!(
            unsafe {
                mal_regexp_exec(
                    second,
                    second_subject.as_ptr(),
                    second_subject.len(),
                    0,
                    second_caps.as_mut_ptr(),
                    second_caps.len() as i32,
                    &mut second_flags,
                )
            },
            3
        );
        assert_eq!(first_caps, [0, 2, 0, 1, 1, 2]);
        assert_eq!(second_caps, [0, 1, 0, 1, -1, -1]);
        assert_eq!(first_flags, EXEC_FAST);
        assert_eq!(second_flags, EXEC_FAST);

        let mut retained = [-1; 6];
        assert_eq!(
            unsafe {
                mal_regexp_copy_captures(first, retained.as_mut_ptr(), retained.len() as i32)
            },
            3
        );
        assert_eq!(retained, first_caps);

        unsafe {
            mal_regexp_release(first);
            mal_regexp_release(second);
        }
    }

    #[test]
    fn fast_literal_and_class_plan_writes_captures_without_a_match_allocation() {
        clear_cache();
        let pattern = utf16("^level=([A-Z]+);user=([a-z]+)-([0-9]+);action=([a-z]+);");
        let subject = utf16("level=INFO;user=alpha-17;action=read;");
        let compiled = unsafe { handle(&pattern, 0) };
        let compiled_pattern = unsafe { &*(compiled as *const CompiledPattern) };
        assert!(compiled_pattern.built.wide().is_some());

        let mut captures = [-1; 10];
        let mut flags = 0;
        assert_eq!(
            unsafe {
                mal_regexp_exec(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    0,
                    captures.as_mut_ptr(),
                    captures.len() as i32,
                    &mut flags,
                )
            },
            5
        );
        assert_eq!(flags, EXEC_FAST);
        assert_eq!(captures, [0, 37, 6, 10, 16, 21, 22, 24, 32, 36]);

        let mut retained = [-1; 10];
        assert_eq!(
            unsafe {
                mal_regexp_copy_captures(compiled, retained.as_mut_ptr(), retained.len() as i32)
            },
            5
        );
        assert_eq!(retained, captures);
        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn fast_entries_agree_with_the_general_entries_and_decline_other_patterns() {
        let route = r"^\/users\/([^\/]+)(\/)?$";
        let cases = [
            (route, FLAG_IGNORE_CASE, "/USERS/a%20b/", 3, 3),
            (route, FLAG_IGNORE_CASE, "/users/42", 3, 3),
            (route, FLAG_IGNORE_CASE, "/middleware", 0, 0),
            (r"\s*([^;\s]*)(?:;|\s|$)", 0, "  text/plain ;q=1", 2, 2),
            (r"(\d+)", FLAG_STICKY, "a12", 0, 0),
            (
                r"^(\D+)\1\.ts$",
                FLAG_IGNORE_CASE,
                "abAB.js",
                0,
                EXEC_NO_FAST_PLAN,
            ),
            (
                r"^(\D+)\1\.ts$",
                FLAG_IGNORE_CASE,
                "abAB.ts",
                2,
                EXEC_NO_FAST_PLAN,
            ),
        ];
        for (pattern, flags, subject, expected_general, expected_fast) in cases {
            let compiled = unsafe { handle(&utf16(pattern), flags) };
            let units = utf16(subject);
            let mut general = [-1; FAST_CAPTURE_SLOTS];
            let general_groups = unsafe {
                mal_regexp_exec(
                    compiled,
                    units.as_ptr(),
                    units.len(),
                    0,
                    general.as_mut_ptr(),
                    6,
                    core::ptr::null_mut(),
                )
            };
            let mut wide = [-1; FAST_CAPTURE_SLOTS];
            let wide_groups = unsafe {
                mal_regexp_exec_fast(compiled, units.as_ptr(), units.len(), 0, wide.as_mut_ptr())
            };
            let mut narrow = [-1; FAST_CAPTURE_SLOTS];
            let narrow_groups = unsafe {
                mal_regexp_exec_fast_latin1(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    0,
                    narrow.as_mut_ptr(),
                )
            };
            assert_eq!(
                (general_groups, wide_groups, narrow_groups),
                (expected_general, expected_fast, expected_fast),
                "{pattern} on {subject}"
            );
            let slots = 2 * expected_fast.max(0) as usize;
            assert_eq!(wide[..slots], general[..slots], "{pattern} on {subject}");
            assert_eq!(narrow[..slots], general[..slots], "{pattern} on {subject}");
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn unicode_set_operations_compare_case_folded_operands() {
        let flags = Flags::from("iv");
        for (pattern, subject, expected) in [
            (r"[\w--[a-r]]", "a2b😀bS", vec!["2", "S"]),
            (r"[[\q{AB|K}]&&[\q{ab}]]", "xabKkK", vec!["ab"]),
            (r"[\q{K|AB}--\q{k|ab}]", "ABKkK", vec![]),
            (r"[\q{AK}&&\q{ak}]", "AK aK", vec!["AK", "aK"]),
        ] {
            let re = Regex::with_flags(pattern, flags).unwrap();
            let matches: Vec<_> = re.find_iter(subject).map(|m| m.as_str(subject)).collect();
            assert_eq!(matches, expected, "{pattern}");
        }
    }

    #[test]
    fn single_character_class_strings_match_every_simple_case_equivalent() {
        let subject = "xabKkK";
        let re = Regex::with_flags(
            r"[\q{AB|k}]",
            regress_flags(FLAG_UNICODE_SETS | FLAG_IGNORE_CASE),
        )
        .unwrap();
        let matches: Vec<_> = re.find_iter(subject).map(|m| m.as_str(subject)).collect();
        assert_eq!(matches, ["ab", "K", "k", "K"]);
    }

    #[test]
    fn empty_class_strings_follow_longer_matches_and_remain_available_on_backtracking() {
        let flags = regress_flags(FLAG_UNICODE_SETS);
        for (pattern, subject, expected) in [
            (r"[\q{|ab}a]", "ab", "ab"),
            (r"[a\q{ab|}]", "ax", "a"),
            (r"[a\q{ab||}]", "x", ""),
            (r"[a\q{ab|}]ab", "ab", "ab"),
            (r"[\q{}&&\q{|x}]", "", ""),
        ] {
            let re = Regex::with_flags(pattern, flags).unwrap();
            assert_eq!(
                re.find(subject).map(|m| m.as_str(subject)),
                Some(expected),
                "{pattern}"
            );
        }
    }

    #[test]
    fn negated_unicode_sets_check_string_possibility_before_matching() {
        let flags = regress_flags(FLAG_UNICODE_SETS);
        for pattern in [
            r"[^\q{}]",
            r"[^[\q{a|}]]",
            r"[^\q{ab}&&\q{cd}]",
            r"[^\q{ab}--\q{ab}]",
        ] {
            assert!(Regex::with_flags(pattern, flags).is_err(), "{pattern}");
        }
        for pattern in [
            r"[^\q{a|b}]",
            r"[^\q{}&&a]",
            r"[^a--\q{}]",
            r"[^a&&\p{RGI_Emoji}]",
        ] {
            let re = Regex::with_flags(pattern, flags).unwrap();
            assert!(re.find("x").is_some(), "{pattern}");
        }
    }

    #[test]
    fn batches_leave_surrogate_pairs_of_unicode_patterns_to_single_searches() {
        let subject = [0xd83d, 0xde00, u16::from(b'a')];
        for (flags, start, groups, expected) in [
            (0, 0, 1, &[0, 0, 1, 1, 2, 3, 3, 3][..]),
            (FLAG_UNICODE, 0, 0, &[]),
            (FLAG_UNICODE, 1, 0, &[]),
            (FLAG_UNICODE, 2, 1, &[2, 3, 3, 3]),
        ] {
            let compiled = unsafe { handle(&utf16("a?"), flags) };
            let mut captures = [-1; 16];
            let (mut slots, mut next, mut attempts) = (0, 0, 0);
            let count = unsafe {
                mal_regexp_collect_fast(
                    compiled,
                    subject.as_ptr().cast(),
                    subject.len(),
                    0,
                    start,
                    captures.as_mut_ptr(),
                    captures.len(),
                    &mut slots,
                    &mut next,
                    &mut attempts,
                )
            };
            assert_eq!(count, groups);
            assert_eq!(&captures[..slots], expected);
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn unicode_searches_from_a_trail_surrogate_begin_at_its_pair() {
        let (b, x) = (u16::from(b'b'), u16::from(b'x'));
        let smile = [0xd83d, 0xde00];
        let smile_b = [0xd83d, 0xde00, b];
        let lone_trail = [x, 0xde00, b];
        let lead_then_pair = [0xd83d, 0xd83d, 0xde00];
        for (pattern, flags, subject, start, expected) in [
            ("a?", FLAG_UNICODE, &smile_b[..], 1, Some((0, 0))),
            ("a?", FLAG_UNICODE_SETS, &smile_b, 1, Some((0, 0))),
            ("a?", 0, &smile_b, 1, Some((1, 1))),
            ("a?", FLAG_UNICODE, &smile_b, 2, Some((2, 2))),
            ("[^a]", FLAG_UNICODE, &smile_b, 1, Some((0, 2))),
            (
                "[^a]",
                FLAG_UNICODE | FLAG_STICKY,
                &smile_b,
                1,
                Some((0, 2)),
            ),
            ("[^a]", FLAG_STICKY, &smile_b, 1, Some((1, 2))),
            ("\\u{1F600}", FLAG_UNICODE, &smile, 1, Some((0, 2))),
            ("^", FLAG_UNICODE, &smile, 1, Some((0, 0))),
            ("[^a]", FLAG_UNICODE, &lone_trail, 1, Some((1, 2))),
            ("[^a]", FLAG_UNICODE, &lead_then_pair, 2, Some((1, 3))),
            ("b", FLAG_UNICODE | FLAG_STICKY, &smile_b, 1, None),
        ] {
            let compiled = unsafe { handle(&utf16(pattern), flags) };
            assert!(!compiled.is_null());
            let range = |count: i32, caps: &[i32]| (count > 0).then(|| (caps[0], caps[1]));
            let mut caps = [-1; FAST_CAPTURE_SLOTS];
            let fast = unsafe {
                mal_regexp_exec_fast(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    start,
                    caps.as_mut_ptr(),
                )
            };
            if fast != EXEC_NO_FAST_PLAN {
                assert_eq!(
                    range(fast, &caps),
                    expected,
                    "fast /{pattern}/ from {start}"
                );
            }
            let mut caps = [-1; FAST_CAPTURE_SLOTS];
            let count = unsafe {
                mal_regexp_exec(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    start,
                    caps.as_mut_ptr(),
                    caps.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            assert_eq!(range(count, &caps), expected, "/{pattern}/ from {start}");
            unsafe { mal_regexp_release(compiled) };
        }
    }

    // Trying every start of the run would take longer than anyone waits for this test.
    #[test]
    fn searches_that_open_with_a_run_try_it_once() {
        let digits = utf16(&"1".repeat(1 << 21));
        for pattern in [
            r"\d+$x",
            r"(\d+)-",
            r"\d+(?=px)",
            r"\d+?(?=p|q)",
            r"\d{2,}(?!1|$)",
        ] {
            let units = utf16(pattern);
            let parts = compile_pattern(&units, 0).unwrap();
            let mut slots = [0i32; FAST_CAPTURE_SLOTS];
            assert_eq!(exec_wide(&parts, false, &digits, 0, &mut slots), 0);
            let bytes: Vec<u8> = digits.iter().map(|&unit| unit as u8).collect();
            assert_eq!(exec_bytes(&parts, false, &bytes, 0, &mut slots), 0);
            assert!(
                parts.general().find_from_utf16(&digits, 0).next().is_none(),
                "{pattern}"
            );
        }
    }

    fn capture_ranges(slots: &[i32], groups: usize) -> Vec<Option<(usize, usize)>> {
        slots[..2 * groups]
            .chunks_exact(2)
            .map(|pair| (pair[0] >= 0).then(|| (pair[0] as usize, pair[1] as usize)))
            .collect()
    }

    #[test]
    fn programs_agree_with_the_general_engine() {
        let cases = [
            (r"^(?:[^\n]|\n)*$", "🍎a\nÉ", FLAG_UNICODE),
            (
                r"^(?:[-?:](?=[a-zé猫𐐷])|(?![ ,])[a-zé猫𐐷])#*(?: *(?:[:](?=[a-zé猫𐐷])|[a-zé猫𐐷])#*)*$",
                "-é# 猫:𐐷",
                FLAG_UNICODE,
            ),
            (
                r"^(?:[-?:](?=[a-zé猫𐐷])|(?![ ,])[a-zé猫𐐷])#*(?: *(?:[:](?=[a-zé猫𐐷])|[a-zé猫𐐷])#*)*$",
                "-é# 猫:",
                FLAG_UNICODE,
            ),
            (r"^(?=[abc])(?:|a){2,3}bc*$", "abbc", FLAG_UNICODE),
            (
                r"^(?:(?![x]|\uFEFF)[\u0000-\u{10ffff}])*$",
                "🍎a\nÉ",
                FLAG_UNICODE,
            ),
            (
                r"^(?:(?![x]|\uFEFF)[\u0000-\u{10ffff}])*$",
                "🍎x\nÉ",
                FLAG_UNICODE,
            ),
            (
                r"^(?:(?=[\p{Letter}])[\u0000-\u{10ffff}])*$",
                "é猫𐐷",
                FLAG_UNICODE,
            ),
            (r"^\p{Letter}{3,4}$", "é猫𐐷", FLAG_UNICODE),
            (r"\p{Letter}+", "@😀é猫𐐷!", FLAG_UNICODE),
            (r"\p{Letter}+", "@😀é猫𐐷!", FLAG_UNICODE | FLAG_STICKY),
            (r".[/:]", "\n/x:猫/a", 0),
            (r".[/:]", "\n/x:猫/a", FLAG_STICKY),
            (r"[^abc][x]", "axbx\nxx", 0),
            (
                r#"([^\s=]+)\s*(=\s*(?:"([^"]*)"|'([^']*)'))?"#,
                "é='cat'\n魚=\"fish\"",
                FLAG_MULTILINE,
            ),
            (r"([^=\s]+)", "word\nnext", FLAG_MULTILINE),
            (r"^(?:be|berry|beet|bench|band)$", "beet", 0),
            (r"^(?:be|berry|beet|bench|band)$", "beer", 0),
            (
                r"^(?:ab|abcdefghi|abcdefghijklmno|abcdefghié)$",
                "abcdefghié",
                0,
            ),
            (
                r"^(?:ab|abcdefghi|abcdefghijklmno|abcdefghié)$",
                "abcdefghi\u{1e9}",
                0,
            ),
            (
                r"^(?:ab|abcdefghi|abcdefghijklmno|abcdefghié)$",
                "abcdefghijklmno",
                0,
            ),
            (r"^(?:~|[Nn]ull|NULL)?$", "", 0),
            (r"^(?:~|[Nn]ull|NULL)?$", "Null", FLAG_STICKY),
            (r"^(?:~|[Nn]ull|NULL)?$", "nULL", 0),
            (
                r"^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-(\d+))?$",
                "17.0-3",
                0,
            ),
            (
                r"^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-(\d+))?$",
                "17.00",
                0,
            ),
            (
                r"^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:-(\d+))?$",
                "17.0",
                0,
            ),
            (r"^([a-z]+)(?:(-\d+)q)?", "hi-4z", 0),
            (
                r"^([a-z]+)([0-9]{2})$",
                "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz12",
                0,
            ),
            (
                r"^([\u0100-\u011f]+)([0-9]{2})$",
                "ĀāĂăĄąĆćĈĉĊċČčĎďĐđĒēĔĕĖėĘęĚěĜĝĞğ57",
                0,
            ),
            (r"^(=?)\s?([v=\s]*)([0-9]+)$|^$", "= v==42", 0),
            (r"^([a-z]+)$|^([0-9]+)$", "42", 0),
            (r"^(?=$|/)", "/posts/p499", FLAG_IGNORE_CASE),
            (r"^/([^/]+?)(?=$|/)", "/posts/p499", FLAG_IGNORE_CASE),
            (r"^/([^/]+?)(?=$|/)", "/POSTS", FLAG_IGNORE_CASE),
            (r"^/([^/]+?)(?=$|/)", "/posts\n", FLAG_IGNORE_CASE),
            (r"(a+?)(?=$|b)", "xaaab", 0),
            (r"(a+?)(?=$|[bc])", "xaaac", 0),
            (r"(a+?)(?=$|B)", "xaaab", FLAG_IGNORE_CASE),
            (r"(?=$|\s)", "a b", 0),
            (r"(?=$|[^a-z])", "abcé", FLAG_IGNORE_CASE),
            (r"(?=$|.)", "a\n", 0),
            (r"(?=$|é)", "aé", 0),
            (r"(?<key>[a-z]+)=(?<value>\d+)", "route=123", 0),
            (r"(?<outer>(?<inner>birch))", "birch", 0),
            (r"(?:(?<tree>birch)|(?<tree>cedar))(?<tail>x)?", "cedar", 0),
            (r"(?:(?<tree>birch)|(?<tree>cedar))(?<tail>x)?", "birchx", 0),
            (r"(?<\u0061>é)(?<β>x)?", "é", 0),
            (r"(?<tree>[a-z]+)=(?<count>\d+)", "no match", 0),
            (r#"^(?:\/users\/([^\/]+))(?:\/$)?$"#, "/users/a b/", 0),
            (r#"^(?:\/middleware)(?:\/$)?$"#, "/middleware/", 0),
            (
                r#"^ *([A-Za-z0-9][A-Za-z0-9!#$&^_-]{0,126})\/([A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}) *$"#,
                " application/json ",
                0,
            ),
            (
                r#"^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$"#,
                "text/plain",
                0,
            ),
            (r#"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$"#, "token", 0),
            (r#"\+"#, "a+b", 0),
            (r#"%5B"#, "x%5By", 0),
            (
                r#"^[\x20\x09\x0a\x0d]*([^\x20\x09\x0a\x0d])"#,
                " \tvalue",
                0,
            ),
            (r#"^[\u0020-\u003A\u003D-\u007E]*$"#, "abc=;", 0),
            (r#"^text\/"#, "text/html", 0),
            (r#"a{2,3}b"#, "aaab", 0),
            (r#"(?:ab)?c$"#, "abc", 0),
            (r#"x(\d+)(?:\.(\d+))?y"#, "x12.5y", 0),
            (r#"(\w+)=([^;]*);?"#, "k=v;", 0),
            (r#"\s*,\s*"#, "a , b", 0),
            (r#"\u00e9+"#, "\u{e9}\u{e9}", 0),
            (r#".+"#, "abc", 0),
            (r#"a.c"#, "abc", 0),
            (r#"(a)(b)?"#, "ab", 0),
            (r#"[^a]+a"#, "bba", 0),
            (r#"^$"#, "", 0),
            (r#"x*"#, "xx", 0),
            (r#"([a-z]+)-(\d{2})"#, "ab-12", 0),
            (r#"(?:-(\S+))?$"#, "-foo", 0),
            (r#"\W\D"#, "!a", 0),
            (r#"(?:(a)b)?c"#, "abc", 0),
            (r#"x(?:(a)b)?"#, "xab", 0),
            (
                r#"^(?:\/users\/([^\/]+))(?:\/$)?$"#,
                "/Users/AB/",
                FLAG_IGNORE_CASE,
            ),
            (r#"^(?:\/json)(?:\/$)?$"#, "/JSON/", FLAG_IGNORE_CASE),
            (r#"[a-c]+X"#, "abCx", FLAG_IGNORE_CASE),
            (r#"(\w+)=([^;]*);?"#, "Key=Value;", FLAG_IGNORE_CASE),
            (r#"^text\/"#, "TEXT/html", FLAG_IGNORE_CASE),
            (r#"[^a-z]+"#, "1-A_", FLAG_IGNORE_CASE),
            (r#"x(\d+)y"#, "X12Y", FLAG_IGNORE_CASE),
            (r#"\W\Ds"#, "!aS", FLAG_IGNORE_CASE),
            (r#"[A-z]+"#, "a^Z", FLAG_IGNORE_CASE),
            (
                r#"; *([!#$%&'*+.^_`|~0-9A-Za-z-]+) *= *("(?:[\u000b\u0020\u0021\u0023-\u005b\u005d-\u007e\u0080-\u00ff]|\\[\u000b\u0020-\u00ff])*"|[!#$%&'*+.^_`|~0-9A-Za-z-]+) *"#,
                "; charset=\"u\\\"t\" ;q=0.5",
                0,
            ),
            (r#"(?:;|,)\s*"#, "a; b", 0),
            (r#"a(?:bc|d)*e"#, "abcdde", 0),
            (r#"x(?:y|$)"#, "xy", 0),
            (r#"(?:ab|cd)+"#, "abcdab", 0),
            (r#"(foo|bar)baz"#, "barbaz", 0),
            (
                r"^(\d{0,3}[a-z][a-z0-9]*|0|[1-9]\d*)(?:\.(\d+))?$",
                "12a4.9",
                0,
            ),
            (r"^/files/([^]+)(?:/$)?$", "/FiLes/\n/😀/", FLAG_IGNORE_CASE),
            (r#"(?:(a)|b)c"#, "bc", 0),
            (r#"(?:a|b)(c|d)?"#, "ad", FLAG_IGNORE_CASE),
            (
                r#"^\/users\/(?:([^\/]+?))\/?$"#,
                "/users/a b",
                FLAG_IGNORE_CASE,
            ),
            (
                r#"^\/users\/(?:([^\/]+?))\/?$"#,
                "/USERS/ab/",
                FLAG_IGNORE_CASE,
            ),
            (
                r#"^\/users\/(?:([^\/]+?))\/?$"#,
                "/users/a/b",
                FLAG_IGNORE_CASE,
            ),
            (
                r#"^\/users\/(?:([^\/]+?))\/?$"#,
                "/users/",
                FLAG_IGNORE_CASE,
            ),
            (r#"a+?b"#, "xaaab", 0),
            (r#"a{2,3}?b"#, "aaaab", 0),
            (r#"([a-z]+?)$"#, "ab1cd", 0),
            (r#"x([0-9]*?)y"#, "x12y", 0),
            (r#":\d{4}$|[^0-9a-z]"#, "cp:1252", 0),
            (r#":\d{4}$|[^0-9a-z]"#, "a:12b-", 0),
            (r#"a|ab"#, "xab", 0),
            (r#"(ab)|(a)"#, "xab", 0),
            (r#"x(?:a|ab)"#, "xab", 0),
            (r#"x(a|ab)?"#, "xab", 0),
            (r#"a|"#, "ba", 0),
            (r#"a(?:b|bc)"#, "ABC", FLAG_IGNORE_CASE),
            (r#"(([a-c]{1,3})z)"#, "aabczabz", 0),
            (r#"([a-z]+)=([0-9]{1,3})"#, "oak=1234;elm=9", 0),
            (r#"((ab)(c+))$"#, "xabccc", 0),
            (r#"((a{0})b)"#, "bab", 0),
            (r#"([\u0000-\uffff]+)"#, "aΣé", 0),
            (r#"users\/(\d+)"#, "/v1/users/42", FLAG_IGNORE_CASE),
            (r#"^(?:api\/)?users"#, "api/users", 0),
            (r#"^\/(?:json|form)\/x"#, "/FORM/X", FLAG_IGNORE_CASE),
            (r#"^a{2,4}b"#, "aaaab", 0),
            (r#"^x+y"#, "xXy", FLAG_IGNORE_CASE),
            (r#"^abcdefghijkl"#, "ABCDEFGHIJKL", FLAG_IGNORE_CASE),
            (r#"^\/(users)\/(\d+)"#, "/USERS/9", FLAG_IGNORE_CASE),
            (r#"^\/assets(?=$|\/)"#, "/assets/x", FLAG_IGNORE_CASE),
            (r#"^[@`]x"#, "`x", 0),
            (r#"^[\u00c0\u00e0]b"#, "\u{e0}b", 0),
            (r#"^\[x"#, "[x", FLAG_IGNORE_CASE),
            (r#"^\u00e9+x"#, "\u{e9}x", 0),
            (r#"^ab"#, "ab", 0),
            (
                r#"^\s*([^;\s]*)(?:;|\s|$)"#,
                "application/json; charset=utf-8",
                0,
            ),
            (r#"^\s*([^;\s]*)(?:;|\s|$)"#, " \u{3000}text/html ", 0),
            (r#"\s*([^;\s]*)(?:;|\s|$)"#, "a ;b", 0),
            (r#"\s*([^,]*)(?:,|$)"#, " x, y", 0),
            (r#"^(?:a|b)c"#, "bc", 0),
            (r#"(?:x(?:ab|c))+d"#, "xabxcd", 0),
            (r#"(?<=a)(?<letter>2)(?<digit>b)?"#, "a2b\u{1F680}b", 0),
            (r#"(?<!a)(2)(b)?"#, "a2b2b", 0),
            (r#"(?<=[ab]c)\d+"#, "ac12 bc3 c4", 0),
            (r#"(?<![a-z_])x"#, "ax _x x", 0),
            (r#"(?<=A)b"#, "ab Ab aB", FLAG_IGNORE_CASE),
            (r#"(?<=\$)\d+(?:\.\d+)?"#, "$12.5 13 $7", 0),
            (r#"(?<=a)(?<!ba)c"#, "ac bac aac", 0),
            (r#"^(?<=a)b"#, "ab", 0),
            (r#"^(?<!a)b"#, "b", 0),
            (r#"(?<=)a"#, "ba", 0),
            (r#"(?<!)a"#, "ba", 0),
            (r#"(?<=\u{1F680})b"#, "\u{1F680}b b", FLAG_UNICODE),
            (r#"(?<!a)b"#, "\u{1F680}b ab", FLAG_UNICODE),
            (
                r"(?<letter>[[a-c]--[b]])(?<digit>2)?",
                "a2b\u{1F680}b",
                FLAG_UNICODE_SETS,
            ),
            (
                r"(?<letter>[[a-c]&&[b-d]])(?<digit>2)?",
                "a2b\u{1F680}b",
                FLAG_UNICODE_SETS,
            ),
            (
                r"([[a-z]--[aeiou]]{2,})(\d)?",
                "street rhythm2",
                FLAG_UNICODE_SETS,
            ),
            (r"[\w--\d]+", "ab12_c\u{e9}", FLAG_UNICODE_SETS),
            (r"[[^a-z]&&[\x20-\x7e]]", "a B;", FLAG_UNICODE_SETS),
            (r"[\D&&[0-9a]]", "0a9", FLAG_UNICODE_SETS),
            (
                r"[[\s\w]--[\x80-\u{10FFFF}]]+",
                "a b\u{3000}\u{1F680}c",
                FLAG_UNICODE_SETS,
            ),
            (
                r"[\q{a|\u00e9|x}\d]+",
                "xa9\u{e9}\u{1F680}",
                FLAG_UNICODE_SETS,
            ),
            (r"[a--b]c", "ac bc", FLAG_UNICODE_SETS),
            (r"[\-\&\q{\}}]", "-&}", FLAG_UNICODE_SETS),
        ];
        let extras = [
            'a', 'b', 'c', 'x', 'y', 'Z', '0', '9', ' ', '/', ';', '=', ',', '-', '.', '\t',
            '\u{e9}', '\u{ff}', '\u{100}', '\u{2028}', '\u{3000}', 'A', 'S', 'X', '\u{c9}',
            '\u{17f}', '\u{212a}', 'k', 's',
        ];
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for (pattern, seed, flags) in cases {
            let units = utf16(pattern);
            let parts = compile_pattern(&units, flags)
                .unwrap_or_else(|error| panic!("{pattern}: {error:?}"));
            assert!(parts.wide().is_some(), "{pattern} has no program");
            let regex = parts.general();
            let mut alphabet: Vec<u16> =
                units.iter().copied().filter(|unit| *unit < 0x80).collect();
            alphabet.extend(extras.iter().map(|unit| *unit as u16));
            for round in 0..1200 {
                let mut subject: Vec<u16> = if round % 2 == 0 {
                    utf16(seed)
                } else {
                    Vec::new()
                };
                let edits = if round % 2 == 0 {
                    next() % 4
                } else {
                    next() % 11
                };
                for _ in 0..edits {
                    let unit = alphabet[(next() % alphabet.len() as u64) as usize];
                    let position = (next() % (subject.len() as u64 + 1)) as usize;
                    match next() % 3 {
                        0 if position < subject.len() => subject[position] = unit,
                        1 if position < subject.len() => {
                            subject.remove(position);
                        }
                        _ => subject.insert(position, unit),
                    }
                }
                for start in 0..=subject.len() {
                    // A search in code points starts at a whole one.
                    if code_point_start(&parts, &subject, start) != start {
                        continue;
                    }
                    let found = if flags & (FLAG_UNICODE | FLAG_UNICODE_SETS) != 0 {
                        regex.find_from_utf16(&subject, start).next()
                    } else {
                        regex.find_from_ucs2(&subject, start).next()
                    };
                    let expected = found.map(|found| {
                        let groups = found
                            .captures
                            .iter()
                            .map(|capture| capture.as_ref().map(|range| (range.start, range.end)));
                        let mut ranges = vec![Some((found.range.start, found.range.end))];
                        ranges.extend(groups);
                        ranges
                    });
                    // A sticky search succeeds exactly when the search from `start`
                    // finds its first match there.
                    let sticky = expected
                        .clone()
                        .filter(|ranges| ranges[0].is_some_and(|(begin, _)| begin == start));
                    let bytes: Option<Vec<u8>> = subject
                        .iter()
                        .map(|&unit| u8::try_from(unit).ok())
                        .collect();
                    for (only_start, expected) in [(false, &expected), (true, &sticky)] {
                        let mut slots = [-1; FAST_CAPTURE_SLOTS];
                        let wide = exec_wide(&parts, only_start, &subject, start, &mut slots);
                        // Only a surrogate in a pattern about code points is left to the engine.
                        if wide != EXEC_NO_FAST_PLAN {
                            let found = (wide != 0).then(|| capture_ranges(&slots, wide as usize));
                            assert_eq!(&found, expected, "{pattern} on {subject:?} from {start}");
                        }
                        let Some(bytes) = &bytes else { continue };
                        let narrow = exec_bytes(&parts, only_start, bytes, start, &mut slots);
                        if narrow != EXEC_NO_FAST_PLAN {
                            let found =
                                (narrow != 0).then(|| capture_ranges(&slots, narrow as usize));
                            assert_eq!(&found, expected, "{pattern} on {bytes:?} from {start}");
                        }
                    }
                }
            }
        }
    }

    fn assert_boundary_match(pattern: &str, flags: u32, hit: &str, miss: &str, captures: &[i32]) {
        let compiled = unsafe { handle(&utf16(pattern), flags) };
        let mut slots = [0; FAST_CAPTURE_SLOTS];
        for (text, expected) in [(hit, captures), (miss, &[][..])] {
            let subject = utf16(text);
            let groups = unsafe {
                mal_regexp_exec(
                    compiled,
                    subject.as_ptr(),
                    subject.len(),
                    0,
                    slots.as_mut_ptr(),
                    slots.len() as i32,
                    core::ptr::null_mut(),
                )
            };
            assert_eq!(groups as usize * 2, expected.len(), "{pattern} on {text:?}");
            assert_eq!(&slots[..expected.len()], expected, "{pattern} on {text:?}");
        }
        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn whole_input_matches_at_and_beyond_table_limits() {
        for size in [63, 64] {
            let hit = "a".repeat(size);
            let pattern = format!("^(?=a){hit}$");
            assert_boundary_match(&pattern, FLAG_UNICODE, &hit, &hit[1..], &[0, size as i32]);
        }
        for size in [47, 48] {
            let set: String = (0..size)
                .map(|index| char::from_u32(0x4e00 + 2 * index).unwrap())
                .collect();
            let last = set.chars().last().unwrap().to_string();
            assert_boundary_match(
                &format!("^(?=[{set}])[{set}]+$"),
                FLAG_UNICODE,
                &last,
                "丁",
                &[0, 1],
            );
        }
        for count in [4, 5] {
            let hit = "ab".repeat(count);
            assert_boundary_match(
                &format!("^(?=a)(?:ab){{{count}}}$"),
                FLAG_UNICODE,
                &hit,
                &hit[2..],
                &[0, hit.len() as i32],
            );
        }
        for size in [2048, 2049] {
            let pattern = format!("^(?=a)[^{}]*$", "b".repeat(size - "^(?=a)[^]*$".len()));
            assert_boundary_match(&pattern, FLAG_UNICODE, "a😀", "ab", &[0, 3]);
        }
    }

    #[test]
    fn word_matches_at_and_beyond_table_limits() {
        for width in [16, 17] {
            let hit = "a".repeat(width);
            assert_boundary_match(
                &format!("^(?:{hit}|b)$"),
                0,
                &hit,
                &hit[1..],
                &[0, width as i32],
            );
        }
        for count in [64, 65] {
            let words: Vec<_> = (0..count).map(|id| format!("w{id:02}")).collect();
            assert_boundary_match(
                &format!("^(?:{})$", words.join("|")),
                0,
                &words[count - 1],
                "w99",
                &[0, 3],
            );
        }
        for size in [1024, 1025] {
            let mut words: Vec<_> = (0..63).map(|id| format!("w{id:02}abcdefghijkl")).collect();
            let last = "z".repeat(size - words.join("|").len() - "^(?:|)$".len());
            words.push(last.clone());
            assert_boundary_match(
                &format!("^(?:{})$", words.join("|")),
                0,
                &last,
                &last[1..],
                &[0, last.len() as i32],
            );
        }
    }

    #[test]
    fn captures_survive_the_dispatch_table_and_program_limits() {
        for width in [64, 65] {
            let last = char::from_u32(0x30 + width - 1).unwrap();
            assert_boundary_match(
                &format!("^(0a|{last}b|[5-9]+)(c)$"),
                0,
                &format!("{last}bc"),
                &format!("{last}ac"),
                &[0, 3, 0, 2, 2, 3],
            );
        }
        for total in [126, 127] {
            let mut pattern = String::from("^(k)");
            let mut hit = String::from("k");
            for start in (0..total).step_by(26) {
                let arms: Vec<_> = (0..(total - start).min(26))
                    .map(|offset| format!("{}x", (b'a' + offset as u8) as char))
                    .collect();
                pattern.push_str(&format!("(?:{})", arms.join("|")));
                hit.push_str(arms.last().unwrap());
            }
            pattern.push('$');
            assert_boundary_match(
                &pattern,
                0,
                &hit,
                &hit[..hit.len() - 1],
                &[0, hit.len() as i32, 0, 1],
            );
        }
    }

    unsafe fn exec_latin1(
        compiled: *mut core::ffi::c_void,
        subject: &[u8],
        identity: usize,
        epoch: u32,
        caps: &mut [i32],
        flags: &mut u32,
    ) -> i32 {
        unsafe {
            mal_regexp_exec_latin1(
                compiled,
                subject.as_ptr(),
                subject.len(),
                0,
                identity as *const core::ffi::c_void,
                11,
                epoch,
                caps.as_mut_ptr(),
                caps.len() as i32,
                flags,
            )
        }
    }

    #[test]
    fn an_overlapping_suffix_can_require_a_shorter_capture() {
        for (pattern, subject, expected) in [
            (r"^(\d*x|\d+)x$", "12x", [0, 3, 0, 2]),
            (r"^([^]{1,2})(?:bc)?$", "abc", [0, 3, 0, 1]),
            (r"^([^]+?)(?:bc)?$", "abc", [0, 3, 0, 1]),
        ] {
            let compiled = unsafe { handle(&utf16(pattern), 0) };
            let mut caps = [-1; 4];
            let count =
                unsafe { exec_latin1(compiled, subject.as_bytes(), 1, 0, &mut caps, &mut 0) };
            assert_eq!(count, 2, "{pattern} on {subject}");
            assert_eq!(caps, expected, "{pattern} on {subject}");
            unsafe { mal_regexp_release(compiled) };
        }
    }

    #[test]
    fn a_failed_greedy_group_cannot_skip_a_participating_capture() {
        let pattern = utf16(r"^(?:(a?)a)?(a*)$");
        let compiled = unsafe { handle(&pattern, 0) };
        let mut slots = [-1; FAST_CAPTURE_SLOTS];
        for (subject, expected) in [
            ("a", [0, 1, 0, 0, 1, 1]),
            ("", [0, 0, -1, -1, 0, 0]),
            ("aaa", [0, 3, 0, 1, 2, 3]),
        ] {
            let bytes = subject.as_bytes();
            let mut count = unsafe {
                mal_regexp_exec_fast_latin1(
                    compiled,
                    bytes.as_ptr(),
                    bytes.len(),
                    0,
                    slots.as_mut_ptr(),
                )
            };
            if count == EXEC_NO_FAST_PLAN {
                count = unsafe {
                    exec_latin1(
                        compiled,
                        bytes,
                        bytes.as_ptr() as usize,
                        0,
                        &mut slots,
                        &mut 0,
                    )
                };
            }
            assert_eq!(count, 3);
            assert_eq!(slots[..6], expected, "{subject:?}");
        }
        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn a_back_reference_ignores_the_case_of_latin1_subjects() {
        clear_cache();
        // A back-reference folds subject units while matching.
        let pattern = utf16(r"(\w)\1x");
        let compiled = unsafe { handle(&pattern, FLAG_IGNORE_CASE) };
        let mut caps = [-1; 4];
        let mut flags = 0;

        assert_eq!(
            unsafe { exec_latin1(compiled, b"ab aAX", 1, 7, &mut caps, &mut flags) },
            2
        );
        assert_eq!(caps, [3, 6, 3, 4]);

        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn bytes_above_ascii_are_no_digits_or_letters_of_the_pattern() {
        clear_cache();
        let pattern = utf16("id=([0-9]+);");
        let compiled = unsafe { handle(&pattern, 0) };
        assert!(unsafe { &*(compiled as *const CompiledPattern) }
            .built
            .bytes()
            .is_some());
        let subject = b"\xe9\xe9\xe9id=\xb9;id=314;";
        let mut caps = [-1; 4];
        let mut flags = 0;

        assert_eq!(
            unsafe { exec_latin1(compiled, subject, 1, 7, &mut caps, &mut flags) },
            2
        );
        assert_eq!(flags, EXEC_FAST | EXEC_LATIN1);
        assert_eq!(caps, [8, 15, 11, 14]);

        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn subject_cache_entries_do_not_answer_for_another_encoding() {
        clear_cache();
        let pattern = utf16(r"(b)\1|^$");
        let compiled = unsafe { handle(&pattern, FLAG_IGNORE_CASE) };
        // Only the general program folds a back-reference, so both entries go through the cache.
        assert!(unsafe { &*(compiled as *const CompiledPattern) }
            .built
            .bytes()
            .is_none());
        let subject = "abBa";
        let wide = utf16(subject);
        let mut caps = [-1; 4];
        let mut flags = 0;

        assert_eq!(
            unsafe { exec_latin1(compiled, subject.as_bytes(), 5, 7, &mut caps, &mut flags) },
            2
        );
        assert_eq!(flags, EXEC_LATIN1 | EXEC_CACHE_FILL);
        assert_eq!(
            unsafe {
                mal_regexp_exec(
                    compiled,
                    wide.as_ptr(),
                    wide.len(),
                    0,
                    caps.as_mut_ptr(),
                    caps.len() as i32,
                    &mut flags,
                )
            },
            2
        );
        assert_eq!(flags & (EXEC_FAST | EXEC_LATIN1), 0);
        assert_eq!(caps, [1, 3, 1, 2]);

        unsafe { mal_regexp_release(compiled) };
    }

    #[test]
    fn compile_flags_are_part_of_the_cache_key() {
        clear_cache();
        let pattern = utf16("a");
        let plain = compile_pattern(&pattern, 0).unwrap();
        let ignore_case = compile_pattern(&pattern, FLAG_IGNORE_CASE).unwrap();

        assert!(!Rc::ptr_eq(&plain, &ignore_case));
        assert_eq!(cache_len(), 2);
        assert!(plain
            .general()
            .find_from_ucs2(&utf16("A"), 0)
            .next()
            .is_none());
        assert!(ignore_case
            .general()
            .find_from_ucs2(&utf16("A"), 0)
            .next()
            .is_some());
    }

    #[test]
    fn invalid_patterns_are_not_cached() {
        clear_cache();
        let pattern = utf16("(");

        assert!(compile_pattern(&pattern, 0).is_err());
        assert!(check_pattern(&pattern, 0).is_err());
        assert_eq!(cache_len(), 0);
    }

    #[test]
    fn checking_a_pattern_leaves_its_program_unchanged() {
        clear_cache();
        let pattern = utf16("(?<word>b+)c");
        assert!(check_pattern(&pattern, 0).is_ok());
        let first = compile_pattern(&pattern, 0).unwrap();
        assert!(check_pattern(&pattern, 0).is_ok());
        let second = compile_pattern(&pattern, 0).unwrap();

        assert!(Rc::ptr_eq(&first, &second));
        assert_eq!(cache_len(), 1);
        assert_eq!(
            first
                .general()
                .find_from_ucs2(&utf16("abbc"), 0)
                .next()
                .unwrap()
                .range(),
            1..4
        );
    }

    #[test]
    fn checked_patterns_wait_in_a_bounded_cache_of_their_own() {
        clear_cache();
        let program = utf16("used");
        let first = compile_pattern(&program, 0).unwrap();
        for index in 0..=PARSED_CACHE_CAPACITY {
            assert!(check_pattern(&utf16(&format!("defined-{index}")), 0)
                .unwrap()
                .is_none());
        }

        assert_eq!(cache_len(), PARSED_CACHE_CAPACITY + 1);
        assert!(Rc::ptr_eq(&first, &compile_pattern(&program, 0).unwrap()));
    }

    #[test]
    fn cache_is_bounded_and_evicts_the_least_recent_pattern() {
        clear_cache();
        let first_pattern = utf16("pattern-0");
        let first = compile_pattern(&first_pattern, 0).unwrap();

        for index in 1..=PATTERN_CACHE_CAPACITY {
            let pattern = utf16(&format!("pattern-{index}"));
            assert!(compile_pattern(&pattern, 0).is_ok());
        }
        assert_eq!(cache_len(), PATTERN_CACHE_CAPACITY);

        let recompiled = compile_pattern(&first_pattern, 0).unwrap();
        assert!(!Rc::ptr_eq(&first, &recompiled));
        assert_eq!(cache_len(), PATTERN_CACHE_CAPACITY);
    }
}
