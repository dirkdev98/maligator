/*
 * mal_zlib.h - flat streaming codec ABI (deflate, gzip, Brotli, Zstandard) for the Rust backend.
 * The caller owns all input/output storage; the opaque stream retains no buffer
 * pointers across calls. Available only when Cargo feature `zlib` is linked.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define MAL_ZLIB_ABI_VERSION 6u

typedef struct MalZlibStream MalZlibStream;

#define MAL_ZLIB_FORMAT_ZLIB   1u
#define MAL_ZLIB_FORMAT_GZIP   2u
#define MAL_ZLIB_FORMAT_BROTLI 3u
#define MAL_ZLIB_FORMAT_RAW    4u
/* Decode only: gzip when the first byte is 0x1f, zlib otherwise. */
#define MAL_ZLIB_FORMAT_UNZIP  5u
#define MAL_ZLIB_FORMAT_ZSTD   6u

#define MAL_ZLIB_STATUS_NEED_INPUT        1
#define MAL_ZLIB_STATUS_NEED_OUTPUT       2
#define MAL_ZLIB_STATUS_STREAM_END        3
#define MAL_ZLIB_STATUS_DATA_ERROR       -1
#define MAL_ZLIB_STATUS_TRUNCATED        -2
#define MAL_ZLIB_STATUS_INVALID_ARGUMENT -3
/* Input after the end of the data, refused after mal_zlib_reject_trailing_input. Sticky. */
#define MAL_ZLIB_STATUS_TRAILING_JUNK    -4
/* A libzstd failure: MAL_ZLIB_STATUS_ZSTD_ERROR - ZSTD_ErrorCode. Sticky, like DATA_ERROR. */
#define MAL_ZLIB_STATUS_ZSTD_ERROR    -1000

uint32_t mal_zlib_abi_version(void);

/* On success, stores a new handle and returns NEED_INPUT. On failure, stores
 * NULL and returns INVALID_ARGUMENT. For deflate-family encoders, level -1
 * selects the default and window bits are clamped to 9..15. */
typedef int32_t MalZlibCreate(uint32_t format, int32_t level, int32_t window_bits,
                              MalZlibStream **out_handle);
MalZlibCreate mal_zlib_create_deflate_decoder;
/* RFC 7692 uses the negotiated 8..15 bit history window in each direction. */
int32_t mal_zlib_create_raw_inflater(uint8_t window_bits, MalZlibStream **out_handle);
MalZlibCreate mal_zlib_create_deflate_encoder;
MalZlibCreate mal_zlib_create_brotli_decoder;
MalZlibCreate mal_zlib_create_brotli_encoder;

/* Zstandard creation options. `params` holds `param_count` pairs of a Node
 * ZSTD_c_* (encoder) or ZSTD_d_* (decoder) id and its value, applied in order
 * after the dictionary and pledged size; libzstd rejects ids it does not know.
 * Decoders ignore `pledged_src_size`. */
typedef struct MalZlibZstdOptions {
    const int32_t *params;
    size_t param_count;
    uint64_t pledged_src_size; /* MAL_ZLIB_ZSTD_UNKNOWN_SIZE when not pledged */
    const uint8_t *dictionary; /* copied by libzstd; empty means none */
    size_t dictionary_len;
} MalZlibZstdOptions;

#define MAL_ZLIB_ZSTD_UNKNOWN_SIZE UINT64_MAX

/* Creation failures, matching Node's ERR_ZLIB_INITIALIZATION_FAILED messages. */
#define MAL_ZLIB_ZSTD_INIT_CONTEXT      -1 /* "Could not initialize zstd instance" */
#define MAL_ZLIB_ZSTD_INIT_DICTIONARY   -2 /* "Failed to load zstd dictionary" */
#define MAL_ZLIB_ZSTD_INIT_PLEDGED_SIZE -3 /* "Could not set pledged src size" */
#define MAL_ZLIB_ZSTD_INIT_PARAMETER    -4 /* "Setting parameter failed" */

/* On success, stores a new handle and returns NEED_INPUT. The encoder pumps
 * ZSTD_e_continue/flush/end (0..2); after a frame ends it reports a mismatch
 * with the pledged size as ZSTD_error_srcSize_wrong. The decoder decodes
 * consecutive zstd and skippable frames, and after a complete frame returns
 * STREAM_END without consuming anything else, as Node ignores such trailing data. */
int32_t mal_zlib_create_zstd_encoder(const MalZlibZstdOptions *options, MalZlibStream **out_handle);
int32_t mal_zlib_create_zstd_decoder(const MalZlibZstdOptions *options, MalZlibStream **out_handle);

/* libzstd's static message for a ZSTD_ErrorCode. */
const char *mal_zlib_zstd_error_message(uint32_t code);

/* Borrows the two bounded buffers for this call only. Always initializes
 * consumed/produced when those pointers are valid. Unconsumed input remains the
 * caller's responsibility and must be resubmitted. All non-null pointers must be
 * valid for their stated access; handle, input, output, consumed, and produced
 * must not overlap, and one handle must not be pumped concurrently. Buffer lengths
 * above PTRDIFF_MAX are rejected with INVALID_ARGUMENT before buffer access.
 * `flush` is a Node Z_* flush value for deflate encoders, a BROTLI_OPERATION_*
 * value for Brotli encoders and a ZSTD_e_* directive for Zstandard encoders;
 * decoders ignore it. An encoder reports NEED_INPUT
 * once all input is consumed and the requested flush is complete. */
int32_t mal_zlib_pump(MalZlibStream *handle,
                      const uint8_t *input, size_t input_len,
                      uint8_t *output, size_t output_len, int32_t flush,
                      size_t *consumed, size_t *produced);

/* Declare that no more input will arrive. STREAM_END confirms a complete zlib
 * or Brotli stream, or one or more complete gzip members or zstd frames. Otherwise this returns
 * TRUNCATED (or the stream's sticky DATA_ERROR). Drain NEED_OUTPUT first. After a
 * successful finish, later pump calls return STREAM_END without consuming input. */
int32_t mal_zlib_finish(MalZlibStream *handle);

/* Restart with the creation parameters; NEED_INPUT on success. */
int32_t mal_zlib_reset(MalZlibStream *handle);
/* Node's rejectGarbageAfterEnd for a decoder, kept across resets. Gzip stops after
 * its first member and every decoder then leaves the rest unconsumed after
 * STREAM_END, for the caller to refuse; Zstandard reports data that cannot start
 * a frame, and at finish a partial frame prefix, as TRAILING_JUNK itself. */
void mal_zlib_reject_trailing_input(MalZlibStream *handle);

/* Deflate encoders only; NEED_OUTPUT means pending output must be flushed first. */
int32_t mal_zlib_set_level(MalZlibStream *handle, int32_t level);

/* Node BROTLI_PARAM_* id; INVALID_ARGUMENT for an unknown id or value. */
int32_t mal_zlib_set_brotli_param(MalZlibStream *handle, uint32_t param, uint32_t value);

uint32_t mal_zlib_crc32(uint32_t value, const uint8_t *bytes, size_t length);

/* Takes ownership through the slot, sets *handle to NULL, then releases it.
 * Calling repeatedly with the same slot, a null slot, or a slot holding NULL is safe. */
void mal_zlib_free(MalZlibStream **handle);

#ifdef __cplusplus
}
#endif
