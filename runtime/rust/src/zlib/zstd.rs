// Portions derived from Node.js src/node_zlib.cc (MIT); see THIRD_PARTY_NOTICES.md.
//! Zstandard codecs over the C libzstd that zstd-sys builds.
//!
//! The pump loops port Node's ZstdCompressContext and ZstdDecompressContext, so
//! frame boundaries, trailing input and pledged sizes behave as in node:zlib.

use core::ffi::{c_char, c_int, c_uint, c_void};

use super::{
    Codec, PumpResult, MAL_ZLIB_STATUS_INVALID_ARGUMENT, MAL_ZLIB_STATUS_NEED_INPUT,
    MAL_ZLIB_STATUS_NEED_OUTPUT, MAL_ZLIB_STATUS_STREAM_END, MAL_ZLIB_STATUS_TRAILING_JUNK,
    MAL_ZLIB_STATUS_TRUNCATED, MAL_ZLIB_STATUS_ZSTD_ERROR,
};

// zstd-sys builds and links libzstd. Its bindings model parameters as Rust enums,
// while Node passes any in-range id through to libzstd and reports its refusal,
// so these declarations take the C enums as plain ints.
use zstd_sys as _;

#[repr(C)]
struct InBuffer {
    src: *const c_void,
    size: usize,
    pos: usize,
}

#[repr(C)]
struct OutBuffer {
    dst: *mut c_void,
    size: usize,
    pos: usize,
}

enum CCtx {}
enum DCtx {}

const RESET_SESSION_ONLY: c_int = 1;
const END_CONTINUE: c_int = 0;
const END_END: c_int = 2;
const ERROR_SRC_SIZE_WRONG: c_int = 72;
const CONTENT_SIZE_UNKNOWN: u64 = u64::MAX;

extern "C" {
    fn ZSTD_createCCtx() -> *mut CCtx;
    fn ZSTD_freeCCtx(cctx: *mut CCtx) -> usize;
    fn ZSTD_CCtx_setParameter(cctx: *mut CCtx, param: c_int, value: c_int) -> usize;
    fn ZSTD_CCtx_setPledgedSrcSize(cctx: *mut CCtx, size: u64) -> usize;
    fn ZSTD_CCtx_loadDictionary(cctx: *mut CCtx, dict: *const c_void, size: usize) -> usize;
    fn ZSTD_CCtx_reset(cctx: *mut CCtx, reset: c_int) -> usize;
    fn ZSTD_compressStream2(
        cctx: *mut CCtx,
        output: *mut OutBuffer,
        input: *mut InBuffer,
        end: c_int,
    ) -> usize;
    fn ZSTD_createDCtx() -> *mut DCtx;
    fn ZSTD_freeDCtx(dctx: *mut DCtx) -> usize;
    fn ZSTD_DCtx_setParameter(dctx: *mut DCtx, param: c_int, value: c_int) -> usize;
    fn ZSTD_DCtx_loadDictionary(dctx: *mut DCtx, dict: *const c_void, size: usize) -> usize;
    fn ZSTD_DCtx_reset(dctx: *mut DCtx, reset: c_int) -> usize;
    fn ZSTD_decompressStream(
        dctx: *mut DCtx,
        output: *mut OutBuffer,
        input: *mut InBuffer,
    ) -> usize;
    fn ZSTD_isError(result: usize) -> c_uint;
    fn ZSTD_getErrorCode(result: usize) -> c_int;
    fn ZSTD_getErrorString(code: c_int) -> *const c_char;
}

/// Creation failures, reported as Node's ERR_ZLIB_INITIALIZATION_FAILED messages.
pub const MAL_ZLIB_ZSTD_INIT_CONTEXT: i32 = -1;
pub const MAL_ZLIB_ZSTD_INIT_DICTIONARY: i32 = -2;
pub const MAL_ZLIB_ZSTD_INIT_PLEDGED_SIZE: i32 = -3;
pub const MAL_ZLIB_ZSTD_INIT_PARAMETER: i32 = -4;

/// The C view of `MalZlibZstdOptions` in mal_zlib.h.
#[repr(C)]
pub struct MalZlibZstdOptions {
    params: *const i32,
    param_count: usize,
    pledged_src_size: u64,
    dictionary: *const u8,
    dictionary_len: usize,
}

fn failed(result: usize) -> bool {
    unsafe { ZSTD_isError(result) != 0 }
}

fn error_status(result: usize) -> i32 {
    MAL_ZLIB_STATUS_ZSTD_ERROR - unsafe { ZSTD_getErrorCode(result) }
}

fn buffers(input: &[u8], output: &mut [u8]) -> (InBuffer, OutBuffer) {
    (
        InBuffer {
            src: input.as_ptr().cast(),
            size: input.len(),
            pos: 0,
        },
        OutBuffer {
            dst: output.as_mut_ptr().cast(),
            size: output.len(),
            pos: 0,
        },
    )
}

/// libzstd's message for a `ZSTD_ErrorCode`, as a static NUL-terminated string.
#[no_mangle]
pub extern "C" fn mal_zlib_zstd_error_message(code: u32) -> *const c_char {
    unsafe { ZSTD_getErrorString(code as c_int) }
}

pub(super) struct ZstdEncoder {
    cctx: *mut CCtx,
    pledged_src_size: u64,
    consumed_src_size: Option<u64>,
    // A frame is complete once ZSTD_e_end returned 0; until then reset would drop
    // the part of the frame that was already written out.
    frame_complete: bool,
}

impl ZstdEncoder {
    /// Applies the dictionary, pledged size and then each `(id, value)` pair in
    /// order, as Node's ZstdStream::Init does.
    pub(super) fn new(options: &MalZlibZstdOptions) -> Result<Self, i32> {
        let cctx = unsafe { ZSTD_createCCtx() };
        if cctx.is_null() {
            return Err(MAL_ZLIB_ZSTD_INIT_CONTEXT);
        }
        let encoder = Self {
            cctx,
            pledged_src_size: options.pledged_src_size,
            consumed_src_size: (options.pledged_src_size != CONTENT_SIZE_UNKNOWN).then_some(0),
            frame_complete: true,
        };
        if options.dictionary_len > 0
            && failed(unsafe {
                ZSTD_CCtx_loadDictionary(cctx, options.dictionary.cast(), options.dictionary_len)
            })
        {
            return Err(MAL_ZLIB_ZSTD_INIT_DICTIONARY);
        }
        if failed(unsafe { ZSTD_CCtx_setPledgedSrcSize(cctx, options.pledged_src_size) }) {
            return Err(MAL_ZLIB_ZSTD_INIT_PLEDGED_SIZE);
        }
        for (id, value) in params(options) {
            if failed(unsafe { ZSTD_CCtx_setParameter(cctx, id, value) }) {
                return Err(MAL_ZLIB_ZSTD_INIT_PARAMETER);
            }
        }
        Ok(encoder)
    }
}

impl Drop for ZstdEncoder {
    fn drop(&mut self) {
        unsafe { ZSTD_freeCCtx(self.cctx) };
    }
}

impl Codec for ZstdEncoder {
    fn pump(&mut self, input: &[u8], output: &mut [u8], flush: i32) -> PumpResult {
        if !(END_CONTINUE..=END_END).contains(&flush) {
            return (0, 0, MAL_ZLIB_STATUS_INVALID_ARGUMENT);
        }
        let (mut source, mut target) = buffers(input, output);
        let remaining = unsafe { ZSTD_compressStream2(self.cctx, &mut target, &mut source, flush) };
        if let Some(consumed) = self.consumed_src_size.as_mut() {
            *consumed += source.pos as u64;
        }
        if failed(remaining) {
            self.frame_complete = false;
            return (source.pos, target.pos, error_status(remaining));
        }
        let mut status = if target.pos == target.size || (flush != END_CONTINUE && remaining != 0) {
            MAL_ZLIB_STATUS_NEED_OUTPUT
        } else {
            MAL_ZLIB_STATUS_NEED_INPUT
        };
        if remaining == 0 && flush == END_END {
            self.frame_complete = true;
            // libzstd overrides the pledge when one ZSTD_e_end call holds the whole
            // frame, so Node checks the consumed size itself.
            if self
                .consumed_src_size
                .take()
                .is_some_and(|consumed| consumed != self.pledged_src_size)
            {
                status = MAL_ZLIB_STATUS_ZSTD_ERROR - ERROR_SRC_SIZE_WRONG;
            }
        } else {
            self.frame_complete = false;
        }
        (source.pos, target.pos, status)
    }

    fn is_finished(&mut self) -> bool {
        self.frame_complete
    }

    fn reset(&mut self) {
        unsafe {
            ZSTD_CCtx_reset(self.cctx, RESET_SESSION_ONLY);
            ZSTD_CCtx_setPledgedSrcSize(self.cctx, self.pledged_src_size);
        }
        self.consumed_src_size = (self.pledged_src_size != CONTENT_SIZE_UNKNOWN).then_some(0);
        self.frame_complete = true;
    }
}

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];
const SKIPPABLE_MAGIC: [u8; 4] = [0x50, 0x2a, 0x4d, 0x18];

pub(super) struct ZstdDecoder {
    dctx: *mut DCtx,
    frame_complete: bool,
    decoding_frame_after_complete: bool,
    ignoring_trailing_input: bool,
    reject_trailing_input: bool,
    frame_prefix_size: usize,
    // Bit 0: the next frame can still be a zstd frame; bit 1: a skippable frame.
    possible_frame_types: u8,
}

impl ZstdDecoder {
    pub(super) fn new(options: &MalZlibZstdOptions) -> Result<Self, i32> {
        let dctx = unsafe { ZSTD_createDCtx() };
        if dctx.is_null() {
            return Err(MAL_ZLIB_ZSTD_INIT_CONTEXT);
        }
        let decoder = Self {
            dctx,
            frame_complete: false,
            decoding_frame_after_complete: false,
            ignoring_trailing_input: false,
            reject_trailing_input: false,
            frame_prefix_size: 0,
            possible_frame_types: 0,
        };
        if options.dictionary_len > 0
            && failed(unsafe {
                ZSTD_DCtx_loadDictionary(dctx, options.dictionary.cast(), options.dictionary_len)
            })
        {
            return Err(MAL_ZLIB_ZSTD_INIT_DICTIONARY);
        }
        for (id, value) in params(options) {
            if failed(unsafe { ZSTD_DCtx_setParameter(dctx, id, value) }) {
                return Err(MAL_ZLIB_ZSTD_INIT_PARAMETER);
            }
        }
        Ok(decoder)
    }

    fn in_frame_prefix(&self) -> bool {
        self.decoding_frame_after_complete && self.frame_prefix_size < 4
    }

    /// Classifies the bytes after a complete frame. Node decodes a following zstd or
    /// skippable frame and silently ignores or, when rejecting, refuses anything else.
    fn scan_frame_prefix(&mut self, input: &[u8]) {
        for &byte in input.iter().take(4 - self.frame_prefix_size) {
            let index = self.frame_prefix_size;
            if byte != ZSTD_MAGIC[index] {
                self.possible_frame_types &= !0b01;
            }
            let skippable = if index == 0 {
                byte & 0xf0 == SKIPPABLE_MAGIC[0]
            } else {
                byte == SKIPPABLE_MAGIC[index]
            };
            if !skippable {
                self.possible_frame_types &= !0b10;
            }
            self.frame_prefix_size += 1;
        }
    }
}

impl Drop for ZstdDecoder {
    fn drop(&mut self) {
        unsafe { ZSTD_freeDCtx(self.dctx) };
    }
}

impl Codec for ZstdDecoder {
    fn pump(&mut self, input: &[u8], output: &mut [u8], _flush: i32) -> PumpResult {
        if self.ignoring_trailing_input {
            return (0, 0, MAL_ZLIB_STATUS_STREAM_END);
        }
        let (mut source, mut target) = buffers(input, output);
        loop {
            if self.frame_complete {
                if source.pos == source.size {
                    break;
                }
                self.decoding_frame_after_complete = true;
                self.frame_prefix_size = 0;
                self.possible_frame_types = 0b11;
            }
            if self.decoding_frame_after_complete && self.frame_prefix_size < 4 {
                self.scan_frame_prefix(&input[source.pos..]);
                if self.possible_frame_types == 0 {
                    self.frame_complete = true;
                    self.decoding_frame_after_complete = false;
                    if self.reject_trailing_input {
                        return (source.pos, target.pos, MAL_ZLIB_STATUS_TRAILING_JUNK);
                    }
                    self.ignoring_trailing_input = true;
                    return (source.pos, target.pos, MAL_ZLIB_STATUS_STREAM_END);
                }
            }
            let result = unsafe { ZSTD_decompressStream(self.dctx, &mut target, &mut source) };
            if failed(result) {
                self.frame_complete = false;
                return (source.pos, target.pos, error_status(result));
            }
            self.frame_complete = result == 0;
            if self.frame_complete {
                self.decoding_frame_after_complete = false;
            }
            if !(self.frame_complete && source.pos < source.size && target.pos < target.size) {
                break;
            }
        }
        let status = if target.pos == target.size {
            MAL_ZLIB_STATUS_NEED_OUTPUT
        } else {
            MAL_ZLIB_STATUS_NEED_INPUT
        };
        (source.pos, target.pos, status)
    }

    /// Node's GetErrorInfo under ZSTD_e_end: complete frames end the stream, and so
    /// does an incomplete prefix of what follows one, unless trailing input is refused.
    fn is_finished(&mut self) -> bool {
        self.ignoring_trailing_input
            || self.frame_complete
            || (!self.reject_trailing_input && self.in_frame_prefix())
    }

    fn unfinished_status(&self) -> i32 {
        if self.in_frame_prefix() {
            MAL_ZLIB_STATUS_TRAILING_JUNK
        } else {
            MAL_ZLIB_STATUS_TRUNCATED
        }
    }

    fn reject_trailing_input(&mut self) {
        self.reject_trailing_input = true;
    }

    fn reset(&mut self) {
        unsafe { ZSTD_DCtx_reset(self.dctx, RESET_SESSION_ONLY) };
        self.frame_complete = false;
        self.decoding_frame_after_complete = false;
        self.ignoring_trailing_input = false;
        self.frame_prefix_size = 0;
        self.possible_frame_types = 0;
    }
}

fn params(options: &MalZlibZstdOptions) -> impl Iterator<Item = (c_int, c_int)> + '_ {
    let pairs: &[i32] = if options.param_count == 0 || options.params.is_null() {
        &[]
    } else {
        unsafe { core::slice::from_raw_parts(options.params, options.param_count * 2) }
    };
    pairs.chunks_exact(2).map(|pair| (pair[0], pair[1]))
}
