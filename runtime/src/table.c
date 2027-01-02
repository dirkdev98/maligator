#include "./table.h"

#include <assert.h>
#include <stdlib.h>
#include <string.h>

#include "./gc.h"
#include "./hash_index.h"
#include "./heap.h"
#include "./heap_string.h"
#include "./heap_symbol.h"
#include "./perf_stats.h"
#include "./profile.h"
#include "./property_store.h"

#define MAL_TABLE_EMPTY (-1)

#define MAL_TABLE_HASH_SHIFT 58
#define MAL_TABLE_HASH_MASK (UINT64_C(0x3f) << MAL_TABLE_HASH_SHIFT)

struct MalTableIndexOrder {
    u32 count;
    // The numeric key sorts the word. Its low half is the table's row index.
    u64 rows[];
};

static_assert(sizeof(MalTableEntry) == 16, "property rows must occupy two words");
static_assert(MAKS_PTR == UINT64_C(0x0000ffffffffffff), "property keys share the value pointer width");
static_assert((MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE |
    MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_INTERNAL_FLAGS) == 0x7f, "property metadata needs seven bits");

static inline bool mal_table_row_live(const MalTableEntry *entry) {
    return (entry->key & MAL_TABLE_KIND_MASK) != 0;
}

static inline bool mal_table_row_owned(const MalTableEntry *entry) {
    return (entry->key & MAL_TABLE_OWNS_DATA) != 0;
}

static u64 mal_table_encode_key(MalKey key) {
    if (key.kind == MAL_KEY_INDEX) {
        u32 index;
        if (mal_value_is_int32(key.value)) {
            i32 integer = mal_value_to_i32(key.value);
            if (integer < 0) abort();
            index = (u32) integer;
        } else {
            if (!mal_value_is_f64(key.value)) abort();
            f64 number = mal_value_to_f64(key.value);
            if (!(number >= 0 && number < (f64) UINT32_MAX) || (f64) (u32) number != number) abort();
            index = (u32) number;
        }
        return MAL_TABLE_INDEX | index;
    }
    if (key.kind == MAL_KEY_STRING && mal_value_is_string(key.value)) {
        return MAL_TABLE_STRING | (key.value & MAKS_PTR);
    }
    if (key.kind == MAL_KEY_SYMBOL && mal_value_is_symbol(key.value)) {
        return MAL_TABLE_SYMBOL | (key.value & MAKS_PTR);
    }
    abort();
}

static inline u64 mal_table_key_hash(u64 key) {
    if ((key & MAL_TABLE_KIND_MASK) == MAL_TABLE_STRING) {
        return mal_key_hash_mix(mal_string_hash((MalString *) (uptr) (key & MAKS_PTR)));
    }
    return mal_key_hash_mix(mal_table_key_value(key));
}

static inline MalKey mal_table_decode_key(u64 key) {
    MalValue value = mal_table_key_value(key);
    return (MalKey) {.kind = (key & MAL_TABLE_KIND_MASK) == MAL_TABLE_INDEX ? MAL_KEY_INDEX :
        (key & MAL_TABLE_KIND_MASK) == MAL_TABLE_STRING ? MAL_KEY_STRING : MAL_KEY_SYMBOL,
        .value = value};
}

static __attribute__((noinline, minsize)) bool mal_table_string_equal(
    u64 candidate, u64 key, bool hashed
) {
    const MalString *left = (const MalString *) (uptr) (candidate & MAKS_PTR);
    const MalString *right = (const MalString *) (uptr) (key & MAKS_PTR);
    // Indexed queries have cached content hashes; linear probes need none.
    if (hashed && left->hash != right->hash) return false;
    MAL_PERF_COUNT(key_string_fallbacks);
    return mal_string_equals(left, right);
}

static bool mal_table_key_equals(const MalTableEntry *entry, u64 key, bool hashed) {
    MAL_PERF_COUNT(key_equals_calls);
    u64 candidate = entry->key & MAL_TABLE_IDENTITY_MASK;
    if (candidate == key) return true;
    return (candidate & MAL_TABLE_KIND_MASK) == MAL_TABLE_STRING &&
        (key & MAL_TABLE_KIND_MASK) == MAL_TABLE_STRING &&
        mal_table_string_equal(candidate, key, hashed);
}

static_assert(sizeof(MalTable) <= 64, "MalTable outgrew its descriptor allocation class");

// Entry handles are 1-based indices boxed as void* (0/NULL means "no entry").
static inline void *mal_table_handle(u32 index) {
    return (void *) (uptr) (index + 1);
}

static inline u32 mal_table_handle_index(const void *handle) {
    return (u32) ((uptr) handle - 1);
}

static inline u64 mal_table_hash_fingerprint(u64 hash) {
    // Group tags use bits 57..63; these six independent bits reject candidates before pointer loads.
    return ((hash >> 51) & UINT64_C(0x3f)) << MAL_TABLE_HASH_SHIFT;
}

// A table can stay slotless beyond the linear limit only while its rows
// represent successive numeric keys. A tombstone keeps its numeric bits.
static inline u32 mal_table_find_small_entry(const MalTable *table, u64 key, u64 *probes) {
    u32 count = table->entry_count;
    const MalTableEntry *entries = table->entries;
    if (count > MAL_TABLE_SMALL_MIN_CAPACITY) {
        u32 first = (u32) entries[0].key;
        u32 index = (u32) key;
        u32 row = index < first ? first - index : index - first;
        *probes = 1;
        return row < count && (entries[row].key & MAL_TABLE_IDENTITY_MASK) == key ? row : count;
    }
    for (u32 row = 0; row < count; row++) {
        (*probes)++;
        if (mal_table_row_live(&entries[row]) && mal_table_key_equals(&entries[row], key, false)) return row;
    }
    return count;
}

static u32 mal_table_find_slot(const MalTable *table, u64 key, u64 hash) {
    u32 result = table->entry_count;
    u64 probes = 0;
    if (table->slot_capacity == 0) {
        result = mal_table_find_small_entry(table, key, &probes);
    } else {
        u8 *controls = mal_hash_controls(table->slots, table->slot_capacity);
        MalHashProbe probe = mal_hash_probe(hash, table->slot_capacity);
        u32 available = UINT32_MAX;
        for (;;) {
            MAL_PERF_COUNT(hash_index_groups);
            MalHashMask matches = mal_hash_group_match(controls + probe.group, mal_hash_tag(hash));
            while (matches != 0) {
                u32 slot = probe.group + mal_hash_mask_first(matches);
                const MalTableEntry *entry = &table->entries[table->slots[slot]];
                probes++;
                if ((entry->key & MAL_TABLE_HASH_MASK) == mal_table_hash_fingerprint(hash) &&
                    mal_table_key_equals(entry, key, true)) {
                    result = slot;
                    goto found;
                }
                matches &= matches - 1;
            }
            if (available == UINT32_MAX) {
                MalHashMask deleted = mal_hash_group_match(controls + probe.group, MAL_HASH_DELETED);
                if (deleted != 0) available = probe.group + mal_hash_mask_first(deleted);
            }
            MalHashMask empty = mal_hash_group_match(controls + probe.group, MAL_HASH_EMPTY);
            if (empty != 0) {
                result = available == UINT32_MAX ? probe.group + mal_hash_mask_first(empty) : available;
                break;
            }
            mal_hash_probe_next(&probe);
        }
    }
found:
    if (mal_perf_stats_enabled) {
        MalPerfTableStats *stats = &mal_perf_stats.table;
        stats->find_calls++;
        stats->probes += probes;
        if (probes > stats->max_probe) stats->max_probe = probes;
        if ((key & MAL_TABLE_KIND_MASK) == MAL_TABLE_STRING) stats->string_queries++;
    }
    return result;
}

// Lookups never reuse tombstones, so unlike insertion they track no DELETED bucket.
static i32 mal_table_lookup_entry(const MalTable *table, u64 key, u64 hash) {
    i32 result = MAL_TABLE_EMPTY;
    u64 probes = 0;
    if (table->slot_capacity == 0) {
        u32 row = mal_table_find_small_entry(table, key, &probes);
        if (row != table->entry_count) result = (i32) row;
    } else {
        const u8 *controls = mal_hash_controls(table->slots, table->slot_capacity);
        MalHashProbe probe = mal_hash_probe(hash, table->slot_capacity);
        u8 tag = mal_hash_tag(hash);
        u64 fingerprint = mal_table_hash_fingerprint(hash);
        for (;;) {
            MAL_PERF_COUNT(hash_index_groups);
            MalHashMask matches = mal_hash_group_match(controls + probe.group, tag);
            while (matches != 0) {
                i32 index = table->slots[probe.group + mal_hash_mask_first(matches)];
                const MalTableEntry *entry = &table->entries[index];
                probes++;
                if ((entry->key & MAL_TABLE_HASH_MASK) == fingerprint &&
                    mal_table_key_equals(entry, key, true)) {
                    result = index;
                    goto found;
                }
                matches &= matches - 1;
            }
            if (mal_hash_group_match(controls + probe.group, MAL_HASH_EMPTY) != 0) break;
            mal_hash_probe_next(&probe);
        }
    }
found:
    if (mal_perf_stats_enabled) {
        MalPerfTableStats *stats = &mal_perf_stats.table;
        stats->find_calls++;
        stats->probes += probes;
        if (probes > stats->max_probe) stats->max_probe = probes;
        if ((key & MAL_TABLE_KIND_MASK) == MAL_TABLE_STRING) stats->string_queries++;
    }
    return result;
}

static i32 mal_table_slot_entry(const MalTable *table, u32 slot) {
    if (table->slot_capacity == 0) {
        return slot < table->entry_count ? (i32) slot : MAL_TABLE_EMPTY;
    }
    return mal_hash_slot_live(table->slots, table->slot_capacity, slot)
        ? table->slots[slot] : MAL_TABLE_EMPTY;
}

static MAL_RARELY_RUN void mal_table_allocate_initial_rows(MalTable *table) {
    u32 capacity = MAL_TABLE_SMALL_MIN_CAPACITY;
    table->entries = mal_heap_alloc_raw_profiled(
        mal_gc_current_heap(), capacity * sizeof(*table->entries),
        MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
    table->entry_capacity = capacity;
    MAL_PERF_COUNT(table.storage_allocations);
}

static inline void mal_table_allocate_storage(MalTable *table) {
    if (table->entry_capacity == 0) mal_table_allocate_initial_rows(table);
}

static void mal_table_fill_slots(MalTable *table, i32 *slots, u32 capacity) {
    MAL_PERF_COUNT(hash_index_rebuilds);
    if (mal_perf_stats_enabled) {
        MalPerfTableStats *stats = &mal_perf_stats.table;
        stats->rehashes++;
        stats->rehash_entries += table->size;
    }
    table->deleted_slots = 0;
    if (capacity == 0) return;
    const bool was_slotless = table->slot_capacity == 0;
    mal_hash_index_reset(slots, capacity);
    for (u32 e = 0; e < table->entry_count; e++) {
        MalTableEntry *entry = &table->entries[e];
        if (!mal_table_row_live(entry)) continue;
        u64 hash = mal_table_key_hash(entry->key);
        // A slotless append can publish just the key and its property flags.
        if (was_slotless) entry->key = (entry->key & ~MAL_TABLE_HASH_MASK) | mal_table_hash_fingerprint(hash);
        u32 slot = mal_hash_index_empty_slot(slots, capacity, hash);
        mal_hash_index_insert(slots, capacity, slot, e, hash);
    }
}

static void mal_table_rehash(MalTable *table, u32 capacity) {
    i32 *slots = capacity == 0 ? nullptr : mal_heap_alloc_raw_profiled(
        mal_gc_current_heap(), mal_hash_index_bytes(capacity),
        MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
    mal_table_fill_slots(table, slots, capacity);
    gc_free_raw(mal_gc_current_heap(), table->slots);
    table->slots = slots;
    table->slot_capacity = capacity;
}

static bool mal_table_try_keep_slotless(const MalTable *table, u64 key) {
    if ((key & MAL_TABLE_KIND_MASK) != MAL_TABLE_INDEX) return false;
    const MalTableEntry *entries = table->entries;
    u32 first = (u32) entries[0].key;
    u32 count = table->entry_count;
    bool descending = (u32) entries[1].key < first;
    if ((descending ? first - count : first + count) != (u32) key) return false;
    if (count > MAL_TABLE_SMALL_MIN_CAPACITY) return true;
    for (u32 row = 0; row < MAL_TABLE_SMALL_MIN_CAPACITY; row++) {
        u32 index = descending ? first - row : first + row;
        // The array-index domain excludes UINT32_MAX, so a wrapping range fails here.
        if ((entries[row].key & MAL_TABLE_IDENTITY_MASK) != (MAL_TABLE_INDEX | index)) return false;
    }
    return true;
}

static bool mal_table_grow_slots_if_needed(MalTable *table, bool reuses_deleted, u64 key) {
    if (table->slot_capacity == 0) {
        if (table->entry_count < MAL_TABLE_SMALL_MIN_CAPACITY || mal_table_try_keep_slotless(table, key))
            return false;
    } else if (mal_hash_index_fits(
        (usize) table->size + table->deleted_slots + 1 - reuses_deleted, table->slot_capacity
    )) {
        return false;
    }
    u32 capacity = table->slot_capacity == 0 ? MAL_HASH_GROUP_WIDTH : table->slot_capacity;
    while (!mal_hash_index_fits((usize) table->size + 1, capacity)) {
        if (capacity > (u32) INT32_MAX / 2) abort();
        capacity *= 2;
        MAL_PERF_COUNT(table.slot_growths);
    }
    mal_table_rehash(table, capacity);
    return true;
}

static void mal_table_compact_for_size(MalTable *table, u32 reserve);

/** A normal growth preserves row handles. Compaction also invalidates the slot probe. */
static MAL_RARELY_RUN bool mal_table_grow_rows(MalTable *table) {
    // At growth pressure, a half-dead table can reuse the space rather than
    // retaining every old insertion in its enumeration and tracing order.
    if (table->iterator_pins == 0 && table->tombstone_count >= MAL_HASH_GROUP_WIDTH &&
        table->tombstone_count >= table->size) {
        mal_table_compact_for_size(table, 1);
        mal_table_allocate_storage(table);
        return true;
    }

    if (table->entry_capacity > (u32) INT32_MAX / 2 ||
        (usize) table->entry_capacity > SIZE_MAX / sizeof(MalTableEntry) / 2) abort();
    table->entry_capacity *= 2;
    table->entries = gc_realloc_raw_profiled(
        mal_gc_current_heap(), table->entries,
        sizeof(MalTableEntry) * table->entry_capacity,
        MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
    return false;
}

static inline bool mal_table_prepare_append(MalTable *table) {
    return table->entry_count == table->entry_capacity && mal_table_grow_rows(table);
}

// The owning object's finalizer releases the descriptor and all RAW side allocations.
MalTable *mal_table_new(void) {
    MalHeap *heap = mal_gc_current_heap();
    MalTable *table = mal_heap_alloc_raw_profiled(
        heap, sizeof(MalTable), MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);

    table->handle_epoch = 1;
    table->size = 0;
    table->tombstone_count = 0;
    table->slot_capacity = 0;
    table->deleted_slots = 0;
    table->entry_count = 0;
    table->entry_capacity = 0;
    table->iterator_pins = 0;
    table->process_environment = false;
    table->string_keys = false;
    table->public_symbol_keys = false;
    table->name_moves = 0;
    table->index_rows_at_ordinal = true;
    table->named_reads = 0;
    table->as_made = false;
    table->index_keys = false;
    table->slots = nullptr;
    table->entries = nullptr;
    table->index_order = nullptr;

    return table;
}

static void mal_table_invalidate_index_order(MalTable *table) {
    if (table->index_order == nullptr) return;
    gc_free_raw(mal_gc_current_heap(), table->index_order);
    table->index_order = nullptr;
}

void mal_table_free(MalTable *table) {
    MalHeap *heap = mal_gc_current_heap();

    // Dead rows still own sidecars; teardown must not dereference their reclaimed keys.
    for (u32 e = 0; e < table->entry_count; e++) {
        if (mal_table_row_owned(&table->entries[e])) {
            gc_free_raw(heap, table->entries[e].payload.data);
        }
    }

    mal_table_invalidate_index_order(table);
    gc_free_raw(heap, table->slots);
    gc_free_raw(heap, table->entries);
    gc_free_raw(heap, table);
}

MalTable *mal_table_try_copy_enumerable_data(const MalTable *source) {
    // Reusing the index also reuses its unused space. Churned dictionaries go
    // through ordinary insertion, which drops their dead rows and oversized index.
    if (source->process_environment ||
        source->tombstone_count > source->size / 4 ||
        (u64) source->slot_capacity > (u64) source->size * 4) {
        return nullptr;
    }
    const u64 enumerable = (u64) MAL_PROPERTY_ENUMERABLE << MAL_TABLE_FLAGS_SHIFT;
    const u64 default_flags = (u64) (MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_WRITABLE |
        MAL_PROPERTY_CONFIGURABLE) << MAL_TABLE_FLAGS_SHIFT;
    for (u32 i = 0; i < source->entry_count; ++i) {
        u64 key = source->entries[i].key;
        u64 kind = key & MAL_TABLE_KIND_MASK;
        // A dead row can still own an accessor sidecar that cannot be shared.
        if (key & MAL_TABLE_OWNS_DATA) return nullptr;
        if (kind == 0) continue;
        if ((key & (MAL_TABLE_FLAGS_MASK & ~default_flags)) || !(key & enumerable) ||
            (kind == MAL_TABLE_SYMBOL &&
                mal_symbol_is_private(mal_value_to_symbol(mal_table_key_value(key))))) {
            return nullptr;
        }
    }

    MalHeap *heap = mal_gc_current_heap();
    MalTable *copy = mal_table_new();
    *copy = (MalTable) {
        .handle_epoch = copy->handle_epoch,
        .size = source->size,
        .tombstone_count = source->tombstone_count,
        .slot_capacity = source->slot_capacity,
        .deleted_slots = source->deleted_slots,
        .entry_count = source->entry_count,
        .entry_capacity = source->entry_capacity,
        .string_keys = source->string_keys,
        .public_symbol_keys = source->public_symbol_keys,
        .index_keys = source->index_keys,
        .index_rows_at_ordinal = source->index_rows_at_ordinal,
    };
    if (copy->entry_capacity != 0) {
        copy->entries = mal_heap_alloc_raw_profiled(heap,
            sizeof(*copy->entries) * copy->entry_capacity, MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
        memcpy(copy->entries, source->entries, sizeof(*copy->entries) * copy->entry_count);
        for (u32 i = 0; i < copy->entry_count; ++i) {
            if (mal_table_row_live(&copy->entries[i])) copy->entries[i].key |= default_flags;
        }
    }
    if (copy->slot_capacity != 0) {
        usize bytes = mal_hash_index_bytes(copy->slot_capacity);
        copy->slots = mal_heap_alloc_raw_profiled(heap, bytes, MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
        memcpy(copy->slots, source->slots, bytes);
    }
    return copy;
}

usize mal_table_size(const MalTable *table) {
    return table->size;
}

bool mal_table_has_enumerable_properties(const MalTable *table) {
    for (u32 i = 0; i < table->entry_count; i++) {
        const MalTableEntry *row = &table->entries[i];
        if (mal_table_row_live(row) &&
            (row->key & ((u64) MAL_PROPERTY_ENUMERABLE << MAL_TABLE_FLAGS_SHIFT))) return true;
    }
    return false;
}

bool mal_table_properties_have_integrity(const MalTable *table, bool check_writable) {
    for (u32 i = 0; i < table->entry_count; i++) {
        u64 key = table->entries[i].key;
        MalPropertyFlags flags = mal_property_flags_shown(
            (MalPropertyFlags) ((key & MAL_TABLE_FLAGS_MASK) >> MAL_TABLE_FLAGS_SHIFT));
        bool writable_data = (flags & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_WRITABLE)) ==
            MAL_PROPERTY_WRITABLE;
        if (!(flags & MAL_PROPERTY_CONFIGURABLE) && !(check_writable && writable_data)) continue;
        u64 kind = key & MAL_TABLE_KIND_MASK;
        if (kind == 0) continue;
        if (kind == MAL_TABLE_SYMBOL &&
            mal_symbol_is_private(mal_value_to_symbol(mal_table_key_value(key)))) continue;
        return false;
    }
    return true;
}

bool mal_table_reserve(MalTable *table, usize desired_size) {
    if (desired_size <= table->size) {
        return true;
    }
    if (desired_size > INT32_MAX - 1) {
        return false;
    }

    usize appended = desired_size - table->size;
    usize required_entries = (usize) table->entry_count + appended;
    u32 target_entries = MAL_TABLE_SMALL_MIN_CAPACITY;
    while ((usize) target_entries < required_entries) {
        if (target_entries > (u32) INT32_MAX / 2) {
            return false;
        }
        target_entries *= 2;
    }
    if ((usize) target_entries > SIZE_MAX / sizeof(*table->entries)) return false;

    u32 target_slots = required_entries <= MAL_TABLE_SMALL_MIN_CAPACITY ? 0 : MAL_HASH_GROUP_WIDTH;
    while (target_slots != 0 && !mal_hash_index_fits(desired_size, target_slots)) {
        if (target_slots > (u32) INT32_MAX / 2) return false;
        target_slots *= 2;
    }
    if ((usize) target_slots > SIZE_MAX / (sizeof(i32) + sizeof(u8))) return false;
    MalHeap *heap = mal_gc_current_heap();
    if (target_entries > table->entry_capacity) {
        table->entries = gc_realloc_raw_profiled(
            heap, table->entries, sizeof(*table->entries) * target_entries,
            MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
        if (table->entry_capacity == 0) MAL_PERF_COUNT(table.storage_allocations);
        table->entry_capacity = target_entries;
    }
    if (target_slots > table->slot_capacity) mal_table_rehash(table, target_slots);
    return true;
}

bool mal_table_get_private_value(const MalTable *table, MalSymbol *symbol, MalValue *value) {
    if (table == nullptr) return false;
    MalValue key = mal_value_from_symbol(symbol);
    if (mal_table_private_hint_read(table, key, symbol->private_entry_hint, value)) return true;
    MalTableLookup lookup = mal_table_lookup(table, (MalKey) {.kind = MAL_KEY_SYMBOL, .value = key});
    if (!lookup.present) return false;
    mal_symbol_set_private_hint(symbol, 0, (u32) (uptr) lookup.entry);
    *value = table->entries[mal_table_handle_index(lookup.entry)].payload.value;
    return true;
}

MalValue *mal_table_private_value_slot(MalTable *table, MalSymbol *symbol) {
    if (table == nullptr) return nullptr;
    MalValue key = mal_value_from_symbol(symbol);
    MalTableEntry *entry = (MalTableEntry *) mal_table_handle_row(table, (const void *) (uptr) symbol->private_entry_hint);
    if (entry == nullptr ||
        (entry->key & MAL_TABLE_IDENTITY_MASK) != (MAL_TABLE_SYMBOL | (key & MAKS_PTR))) {
        MalTableLookup lookup = mal_table_lookup(table, (MalKey) {.kind = MAL_KEY_SYMBOL, .value = key});
        if (!lookup.present) return nullptr;
        mal_symbol_set_private_hint(symbol, 0, (u32) (uptr) lookup.entry);
        entry = &table->entries[mal_table_handle_index(lookup.entry)];
    }
    return (entry->key & MAL_TABLE_OWNS_DATA) != 0 ? nullptr : &entry->payload.value;
}

static __attribute__((noinline)) MalTableLookup mal_table_lookup_other(const MalTable *table, u64 encoded) {
    const u64 hash = table->slot_capacity == 0 ? 0 : mal_table_key_hash(encoded);
    const i32 entry = mal_table_lookup_entry(table, encoded, hash);
    if (entry == MAL_TABLE_EMPTY) {
        MAL_PERF_COUNT(table.lookup_misses);
        return (MalTableLookup) {.present = false, .entry = nullptr};
    }
    MAL_PERF_COUNT(table.lookup_hits);
    return (MalTableLookup) {.present = true, .entry = mal_table_handle((u32) entry)};
}

/* Answers without a call, so that it needs no stack frame: for a number in a table without an
 * index, and otherwise from the first group of the index when that tells. Another string may have
 * the same text, which takes a call to compare. */
static inline __attribute__((always_inline)) MalTableLookup mal_table_lookup_encoded(
    const MalTable *table, u64 encoded
) {
    MAL_PERF_COUNT(table.lookups);
    if (table->size == 0) {
        MAL_PERF_COUNT(table.lookup_misses);
        return (MalTableLookup) {.present = false, .entry = nullptr};
    }
    const bool is_string = (encoded & MAL_TABLE_KIND_MASK) == MAL_TABLE_STRING;
    if ((encoded & MAL_TABLE_KIND_MASK) == MAL_TABLE_INDEX) {
        u32 index = (u32) encoded;
        if (index < table->entry_count) {
            const MalTableEntry *entry = &table->entries[index];
            // Dense array deoptimization preserves index order; other tables need an exact key.
            if (table->index_rows_at_ordinal ? mal_table_row_live(entry)
                : (entry->key & MAL_TABLE_IDENTITY_MASK) == encoded) {
                MAL_PERF_COUNT(table.lookup_hits);
                return (MalTableLookup) {.present = true, .entry = mal_table_handle(index)};
            }
        }
    }
    if (mal_perf_stats_enabled || (is_string &&
        (table->slot_capacity == 0 || !((const MalString *) (uptr) (encoded & MAKS_PTR))->hash_valid)))
        return mal_table_lookup_other(table, encoded);
    if (table->slot_capacity == 0) {
        u64 probes = 0;
        const u32 row = mal_table_find_small_entry(table, encoded, &probes);
        if (row == table->entry_count) return (MalTableLookup) {.present = false, .entry = nullptr};
        return (MalTableLookup) {.present = true, .entry = mal_table_handle(row)};
    }
    const u64 hash = mal_table_key_hash(encoded);
    const u32 group = mal_hash_probe(hash, table->slot_capacity).group;
    const i32 *slots = table->slots + group;
    const u8 *controls = mal_hash_controls(table->slots, table->slot_capacity) + group;
    for (MalHashMask matches = mal_hash_group_match(controls, mal_hash_tag(hash)); matches != 0; matches &= matches - 1) {
        const u32 index = (u32) slots[mal_hash_mask_first(matches)];
        const u64 row = table->entries[index].key;
        if ((row & MAL_TABLE_HASH_MASK) != mal_table_hash_fingerprint(hash)) continue;
        if ((row & MAL_TABLE_IDENTITY_MASK) == encoded)
            return (MalTableLookup) {.present = true, .entry = mal_table_handle(index)};
        if (is_string) return mal_table_lookup_other(table, encoded);
    }
    if (mal_hash_group_match(controls, MAL_HASH_EMPTY) == 0)
        return mal_table_lookup_other(table, encoded);
    return (MalTableLookup) {.present = false, .entry = nullptr};
}

MalTableLookup mal_table_lookup(const MalTable *table, MalKey key) {
    return mal_table_lookup_encoded(table, mal_table_encode_key(key));
}

MalTableLookup mal_table_lookup_index(const MalTable *table, u32 index) {
    return mal_table_lookup_encoded(table, MAL_TABLE_INDEX | index);
}

static void *mal_table_append_row(
    MalTable *table, MalKey key, u64 encoded, u64 hash, u32 index, u8 flags, MalValue value
) {
    u32 entry_index = table->entry_count++;
    if (encoded != (MAL_TABLE_INDEX | entry_index)) table->index_rows_at_ordinal = false;
    MalTableEntry *entry = &table->entries[entry_index];
    entry->key = encoded | mal_table_hash_fingerprint(hash) | ((u64) flags << MAL_TABLE_FLAGS_SHIFT);
    if (key.kind == MAL_KEY_INDEX) {
        mal_table_invalidate_index_order(table);
        table->index_keys = true;
    }
    if (key.kind == MAL_KEY_STRING) table->string_keys = true;
    else if (key.kind == MAL_KEY_SYMBOL && !mal_value_to_symbol(key.value)->is_private)
        table->public_symbol_keys = true;
    entry->payload.value = value;

    if (table->slot_capacity != 0) {
        if (mal_hash_controls(table->slots, table->slot_capacity)[index] == MAL_HASH_DELETED) {
            table->deleted_slots--;
        }
        mal_hash_index_insert(table->slots, table->slot_capacity, index, entry_index, hash);
    }
    table->size++;
    return mal_table_handle(entry_index);
}

void mal_table_append_new_data(MalTable *table, MalKey key, MalValue value, u8 flags) {
    mal_table_allocate_storage(table);
    mal_table_prepare_append(table);
    u64 encoded = mal_table_encode_key(key);
    mal_table_grow_slots_if_needed(table, false, encoded);
    u64 hash = mal_table_key_hash(encoded);
    u32 slot = table->slot_capacity == 0 ? 0 : mal_hash_index_empty_slot(table->slots, table->slot_capacity, hash);
    mal_table_append_row(table, key, encoded, hash, slot, flags, value);
    MAL_PERF_COUNT(table.upserts);
    MAL_PERF_COUNT(table.upsert_inserts);
}

bool mal_table_import_data(MalTable *table, u32 slot, MalKey key, MalValue value) {
    if (slot >= table->slot_capacity || table->entry_count >= table->entry_capacity ||
        mal_hash_controls(table->slots, table->slot_capacity)[slot] != MAL_HASH_EMPTY) return false;
    u64 encoded = mal_table_encode_key(key);
    u64 hash = mal_table_key_hash(encoded);
#if MAL_OPERATION_ASSERTIONS
    if (mal_hash_index_empty_slot(table->slots, table->slot_capacity, hash) != slot) abort();
#endif
    mal_table_append_row(table, key, encoded, hash, slot, MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE, value);
    return true;
}

void *mal_table_upsert_entry(MalTable *table, MalKey key, bool *inserted) {
    u64 encoded = mal_table_encode_key(key);
    MalPerfTableStats *stats = mal_perf_stats_enabled ? &mal_perf_stats.table : nullptr;
    if (stats != nullptr) {
        stats->upserts++;
    }
    mal_table_allocate_storage(table);
    u64 hash = table->slot_capacity == 0 ? 0 : mal_table_key_hash(encoded);
    u32 index = mal_table_find_slot(table, encoded, hash);
    i32 found = mal_table_slot_entry(table, index);
    if (found != MAL_TABLE_EMPTY) {
        if (stats != nullptr) {
            stats->upsert_hits++;
        }
        if (inserted != nullptr) *inserted = false;
        return mal_table_handle((u32) found);
    }

    if (mal_table_prepare_append(table)) {
        hash = table->slot_capacity == 0 ? 0 : mal_table_key_hash(encoded);
        index = mal_table_find_slot(table, encoded, hash);
    }
    bool reuses_deleted = table->slot_capacity != 0 &&
        mal_hash_controls(table->slots, table->slot_capacity)[index] == MAL_HASH_DELETED;
    if (mal_table_grow_slots_if_needed(table, reuses_deleted, encoded)) {
        hash = mal_table_key_hash(encoded);
        index = mal_table_find_slot(table, encoded, hash);
    } else if (table->slot_capacity == 0) {
        hash = mal_table_key_hash(encoded);
    }

    void *entry = mal_table_append_row(table, key, encoded, hash, index, 0, MAL_VALUE_UNDEFINED);
    if (stats != nullptr) {
        stats->upsert_inserts++;
    }

    if (inserted != nullptr) *inserted = true;
    return entry;
}

bool mal_table_delete(MalTable *table, MalKey key) {
    table->as_made = false;
    u64 encoded = mal_table_encode_key(key);
    MalPerfTableStats *stats = mal_perf_stats_enabled ? &mal_perf_stats.table : nullptr;
    if (stats != nullptr) {
        stats->deletes++;
    }
    if (table->size == 0) return false;
    u64 hash = table->slot_capacity == 0 ? 0 : mal_table_key_hash(encoded);
    u32 index = mal_table_find_slot(table, encoded, hash);
    i32 entry_index = mal_table_slot_entry(table, index);

    if (entry_index == MAL_TABLE_EMPTY) {
        return false;
    }
    if (stats != nullptr) {
        stats->delete_hits++;
    }

    MalTableEntry *entry = &table->entries[entry_index];

    // The property MOP shades accessor edges; this layer preserves keys and inline values for SATB.
    mal_gc_write_barrier(mal_table_key_value(entry->key));
    if (!mal_table_row_owned(entry)) {
        mal_gc_write_barrier(entry->payload.value);
    }

    // Keep raw ownership on dead rows until compact/free; cursors retain their positions.
    if (key.kind == MAL_KEY_INDEX) mal_table_invalidate_index_order(table);
    entry->key &= ~MAL_TABLE_KIND_MASK;
    table->size--;
    table->tombstone_count++;

    if (table->slot_capacity != 0) {
        table->deleted_slots += mal_hash_index_erase(table->slots, table->slot_capacity, index);
    }

    return true;
}

usize mal_table_retain(MalTable *table, bool (*keep)(MalValue key)) {
    table->as_made = false;
    MalValue rejected[16];
    usize removed = 0;
    for (u32 e = 0; e < table->entry_count; ++e) {
        MalTableEntry *entry = &table->entries[e];
        if (!mal_table_row_live(entry) || keep(mal_table_key_value(entry->key))) continue;
        if (removed < countof(rejected)) rejected[removed] = mal_table_key_value(entry->key);
        removed++;
    }
    if (removed == 0) return 0;
    if (removed == table->size) {
        mal_table_clear(table);
        return removed;
    }

    usize remaining = table->size - removed;
    if (removed < countof(rejected) || removed < remaining / 4) {
        if (removed <= countof(rejected)) {
            for (usize i = 0; i < removed; ++i) {
                mal_table_delete(table, mal_key_from_value(rejected[i]));
            }
        } else {
            for (u32 e = 0; e < table->entry_count; ++e) {
                MalTableEntry *entry = &table->entries[e];
                if (!mal_table_row_live(entry) || keep(mal_table_key_value(entry->key))) continue;
                mal_table_delete(table, mal_table_decode_key(entry->key));
            }
        }
        return removed;
    }

    mal_table_invalidate_index_order(table);
    // Dense filtering rebuilds only the index, preserving surviving handles.
    for (u32 e = 0; e < table->entry_count; ++e) {
        MalTableEntry *entry = &table->entries[e];
        if (!mal_table_row_live(entry) || keep(mal_table_key_value(entry->key))) continue;
        mal_gc_write_barrier(mal_table_key_value(entry->key));
        if (!mal_table_row_owned(entry)) mal_gc_write_barrier(entry->payload.value);
        entry->key &= ~MAL_TABLE_KIND_MASK;
    }
    table->size -= (u32) removed;
    table->tombstone_count += (u32) removed;
    if (mal_perf_stats_enabled) {
        mal_perf_stats.table.deletes += removed;
        mal_perf_stats.table.delete_hits += removed;
    }
    mal_table_fill_slots(table, table->slots, table->slot_capacity);
    return removed;
}

void mal_table_clear(MalTable *table) {
    mal_table_invalidate_index_order(table);
    table->index_keys = false;
    table->as_made = false;
    if (mal_perf_stats_enabled) {
        mal_perf_stats.table.clears++;
    }
    if (table->size == 0) {
        // A sequence of individual deletes can leave an empty table backed by
        // tombstones. An explicit clear is a useful release point when no
        // iterator still depends on the stable insertion-order indices.
        if (table->iterator_pins == 0 && table->tombstone_count != 0) {
            mal_table_compact(table);
        }
        return;
    }
    for (u32 e = 0; e < table->entry_count; e++) {
        if (mal_table_row_live(&table->entries[e])) {
            mal_gc_write_barrier(mal_table_key_value(table->entries[e].key));
            if (!mal_table_row_owned(&table->entries[e])) {
                mal_gc_write_barrier(table->entries[e].payload.value);
            }
            table->entries[e].key &= ~MAL_TABLE_KIND_MASK;
            table->tombstone_count++;
        }
    }

    table->size = 0;

    if (table->slot_capacity != 0) mal_hash_index_reset(table->slots, table->slot_capacity);
    table->deleted_slots = 0;
    if (table->iterator_pins == 0) mal_table_compact(table);
}

static void mal_table_compact_for_size(MalTable *table, u32 reserve) {
    if (table->iterator_pins != 0 || table->tombstone_count == 0) return;
    if (mal_perf_stats_enabled) {
        mal_perf_stats.table.compactions++;
    }
    mal_table_invalidate_index_order(table);
    u32 write_index = 0;

    for (u32 read_index = 0; read_index < table->entry_count; read_index++) {
        MalTableEntry *entry = &table->entries[read_index];

        if (!mal_table_row_live(entry)) {
            if (mal_table_row_owned(entry)) {
                gc_free_raw(mal_gc_current_heap(), entry->payload.data);
            }
            continue;
        }

        if (write_index != read_index) {
            table->entries[write_index] = *entry;
        }
        write_index++;
    }

    table->entry_count = write_index;
    table->index_rows_at_ordinal = write_index == 0;
    table->tombstone_count = 0;
    table->handle_epoch++;
    if (table->handle_epoch == 0) {
        table->handle_epoch = 1;
    }
    if (table->size == 0) {
        gc_free_raw(mal_gc_current_heap(), table->slots);
        gc_free_raw(mal_gc_current_heap(), table->entries);
        table->slots = nullptr;
        table->entries = nullptr;
        table->slot_capacity = 0;
        table->deleted_slots = 0;
        table->entry_capacity = 0;
        MAL_PERF_COUNT(table.storage_releases);
        return;
    }

    u32 target_entries = MAL_TABLE_SMALL_MIN_CAPACITY;
    u32 reserved_size = table->size + reserve;
    while (target_entries < reserved_size) target_entries *= 2;
    if (target_entries < table->entry_capacity) {
        // gc_realloc_raw deliberately retains a buffer when the new request
        // fits its existing size class. Compaction is a memory release point,
        // so allocate the smaller class explicitly and return the old cell.
        MalHeap *heap = mal_gc_current_heap();
        MalTableEntry *entries = mal_heap_alloc_raw_profiled(
            heap, sizeof(*entries) * target_entries,
            MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
        memcpy(entries, table->entries,
               sizeof(*entries) * table->entry_count);
        gc_free_raw(heap, table->entries);
        table->entries = entries;
        table->entry_capacity = target_entries;
        MAL_PERF_COUNT(table.entry_shrinks);
    }

    u32 target_slots = reserved_size <= MAL_TABLE_SMALL_MIN_CAPACITY ? 0 : MAL_HASH_GROUP_WIDTH;
    while (target_slots != 0 && !mal_hash_index_fits(reserved_size, target_slots)) target_slots *= 2;
    mal_table_rehash(table, target_slots);
}

void mal_table_compact(MalTable *table) {
    mal_table_compact_for_size(table, 0);
}

void mal_table_pin(MalTable *table) {
    if (table != nullptr) table->iterator_pins++;
}

void mal_table_unpin(MalTable *table) {
    if (table == nullptr || table->iterator_pins == 0) return;
    table->iterator_pins--;
}

MalKey mal_table_entry_key(const MalTable *table, void *entry) {
    return mal_table_decode_key(table->entries[mal_table_handle_index(entry)].key);
}

void *mal_table_entry_data(const MalTable *table, void *entry) {
    const MalTableEntry *target = &table->entries[mal_table_handle_index(entry)];
    return mal_table_row_owned(target) ? target->payload.data : nullptr;
}

void mal_table_entry_set_owned_data(MalTable *table, void *entry, void *data) {
    table->as_made = false;
    MalTableEntry *target = &table->entries[mal_table_handle_index(entry)];
    if (!mal_table_row_owned(target)) {
        mal_gc_write_barrier(target->payload.value);
    }
    if (data != nullptr) {
        target->payload.data = data;
        target->key |= MAL_TABLE_OWNS_DATA;
    } else {
        target->payload.value = mal_value_new_undefined();
        target->key &= ~MAL_TABLE_OWNS_DATA;
    }
}

u8 mal_table_entry_property_flags(const MalTable *table, void *entry) {
    return (u8) ((table->entries[mal_table_handle_index(entry)].key & MAL_TABLE_FLAGS_MASK) >> MAL_TABLE_FLAGS_SHIFT);
}

void mal_table_entry_set_property_flags(
    MalTable *table, void *entry, u8 flags) {
    if ((flags & ~0x7f) != 0) abort();
    MalTableEntry *target = &table->entries[mal_table_handle_index(entry)];
    target->key = (target->key & ~MAL_TABLE_FLAGS_MASK) | ((u64) flags << MAL_TABLE_FLAGS_SHIFT);
}

MalValue mal_table_entry_value(const MalTable *table, void *entry) {
    return table->entries[mal_table_handle_index(entry)].payload.value;
}

void mal_table_entry_set_value(MalTable *table, void *entry, MalValue value) {
    table->as_made = false;
    // Replacing an initialized property value must preserve the SATB snapshot.
    MalTableEntry *target = &table->entries[mal_table_handle_index(entry)];
    mal_gc_write_barrier(target->payload.value);
    target->payload.value = value;
}

bool mal_table_entry_is_live(const MalTable *table, const void *entry) {
    return entry != nullptr && (uptr) entry <= table->entry_count &&
        mal_table_row_live(&table->entries[mal_table_handle_index(entry)]);
}

u64 mal_table_handle_epoch(const MalTable *table) {
    return table->handle_epoch;
}

bool mal_table_entry_matches(
    const MalTable *table, const void *entry, u64 handle_epoch, MalKey key
) {
    if (entry == nullptr || handle_epoch != table->handle_epoch) {
        return false;
    }
    u32 index = mal_table_handle_index(entry);
    if (index >= table->entry_count) {
        return false;
    }
    const MalTableEntry *candidate = &table->entries[index];
    if (!mal_table_row_live(candidate)) return false;
    u64 encoded = mal_table_encode_key(key);
    if (table->slot_capacity == 0) return mal_table_key_equals(candidate, encoded, false);
    u64 hash = mal_table_key_hash(encoded);
    return (candidate->key & MAL_TABLE_HASH_MASK) == mal_table_hash_fingerprint(hash) &&
        mal_table_key_equals(candidate, encoded, true);
}

static const MalTableEntry *mal_table_hinted_row(
    const MalTable *table, const void *entry, MalValue key
) {
    if (entry == nullptr) return nullptr;
    u32 index = mal_table_handle_index(entry);
    if (index >= table->entry_count) return nullptr;
    const MalTableEntry *candidate = &table->entries[index];
    if (!mal_table_row_live(candidate) ||
        (candidate->key & MAL_TABLE_IDENTITY_MASK) != mal_table_encode_key(mal_key_from_value(key))) {
        return nullptr;
    }
    return candidate;
}

bool mal_table_read_entry_hint(
    const MalTable *table, const void *entry, MalValue key,
    MalValue *value, u8 *property_flags
) {
    const MalTableEntry *row = mal_table_hinted_row(table, entry, key);
    if (row == nullptr || mal_table_row_owned(row)) return false;
    *value = row->payload.value;
    *property_flags = (u8) ((row->key & MAL_TABLE_FLAGS_MASK) >> MAL_TABLE_FLAGS_SHIFT);
    return true;
}

void *mal_table_read_owned_entry_hint(
    const MalTable *table, const void *entry, MalValue key, u8 *property_flags
) {
    const MalTableEntry *row = mal_table_hinted_row(table, entry, key);
    if (row == nullptr || !mal_table_row_owned(row)) return nullptr;
    *property_flags = (u8) ((row->key & MAL_TABLE_FLAGS_MASK) >> MAL_TABLE_FLAGS_SHIFT);
    return row->payload.data;
}

static int mal_table_compare_index_rows(const void *left, const void *right) {
    u64 a = *(const u64 *) left;
    u64 b = *(const u64 *) right;
    return (a > b) - (a < b);
}

static MalTableIndexOrder *mal_table_index_order(MalTable *table) {
    u32 count = 0;
    for (u32 row = 0; row < table->entry_count; ++row) {
        if ((table->entries[row].key & MAL_TABLE_KIND_MASK) == MAL_TABLE_INDEX) count++;
    }
    if (count == 0) {
        table->index_keys = false;
        return nullptr;
    }

    MalTableIndexOrder *ordered = mal_heap_alloc_raw_profiled(mal_gc_current_heap(),
        sizeof(*ordered) + sizeof(*ordered->rows) * count, MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
    ordered->count = count;
    u32 at = 0;
    u32 previous = 0;
    bool ascending = true;
    for (u32 row = 0; row < table->entry_count; ++row) {
        u64 key = table->entries[row].key;
        if ((key & MAL_TABLE_KIND_MASK) != MAL_TABLE_INDEX) continue;
        u32 index = (u32) key;
        ascending = ascending && previous <= index;
        previous = index;
        ordered->rows[at++] = ((u64) index << 32) | row;
    }
    if (!ascending) qsort(ordered->rows, count, sizeof(*ordered->rows), mal_table_compare_index_rows);
    table->index_order = ordered;
    return ordered;
}

static bool mal_table_next_small_index(
    const MalTable *table, u32 after, MalKey *key, void **entry
) {
    u32 smallest = UINT32_MAX;
    u32 found = 0;
    for (u32 row = 0; row < table->entry_count; ++row) {
        u64 encoded = table->entries[row].key;
        u32 index = (u32) encoded;
        if ((encoded & MAL_TABLE_KIND_MASK) == MAL_TABLE_INDEX && index < smallest &&
            (after == UINT32_MAX || after < index)) {
            smallest = index;
            found = row;
        }
    }
    if (smallest == UINT32_MAX) return false;
    *key = mal_key_index(smallest);
    *entry = mal_table_handle(found);
    return true;
}

bool mal_table_next_index(MalTable *table, u32 *cursor, u32 after, MalKey *key, void **entry) {
    if (table == nullptr || !table->index_keys) return false;
    if (table->entry_count <= MAL_TABLE_SMALL_MIN_CAPACITY && table->slot_capacity == 0) {
        return mal_table_next_small_index(table, after, key, entry);
    }
    const MalTableIndexOrder *order = table->index_order != nullptr
        ? table->index_order : mal_table_index_order(table);
    if (order == nullptr) return false;

    u32 at = *cursor;
    if (after == UINT32_MAX) {
        at = 0;
    } else if (at == 0 || at > order->count || (u32) (order->rows[at - 1] >> 32) != after) {
        // The iterator resumed on an edited table. Find the first key after its last key.
        at = 0;
        u32 end = order->count;
        while (at < end) {
            u32 middle = at + (end - at) / 2;
            if ((u32) (order->rows[middle] >> 32) <= after) at = middle + 1;
            else end = middle;
        }
    }
    if (at >= order->count) return false;

    u64 row = order->rows[at];
    *cursor = at + 1;
    *key = mal_key_index((u32) (row >> 32));
    *entry = mal_table_handle((u32) row);
    return true;
}

void mal_table_iter_init(MalTableIter *iter, MalTable *table, MalTableIterKind kind) {
    iter->table = table;
    iter->kind = kind;
    iter->index = 0;
}

bool mal_table_iter_next(MalTableIter *iter, MalKey *key_out, void **entry_out) {
    while (iter->index < iter->table->entry_count) {
        u32 entry_index = (u32) iter->index++;
        MalTableEntry *entry = &iter->table->entries[entry_index];

        if (!mal_table_row_live(entry)) {
            continue;
        }

        *key_out = mal_table_decode_key(entry->key);
        *entry_out = mal_table_handle(entry_index);

        return true;
    }

    return false;
}
