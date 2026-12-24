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
     * Internal marker for a global primordial binding such as `Math`. Locked builds
     * reject every mutation of it; mutable builds let it change but advance the
     * primordial-bindings protector first.
     */
    MAL_PROPERTY_PRIMORDIAL = 1 << 4,
    /**
     * Internal marker recording that a data property was writable before its
     * primordial owner was frozen. OrdinarySet may still shadow it on a distinct
     * receiver while direct writes to the primordial remain forbidden.
     */
    MAL_PROPERTY_SHADOW_WRITABLE = 1 << 5,
    /**
     * On an accessor the same bit marks a physically locked host accessor whose
     * setter remains callable. A reader of either has to check the kind. Without the
     * lock it is no flag, or redefining the accessor as data would leave the other mark.
     */
    MAL_PROPERTY_LOCKED_SETTER = MAL_PRIMORDIALS_LOCKED ? MAL_PROPERTY_SHADOW_WRITABLE : 0,
    /**
     * Internal marker for a property the program added to a locked built-in. The
     * lock refuses changes to the object's other properties; this one follows the
     * attributes the program gave it, which can equal those of a locked original.
     */
    MAL_PROPERTY_ADDED = 1 << 6,
    MAL_PROPERTY_INTERNAL_FLAGS =
        MAL_PROPERTY_PRIMORDIAL | MAL_PROPERTY_SHADOW_WRITABLE | MAL_PROPERTY_ADDED,
} MalPropertyFlags;

/** Whether `flags` mark a global binding that the locked primordial graph protects. */
static inline bool mal_property_flags_locked_primordial(MalPropertyFlags flags) {
    return MAL_PRIMORDIALS_LOCKED && (flags & MAL_PROPERTY_PRIMORDIAL) != 0;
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
