/*
 * mal_regexp.h — C ABI for the `mal_regexp` Rust shim (the `regress` engine).
 *
 * Hand-maintained to mirror the `#[no_mangle] extern "C"` surface in
 * runtime/rust/src/regexp.rs. The C runtime owns all JS-spec glue (the RegExp
 * object, lastIndex and global execution, result-array shaping, the
 * Symbol.* protocol, $-substitution, the d-flag indices array); this header
 * exposes only flat match primitives.
 *
 * Patterns and subjects are UTF-16 (`const uint16_t *` + length); subjects may
 * also cross as compact Latin-1 bytes. Both are MalString leaf storage, so they
 * cross zero-copy. All offsets are u16 code-unit indices, i.e. JS string
 * indices directly.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Bump with regexp.rs when the ownership or execution contract changes. */
#define MAL_REGEXP_ABI_VERSION 22u

/* Returns the ABI version compiled into the linked archive. */
uint32_t mal_regexp_abi_version(void);

/* Flag bitmask for mal_regexp_compile. The C side drives lastIndex and indices;
 * sticky mode restricts each execution to its start position. In u or v mode a
 * start at the trail half of a surrogate pair begins at the pair's lead, as
 * RegExpBuiltinExec starts the matcher at the code point holding lastIndex, so
 * a match, sticky or not, may begin one unit before the supplied start. */
#define MAL_REGEXP_FLAG_IGNORE_CASE  (1u << 0) /* i */
#define MAL_REGEXP_FLAG_MULTILINE    (1u << 1) /* m */
#define MAL_REGEXP_FLAG_DOT_ALL      (1u << 2) /* s */
#define MAL_REGEXP_FLAG_UNICODE      (1u << 3) /* u */
#define MAL_REGEXP_FLAG_UNICODE_SETS (1u << 4) /* v */
#define MAL_REGEXP_FLAG_STICKY       (1u << 5) /* y */

/* How mal_regexp_exec ran: without the general program, on Latin-1 units, and with the
 * UTF-16 form of such a subject kept from an earlier search or made by this one. */
#define MAL_REGEXP_EXEC_FAST        (1u << 0)
#define MAL_REGEXP_EXEC_LATIN1      (1u << 1)
#define MAL_REGEXP_EXEC_CACHE_HIT   (1u << 2)
#define MAL_REGEXP_EXEC_CACHE_FILL  (1u << 3)

/* Compile `pattern` (UTF-16) with `flags`. Returns an opaque handle the caller
 * owns one reference to, or NULL when the pattern is invalid: the C side throws a
 * SyntaxError with the terminated `reason`, cut off at `reason_size` bytes. */
void *mal_regexp_compile(const uint16_t *pattern, size_t pattern_len, uint32_t flags,
    char *reason, size_t reason_size);

/* Whether mal_regexp_compile accepts the pattern, with the same `reason` when it doesn't.
 * Building the matcher costs several times this check, so `handle` gets one as from
 * mal_regexp_compile only when a recent RegExp has built it, and NULL otherwise. */
bool mal_regexp_check(const uint16_t *pattern, size_t pattern_len, uint32_t flags,
    void **handle, char *reason, size_t reason_size);

/* Add an owner to a live handle and return it; NULL returns NULL. Owners share
 * the last-match state, which every exec consumer reads before the next exec. */
void *mal_regexp_retain(void *handle);

/* Drop one owner, freeing the handle with the last (null-tolerant, so the GC
 * finalizer is idempotent after nulling the field). Returns the capacity charge
 * to release from the owning VM when the final owner is dropped. */
size_t mal_regexp_release(void *handle);

/* Drain the change in retained matcher scratch after an exec. A handle belongs
 * to one VM, which charges positive deltas and releases negative deltas. */
int64_t mal_regexp_scratch_delta(void *handle);

/* Execute `handle` against `subject` (UTF-16) starting at code-unit index
 * `start`. Returns the capture-group count (>= 1, including group 0) on a match,
 * 0 on no match, -1 on error. On a match, writes (start,end) code-unit index
 * pairs for groups 0..N into caps_out (2 int32 per group; -1,-1 for a group that
 * did not participate), up to caps_cap slots. If the return exceeds caps_cap/2
 * the buffer was too small: grow it and call mal_regexp_copy_captures without
 * re-matching. */
int32_t mal_regexp_exec(void *handle, const uint16_t *subject, size_t subject_len,
                        size_t start, int32_t *caps_out, int32_t caps_cap,
                        uint32_t *execution_flags_out);

/* mal_regexp_exec over compact Latin-1 bytes, one byte per UTF-16 code unit.
 * Only the general program matches a widened copy, which is kept for the next search.
 * `subject_identity` is the owning immutable MalString cell; the heap identity and
 * epoch prevent a stale hit after an address is reclaimed. */
int32_t mal_regexp_exec_latin1(void *handle, const uint8_t *subject, size_t subject_len,
                               size_t start, const void *subject_identity,
                               uint64_t heap_identity, uint32_t heap_epoch,
                               int32_t *caps_out, int32_t caps_cap,
                               uint32_t *execution_flags_out);

/* What a handle points at: the bytes that a match in Latin-1 text can begin with, and where a
 * search has to look for one. A handle learns this when it first sees such a text. `search` is
 * mal_regexp_exec_fast_latin1 in the form that is best for the pattern. */
typedef struct MalRegExpFirstBytes {
    int32_t (*search)(void *handle, const uint8_t *subject, size_t subject_len,
                      size_t start, int32_t *caps_out);
    uint8_t place;
    uint64_t set[4];
} MalRegExpFirstBytes;

/* Only where the search starts, where a match can be at the end of the text as well. */
#define MAL_REGEXP_STARTS_FIRST 1u
/* From there on, but not at the end of the text. */
#define MAL_REGEXP_STARTS_ANYWHERE 2u

/* The caller must run the general entry on this subject and start position. */
#define MAL_REGEXP_EXEC_NO_FAST_PLAN (-2)
/* Capture slots a fast entry may write. */
#define MAL_REGEXP_FAST_CAPTURE_SLOTS 64

/* mal_regexp_exec without the general program, from a `start` no greater than
 * subject_len, into MAL_REGEXP_FAST_CAPTURE_SLOTS slots. Returns the group count, 0 on
 * no match, or MAL_REGEXP_EXEC_NO_FAST_PLAN, and keeps no scratch. Nearly every pattern
 * has such a matcher. In u or v mode it declines a subject once it meets a surrogate,
 * also when the same pattern handled an earlier subject. */
int32_t mal_regexp_exec_fast(void *handle, const uint16_t *subject, size_t subject_len,
                             size_t start, int32_t *caps_out);
int32_t mal_regexp_exec_fast_latin1(void *handle, const uint8_t *subject,
                                    size_t subject_len, size_t start, int32_t *caps_out);

/* True when no byte of the Latin-1 subject can start a match, and false when that
 * takes a search to find out. */
bool mal_regexp_lacks_prefix_byte(const void *handle, const uint8_t *subject, size_t len);

/* Collect nonoverlapping matches as the fast entries find them. Returns the group
 * count, or 0 without changing matcher state when they decline the subject.
 * Writes complete capture rows into caps_out, reporting their slot count and
 * the number of matcher attempts. next_start resumes after the last row, or is
 * subject_len + 1 when exhausted. Empty matches advance as AdvanceStringIndex
 * does. A buffer smaller than one row reports no progress.
 * No subject pointer or output storage is retained. */
int32_t mal_regexp_collect_fast(void *handle, const void *subject, size_t subject_len,
                                uint32_t latin1, size_t start,
                                int32_t *caps_out, size_t caps_cap,
                                size_t *slots_out, size_t *next_start_out,
                                size_t *attempts_out);

/* Copy the most recent successful match's capture pairs into caps_out without
 * re-matching; returns the group count, or 0 if no match is retained. A match whose
 * exec buffer held MAL_REGEXP_FAST_CAPTURE_SLOTS slots may not be retained when
 * every group fitted it. */
int32_t mal_regexp_copy_captures(void *handle, int32_t *caps_out, int32_t caps_cap);

/* Named captures in source order, including duplicate names in alternatives.
 * Metadata belongs to the compiled pattern and does not require a match. */
int32_t mal_regexp_capture_name_count(void *handle);

/* The indexed named capture's UTF-8 name and numeric capture index (group 0 is
 * the complete match). Returns the byte length, or -1 for an invalid index.
 * The borrowed name remains valid until the handle's final release. */
int32_t mal_regexp_capture_name(void *handle, int32_t index,
                               const uint8_t **name_out, int32_t *capture_out);

#ifdef __cplusplus
}
#endif
