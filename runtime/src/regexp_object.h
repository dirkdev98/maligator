#pragma once

#include "./defaults.h"
#include "heap_string.h"
#include "object.h"

typedef struct MalVm MalVm;
typedef struct MalHeap MalHeap;

/**
 * Parsed RegExp flag bits, in the spec `.flags` string order (d g i m s u v y).
 * Distinct from the regress-facing MAL_REGEXP_FLAG_* in mal_regexp.h: this set
 * also carries g/y/d, which are engine-external (the C side drives lastIndex,
 * sticky anchoring, and the indices array — regress never sees them).
 */
typedef enum MalRegExpFlag {
    MAL_REGEXP_JS_HAS_INDICES = 1 << 0, // d
    MAL_REGEXP_JS_GLOBAL = 1 << 1,      // g
    MAL_REGEXP_JS_IGNORE_CASE = 1 << 2, // i
    MAL_REGEXP_JS_MULTILINE = 1 << 3,   // m
    MAL_REGEXP_JS_DOT_ALL = 1 << 4,     // s
    MAL_REGEXP_JS_UNICODE = 1 << 5,     // u
    MAL_REGEXP_JS_UNICODE_SETS = 1 << 6, // v
    MAL_REGEXP_JS_STICKY = 1 << 7,      // y
} MalRegExpFlag;

typedef struct MalRegExpNamedCapture {
    MalString *name;
    u32 capture;
    u32 slot;
} MalRegExpNamedCapture;

/** Immutable pattern metadata, shared by matchAll clones on the owning VM thread. */
typedef struct MalRegExpGroupLayout {
    u32 refs;
    u32 count;
    u32 distinct_count;
    MalShape *shape;
    MalRegExpNamedCapture captures[];
} MalRegExpGroupLayout;

/**
 * A RegExp object: an ordinary object plus the [[RegExpMatcher]] (the compiled
 * regress handle, host-owned), [[OriginalSource]], and
 * [[OriginalFlags]]. `lastIndex` is a spec data property, stored in the object's
 * ordinary shaped/dictionary property storage (not a C field). See
 * builtin_regexp.c for the abstract ops.
 */
typedef struct MalRegExpObject {
    MalObject object;
    MalObjectStorage object_storage;
    // [[RegExpMatcher]], a mal_regexp handle. Null until something matches with the object,
    // unless the constructor found the program in the pattern cache.
    void *matcher;
    MalString *source;    // [[OriginalSource]] (the raw pattern; .source escapes it)
    MalString *flags;     // [[OriginalFlags]] (the flags string as given)
    u32 flag_bits;        // parsed MalRegExpFlag bits (cache of `flags`)
    // [[LegacyFeaturesEnabled]]: false only for instances of RegExp subclasses.
    bool legacy_features;
    // One of the VM's templates owns the matcher, so the finalizer leaves it alone.
    bool matcher_borrowed;
    // `source` has nothing to escape, as far as an earlier look at all of it tells.
    bool source_plain;
    // The lastIndex slot's storage until another property grows the fields.
    MalValue last_index_field;
    MalRegExpGroupLayout *group_layout;
#if MAL_REALMS
    MalRealm *realm;
#endif
} MalRegExpObject;

void mal_regexp_object_clear_group_layout(MalRegExpObject *regexp);

/** Drop a matcher's reference and return its released external memory charge. */
usize mal_regexp_release_matcher(void *matcher);

/**
 * Initialize RegExp object state in caller-provided storage. The matcher/source/
 * flags slots are left null; RegExpInitialize (in builtin_regexp.c) fills them.
 */
void mal_regexp_object_init(MalHeap *heap, MalRegExpObject *regexp, MalObject *prototype);

/**
 * Allocate and initialize a new (uninitialized-slots) RegExp object.
 */
MalRegExpObject *mal_regexp_object_new(MalHeap *heap, MalObject *prototype);

/**
 * A RegExp String Iterator: the lazy iterator returned by
 * RegExp.prototype[@@matchAll] / String.prototype.matchAll. Holds the matcher
 * RegExp, the iterated string, and the global/unicode/done iteration state.
 */
typedef struct MalRegExpStringIteratorObject {
    MalObject object;
    MalObjectDeferredStorage object_storage;
    MalValue regexp;     // [[IteratingRegExp]]
    MalString *string;   // [[IteratedString]]
    bool global;         // [[Global]]
    bool unicode;        // [[Unicode]]
    bool done;           // [[Done]]
} MalRegExpStringIteratorObject;

void mal_regexp_string_iterator_object_init(
    MalHeap *heap, MalRegExpStringIteratorObject *iterator, MalObject *prototype, MalValue regexp, MalString *string,
    bool global, bool unicode
);

MalRegExpStringIteratorObject *mal_regexp_string_iterator_object_new(
    MalHeap *heap, MalObject *prototype, MalValue regexp, MalString *string, bool global, bool unicode
);
