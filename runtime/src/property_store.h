#pragma once

#include "./defaults.h"
#include "table.h"

/**
 * Property flags stored alongside a descriptor-bearing table entry.
 */
typedef enum MalPropertyFlags {
    MAL_PROPERTY_NONE = 0,
    MAL_PROPERTY_WRITABLE = 1 << 0,
    MAL_PROPERTY_ENUMERABLE = 1 << 1,
    MAL_PROPERTY_CONFIGURABLE = 1 << 2,
    MAL_PROPERTY_ACCESSOR = 1 << 3,
    /**
     * Internal marker. In a locked build it marks an original: a property that a
     * built-in, or the global object for a primordial binding such as `Math`, had when
     * the lock closed it. Every change of an original is refused, and its attributes
     * below are cleared, so no path that only tests those can write one. In a mutable
     * build it marks the global bindings alone, which may change but advance the
     * primordial-bindings protector first.
     */
    MAL_PROPERTY_PRIMORDIAL = 1 << 4,
    /** The `writable` that an original data property shows the program. */
    MAL_PROPERTY_SHOWN_WRITABLE = 1 << 5,
    /**
     * On an accessor the same bit marks a physically locked host accessor whose
     * setter remains callable. A reader of either has to check the kind. Without the
     * lock it is no flag, or redefining the accessor as data would leave the other mark.
     */
    MAL_PROPERTY_LOCKED_SETTER = MAL_PRIMORDIALS_LOCKED ? MAL_PROPERTY_SHOWN_WRITABLE : 0,
    /** The `configurable` that an original shows the program. */
    MAL_PROPERTY_SHOWN_CONFIGURABLE = 1 << 6,
    MAL_PROPERTY_INTERNAL_FLAGS =
        MAL_PROPERTY_PRIMORDIAL | MAL_PROPERTY_SHOWN_WRITABLE | MAL_PROPERTY_SHOWN_CONFIGURABLE,
} MalPropertyFlags;

/** Whether `flags` belong to an original, which the lock keeps from changing. */
static inline bool mal_property_flags_locked_primordial(MalPropertyFlags flags) {
    return MAL_PRIMORDIALS_LOCKED && (flags & MAL_PROPERTY_PRIMORDIAL) != 0;
}

/**
 * The attributes a program sees, which for an original are those from before the lock:
 * for descriptors, proxy invariants, integrity tests and what an heir may shadow. Code
 * that asks whether the property itself may change tests the stored flags instead. The
 * result still names an original.
 */
static inline MalPropertyFlags mal_property_flags_shown(MalPropertyFlags flags) {
    if (!mal_property_flags_locked_primordial(flags)) return flags;
    if (flags & MAL_PROPERTY_SHOWN_CONFIGURABLE) flags |= MAL_PROPERTY_CONFIGURABLE;
    flags &= ~MAL_PROPERTY_SHOWN_CONFIGURABLE;
    if ((flags & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_SHOWN_WRITABLE)) == MAL_PROPERTY_SHOWN_WRITABLE) {
        flags = (flags & ~MAL_PROPERTY_SHOWN_WRITABLE) | MAL_PROPERTY_WRITABLE;
    }
    return flags;
}

/** The stored flags of an original that shows `flags`: the reverse of mal_property_flags_shown. */
static inline MalPropertyFlags mal_property_flags_lock(MalPropertyFlags flags) {
    if (flags & MAL_PROPERTY_CONFIGURABLE) flags |= MAL_PROPERTY_SHOWN_CONFIGURABLE;
    if ((flags & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_WRITABLE)) == MAL_PROPERTY_WRITABLE) {
        flags |= MAL_PROPERTY_SHOWN_WRITABLE;
    }
    return (flags & ~(MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE)) | MAL_PROPERTY_PRIMORDIAL;
}

/** The flags left when a program seals or, with `clear_writable`, freezes the property. */
static inline MalPropertyFlags mal_property_flags_restrict(
    MalPropertyFlags flags, bool clear_writable
) {
    flags &= ~(MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_SHOWN_CONFIGURABLE);
    if (clear_writable) {
        flags &= ~MAL_PROPERTY_WRITABLE;
        if (!(flags & MAL_PROPERTY_ACCESSOR)) flags &= ~MAL_PROPERTY_SHOWN_WRITABLE;
    }
    return flags;
}

typedef struct MalPropertyAccessors {
    MalValue getter;
    MalValue setter;
} MalPropertyAccessors;

/**
 * JS-flavored property descriptor payload stored over a table entry.
 */
typedef struct MalPropertyDesc {
    MalPropertyFlags flags;
    MalValue value;
    MalValue getter;
    MalValue setter;
} MalPropertyDesc;

/**
 * Result of resolving a property-backed entry.
 */
typedef struct MalPropertyLookup {
    bool present;
    void *entry;
    MalPropertyDesc desc;
} MalPropertyLookup;

typedef struct MalPropertyEnsure {
    bool inserted;
    void *entry;
    MalPropertyDesc desc;
} MalPropertyEnsure;

typedef enum MalPropertyReadKind {
    MAL_PROPERTY_READ_MISSING,
    MAL_PROPERTY_READ_DATA,
    MAL_PROPERTY_READ_ACCESSOR,
} MalPropertyReadKind;

typedef struct MalPropertyRead {
    MalPropertyReadKind kind;
    /** Data value or accessor getter, according to kind. */
    MalValue value;
} MalPropertyRead;

/**
 * Look up a property descriptor stored for key.
 */
MalPropertyLookup mal_property_lookup(const MalTable *table, MalKey key);

/** Read only the payload needed by ordinary [[Get]]. */
MalPropertyRead mal_property_read(const MalTable *table, MalKey key);
MalPropertyRead mal_property_read_index(const MalTable *table, u32 index);

/** Ensure a property exists, initializing its descriptor only when inserted. */
MalPropertyEnsure mal_property_ensure(
    MalTable *table, MalKey key, const MalPropertyDesc *initial
);

/**
 * Define or replace the descriptor stored for key.
 */
void *mal_property_define(MalTable *table, MalKey key, const MalPropertyDesc *desc);

/**
 * Update only the value field of an existing data descriptor, or create a new
 * default data descriptor if the key is absent.
 */
void *mal_property_set_value(MalTable *table, MalKey key, MalValue value);

/**
 * Replace the descriptor payload for a previously resolved entry handle.
 */
void mal_property_write_entry(MalTable *table, void *entry, const MalPropertyDesc *desc);

/**
 * Read the canonical key for a previously resolved entry handle.
 */
MalKey mal_property_entry_key(const MalTable *table, void *entry);

/**
 * Read the descriptor payload for a previously resolved entry handle.
 */
MalPropertyDesc mal_property_entry_desc(const MalTable *table, void *entry);

// Read the getter of `key`'s accessor through a possibly stale entry handle.
bool mal_property_read_getter_hint(
    const MalTable *table, const void *entry, MalValue key, MalValue *getter);
