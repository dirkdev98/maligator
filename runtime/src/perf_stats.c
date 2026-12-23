#include "perf_stats.h"

#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "heap_string.h"
#include "value.h"

#if MAL_PERF_STATS
#define MAL_PERF_INTRINSIC_NAME_CAPACITY 2048
#define MAL_PERF_INTRINSIC_NAME_MAX_LENGTH 63
#define MAL_PERF_NATIVE_NAME_CAPACITY 512
#define MAL_PERF_NATIVE_NAME_MAX_LENGTH 63
#define MAL_PERF_COLLECTION_RECORD_INITIAL_CAPACITY (1u << 16)

typedef struct MalPerfIntrinsicName {
    u64 hash;
    u64 calls;
    u32 length;
    byte name[MAL_PERF_INTRINSIC_NAME_MAX_LENGTH + 1];
} MalPerfIntrinsicName;

typedef struct MalPerfNativeName {
    u64 hash;
    u64 calls;
    u32 length;
    c16 name[MAL_PERF_NATIVE_NAME_MAX_LENGTH + 1];
} MalPerfNativeName;

typedef struct MalPerfCollectionRecord {
    const void *collection;
    MalPerfCollectionKind kind;
    u8 array_element_mask;
    u8 collection_key_mask;
} MalPerfCollectionRecord;

// Diagnostic builds keep one report per mutator; helpers never record perf events.
static MAL_ISOLATE_LOCAL usize mal_perf_collection_record_capacity;
static MAL_ISOLATE_LOCAL usize mal_perf_collection_record_live;
static MAL_ISOLATE_LOCAL usize mal_perf_collection_record_occupied;

MAL_ISOLATE_LOCAL bool mal_perf_stats_enabled = false;
MAL_ISOLATE_LOCAL MalPerfStats mal_perf_stats;
static MAL_ISOLATE_LOCAL MalPerfIntrinsicName
    mal_perf_intrinsic_names[MAL_PERF_INTRINSIC_NAME_CAPACITY];
static MAL_ISOLATE_LOCAL MalPerfNativeName mal_perf_native_names[MAL_PERF_NATIVE_NAME_CAPACITY];
static MAL_ISOLATE_LOCAL MalPerfCollectionRecord *mal_perf_collection_records;

static const char *const mal_perf_collection_kinds[MAL_PERF_COLLECTION_KIND_COUNT] = {
    "array",
    "map",
    "set",
    "weak_map",
    "weak_set",
};

static usize mal_perf_collection_record_index(
    const void *collection, usize capacity
) {
    uptr hash = (uptr) collection >> 4;
    hash ^= hash >> 17;
    hash *= (uptr) 0xed5ad4bbU;
    return (usize) hash & (capacity - 1);
}

static bool mal_perf_collection_records_resize(usize capacity) {
    MalPerfCollectionRecord *records = calloc(
        capacity, sizeof(MalPerfCollectionRecord));
    if (records == nullptr) return false;

    usize live = 0;
    for (usize index = 0; index < mal_perf_collection_record_capacity; index++) {
        MalPerfCollectionRecord record = mal_perf_collection_records[index];
        if (record.collection == nullptr ||
            record.collection == (const void *) (uptr) 1) {
            continue;
        }
        usize destination = mal_perf_collection_record_index(
            record.collection, capacity);
        while (records[destination].collection != nullptr) {
            destination = (destination + 1) & (capacity - 1);
        }
        records[destination] = record;
        live++;
    }

    free(mal_perf_collection_records);
    mal_perf_collection_records = records;
    mal_perf_collection_record_capacity = capacity;
    mal_perf_collection_record_live = live;
    mal_perf_collection_record_occupied = live;
    return true;
}

static bool mal_perf_collection_records_prepare_insert(void) {
    if (mal_perf_collection_record_capacity == 0) {
        return mal_perf_collection_records_resize(
            MAL_PERF_COLLECTION_RECORD_INITIAL_CAPACITY);
    }
    if ((mal_perf_collection_record_occupied + 1) * 10 <
        mal_perf_collection_record_capacity * 7) {
        return true;
    }
    usize capacity = (mal_perf_collection_record_live + 1) * 10 >=
            mal_perf_collection_record_capacity * 7
        ? mal_perf_collection_record_capacity * 2
        : mal_perf_collection_record_capacity;
    return capacity > mal_perf_collection_record_capacity ||
            mal_perf_collection_record_live < mal_perf_collection_record_capacity
        ? mal_perf_collection_records_resize(capacity)
        : false;
}

static MalPerfCollectionRecord *mal_perf_collection_record(
    const void *collection, bool insert
) {
    if (insert && !mal_perf_collection_records_prepare_insert()) return nullptr;
    if (mal_perf_collection_record_capacity == 0) return nullptr;
    usize index = mal_perf_collection_record_index(
        collection, mal_perf_collection_record_capacity);
    MalPerfCollectionRecord *tombstone = nullptr;
    for (usize probe = 0; probe < mal_perf_collection_record_capacity; probe++) {
        MalPerfCollectionRecord *record = &mal_perf_collection_records[index];
        if (record->collection == collection) return record;
        if (record->collection == nullptr) {
            if (!insert) return nullptr;
            if (tombstone != nullptr) {
                mal_perf_collection_record_live++;
                return tombstone;
            }
            mal_perf_collection_record_live++;
            mal_perf_collection_record_occupied++;
            return record;
        }
        if (record->collection == (const void *) (uptr) 1 && tombstone == nullptr) {
            tombstone = record;
        }
        index = (index + 1) & (mal_perf_collection_record_capacity - 1);
    }
    if (tombstone != nullptr && insert) mal_perf_collection_record_live++;
    return tombstone;
}

static usize mal_perf_collection_key_shape(u8 mask) {
    if (mask == 0) return 0;
    if (mask == (1u << 0)) return 1;
    if (mask == (1u << 1)) return 2;
    if (mask == ((1u << 0) | (1u << 1))) return 3;
    if (mask == (1u << 2)) return 4;
    if (mask == (1u << 3)) return 5;
    if (mask == (1u << 4)) return 6;
    if ((mask & ((1u << 5) | (1u << 6))) != 0 &&
        (mask & ~((1u << 5) | (1u << 6))) == 0) {
        return 7;
    }
    return 8;
}

void mal_perf_collection_new(
    const void *collection, MalPerfCollectionKind kind
) {
    if (!mal_perf_stats_enabled) return;
    mal_perf_stats.collection_allocations[kind]++;
    MalPerfCollectionRecord *record = mal_perf_collection_record(collection, true);
    if (record == nullptr) {
        mal_perf_stats.collection_tracking_overflows++;
        return;
    }
    *record = (MalPerfCollectionRecord) {
        .collection = collection,
        .kind = kind,
    };
}

void mal_perf_collection_mutation(const void *collection) {
    if (!mal_perf_stats_enabled) return;
    MalPerfCollectionRecord *record = mal_perf_collection_record(collection, false);
    if (record == nullptr) return;
    mal_perf_stats.collection_mutation_events[record->kind]++;
}

void mal_perf_collection_iteration_start(const void *collection) {
    if (!mal_perf_stats_enabled) return;
    MalPerfCollectionRecord *record = mal_perf_collection_record(collection, false);
    if (record == nullptr) return;
    mal_perf_stats.collection_iteration_starts[record->kind]++;
}

void mal_perf_collection_iteration_step(const void *collection) {
    if (!mal_perf_stats_enabled) return;
    MalPerfCollectionRecord *record = mal_perf_collection_record(collection, false);
    if (record == nullptr) return;
    mal_perf_stats.collection_iteration_steps[record->kind]++;
}

void mal_perf_collection_finalize(
    const void *collection, MalPerfCollectionKind kind, u8 collection_key_mask
) {
    if (!mal_perf_stats_enabled) return;
    mal_perf_stats.collection_finalizations[kind]++;
    mal_perf_stats.collection_key_shapes[kind][
        mal_perf_collection_key_shape(collection_key_mask)]++;
    MalPerfCollectionRecord *record = mal_perf_collection_record(collection, false);
    if (record == nullptr) return;
    record->collection = (const void *) (uptr) 1;
    mal_perf_collection_record_live--;
}

static void mal_perf_collection_snapshot_live(void) {
    for (usize index = 0; index < mal_perf_collection_record_capacity; index++) {
        const MalPerfCollectionRecord *record = &mal_perf_collection_records[index];
        if (record->collection == nullptr ||
            record->collection == (const void *) (uptr) 1) {
            continue;
        }
        mal_perf_stats.collection_live_snapshots[record->kind]++;
        mal_perf_stats.collection_key_shapes[record->kind][
            mal_perf_collection_key_shape(record->collection_key_mask)]++;
    }
}

u8 mal_perf_collection_key_bit(u64 value) {
    usize kind = mal_value_is_int32(value) ? 0 :
        mal_value_is_f64(value) ? 1 :
        mal_value_is_string(value) ? 2 :
        mal_value_is_symbol(value) ? 3 :
        mal_value_is_object(value) ? 4 :
        mal_value_is_bigint(value) ? 5 : 6;
    return (u8) (1u << kind);
}

void mal_perf_collection_key_value(const void *collection, u64 value) {
    if (!mal_perf_stats_enabled) return;
    MalPerfCollectionRecord *record = mal_perf_collection_record(collection, false);
    if (record == nullptr) return;
    u8 bit = mal_perf_collection_key_bit(value);
    usize kind = 0;
    while (((u8) (1u << kind) & bit) == 0) kind++;
    mal_perf_stats.collection_key_kinds[record->kind][kind]++;
    record->collection_key_mask |= bit;
}

void mal_perf_array_element_write(const void *array, u64 value) {
    if (!mal_perf_stats_enabled) return;
    usize kind = mal_value_is_int32(value) ? 0 : mal_value_is_f64(value) ? 1 : 2;
    mal_perf_stats.array_element_writes[kind]++;
    MalPerfCollectionRecord *record = mal_perf_collection_record(array, false);
    if (record == nullptr) return;
    u8 bit = (u8) (1u << kind);
    if ((record->array_element_mask & bit) == 0 && record->array_element_mask != 0) {
        mal_perf_stats.array_element_kind_widenings++;
    }
    record->array_element_mask |= bit;
}

static const char *const mal_perf_intern_store_kinds[MAL_PERF_INTERN_STORE_KIND_COUNT] = {
    "atoms",
    "symbol_registry",
    "native_source_cache",
};

static const char *const mal_perf_shape_callers[MAL_PERF_SHAPE_CALLER_COUNT] = {
    "get_own",
    "define_own",
    "delete_own",
    "set_own",
    "load_ic",
    "store_ic",
};

void mal_perf_intrinsic_name(const byte *name, usize length) {
    if (!mal_perf_stats_enabled || length > MAL_PERF_INTRINSIC_NAME_MAX_LENGTH) {
        return;
    }

    u64 hash = 1469598103934665603ULL;
    for (usize i = 0; i < length; i++) {
        hash ^= name[i];
        hash *= 1099511628211ULL;
    }

    usize index = hash & (MAL_PERF_INTRINSIC_NAME_CAPACITY - 1);
    for (usize probe = 0; probe < MAL_PERF_INTRINSIC_NAME_CAPACITY; probe++) {
        MalPerfIntrinsicName *entry = &mal_perf_intrinsic_names[index];
        if (entry->calls == 0) {
            entry->hash = hash;
            entry->length = (u32) length;
            memcpy(entry->name, name, length);
            entry->name[length] = '\0';
            entry->calls = 1;
            return;
        }
        if (entry->hash == hash && entry->length == length && memcmp(entry->name, name, length) == 0) {
            entry->calls++;
            return;
        }
        index = (index + 1) & (MAL_PERF_INTRINSIC_NAME_CAPACITY - 1);
    }
}

void mal_perf_native_call_name(const MalString *string) {
    usize length = mal_string_length(string);
    if (!mal_perf_stats_enabled || length > MAL_PERF_NATIVE_NAME_MAX_LENGTH) {
        return;
    }
    c16 name[MAL_PERF_NATIVE_NAME_MAX_LENGTH];
    mal_string_copy_range_to((MalString *) string, 0, length, name);
    u64 hash = 1469598103934665603ULL;
    for (usize i = 0; i < length; i++) {
        hash ^= name[i];
        hash *= 1099511628211ULL;
    }
    usize index = hash & (MAL_PERF_NATIVE_NAME_CAPACITY - 1);
    for (usize probe = 0; probe < MAL_PERF_NATIVE_NAME_CAPACITY; probe++) {
        MalPerfNativeName *entry = &mal_perf_native_names[index];
        if (entry->calls == 0) {
            entry->hash = hash;
            entry->length = (u32) length;
            memcpy(entry->name, name, length * sizeof(c16));
            entry->name[length] = 0;
            entry->calls = 1;
            return;
        }
        if (entry->hash == hash && entry->length == length &&
            memcmp(entry->name, name, length * sizeof(c16)) == 0) {
            entry->calls++;
            return;
        }
        index = (index + 1) & (MAL_PERF_NATIVE_NAME_CAPACITY - 1);
    }
}

static void mal_perf_stats_print(void) {
    mal_perf_collection_snapshot_live();
    fprintf(
        stderr,
        "[perf-string-stats] key_equals_calls=%llu key_string_fallbacks=%llu "
        "key_non_string_misses=%llu string_equals_calls=%llu string_memcmp_calls=%llu "
        "string_memcmp_code_units=%llu iterator_nodes=%llu hash_code_units=%llu "
        "search_memcmp_code_units=%llu search_linear_comparisons=%llu "
        "reverse_search_calls=%llu reverse_search_candidates=%llu "
        "reverse_search_first_unit_rejects=%llu reverse_search_memcmp_calls=%llu "
        "unit_scan_word_blocks=%llu unit_scan_candidate_blocks=%llu "
        "unit_scan_scalar_code_units=%llu case_calls=%llu case_input_code_units=%llu "
        "case_reuses=%llu case_changed_allocations=%llu case_changed_code_units=%llu\n",
        (unsigned long long) mal_perf_stats.key_equals_calls,
        (unsigned long long) mal_perf_stats.key_string_fallbacks,
        (unsigned long long) mal_perf_stats.key_non_string_misses,
        (unsigned long long) mal_perf_stats.string_equals_calls,
        (unsigned long long) mal_perf_stats.string_memcmp_calls,
        (unsigned long long) mal_perf_stats.string_memcmp_code_units,
        (unsigned long long) mal_perf_stats.string_iterator_nodes,
        (unsigned long long) mal_perf_stats.string_hash_code_units,
        (unsigned long long) mal_perf_stats.string_search_memcmp_code_units,
        (unsigned long long) mal_perf_stats.string_search_linear_comparisons,
        (unsigned long long) mal_perf_stats.string_reverse_search_calls,
        (unsigned long long) mal_perf_stats.string_reverse_search_candidates,
        (unsigned long long) mal_perf_stats.string_reverse_search_first_unit_rejects,
        (unsigned long long) mal_perf_stats.string_reverse_search_memcmp_calls,
        (unsigned long long) mal_perf_stats.string_unit_scan_word_blocks,
        (unsigned long long) mal_perf_stats.string_unit_scan_candidate_blocks,
        (unsigned long long) mal_perf_stats.string_unit_scan_scalar_code_units,
        (unsigned long long) mal_perf_stats.string_case_calls,
        (unsigned long long) mal_perf_stats.string_case_input_code_units,
        (unsigned long long) mal_perf_stats.string_case_reuses,
        (unsigned long long) mal_perf_stats.string_case_changed_allocations,
        (unsigned long long) mal_perf_stats.string_case_changed_code_units);
    fprintf(
        stderr,
        "[perf-json-stats] plain_fallbacks=%llu flat_records=%llu "
        "quote_latin1_code_units=%llu parse_shape_memo_hits=%llu\n",
        (unsigned long long) mal_perf_stats.json_plain_fallbacks,
        (unsigned long long) mal_perf_stats.json_flat_records,
        (unsigned long long) mal_perf_stats.json_quote_latin1_code_units,
        (unsigned long long) mal_perf_stats.json_parse_shape_memo_hits);
    fprintf(
        stderr,
        "[perf-string-allocation-stats] allocations=%llu inline_allocations=%llu "
        "inline_concat_results=%llu copy_allocations=%llu copy_code_units=%llu "
        "ascii_allocations=%llu owned_allocations=%llu owned_code_units=%llu "
        "cons_allocations=%llu slice_calls=%llu slice_dependent_results=%llu "
        "flatten_calls=%llu flatten_code_units=%llu flatten_cons_nodes=%llu\n",
        (unsigned long long) mal_perf_stats.string_allocations,
        (unsigned long long) mal_perf_stats.string_inline_allocations,
        (unsigned long long) mal_perf_stats.string_inline_concat_results,
        (unsigned long long) mal_perf_stats.string_copy_allocations,
        (unsigned long long) mal_perf_stats.string_copy_code_units,
        (unsigned long long) mal_perf_stats.string_ascii_allocations,
        (unsigned long long) mal_perf_stats.string_owned_allocations,
        (unsigned long long) mal_perf_stats.string_owned_code_units,
        (unsigned long long) mal_perf_stats.string_cons_allocations,
        (unsigned long long) mal_perf_stats.string_slice_calls,
        (unsigned long long) mal_perf_stats.string_slice_dependent_results,
        (unsigned long long) mal_perf_stats.string_flatten_calls,
        (unsigned long long) mal_perf_stats.string_flatten_code_units,
        (unsigned long long) mal_perf_stats.string_flatten_cons_nodes);
    fprintf(
        stderr,
        "[perf-regexp-stats] exec_calls=%llu fast_exec_calls=%llu "
        "ascii_exec_calls=%llu ascii_cache_hits=%llu ascii_cache_fills=%llu "
        "utf16_exec_calls=%llu latin1_exec_calls=%llu\n",
        (unsigned long long) mal_perf_stats.regexp_exec_calls,
        (unsigned long long) mal_perf_stats.regexp_fast_exec_calls,
        (unsigned long long) mal_perf_stats.regexp_ascii_exec_calls,
        (unsigned long long) mal_perf_stats.regexp_ascii_cache_hits,
        (unsigned long long) mal_perf_stats.regexp_ascii_cache_fills,
        (unsigned long long) mal_perf_stats.regexp_utf16_exec_calls,
        (unsigned long long) mal_perf_stats.regexp_latin1_exec_calls);
    fprintf(
        stderr,
        "[perf-intrinsic-stats] calls=%llu cache_hits=%llu cache_fills=%llu hits=%llu "
        "misses=%llu direct_calls=%llu direct_hits=%llu\n",
        (unsigned long long) mal_perf_stats.intrinsic_ascii_calls,
        (unsigned long long) mal_perf_stats.intrinsic_ascii_cache_hits,
        (unsigned long long) mal_perf_stats.intrinsic_ascii_cache_fills,
        (unsigned long long) mal_perf_stats.intrinsic_ascii_hits,
        (unsigned long long) mal_perf_stats.intrinsic_ascii_misses,
        (unsigned long long) mal_perf_stats.intrinsic_hot_direct_calls,
        (unsigned long long) mal_perf_stats.intrinsic_hot_direct_hits);
    for (usize i = 0; i < MAL_PERF_INTRINSIC_NAME_CAPACITY; i++) {
        const MalPerfIntrinsicName *entry = &mal_perf_intrinsic_names[i];
        if (entry->calls == 0) continue;
        fprintf(
            stderr, "[perf-intrinsic-name] name=%s calls=%llu\n",
            entry->name, (unsigned long long) entry->calls
        );
    }
    fprintf(
        stderr,
        "[perf-property-stats] ensure_calls=%llu ensure_inserts=%llu "
        "constant_atom_hits=%llu merge_shaped_hits=%llu\n",
        (unsigned long long) mal_perf_stats.property_ensure_calls,
        (unsigned long long) mal_perf_stats.property_ensure_inserts,
        (unsigned long long) mal_perf_stats.property_constant_atom_hits,
        (unsigned long long) mal_perf_stats.merge_data_shaped_hits);
    fprintf(
        stderr,
        "[perf-map-stats] get_set_cache_checks=%llu get_set_cache_hits=%llu "
        "get_set_cache_misses=%llu deferred_array_iterators=%llu "
        "deferred_array_materializations=%llu deferred_string_iterators=%llu "
        "iterator_method_cached_lookups=%llu\n",
        (unsigned long long) mal_perf_stats.map_get_set_cache_checks,
        (unsigned long long) mal_perf_stats.map_get_set_cache_hits,
        (unsigned long long) mal_perf_stats.map_get_set_cache_misses,
        (unsigned long long) mal_perf_stats.iterator_deferred_array_begins,
        (unsigned long long) mal_perf_stats.iterator_deferred_array_materializations,
        (unsigned long long) mal_perf_stats.iterator_deferred_string_begins,
        (unsigned long long) mal_perf_stats.iterator_method_cached_lookups);
    for (usize i = 0; i < MAL_PERF_COLLECTION_KIND_COUNT; i++) {
        fprintf(
            stderr,
            "[perf-collection-profile] kind=%s allocations=%llu observations=%llu "
            "reclaimed=%llu live_at_exit=%llu mutation_events=%llu iteration_starts=%llu "
            "iteration_steps=%llu\n",
            mal_perf_collection_kinds[i],
            (unsigned long long) mal_perf_stats.collection_allocations[i],
            (unsigned long long) (mal_perf_stats.collection_finalizations[i] +
                mal_perf_stats.collection_live_snapshots[i]),
            (unsigned long long) mal_perf_stats.collection_finalizations[i],
            (unsigned long long) mal_perf_stats.collection_live_snapshots[i],
            (unsigned long long) mal_perf_stats.collection_mutation_events[i],
            (unsigned long long) mal_perf_stats.collection_iteration_starts[i],
            (unsigned long long) mal_perf_stats.collection_iteration_steps[i]);
    }
    fprintf(
        stderr,
        "[perf-array-kind-profile] write_int32=%llu write_f64=%llu write_other=%llu "
        "kind_widenings=%llu\n",
        (unsigned long long) mal_perf_stats.array_element_writes[0],
        (unsigned long long) mal_perf_stats.array_element_writes[1],
        (unsigned long long) mal_perf_stats.array_element_writes[2],
        (unsigned long long) mal_perf_stats.array_element_kind_widenings);
    for (usize i = 0; i < MAL_PERF_COLLECTION_KIND_COUNT; i++) {
        fprintf(
            stderr,
            "[perf-collection-key-profile] kind=%s int32=%llu f64=%llu "
            "string=%llu symbol=%llu object=%llu bigint=%llu static=%llu\n",
            mal_perf_collection_kinds[i],
            (unsigned long long) mal_perf_stats.collection_key_kinds[i][0],
            (unsigned long long) mal_perf_stats.collection_key_kinds[i][1],
            (unsigned long long) mal_perf_stats.collection_key_kinds[i][2],
            (unsigned long long) mal_perf_stats.collection_key_kinds[i][3],
            (unsigned long long) mal_perf_stats.collection_key_kinds[i][4],
            (unsigned long long) mal_perf_stats.collection_key_kinds[i][5],
            (unsigned long long) mal_perf_stats.collection_key_kinds[i][6]
        );
        fprintf(
            stderr,
            "[perf-collection-key-shape] kind=%s empty=%llu int32=%llu "
            "f64=%llu numeric_mixed=%llu string=%llu symbol=%llu object=%llu "
            "other=%llu mixed=%llu\n",
            mal_perf_collection_kinds[i],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][0],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][1],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][2],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][3],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][4],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][5],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][6],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][7],
            (unsigned long long) mal_perf_stats.collection_key_shapes[i][8]
        );
    }
    for (usize i = 0; i < 2; i++) {
        fprintf(
            stderr,
            "[perf-weak-storage] kind=%s descriptors=%llu promotions=%llu rebuilds=%llu "
            "demotions=%llu payload_bytes=%llu filtered=%llu\n",
            i == 0 ? "weak_set" : "weak_map",
            (unsigned long long) mal_perf_stats.weak_storage_descriptors[i],
            (unsigned long long) mal_perf_stats.weak_storage_promotions[i],
            (unsigned long long) mal_perf_stats.weak_storage_rebuilds[i],
            (unsigned long long) mal_perf_stats.weak_storage_demotions[i],
            (unsigned long long) mal_perf_stats.weak_storage_payload_bytes[i],
            (unsigned long long) mal_perf_stats.weak_storage_filtered[i]);
    }
    fprintf(
        stderr,
        "[perf-map-storage] descriptors=%llu promotions=%llu small_inserts=%llu "
        "hashed_inserts=%llu payload_bytes=%llu index_bytes=%llu compactions=%llu "
        "int32_lookups=%llu\n",
        (unsigned long long) mal_perf_stats.map_storage_descriptors,
        (unsigned long long) mal_perf_stats.map_storage_promotions,
        (unsigned long long) mal_perf_stats.map_storage_small_inserts,
        (unsigned long long) mal_perf_stats.map_storage_hashed_inserts,
        (unsigned long long) mal_perf_stats.map_storage_payload_bytes,
        (unsigned long long) mal_perf_stats.map_storage_index_bytes,
        (unsigned long long) mal_perf_stats.map_storage_compactions,
        (unsigned long long) mal_perf_stats.map_storage_int32_lookups);
    fprintf(
        stderr,
        "[perf-set-storage] descriptors=%llu promotions=%llu small_inserts=%llu "
        "hashed_inserts=%llu payload_bytes=%llu index_bytes=%llu select_int32=%llu "
        "select_number=%llu select_string=%llu select_identity=%llu "
        "select_generic=%llu widen_number=%llu widen_generic=%llu query_int32=%llu "
        "query_number=%llu query_string=%llu query_symbol=%llu query_object=%llu "
        "query_bigint=%llu query_static=%llu int32_lookups=%llu\n",
        (unsigned long long) mal_perf_stats.set_storage_descriptors,
        (unsigned long long) mal_perf_stats.set_storage_promotions,
        (unsigned long long) mal_perf_stats.set_storage_small_inserts,
        (unsigned long long) mal_perf_stats.set_storage_hashed_inserts,
        (unsigned long long) mal_perf_stats.set_storage_payload_bytes,
        (unsigned long long) mal_perf_stats.set_storage_index_bytes,
        (unsigned long long) mal_perf_stats.set_storage_domain_selections[1],
        (unsigned long long) mal_perf_stats.set_storage_domain_selections[2],
        (unsigned long long) mal_perf_stats.set_storage_domain_selections[3],
        (unsigned long long) mal_perf_stats.set_storage_domain_selections[4],
        (unsigned long long) mal_perf_stats.set_storage_domain_selections[5],
        (unsigned long long) mal_perf_stats.set_storage_domain_widenings[2],
        (unsigned long long) mal_perf_stats.set_storage_domain_widenings[5],
        (unsigned long long) mal_perf_stats.set_storage_query_kinds[0],
        (unsigned long long) mal_perf_stats.set_storage_query_kinds[1],
        (unsigned long long) mal_perf_stats.set_storage_query_kinds[2],
        (unsigned long long) mal_perf_stats.set_storage_query_kinds[3],
        (unsigned long long) mal_perf_stats.set_storage_query_kinds[4],
        (unsigned long long) mal_perf_stats.set_storage_query_kinds[5],
        (unsigned long long) mal_perf_stats.set_storage_query_kinds[6],
        (unsigned long long) mal_perf_stats.set_storage_int32_lookups);
    fprintf(
        stderr,
        "[perf-collection-tracking] overflows=%llu\n",
        (unsigned long long) mal_perf_stats.collection_tracking_overflows);
    fprintf(
        stderr,
        "[perf-buffer-number-access-stats] fast=%llu checked=%llu\n",
        (unsigned long long) mal_perf_stats.buffer_number_fast_accesses,
        (unsigned long long) mal_perf_stats.buffer_number_checked_accesses);
    fprintf(
        stderr,
        "[perf-bound-calls] calls=%llu\n",
        (unsigned long long) mal_perf_stats.bound_function_calls);
    fprintf(
        stderr,
        "[perf-allocation-stats] empty_objects=%llu shaped_objects=%llu "
        "accessor_sidecar_allocations=%llu accessor_sidecar_frees=%llu "
        "error_trace_stores=%llu error_trace_releases=%llu error_trace_peak_live=%llu\n",
        (unsigned long long) mal_perf_stats.object_empty_creations,
        (unsigned long long) mal_perf_stats.object_shaped_creations,
        (unsigned long long) mal_perf_stats.property_accessor_sidecar_allocations,
        (unsigned long long) mal_perf_stats.property_accessor_sidecar_frees,
        (unsigned long long) mal_perf_stats.error_stack_trace_stores,
        (unsigned long long) mal_perf_stats.error_stack_trace_releases,
        (unsigned long long) mal_perf_stats.error_stack_trace_peak_live);
    fprintf(
        stderr,
        "[perf-promise-stats] job_slab_hits=%llu job_slab_fresh_slots=%llu "
        "job_slab_block_allocations=%llu job_slab_block_frees=%llu "
        "job_slab_peak_retained_bytes=%llu resolving_pairs=%llu "
        "async_generator_direct_requests=%llu combinator_typed_admissions=%llu "
        "combinator_typed_jobs=%llu\n",
        (unsigned long long) mal_perf_stats.promise_job_slab_hits,
        (unsigned long long) mal_perf_stats.promise_job_slab_fresh_slots,
        (unsigned long long) mal_perf_stats.promise_job_slab_block_allocations,
        (unsigned long long) mal_perf_stats.promise_job_slab_block_frees,
        (unsigned long long) mal_perf_stats.promise_job_slab_peak_retained_bytes,
        (unsigned long long) mal_perf_stats.promise_resolving_pairs,
        (unsigned long long) mal_perf_stats.promise_async_generator_direct_requests,
        (unsigned long long) mal_perf_stats.promise_combinator_typed_admissions,
        (unsigned long long) mal_perf_stats.promise_combinator_typed_jobs);
    fprintf(
        stderr,
        "[perf-arguments-stats] temporary_copies=%llu objects=%llu\n",
        (unsigned long long) mal_perf_stats.argument_snapshot_temporary_copies,
        (unsigned long long) mal_perf_stats.arguments_objects);
    fprintf(
        stderr,
        "[perf-array-stats] dense_raw_growths=%llu "
        "iteration_exact_compiled_callback_calls=%llu\n",
        (unsigned long long) mal_perf_stats.array_dense_raw_growths,
        (unsigned long long) mal_perf_stats.array_iteration_exact_compiled_callback_calls);
    fprintf(
        stderr,
        "[perf-node-events-stats] singleton_inserts=%llu listener_array_allocations=%llu "
        "listener_array_copied_entries=%llu promotions=%llu demotions=%llu\n",
        (unsigned long long) mal_perf_stats.node_event_singleton_inserts,
        (unsigned long long) mal_perf_stats.node_event_listener_array_allocations,
        (unsigned long long) mal_perf_stats.node_event_listener_array_copied_entries,
        (unsigned long long) mal_perf_stats.node_event_listener_promotions,
        (unsigned long long) mal_perf_stats.node_event_listener_demotions
    );
    fprintf(
        stderr,
        "[perf-http-stats] response_index_lookups=%llu response_index_hits=%llu "
        "response_index_misses=%llu response_index_max_probes=%llu "
        "response_index_peak_entries=%llu response_index_inserts=%llu "
        "response_index_removes=%llu response_index_rehashes=%llu "
        "response_header_name_coercions=%llu "
        "response_header_name_materializations=%llu response_header_replacements=%llu "
        "response_header_allocation_free_lookups=%llu response_header_max_count=%llu "
        "codec_field_spills=%llu codec_arena_spills=%llu codec_max_fields=%llu "
        "codec_max_head_bytes=%llu close_scans=%llu dispatch_enqueues=%llu "
        "dispatch_dequeues=%llu completion_enqueues=%llu completion_dequeues=%llu "
        "request_inserts=%llu request_removes=%llu request_state_allocations=%llu "
        "request_body_allocations=%llu request_packed_headers=%llu "
        "request_copy_operations=%llu request_copy_bytes=%llu "
        "request_body_transfers=%llu request_state_direct_frees=%llu "
        "socket_context_creations=%llu socket_context_reuses=%llu "
        "socket_context_releases=%llu bulk_shaped_objects=%llu bulk_shaped_slots=%llu "
        "property_definitions_avoided=%llu shape_transitions_avoided=%llu "
        "incoming_message_shape_append_batches=%llu "
        "incoming_message_shape_append_slots=%llu "
        "incoming_message_shape_append_fallbacks=%llu "
        "incoming_message_slot_growths_avoided=%llu "
        "response_constructor_shape_append_batches=%llu "
        "response_constructor_shape_append_slots=%llu "
        "response_constructor_shape_append_fallbacks=%llu "
        "response_constructor_slot_growths_avoided=%llu "
        "response_shape_append_batches=%llu response_shape_append_slots=%llu "
        "response_shape_append_fallbacks=%llu response_slot_growths_avoided=%llu\n",
        (unsigned long long) mal_perf_stats.http_response_index_lookups,
        (unsigned long long) mal_perf_stats.http_response_index_hits,
        (unsigned long long) mal_perf_stats.http_response_index_misses,
        (unsigned long long) mal_perf_stats.http_response_index_max_probes,
        (unsigned long long) mal_perf_stats.http_response_index_peak_entries,
        (unsigned long long) mal_perf_stats.http_response_index_inserts,
        (unsigned long long) mal_perf_stats.http_response_index_removes,
        (unsigned long long) mal_perf_stats.http_response_index_rehashes,
        (unsigned long long) mal_perf_stats.http_response_header_name_coercions,
        (unsigned long long) mal_perf_stats.http_response_header_name_materializations,
        (unsigned long long) mal_perf_stats.http_response_header_replacements,
        (unsigned long long) mal_perf_stats.http_response_header_allocation_free_lookups,
        (unsigned long long) mal_perf_stats.http_response_header_max_count,
        (unsigned long long) mal_perf_stats.http_codec_field_spills,
        (unsigned long long) mal_perf_stats.http_codec_arena_spills,
        (unsigned long long) mal_perf_stats.http_codec_max_fields,
        (unsigned long long) mal_perf_stats.http_codec_max_head_bytes,
        (unsigned long long) mal_perf_stats.http_close_scans,
        (unsigned long long) mal_perf_stats.http_dispatch_enqueues,
        (unsigned long long) mal_perf_stats.http_dispatch_dequeues,
        (unsigned long long) mal_perf_stats.http_completion_enqueues,
        (unsigned long long) mal_perf_stats.http_completion_dequeues,
        (unsigned long long) mal_perf_stats.http_request_inserts,
        (unsigned long long) mal_perf_stats.http_request_removes,
        (unsigned long long) mal_perf_stats.http_request_state_allocations,
        (unsigned long long) mal_perf_stats.http_request_body_allocations,
        (unsigned long long) mal_perf_stats.http_request_packed_headers,
        (unsigned long long) mal_perf_stats.http_request_copy_operations,
        (unsigned long long) mal_perf_stats.http_request_copy_bytes,
        (unsigned long long) mal_perf_stats.http_request_body_transfers,
        (unsigned long long) mal_perf_stats.http_request_state_direct_frees,
        (unsigned long long) mal_perf_stats.http_socket_context_creations,
        (unsigned long long) mal_perf_stats.http_socket_context_reuses,
        (unsigned long long) mal_perf_stats.http_socket_context_releases,
        (unsigned long long) mal_perf_stats.http_bulk_shaped_objects,
        (unsigned long long) mal_perf_stats.http_bulk_shaped_slots,
        (unsigned long long) mal_perf_stats.http_property_definitions_avoided,
        (unsigned long long) mal_perf_stats.http_shape_transitions_avoided,
        (unsigned long long) mal_perf_stats.http_incoming_message_shape_append_batches,
        (unsigned long long) mal_perf_stats.http_incoming_message_shape_append_slots,
        (unsigned long long) mal_perf_stats.http_incoming_message_shape_append_fallbacks,
        (unsigned long long) mal_perf_stats.http_incoming_message_slot_growths_avoided,
        (unsigned long long) mal_perf_stats.http_response_constructor_shape_append_batches,
        (unsigned long long) mal_perf_stats.http_response_constructor_shape_append_slots,
        (unsigned long long) mal_perf_stats.http_response_constructor_shape_append_fallbacks,
        (unsigned long long) mal_perf_stats.http_response_constructor_slot_growths_avoided,
        (unsigned long long) mal_perf_stats.http_response_shape_append_batches,
        (unsigned long long) mal_perf_stats.http_response_shape_append_slots,
        (unsigned long long) mal_perf_stats.http_response_shape_append_fallbacks,
        (unsigned long long) mal_perf_stats.http_response_slot_growths_avoided);
    fprintf(
        stderr,
        "[perf-hash-index] groups=%llu tombstone_reuses=%llu rebuilds=%llu\n",
        (unsigned long long) mal_perf_stats.hash_index_groups,
        (unsigned long long) mal_perf_stats.hash_index_tombstone_reuses,
        (unsigned long long) mal_perf_stats.hash_index_rebuilds);
    {
        const MalPerfTableStats *stats = &mal_perf_stats.table;
        fprintf(
            stderr,
            "[perf-table-stats] role=%s lookups=%llu lookup_hits=%llu lookup_misses=%llu "
            "upserts=%llu upsert_hits=%llu upsert_inserts=%llu find_calls=%llu "
            "probes=%llu max_probe=%llu string_queries=%llu rehashes=%llu "
            "rehash_entries=%llu slot_growths=%llu deletes=%llu delete_hits=%llu "
            "clears=%llu compactions=%llu "
            "storage_allocations=%llu storage_releases=%llu entry_shrinks=%llu\n",
            "object",
            (unsigned long long) stats->lookups,
            (unsigned long long) stats->lookup_hits,
            (unsigned long long) stats->lookup_misses,
            (unsigned long long) stats->upserts,
            (unsigned long long) stats->upsert_hits,
            (unsigned long long) stats->upsert_inserts,
            (unsigned long long) stats->find_calls,
            (unsigned long long) stats->probes,
            (unsigned long long) stats->max_probe,
            (unsigned long long) stats->string_queries,
            (unsigned long long) stats->rehashes,
            (unsigned long long) stats->rehash_entries,
            (unsigned long long) stats->slot_growths,
            (unsigned long long) stats->deletes,
            (unsigned long long) stats->delete_hits,
            (unsigned long long) stats->clears,
            (unsigned long long) stats->compactions,
            (unsigned long long) stats->storage_allocations,
            (unsigned long long) stats->storage_releases,
            (unsigned long long) stats->entry_shrinks
        );
    }
    for (u32 i = 0; i < MAL_PERF_INTERN_STORE_KIND_COUNT; i++) {
        const MalPerfInternStoreStats *stats = &mal_perf_stats.intern_stores[i];
        fprintf(stderr,
            "[perf-intern-store] kind=%s lookups=%llu hits=%llu misses=%llu "
            "inserts=%llu insert_hits=%llu groups=%llu candidates=%llu grows=%llu "
            "rehash_entries=%llu allocation_bytes=%llu root_scan_slots=%llu root_values=%llu\n",
            mal_perf_intern_store_kinds[i],
            (unsigned long long) stats->lookups,
            (unsigned long long) stats->hits,
            (unsigned long long) stats->misses,
            (unsigned long long) stats->inserts,
            (unsigned long long) stats->insert_hits,
            (unsigned long long) stats->groups,
            (unsigned long long) stats->candidates,
            (unsigned long long) stats->grows,
            (unsigned long long) stats->rehash_entries,
            (unsigned long long) stats->allocation_bytes,
            (unsigned long long) stats->root_scan_slots,
            (unsigned long long) stats->root_values);
    }
    for (u32 i = 0; i < MAL_PERF_SHAPE_CALLER_COUNT; i++) {
        const MalPerfShapeStats *stats = &mal_perf_stats.shapes[i];
        fprintf(
            stderr,
            "[perf-shape-stats] caller=%s calls=%llu hits=%llu misses=%llu widths=%llu "
            "comparisons=%llu max_width=%llu max_comparisons=%llu pointer_hits=%llu "
            "content_hits=%llu\n",
            mal_perf_shape_callers[i],
            (unsigned long long) stats->calls,
            (unsigned long long) stats->hits,
            (unsigned long long) stats->misses,
            (unsigned long long) stats->widths,
            (unsigned long long) stats->comparisons,
            (unsigned long long) stats->max_width,
            (unsigned long long) stats->max_comparisons,
            (unsigned long long) stats->pointer_hits,
            (unsigned long long) stats->content_hits
        );
    }
    fprintf(
        stderr,
        "[perf-shape-transition-stats] calls=%llu hits=%llu creates=%llu "
        "index_lookups=%llu index_hits=%llu index_probes=%llu index_builds=%llu\n",
        (unsigned long long) mal_perf_stats.shape_transition_calls,
        (unsigned long long) mal_perf_stats.shape_transition_hits,
        (unsigned long long) mal_perf_stats.shape_transition_creates,
        (unsigned long long) mal_perf_stats.shape_transition_index_lookups,
        (unsigned long long) mal_perf_stats.shape_transition_index_hits,
        (unsigned long long) mal_perf_stats.shape_transition_index_probes,
        (unsigned long long) mal_perf_stats.shape_transition_index_builds);
    fprintf(
        stderr,
        "[perf-call-cache-stats] probes=%llu compiled_dispatches=%llu "
        "native_dispatches=%llu dispatch_misses=%llu function_call_forwards=%llu "
        "function_apply_forwards=%llu compiled_enters=%llu\n",
        (unsigned long long) mal_perf_stats.call_cache_probes,
        (unsigned long long) mal_perf_stats.call_cache_compiled_dispatches,
        (unsigned long long) mal_perf_stats.call_cache_native_dispatches,
        (unsigned long long) mal_perf_stats.call_cache_dispatch_misses,
        (unsigned long long) mal_perf_stats.call_cache_function_call_forwards,
        (unsigned long long) mal_perf_stats.call_cache_function_apply_forwards,
        (unsigned long long) mal_perf_stats.compiled_enter_calls);
    for (usize i = 0; i < MAL_PERF_NATIVE_NAME_CAPACITY; i++) {
        const MalPerfNativeName *entry = &mal_perf_native_names[i];
        if (entry->calls == 0) continue;
        char name[MAL_PERF_NATIVE_NAME_MAX_LENGTH + 1];
        for (usize j = 0; j < entry->length; j++) {
            name[j] = entry->name[j] <= 0x7f ? (char) entry->name[j] : '?';
        }
        name[entry->length] = '\0';
        fprintf(
            stderr, "[perf-native-call] name=%s calls=%llu\n",
            name, (unsigned long long) entry->calls
        );
    }
    fprintf(
        stderr,
        "[perf-ic-stats] load_mono_hits=%llu load_inherited_hits=%llu "
        "load_own_table_hits=%llu load_missing_hits=%llu load_missing_fills=%llu "
        "load_fallbacks=%llu load_slow_mono_hits=%llu load_poly_hits=%llu "
        "load_slot_key_hits=%llu load_callable_shape_hits=%llu load_mega_hits=%llu "
        "load_mega_misses=%llu load_plain_generic=%llu load_primitive_hits=%llu "
        "load_string_length_hits=%llu load_array_length_hits=%llu "
        "load_byte_length_hits=%llu load_dictionary_direct_hits=%llu "
        "load_watched_hits=%llu inherited_fills=%llu inherited_reject_chain=%llu "
        "inherited_getter_fills=%llu load_own_getter_hits=%llu "
        "prototype_epoch_invalidations=%llu store_mono_hits=%llu store_fallbacks=%llu "
        "store_slow_mono_hits=%llu store_mega_hits=%llu store_transition_hits=%llu "
        "store_transition_fills=%llu store_plain_generic=%llu store_other_generic=%llu "
        "inherited_setter_fills=%llu has_cache_hits=%llu\n",
        (unsigned long long) mal_perf_stats.ic_load_mono_hits,
        (unsigned long long) mal_perf_stats.ic_load_inherited_hits,
        (unsigned long long) mal_perf_stats.ic_load_own_table_hits,
        (unsigned long long) mal_perf_stats.ic_load_missing_hits,
        (unsigned long long) mal_perf_stats.ic_load_missing_fills,
        (unsigned long long) mal_perf_stats.ic_load_fallbacks,
        (unsigned long long) mal_perf_stats.ic_load_slow_mono_hits,
        (unsigned long long) mal_perf_stats.ic_load_poly_hits,
        (unsigned long long) mal_perf_stats.ic_load_slot_key_hits,
        (unsigned long long) mal_perf_stats.ic_load_callable_shape_hits,
        (unsigned long long) mal_perf_stats.ic_load_mega_hits,
        (unsigned long long) mal_perf_stats.ic_load_mega_misses,
        (unsigned long long) mal_perf_stats.ic_load_plain_generic,
        (unsigned long long) mal_perf_stats.ic_load_primitive_hits,
        (unsigned long long) mal_perf_stats.ic_load_string_length_hits,
        (unsigned long long) mal_perf_stats.ic_load_array_length_hits,
        (unsigned long long) mal_perf_stats.ic_load_byte_length_hits,
        (unsigned long long) mal_perf_stats.ic_load_dictionary_direct_hits,
        (unsigned long long) mal_perf_stats.ic_load_watched_hits,
        (unsigned long long) mal_perf_stats.ic_inherited_fills,
        (unsigned long long) mal_perf_stats.ic_inherited_reject_chain,
        (unsigned long long) mal_perf_stats.ic_inherited_getter_fills,
        (unsigned long long) mal_perf_stats.ic_load_own_getter_hits,
        (unsigned long long) mal_perf_stats.prototype_epoch_invalidations,
        (unsigned long long) mal_perf_stats.ic_store_mono_hits,
        (unsigned long long) mal_perf_stats.ic_store_fallbacks,
        (unsigned long long) mal_perf_stats.ic_store_slow_mono_hits,
        (unsigned long long) mal_perf_stats.ic_store_mega_hits,
        (unsigned long long) mal_perf_stats.ic_store_transition_hits,
        (unsigned long long) mal_perf_stats.ic_store_transition_fills,
        (unsigned long long) mal_perf_stats.ic_store_plain_generic,
        (unsigned long long) mal_perf_stats.ic_store_other_generic,
        (unsigned long long) mal_perf_stats.ic_inherited_setter_fills,
        (unsigned long long) mal_perf_stats.has_cache_hits);
    fprintf(
        stderr,
        "[perf-prototype-dependency-stats] register_calls=%llu register_nodes=%llu "
        "unregister_calls=%llu unregister_scan_steps=%llu\n",
        (unsigned long long) mal_perf_stats.prototype_dependency_register_calls,
        (unsigned long long) mal_perf_stats.prototype_dependency_register_nodes,
        (unsigned long long) mal_perf_stats.prototype_dependency_unregister_calls,
        (unsigned long long) mal_perf_stats.prototype_dependency_unregister_scan_steps);
}

void mal_perf_stats_init(void) {
    static _Atomic bool registered = false;
    if (getenv("MAL_PERF_STATS") == nullptr) {
        return;
    }
    mal_perf_stats_enabled = true;
    if (getenv("MAL_PROFILE_COMPILER") == nullptr &&
        !atomic_exchange(&registered, true)) {
        atexit(mal_perf_stats_print);
    }
}

void mal_perf_stats_reset(void) {
    if (!mal_perf_stats_enabled) {
        return;
    }
    memset(&mal_perf_stats, 0, sizeof(mal_perf_stats));
    memset(mal_perf_intrinsic_names, 0, sizeof(mal_perf_intrinsic_names));
    memset(mal_perf_native_names, 0, sizeof(mal_perf_native_names));
    if (mal_perf_collection_records != nullptr) {
        memset(
            mal_perf_collection_records,
            0,
            mal_perf_collection_record_capacity * sizeof(MalPerfCollectionRecord));
    }
    mal_perf_collection_record_live = 0;
    mal_perf_collection_record_occupied = 0;
}
#else
// Keep dead instrumentation references valid even in unoptimized diagnostic builds.
MalPerfStats mal_perf_stats;
#endif
