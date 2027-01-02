#pragma once

// Pack preparation checks this limit against the compiler operation contract.
#define MAL_STRING_CONCAT_MAX_INPUTS 64

#include <string.h>
#if defined(__ARM_NEON)
#include <arm_neon.h>
#endif

#include "./defaults.h"
#include "heap.h"
#include "number_text.h"
#include "perf_stats.h"
#include "value.h"

/** Tags below DEPENDENT describe flat JavaScript strings; encoding is separate. */
typedef enum MalStringStorage : u32 {
    MAL_STRING_STORAGE_OWNED,
    MAL_STRING_STORAGE_INLINE,
    MAL_STRING_STORAGE_EXTERNAL,
    /** Owned flat units with a reusable UTF8 sidecar, or ASCII terminated in place. */
    MAL_STRING_STORAGE_PREPARED_UTF8,
    MAL_STRING_STORAGE_DEPENDENT,
    MAL_STRING_STORAGE_CONS,
    /**
     * An append buffer: an owned flat payload with spare capacity (kept in `hash`)
     * that dependent prefixes share. It is never itself a JavaScript value, so its
     * length may grow while those prefixes keep theirs.
     */
    MAL_STRING_STORAGE_BUILDER,
} MalStringStorage;

typedef struct MalStringUtf8 {
    usize length;
    bool has_nul;
    u8 data[];
} MalStringUtf8;

#define MAL_STRING_UTF8_SEEN ((uptr) 1)
#define MAL_STRING_ASCII_SEEN ((uptr) 3)
#define MAL_STRING_ASCII_REUSE_THRESHOLD 16
#define MAL_STRING_ASCII_REUSED ((uptr) (2 * MAL_STRING_ASCII_REUSE_THRESHOLD - 1))
static_assert(_Alignof(MalStringUtf8) > 1, "encoding pointers must leave the pending-state bit unused");

typedef struct MalString {
    MalHeapHeader header;
    u32 length;
    /**
     * Compiled code reads the length and these flags as one pair of words, and compares the
     * storage and `latin1` with one constant, so they come first and next to each other.
     */
    MalStringStorage storage : 3;
    /** Flat payload is one byte per UTF-16 unit; ropes/slices may conservatively clear it. */
    u32 latin1 : 1;
    u32 hash_valid : 1;
    u32 array_index_impossible : 1;
    /** Canonical VM-lifetime representative in the owning VM's atom table. */
    u32 property_atom : 1;
    /** Streaming content-hash state shares its word with storage and content flags. */
    u64 hash : 57;
    union {
        const c16 *code_units;
        const u8 *latin1_units;
        struct {
            const void *ffi_units;
            /** PREPARED_UTF8: zero is terminated ASCII, odd values count pending reuse, otherwise an encoding pointer. */
            uptr ffi_utf8_state;
        };
        c16 inline_code_units[8];
        u8 inline_latin1_units[16];
        struct {
            struct MalString *left;
            struct MalString *right;
        };
        struct {
            /** Retained parent is flat; offset is in UTF-16 units. */
            struct MalString *parent;
            u32 slice_offset;
        };
    };
} MalString;

static inline MalStringUtf8 *mal_string_ffi_utf8_cache(const MalString *string) {
    return string->storage == MAL_STRING_STORAGE_PREPARED_UTF8 && string->ffi_utf8_state != 0
        && (string->ffi_utf8_state & 1) == 0
        ? (MalStringUtf8 *) string->ffi_utf8_state : nullptr;
}

static_assert(sizeof(MalString) == 32, "MalString must fit its 32-byte cell");
static_assert(offsetof(MalString, code_units) == 16, "string payload must follow its cached hash");
#define MAL_STRING_INLINE_CODE_UNITS ((usize) 8)
#define MAL_STRING_INLINE_LATIN1_CODE_UNITS ((usize) 16)
#define MAL_STRING_SHORT_CONCAT_MAX (2 * MAL_STRING_INLINE_LATIN1_CODE_UNITS)
/**
 * A Latin-1 string copied or written up to this length keeps its units in its own
 * cell, past the struct's payload, so it needs no side buffer or finalizer; one adopting
 * a caller's RAW buffer keeps that buffer. Inline payload readers take the extent from
 * `length`, never from the struct size.
 */
#define MAL_STRING_LONG_CELL_LATIN1_CODE_UNITS ((usize) 1008)
/**
 * The smaller limit for text that is assembled on the stack before its length is known,
 * and for concatenation: a string that grows past it goes on as a rope or append buffer.
 */
#define MAL_STRING_CELL_LATIN1_CODE_UNITS ((usize) 240)

static inline usize mal_string_inline_latin1_bytes(usize length) {
    usize bytes = offsetof(MalString, inline_latin1_units) + length;
    return bytes < sizeof(MalString) ? sizeof(MalString) : bytes;
}

/**
 * Inline Latin-1 units, addressed from the cell rather than the 16-byte member so a
 * longer payload in a larger cell is not indexed past a declared array bound.
 */
static inline u8 *mal_string_inline_latin1(const MalString *string) {
    return (u8 *) string + offsetof(MalString, inline_latin1_units);
}

/** The UTF-16 counterparts of both limits. */
#define MAL_STRING_LONG_CELL_CODE_UNITS ((usize) 504)
#define MAL_STRING_CELL_CODE_UNITS ((usize) 120)

static inline usize mal_string_inline_utf16_bytes(usize length) {
    usize bytes = offsetof(MalString, inline_code_units) + sizeof(c16) * length;
    return bytes < sizeof(MalString) ? sizeof(MalString) : bytes;
}

/** Inline UTF-16 units, addressed from the cell like mal_string_inline_latin1. */
static inline c16 *mal_string_inline_utf16(const MalString *string) {
    return (c16 *) ((u8 *) string + offsetof(MalString, inline_code_units));
}

/** Engine string lengths are measured in UTF-16 code units. */
#define MAL_STRING_MAX_CODE_UNITS ((usize) INT32_MAX)
#define MAL_STRING_HASH_MASK ((UINT64_C(1) << 57) - 1)
#define MAL_STRING_LONG_HASH_THRESHOLD 64
#define MAL_STRING_HASH_SHORT_SEED UINT64_C(0xcbf29ce484222325)
#define MAL_STRING_HASH_SHORT_BASE UINT64_C(0x9e3779b185ebca87)
#define MAL_STRING_HASH_LONG_SEED UINT64_C(0x1f29ce484222846)
#define MAL_STRING_HASH_LONG_BASE UINT64_C(0x100000001b3)
#define MAL_STRING_HASH_LONG_PRIME (MAL_STRING_HASH_MASK - 12)
static_assert(MAL_STRING_MAX_CODE_UNITS <= INT32_MAX, "string length must fit regexp/i32 indices");

/**
 * Hash a UTF-16 code unit sequence.
 */
u64 mal_string_hash_code_units(const c16 *code_units, usize length);

/**
 * Replace ENTRY's tiny-string cache slot, if ENTRY still holds it, with ATOM, the
 * equal canonical flat property atom. This is only an allocation shortcut; callers
 * must continue to use content-correct string equality.
 */
void mal_string_tiny_cache_promote(MalHeap *heap, const MalString *entry, MalString *atom);

/**
 * Copy UTF-16 input into compact Latin-1 storage whenever its units fit.
 */
void mal_string_init_copy(MalHeap *heap, MalString *string, const c16 *code_units, usize length);

/**
 * Initialize a string outside the managed heap, such as a lookup probe, that
 * borrows externally managed UTF-16 storage.
 */
void mal_string_init_external(MalString *string, const c16 *code_units, usize length);
void mal_string_init_external_latin1(MalString *string, const u8 *units, usize length);

/**
 * Allocate a string by copying UTF-16 input, compacting eligible payloads.
 */
MalString *mal_string_new_copy(MalHeap *heap, const c16 *code_units, usize length);

/**
 * Allocate and initialize a string that borrows external UTF-16 storage.
 */
MalString *mal_string_new_external(MalHeap *heap, const c16 *code_units, usize length);

/**
 * Allocate a substring using a flat dependent parent when doing so will not
 * retain a disproportionate owned backing buffer. Cross-leaf ranges are copied;
 * complete subtrees may be reused. Offset and length are UTF-16 code units, and
 * the range must be in bounds. Full-range slices may return `parent`.
 */
MalString *mal_string_new_slice(MalHeap *heap, MalString *parent, usize offset, usize length);

/**
 * Allocate a weight-balanced lazy concatenation after checking its combined
 * UTF-16 length. Above 32 units, cons children occupy at most three quarters
 * of their parent; smaller subtrees can add at most 31 terminal height edges.
 * Returns false without allocating when the engine string limit would be exceeded.
 */
bool mal_string_new_cons_checked(MalHeap *heap, MalString *left, MalString *right, MalString **out);

/**
 * JavaScript string concatenation: a rope as mal_string_new_cons_checked builds, except
 * that repeated appends extend a shared buffer whose prefixes are the results.
 */
bool mal_string_append_checked(MalHeap *heap, MalString *left, MalString *right, MalString **out);

// Writes rooted string and int32 parts using their required width. A rope-sized result or another operand kind returns null.
MalString *mal_string_try_copy_int32_parts(MalHeap *heap, const MalValue *parts, i32 count);

// Parts must remain rooted; overflow returns before allocation, and a sole nonempty part may be reused.
bool mal_string_new_parts_checked(MalHeap *heap, MalString *const *parts, usize count, MalString **out);

/** Builds a template while keeping larger substitutions shareable for subsequent appends. */
bool mal_string_new_template_parts_checked(
    MalHeap *heap, MalString *const *parts, usize count, MalString **out
);

/**
 * Allocate a string that TAKES OWNERSHIP of an existing heap-raw buffer (one
 * returned by `mal_heap_alloc_raw`). Eligible UTF-16 input is compacted; other
 * input is adopted directly. Callers relinquish the input in either case.
 */
MalString *mal_string_new_owned(MalHeap *heap, const c16 *code_units, usize length);

MalString *mal_string_new_latin1_copy(MalHeap *heap, const u8 *units, usize length);
/**
 * A fresh inline Latin-1 string of at most `MAL_STRING_INLINE_LATIN1_CODE_UNITS` units.
 * It skips the tiny-string cache, whose hash costs more than a short-lived result saves.
 */
MalString *mal_string_new_inline_latin1(MalHeap *heap, const u8 *units, usize length);
/**
 * A fresh flat Latin-1 string of at most `MAL_STRING_LONG_CELL_LATIN1_CODE_UNITS` units in
 * its own cell, for a caller that writes every unit through mal_string_inline_latin1
 * before it is read or hashed.
 */
MalString *mal_string_new_latin1_cell(MalHeap *heap, usize length);
/**
 * The UTF-16 counterpart of mal_string_new_latin1_cell, of at most
 * `MAL_STRING_LONG_CELL_CODE_UNITS` units written through mal_string_inline_utf16. Flat
 * strings stay compact, so the caller's units must include one above Latin-1.
 */
MalString *mal_string_new_utf16_cell(MalHeap *heap, usize length);
/** Takes ownership of a mal_heap_alloc_raw buffer. */
MalString *mal_string_new_latin1_owned(MalHeap *heap, const u8 *units, usize length);
/** Takes ownership of UTF-16 storage known to contain a unit above Latin-1. */
MalString *mal_string_new_utf16_owned(MalHeap *heap, const c16 *units, usize length);

/**
 * Allocate and initialize a string from ASCII bytes.
 */
MalString *mal_string_new_ascii(MalHeap *heap, const byte *bytes, usize length);
/** Fallible ASCII copy; the caller keeps input bytes valid across allocation. */
MalString *mal_string_try_new_ascii(MalHeap *heap, const byte *bytes, usize length);
/** Caller proves ASCII without NULs; reuse can grow the owned backing. UTF16 bridging invalidates the span. */
const u8 *mal_string_prepare_ascii_cstr(MalHeap *heap, MalString *string);
/** Observe owned flat inputs, retaining their encoding on reuse; allocation failure keeps the temporary usable. */
const MalStringUtf8 *mal_string_prepare_ffi_utf8(
    MalHeap *heap, MalString *string, const u8 *bytes, usize length, bool has_nul);
/** Owned code-unit and optional UTF8 allocation capacities, for retention decisions. */
usize mal_string_retained_capacity(MalHeap *heap, const MalString *string);

/** Explicit UTF-16 bridge: widen compact leaves or flatten ropes as needed. */
const c16 *mal_string_flatten(MalString *string);

/**
 * Return contiguous UTF-16 storage, widening or flattening when needed. Its
 * address stays valid while the string is rooted. Prefer segments for traversal.
 */
// A variable-length memcpy is a libc call; inline payloads fit two overlapping word moves.
static inline void mal_string_copy_inline_latin1(u8 *destination, const u8 *source, usize length) {
    if (length >= sizeof(u64)) {
        u64 head, tail;
        memcpy(&head, source, sizeof(head));
        memcpy(&tail, source + length - sizeof(tail), sizeof(tail));
        memcpy(destination, &head, sizeof(head));
        memcpy(destination + length - sizeof(tail), &tail, sizeof(tail));
    } else if (length >= sizeof(u32)) {
        u32 head, tail;
        memcpy(&head, source, sizeof(head));
        memcpy(&tail, source + length - sizeof(tail), sizeof(tail));
        memcpy(destination, &head, sizeof(head));
        memcpy(destination + length - sizeof(tail), &tail, sizeof(tail));
    } else if (length >= sizeof(u16)) {
        u16 head, tail;
        memcpy(&head, source, sizeof(head));
        memcpy(&tail, source + length - sizeof(tail), sizeof(tail));
        memcpy(destination, &head, sizeof(head));
        memcpy(destination + length - sizeof(tail), &tail, sizeof(tail));
    } else if (length == 1) {
        destination[0] = source[0];
    }
}

/** The payload of a short cell in a register. */
typedef u8 MalStringShortUnits __attribute__((vector_size(MAL_STRING_INLINE_LATIN1_CODE_UNITS)));

#define MAL_STRING_SHORT_TEXT_MAX (2 * MAL_STRING_INLINE_LATIN1_CODE_UNITS)

/** Text in registers. Assembled in memory it would be stored in parts that depend on lengths, and a wider read has to wait for those. */
typedef struct MalStringShortText {
    MalStringShortUnits low;
    MalStringShortUnits high;
} MalStringShortText;

/** Flat Latin-1 text whose cell has a whole `MalStringShortUnits` to read. */
static inline __attribute__((always_inline)) bool mal_string_is_short_cell(const MalString *string) {
    return string->latin1 && string->storage == MAL_STRING_STORAGE_INLINE &&
        string->length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS;
}

static inline MalStringShortUnits mal_string_short_units(const MalString *string) {
    MalStringShortUnits units;
    memcpy(&units, string->inline_latin1_units, sizeof(units));
    return units;
}

/** Puts `next` behind the first `length` units of `text`, 0 to all of them, as far as it fits. Units past the two are unspecified. */
static inline __attribute__((always_inline)) MalStringShortText mal_string_short_text_append(
    MalStringShortText text, MalStringShortUnits next, usize length
) {
#if defined(__aarch64__) && defined(__ARM_NEON) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    // Which unit of `next` each place gets. One that `next` doesn't have keeps what is there.
    static const u8 places[] = {
        [0 ... 31] = UINT8_MAX, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, [48 ... 63] = UINT8_MAX,
    };
    text.low = (MalStringShortUnits) vqtbx1q_u8(
        (uint8x16_t) text.low, (uint8x16_t) next, vld1q_u8(places + 32 - length));
    text.high = (MalStringShortUnits) vqtbx1q_u8(
        (uint8x16_t) text.high, (uint8x16_t) next, vld1q_u8(places + 48 - length));
#else
    u8 units[MAL_STRING_SHORT_TEXT_MAX + sizeof(next)];
    memcpy(units, &text, sizeof(text));
    memcpy(units + length, &next, sizeof(next));
    memcpy(&text, units, sizeof(text));
#endif
    return text;
}

/** The decimal digits of an int32, with their count in `length`. */
static inline __attribute__((always_inline)) MalStringShortUnits mal_string_short_int32_units(
    i32 integer, usize *length
) {
    MalStringShortUnits units = {0};
    if (integer >= 0 && integer < 10000) {
        const u32 number = (u32) integer;
        const char *pairs = mal_number_digit_pairs();
        u16 high, low;
        memcpy(&high, pairs + number / 100 * 2, sizeof(high));
        memcpy(&low, pairs + number % 100 * 2, sizeof(low));
        *length = number >= 1000 ? 4 : number >= 100 ? 3 : number >= 10 ? 2 : 1;
        // The digits in the order of memory, without the zeros in front.
        const u64 digits = (high | (u64) low << 16) >> 8 * (4 - *length);
        memcpy(&units, &digits, sizeof(digits));
        return units;
    }
    u8 digits[11 + sizeof(units)];
    u8 *end = digits + 11;
    const u8 *start = mal_number_write_int32_digits(integer, end);
    *length = (usize) (end - start);
    memcpy(&units, start, sizeof(units));
    return units;
}

/** A fresh string of the first `length` units, 1 to `MAL_STRING_SHORT_TEXT_MAX`, in its own cell. */
MalString *mal_string_new_short_text(MalHeap *heap, MalStringShortText text, usize length);

/**
 * Copies units between ranges that don't overlap. Most text is short, where a libc call costs
 * more than these moves, which touch no byte outside either range.
 */
static inline void mal_string_copy_latin1_units(u8 *destination, const u8 *source, usize length) {
    static_assert(MAL_STRING_INLINE_LATIN1_CODE_UNITS == 16);
    if (length <= 16) {
        mal_string_copy_inline_latin1(destination, source, length);
    } else if (length <= 64) {
        if (length > 32) {
            memcpy(destination + 16, source + 16, 16);
            memcpy(destination + length - 32, source + length - 32, 16);
        }
        memcpy(destination, source, 16);
        memcpy(destination + length - 16, source + length - 16, 16);
    } else {
        memcpy(destination, source, length);
    }
}

static inline const c16 *mal_string_code_units(const MalString *string) {
    // Empty external strings still need a valid pointer for C memory operations.
    if (string->length == 0 ||
        (string->storage == MAL_STRING_STORAGE_INLINE && !string->latin1)) {
        return mal_string_inline_utf16(string);
    }
    if (!string->latin1 && string->storage != MAL_STRING_STORAGE_CONS &&
        string->storage != MAL_STRING_STORAGE_DEPENDENT) {
        return string->code_units;
    }
    return mal_string_flatten((MalString *) string);
}

/** Read an in-bounds unit from a known flat leaf, reacquiring its current payload. */
static inline c16 mal_string_flat_code_unit_at(const MalString *string, usize index) {
    if (string->latin1) {
        return string->storage == MAL_STRING_STORAGE_INLINE
            ? mal_string_inline_latin1(string)[index] : string->latin1_units[index];
    }
    return string->storage == MAL_STRING_STORAGE_INLINE
        ? mal_string_inline_utf16(string)[index] : string->code_units[index];
}

/** Read one in-bounds UTF-16 unit without allocating, widening, or flattening. */
static inline c16 mal_string_code_unit_at(MalString *string, usize index) {
    if (string->storage >= MAL_STRING_STORAGE_DEPENDENT) {
        while (string->storage == MAL_STRING_STORAGE_CONS) {
            MalString *left = string->left;
            if (index < left->length) {
                string = left;
            } else {
                index -= left->length;
                string = string->right;
            }
        }
        // Dependent strings retain a flat parent, including after materialization.
        if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
            index += string->slice_offset;
            string = string->parent;
        }
    }
    return mal_string_flat_code_unit_at(string, index);
}

/** Counts a read of `rope` by position, and flattens it once it is read often for its length. */
void mal_string_note_rope_read(MalString *rope);

/**
 * JavaScript reads a unit of `string` by position. Every such read of a rope walks its tree
 * again, which a scanner over the whole text pays per unit. May allocate a RAW payload, never
 * collects.
 */
static inline void mal_string_note_read(MalString *string) {
    if (string->storage == MAL_STRING_STORAGE_CONS) mal_string_note_rope_read(string);
}

typedef struct MalStringSegment {
    bool latin1;
    usize length;
    union {
        const u8 *latin1_units;
        const c16 *utf16_units;
    };
} MalStringSegment;

/** Return a borrowed segment when a valid range lies in one leaf. Resolves
 * dependent offsets without allocating or mutating; leaves `segment` unchanged
 * when the range spans leaves. Empty ranges succeed with valid storage. */
bool mal_string_try_get_segment(
    const MalString *string, usize offset, usize length, MalStringSegment *segment);

/** The first span of a nonempty range that lies in one leaf, or with `reverse` the last. */
MalStringSegment mal_string_edge_segment(
    const MalString *string, usize offset, usize length, bool reverse);

MalStringSegment mal_string_flat_segment_resolved(MalString *string);

/** Return the whole string as one borrowed leaf segment. A rope spanning leaves
 * is flattened in place in its compact encoding; Latin-1 content is never
 * widened. Root the string first: flattening allocates. The segment remains
 * valid while rooted and until a UTF-16 bridge or C-string preparation changes
 * its backing. Reacquire it after JavaScript reentry. */
static inline MalStringSegment mal_string_flat_segment(MalString *string) {
    if (string->storage >= MAL_STRING_STORAGE_DEPENDENT) {
        return mal_string_flat_segment_resolved(string);
    }
    MalStringSegment segment = {.latin1 = string->latin1, .length = string->length};
    if (string->latin1) {
        segment.latin1_units = string->storage == MAL_STRING_STORAGE_INLINE
            ? mal_string_inline_latin1(string) : string->latin1_units;
    } else {
        segment.utf16_units = string->storage == MAL_STRING_STORAGE_INLINE
            ? mal_string_inline_utf16(string) : string->code_units;
    }
    return segment;
}

typedef struct MalStringIteratorPart {
    const MalString *string;
    usize offset;
    usize length;
} MalStringIteratorPart;

typedef struct MalStringIterator {
    MalStringIteratorPart *stack;
    usize count;
    usize capacity;
    bool reverse;
    /** Non-null when a heap cursor traces this frontier and owns its RAW storage. */
    MalHeapHeader *owner;
    /** Flat owner of the last returned segment; valid until next/dispose. */
    MalStringIteratorPart current;
    MalStringIteratorPart inline_stack[16];
} MalStringIterator;

/** Segments borrow leaf storage. Root the input across GC; do not retain an
 * iterator or segment across JS reentry, UTF-16 bridging, or C-string backing
 * preparation. Traversal never collects or mutates strings; scratch uses malloc. */
void mal_string_iterator_init(
    MalStringIterator *iterator, const MalString *string, usize offset, usize length);
/** Returns segments right to left; each segment retains its forward unit order. */
void mal_string_iterator_init_reverse(
    MalStringIterator *iterator, const MalString *string, usize offset, usize length);
bool mal_string_iterator_next(MalStringIterator *iterator, MalStringSegment *segment);
void mal_string_iterator_dispose(MalStringIterator *iterator);

/** Internal heap cell; never exposed as a JavaScript object. Pending subtree
 * identities and the current leaf remain traced even if reentry flattens ancestors. */
typedef struct MalStringCursor {
    MalHeapHeader header;
    MalStringIterator *iterator;
    usize local;
    usize position;
    usize length;
    /** Optional pointer-free RAW scratch, owned until exhaustion or finalization. */
    void *scratch;
} MalStringCursor;

MalStringCursor *mal_string_cursor_new(MalHeap *heap, const MalString *string);
/** Reacquire leaf storage; consume at most segment.length units before another call. */
bool mal_string_cursor_segment(MalStringCursor *cursor, MalStringSegment *segment);
void mal_string_cursor_consume(MalStringCursor *cursor, usize count);
/** Release exhausted state. Also safe during GC finalization after clearing owner. */
void mal_string_cursor_dispose(MalStringCursor *cursor);

static inline c16 mal_string_segment_code_unit_at(const MalStringSegment *segment, usize index) {
    return segment->latin1 ? segment->latin1_units[index] : segment->utf16_units[index];
}

/** Copy a valid range without flattening a lazy concatenation; destination holds length units. */
void mal_string_copy_range_to(
    MalString *string, usize offset, usize length, c16 *destination);

/** Copy a string whose Latin-1 bit is set into one byte per unit without
 * flattening; leaves widened in place still narrow exactly. */
void mal_string_copy_latin1_to(const MalString *string, u8 *destination);

/**
 * Return the string UTF-16 code unit length.
 */
static inline usize mal_string_length(const MalString *string) {
    return string->length;
}

/**
 * Hash UTF-16 content independent of physical encoding. Every representation
 * caches the full hash; computing it never materializes, collects, or reenters JS.
 */
u64 mal_string_hash_slow(const MalString *string);

/**
 * Most property-name hashes are already cached. Keep that overwhelmingly hot
 * read at the call site; first hashes retain traversal out of line.
 */
static inline u64 mal_string_hash(const MalString *string) {
    if (string->hash_valid) {
        return string->hash;
    }
    return mal_string_hash_slow(string);
}

/**
 * Return the storage policy used by the string.
 */
static inline MalStringStorage mal_string_storage(const MalString *string) {
    return string->storage;
}

/**
 * Equal-length Latin-1 runs of 1 to 16 units, compared as a head and a tail word that
 * overlap for lengths between the word sizes. Every read stays inside the run.
 */
static inline bool mal_string_short_latin1_equal(const u8 *left, const u8 *right, usize length) {
    if (length >= 8) {
        u64 left_head, right_head, left_tail, right_tail;
        memcpy(&left_head, left, sizeof(left_head));
        memcpy(&right_head, right, sizeof(right_head));
        memcpy(&left_tail, left + length - sizeof(left_tail), sizeof(left_tail));
        memcpy(&right_tail, right + length - sizeof(right_tail), sizeof(right_tail));
        return ((left_head ^ right_head) | (left_tail ^ right_tail)) == 0;
    }
    if (length >= 4) {
        u32 left_head, right_head, left_tail, right_tail;
        memcpy(&left_head, left, sizeof(left_head));
        memcpy(&right_head, right, sizeof(right_head));
        memcpy(&left_tail, left + length - sizeof(left_tail), sizeof(left_tail));
        memcpy(&right_tail, right + length - sizeof(right_tail), sizeof(right_tail));
        return ((left_head ^ right_head) | (left_tail ^ right_tail)) == 0;
    }
    if (length >= 2) {
        u16 left_head, right_head, left_tail, right_tail;
        memcpy(&left_head, left, sizeof(left_head));
        memcpy(&right_head, right, sizeof(right_head));
        memcpy(&left_tail, left + length - sizeof(left_tail), sizeof(left_tail));
        memcpy(&right_tail, right + length - sizeof(right_tail), sizeof(right_tail));
        return ((left_head ^ right_head) | (left_tail ^ right_tail)) == 0;
    }
    return left[0] == right[0];
}

static inline const u8 *mal_string_flat_latin1_units(const MalString *string) {
    return string->storage == MAL_STRING_STORAGE_INLINE
        ? mal_string_inline_latin1(string) : string->latin1_units;
}

/**
 * The units of a nonempty Latin-1 string that lie in one leaf, which are those of every
 * flat one and of its slices, or nullptr for any other string. They stay valid as long as
 * those of a `MalStringSegment`.
 */
static inline __attribute__((always_inline)) const u8 *mal_string_contiguous_latin1(const MalString *string) {
    usize offset = 0;
    if (string->storage >= MAL_STRING_STORAGE_DEPENDENT) {
        if (string->storage != MAL_STRING_STORAGE_DEPENDENT) return nullptr;
        offset = string->slice_offset;
        string = string->parent;
    }
    if (!string->latin1 || string->length == 0) return nullptr;
    return mal_string_flat_latin1_units(string) + offset;
}

bool mal_string_equals_same_length(const MalString *left, const MalString *right);

// The caller proves right_length, including when different strings reach the same operand.
static inline __attribute__((always_inline)) bool mal_string_equals_constant_length(
    const MalString *left, const MalString *right, u32 right_length
) {
    MAL_PERF_COUNT(string_equals_calls);
    if (left == right) {
        return true;
    }
    if (left->length != right_length) {
        return false;
    }
    // Interning keeps one atom per content, so two different atoms differ.
    if (left->property_atom && right->property_atom) return false;
    return mal_string_equals_same_length(left, right);
}

static inline bool mal_string_equals(const MalString *left, const MalString *right) {
    return mal_string_equals_constant_length(left, right, right->length);
}

/**
 * Equality with a string constant of `length` units. Most comparisons against a
 * literal reject a different string, so the length decides before the constant's
 * address is computed, and a chain of comparisons on one string loads its length once.
 */
static inline __attribute__((always_inline)) bool mal_string_equals_constant(
    const MalString *string, const MalString *constant, u32 length
) {
    MAL_PERF_COUNT(string_equals_calls);
    if (string->length != length) {
        return false;
    }
    if (string == constant) {
        return true;
    }
    // Interning keeps one atom per content, so two different atoms differ.
    if (string->property_atom && constant->property_atom) return false;
    return mal_string_equals_same_length(string, constant);
}

/**
 * Lexicographically compare two strings by UTF-16 code units.
 */
i32 mal_string_compare(const MalString *left, const MalString *right);

#define MAL_STRING_UTF16_SCRATCH_UNITS ((usize) 128)

// Caller roots the valid source range; whole-string flattening may allocate. Free returned scratch.
MalStringSegment mal_string_range_segment(MalString *string, usize start, usize length, c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS], c16 **scratch);
// Latin1 widening borrows stack or malloc scratch instead of permanently widening the string.
const c16 *mal_string_segment_utf16(const MalStringSegment *segment, c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS], c16 **scratch);

// Caller roots the valid range across cached whole-string bridging; partial input uses scratch to free.
const c16 *mal_string_range_utf16(MalString *string, usize start, usize length, c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS], c16 **scratch);
