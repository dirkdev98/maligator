#pragma once

#include "./defaults.h"
#include "./key.h"

typedef struct MalTable MalTable;
typedef struct MalTableIndexOrder MalTableIndexOrder;
typedef struct MalSymbol MalSymbol;

#define MAL_TABLE_KIND_SHIFT 48
#define MAL_TABLE_SMALL_MIN_CAPACITY 4
#define MAL_TABLE_KIND_MASK (UINT64_C(3) << MAL_TABLE_KIND_SHIFT)
#define MAL_TABLE_INDEX (UINT64_C(1) << MAL_TABLE_KIND_SHIFT)
#define MAL_TABLE_STRING (UINT64_C(2) << MAL_TABLE_KIND_SHIFT)
#define MAL_TABLE_SYMBOL (UINT64_C(3) << MAL_TABLE_KIND_SHIFT)
#define MAL_TABLE_IDENTITY_MASK (UINT64_C(0x0000ffffffffffff) | MAL_TABLE_KIND_MASK)
#define MAL_TABLE_OWNS_DATA (UINT64_C(1) << 57)
#define MAL_TABLE_FLAGS_SHIFT 50
#define MAL_TABLE_FLAGS_MASK (UINT64_C(0x7f) << MAL_TABLE_FLAGS_SHIFT)

static inline MalValue mal_table_key_value(u64 key) {
    switch (key & MAL_TABLE_KIND_MASK) {
        case MAL_TABLE_INDEX: return mal_value_from_u32((u32) key);
        case MAL_TABLE_STRING: return MAL_VALUE_STRING | (key & MAKS_PTR);
        case MAL_TABLE_SYMBOL: return MAL_VALUE_SYMBOL | (key & MAKS_PTR);
        default: return MAL_VALUE_EMPTY;
    }
}

typedef struct MalTableEntry {
    // Kind zero is dead; ownership survives deletion until the RAW sidecar is freed.
    u64 key;
    union {
        void *data;
        MalValue value;
    } payload;
} MalTableEntry;

/** `named_reads` of a table whose names never move to a shape. */
#define MAL_TABLE_KEEPS_NAMES UINT8_MAX

// Ordered entry indices survive growth. Compaction and property-storage merges
// invalidate renumbered handles through handle_epoch.
// The layout is shared with property-storage merges and validated inline probes.
struct MalTable {
    u64 handle_epoch;
    u32 size;
    u32 tombstone_count;
    u32 slot_capacity;
    u32 deleted_slots;
    u32 entry_count;
    u32 entry_capacity;
    u32 iterator_pins;
    bool process_environment;
    /**
     * Some row was ever inserted under a string key. It never clears, so a false value
     * proves that the shape of an object with this table lists every string-keyed property.
     */
    bool string_keys : 1;
    /** A numeric key was inserted since the last proven-empty numeric order. */
    bool index_keys : 1;
    /**
     * Some row was ever inserted under a public symbol key. It never clears, so a false
     * value lets a new public symbol join the object's shape without listing it before
     * an older symbol in own-keys order.
     */
    bool public_symbol_keys : 1;
    /** How often the names of the object moved from here to a shape. */
    u8 name_moves : 2;
    /** Every live row is an index equal to its position. Dead rows can stay in place. */
    bool index_rows_at_ordinal : 1;
    /** How many sites looked up a name of the object here, or `MAL_TABLE_KEEPS_NAMES`. */
    u8 named_reads;
    /**
     * Every row still has the value that an object literal gave it, so compiled code that
     * knows the literal can take a constant for a read.
     */
    bool as_made;
    i32 *slots;
    MalTableEntry *entries;
    MalTableIndexOrder *index_order;
};

/** The row behind an entry handle, or null when the handle is out of range. */
static inline MalTableEntry *mal_table_handle_row(const MalTable *table, const void *handle) {
    u32 index = (u32) ((uptr) handle - 1);
    return index < table->entry_count ? &table->entries[index] : nullptr;
}

/* Growth can move entries without renumbering handles. Descriptor changes and
 * deletion change the key word, which includes flags, kind, and liveness. */
static inline MalTableEntry *mal_table_proven_row(
    const MalTable *table, const void *handle, u64 handle_epoch, u64 key
) {
    if (table->handle_epoch != handle_epoch) return nullptr;
    MalTableEntry *row = mal_table_handle_row(table, handle);
    return row != nullptr && row->key == key ? row : nullptr;
}

/**
 * Read a private element through a symbol's 1-based entry hint. Exact identity of
 * the stored key makes a hint safe across receivers, growth, and compaction.
 */
static inline bool mal_table_private_hint_read(
    const MalTable *table, MalValue symbol, u32 hint, MalValue *value
) {
    u32 index = hint - 1;
    if (index >= table->entry_count) return false;
    const MalTableEntry *entry = &table->entries[index];
    if ((entry->key & MAL_TABLE_IDENTITY_MASK) != (MAL_TABLE_SYMBOL | (symbol & MAKS_PTR)))
        return false;
    *value = entry->payload.value;
    return true;
}

/** Read the data row behind an entry handle whose stored identity is `identity`. */
static inline bool mal_table_identity_hint_read(
    const MalTable *table, const void *handle, u64 identity, MalValue *value, u8 *property_flags
) {
    const MalTableEntry *row = handle == nullptr ? nullptr : mal_table_handle_row(table, handle);
    if (row == nullptr || (row->key & (MAL_TABLE_IDENTITY_MASK | MAL_TABLE_OWNS_DATA)) != identity) {
        return false;
    }
    *value = row->payload.value;
    *property_flags = (u8) ((row->key & MAL_TABLE_FLAGS_MASK) >> MAL_TABLE_FLAGS_SHIFT);
    return true;
}

/**
 * Read a string- or symbol-keyed data row through its entry handle without a
 * lookup. The stored identity must equal the key, so a stale handle misses.
 */
static inline bool mal_table_named_hint_read(
    const MalTable *table, const void *handle, MalValue key, MalValue *value, u8 *property_flags
) {
    u64 kind = mal_value_is_string(key) ? MAL_TABLE_STRING
        : mal_value_is_symbol(key) ? MAL_TABLE_SYMBOL : 0;
    return kind != 0 &&
        mal_table_identity_hint_read(table, handle, kind | (key & MAKS_PTR), value, property_flags);
}

/**
 * `mal_table_named_hint_read` for a caller whose key is a string, such as a static
 * property name; a row for any other key misses.
 */
static inline bool mal_table_string_hint_read(
    const MalTable *table, const void *handle, MalValue key, MalValue *value, u8 *property_flags
) {
    return mal_table_identity_hint_read(
        table, handle, MAL_TABLE_STRING | (key & MAKS_PTR), value, property_flags);
}

/** The value cell of a private data element behind a symbol's entry hint, or null. */
static inline MalValue *mal_table_private_hint_slot(MalTable *table, MalValue symbol, u32 hint) {
    u32 index = hint - 1;
    if (index >= table->entry_count) return nullptr;
    MalTableEntry *entry = &table->entries[index];
    if ((entry->key & (MAL_TABLE_IDENTITY_MASK | MAL_TABLE_OWNS_DATA)) !=
        (MAL_TABLE_SYMBOL | (symbol & MAKS_PTR)))
        return nullptr;
    return &entry->payload.value;
}

typedef enum MalTableIterKind {
    MAL_TABLE_ITER_STORAGE,
} MalTableIterKind;

typedef struct MalTableIter {
    MalTable *table;
    MalTableIterKind kind;
    usize index;
} MalTableIter;

/**
 * Result of looking up a key in the ordered table.
 */
typedef struct MalTableLookup {
    bool present;
    void *entry;
} MalTableLookup;

// Keys are INDEX (0..2^32-2), STRING, or SYMBOL. Borrowed query strings are never retained.
// Inserted strings must outlive their entries; equal insertions preserve the stored representative.
MalTable *mal_table_new(void);

void mal_table_free(MalTable *table);

/** Duplicate a dictionary's rows and index when every live row is public enumerable data. */
MalTable *mal_table_try_copy_enumerable_data(const MalTable *source);

usize mal_table_size(const MalTable *table);

/** Test public descriptor attributes without reading property values or accessor sidecars. */
bool mal_table_properties_have_integrity(const MalTable *table, bool check_writable);
bool mal_table_has_enumerable_properties(const MalTable *table);

/**
 * Ensure appending until `desired_size` live entries needs no entry-buffer or
 * hash-slot growth. Existing handles and insertion-order indices stay valid.
 * Returns false when the requested capacity cannot be represented.
 */
bool mal_table_reserve(MalTable *table, usize desired_size);

/**
 * Numeric INDEX spellings normalize; STRING content and SYMBOL identity remain distinct.
 */
MalTableLookup mal_table_lookup(const MalTable *table, MalKey key);

/** Look up a validated array index without first boxing it as a MalKey. */
MalTableLookup mal_table_lookup_index(const MalTable *table, u32 index);

// Private fields and compiler-managed brand markers always carry inline data values.
bool mal_table_get_private_value(const MalTable *table, MalSymbol *symbol, MalValue *value);
/** The value cell of an installed private data element, refreshing the symbol's hint; null otherwise. */
MalValue *mal_table_private_value_slot(MalTable *table, MalSymbol *symbol);

/** Publish a data descriptor during construction, when the caller knows the key is absent. */
void mal_table_append_new_data(MalTable *table, MalKey key, MalValue value, u8 flags);

/** Fill a row of a reserved, unpublished dictionary using its prepared probe slot. */
bool mal_table_import_data(MalTable *table, u32 slot, MalKey key, MalValue value);

/**
 * Insert a new entry for key, or return the existing live entry if present.
 * When non-null, `inserted` reports which result was returned.
 */
void *mal_table_upsert_entry(MalTable *table, MalKey key, bool *inserted);

/**
 * Delete a live entry if present.
 */
bool mal_table_delete(MalTable *table, MalKey key);

/* The pure predicate may run twice; it must not allocate, mutate the table, or
 * reenter GC. Surviving entry handles and insertion order remain valid. */
usize mal_table_retain(MalTable *table, bool (*keep)(MalValue key));

// Pinned storage-order cursors retain their positions through clear and later appends.
void mal_table_clear(MalTable *table);

/**
 * Rebuild internal hash and order structures to remove tombstones.
 */
void mal_table_compact(MalTable *table);

/** Prevent/re-enable entry renumbering while a persistent iterator is live. */
void mal_table_pin(MalTable *table);
void mal_table_unpin(MalTable *table);

/**
 * Read the key stored for a live entry handle.
 */
MalKey mal_table_entry_key(const MalTable *table, void *entry);

/**
 * Read the active owned-data pointer, or null for a value entry.
 */
void *mal_table_entry_data(const MalTable *table, void *entry);

/**
 * Replace the owned-data pointer stored for a live entry handle. Clearing it
 * switches the entry back to an undefined value payload; the caller frees the
 * prior owned allocation.
 */
void mal_table_entry_set_owned_data(MalTable *table, void *entry, void *data);

u8 mal_table_entry_property_flags(const MalTable *table, void *entry);
void mal_table_entry_set_property_flags(
    MalTable *table, void *entry, u8 flags);

/**
 * Read the inline value payload stored for an entry handle. The payload is
 * not owned storage (unlike the data pointer) and defaults to undefined.
 */
MalValue mal_table_entry_value(const MalTable *table, void *entry);

/**
 * Replace the inline value payload stored for a live entry handle.
 */
void mal_table_entry_set_value(MalTable *table, void *entry, MalValue value);

/**
 * Check whether an entry handle still refers to a live entry. Storage-order
 * iterators may outlive deletions, so callers holding entry handles use this
 * to detect tombstoned entries.
 */
bool mal_table_entry_is_live(const MalTable *table, const void *entry);

/**
 * Generation of entry handles. Growth preserves handles; compaction renumbers
 * them and advances this generation.
 */
u64 mal_table_handle_epoch(const MalTable *table);

/**
 * Validate a cached entry handle against its generation and exact key. Safe for
 * stale handles, including handles retained across compaction.
 */
bool mal_table_entry_matches(
    const MalTable *table, const void *entry, u64 handle_epoch, MalKey key
);

// Cross-table hints require a live value entry with exact key identity.
bool mal_table_read_entry_hint(
    const MalTable *table, const void *entry, MalValue key,
    MalValue *value, u8 *property_flags
);

// The owned-data counterpart of mal_table_read_entry_hint; nullptr on any mismatch.
void *mal_table_read_owned_entry_hint(
    const MalTable *table, const void *entry, MalValue key, u8 *property_flags
);

/** Advance in numeric key order from `after` (UINT32_MAX starts the scan).
 * The cursor is only a hint, so insertions, deletes and compaction can intervene. */
bool mal_table_next_index(MalTable *table, u32 *cursor, u32 after, MalKey *key, void **entry);

/**
 * Initialize a live storage-order iterator.
 */
void mal_table_iter_init(MalTableIter *iter, MalTable *table, MalTableIterKind kind);

/**
 * Advance a storage-order iterator.
 */
bool mal_table_iter_next(MalTableIter *iter, MalKey *key_out, void **entry_out);
