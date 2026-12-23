#pragma once

#include "defaults.h"
#include "typed_array_kind.h"

struct MalString;

#ifndef MAL_PERF_STATS
#define MAL_PERF_STATS 0
#endif

#define MAL_PERF_INTERN_STORE_KIND_COUNT 3
#define MAL_PERF_SHAPE_CALLER_COUNT 6
#define MAL_PERF_COLLECTION_KIND_COUNT 5
#define MAL_PERF_COLLECTION_SIZE_BUCKET_COUNT 6
#define MAL_PERF_COLLECTION_LIFETIME_BUCKET_COUNT 4
#define MAL_PERF_COLLECTION_MUTATION_BUCKET_COUNT 5
#define MAL_PERF_COLLECTION_ITERATION_BUCKET_COUNT 4
#define MAL_PERF_MAP_KEY_KIND_COUNT 7
#define MAL_PERF_COLLECTION_KEY_SHAPE_COUNT 9
#define MAL_PERF_ARRAY_ELEMENT_KIND_COUNT 3
#define MAL_PERF_ARRAY_FINAL_KIND_COUNT 6

typedef enum MalPerfCollectionKind : u8 {
    MAL_PERF_COLLECTION_ARRAY,
    MAL_PERF_COLLECTION_MAP,
    MAL_PERF_COLLECTION_SET,
    MAL_PERF_COLLECTION_WEAK_MAP,
    MAL_PERF_COLLECTION_WEAK_SET,
} MalPerfCollectionKind;

typedef struct MalPerfTableStats {
    u64 lookups;
    u64 lookup_hits;
    u64 lookup_misses;
    u64 upserts;
    u64 upsert_hits;
    u64 upsert_inserts;
    u64 find_calls;
    u64 probes;
    u64 max_probe;
    u64 string_queries;
    u64 rehashes;
    u64 rehash_entries;
    u64 slot_growths;
    u64 deletes;
    u64 delete_hits;
    u64 clears;
    u64 compactions;
    u64 storage_allocations;
    u64 storage_releases;
    u64 entry_shrinks;
} MalPerfTableStats;

typedef enum MalPerfInternStoreKind : u8 {
    MAL_PERF_INTERN_ATOMS,
    MAL_PERF_INTERN_SYMBOL_REGISTRY,
    MAL_PERF_INTERN_NATIVE_SOURCE_CACHE,
} MalPerfInternStoreKind;

typedef struct MalPerfInternStoreStats {
    u64 lookups;
    u64 hits;
    u64 misses;
    u64 inserts;
    u64 insert_hits;
    u64 groups;
    u64 candidates;
    u64 grows;
    u64 rehash_entries;
    u64 allocation_bytes;
    u64 root_scan_slots;
    u64 root_values;
} MalPerfInternStoreStats;

typedef struct MalPerfShapeStats {
    u64 calls;
    u64 hits;
    u64 misses;
    u64 widths;
    u64 comparisons;
    u64 max_width;
    u64 max_comparisons;
    u64 pointer_hits;
    u64 content_hits;
} MalPerfShapeStats;

typedef struct MalPerfStats {
    u64 hash_index_groups;
    u64 hash_index_tombstone_reuses;
    u64 hash_index_rebuilds;

    u64 key_equals_calls;
    u64 key_string_fallbacks;
    u64 key_non_string_misses;

    u64 string_equals_calls;
    u64 string_memcmp_calls;
    u64 string_memcmp_code_units;
    u64 string_iterator_nodes;
    u64 string_hash_code_units;
    u64 string_search_memcmp_code_units;
    u64 string_search_linear_comparisons;
    u64 string_reverse_search_calls;
    u64 string_reverse_search_candidates;
    u64 string_reverse_search_first_unit_rejects;
    u64 string_reverse_search_memcmp_calls;
    u64 string_unit_scan_word_blocks;
    u64 string_unit_scan_candidate_blocks;
    u64 string_unit_scan_scalar_code_units;
    u64 string_case_calls;
    u64 string_case_input_code_units;
    u64 string_case_reuses;
    u64 string_case_changed_allocations;
    u64 string_case_changed_code_units;
    u64 string_allocations;
    u64 string_inline_allocations;
    u64 string_inline_concat_results;
    u64 string_copy_allocations;
    u64 string_copy_code_units;
    u64 string_ascii_allocations;
    u64 string_owned_allocations;
    u64 string_owned_code_units;
    u64 string_cons_allocations;
    u64 string_slice_calls;
    u64 string_slice_dependent_results;
    u64 string_flatten_calls;
    u64 string_flatten_code_units;
    u64 string_flatten_cons_nodes;

    u64 json_plain_fallbacks;
    u64 json_flat_records;
    u64 json_quote_latin1_code_units;
    u64 json_parse_shape_memo_hits;

    u64 regexp_exec_calls;
    u64 regexp_fast_exec_calls;
    u64 regexp_ascii_exec_calls;
    u64 regexp_ascii_cache_hits;
    u64 regexp_ascii_cache_fills;
    u64 regexp_utf16_exec_calls;
    u64 regexp_latin1_exec_calls;

    u64 intrinsic_ascii_calls;
    u64 intrinsic_ascii_cache_hits;
    u64 intrinsic_ascii_cache_fills;
    u64 intrinsic_ascii_hits;
    u64 intrinsic_ascii_misses;
    u64 intrinsic_hot_direct_calls;
    u64 intrinsic_hot_direct_hits;

    u64 property_ensure_calls;
    u64 property_ensure_inserts;
    u64 property_constant_atom_hits;
    u64 property_accessor_sidecar_allocations;
    u64 property_accessor_sidecar_frees;
    u64 bound_function_calls;
    // for-in sources whose prototype chain enumerates nothing.
    // Constructions that reused a constructor's immutable `prototype`.
    // `instanceof` checks decided as the intrinsic OrdinaryHasInstance without the operator.
    u64 buffer_number_fast_accesses;
    u64 buffer_number_checked_accesses;
    u64 merge_data_shaped_hits;
    u64 map_get_set_cache_checks;
    u64 map_get_set_cache_hits;
    u64 map_get_set_cache_misses;
    u64 iterator_deferred_array_begins;
    u64 iterator_deferred_string_begins;
    u64 iterator_deferred_array_materializations;
    /** Built-in Map, Set, Array and String iterator objects allocated. */
    /** GetV(x, @@iterator) answered from the watched lookup cache. */
    u64 iterator_method_cached_lookups;
    /** Iterator results on the shared `{ value, done }` shape read without a property lookup. */
    u64 object_empty_creations;
    u64 object_shaped_creations;
    u64 error_stack_trace_stores;
    u64 error_stack_trace_releases;
    u64 error_stack_trace_peak_live;

    u64 argument_snapshot_temporary_copies;
    u64 arguments_objects;

	u64 call_cache_probes;
    u64 call_cache_compiled_dispatches;
    u64 call_cache_native_dispatches;
    u64 call_cache_dispatch_misses;
    u64 call_cache_function_call_forwards;
    u64 call_cache_function_apply_forwards;
    u64 compiled_enter_calls;

    u64 promise_combinator_typed_admissions;
    u64 promise_combinator_typed_jobs;
    u64 promise_job_slab_hits;
    u64 promise_job_slab_fresh_slots;
    u64 promise_job_slab_block_allocations;
    u64 promise_job_slab_block_frees;
    u64 promise_job_slab_peak_retained_bytes;
    u64 promise_resolving_pairs;
    u64 promise_async_generator_direct_requests;

    u64 array_dense_raw_growths;
    u64 array_iteration_exact_compiled_callback_calls;

    u64 node_event_singleton_inserts;
    u64 node_event_listener_array_allocations;
    u64 node_event_listener_array_copied_entries;
    u64 node_event_listener_promotions;
    u64 node_event_listener_demotions;

    u64 http_response_index_lookups;
    u64 http_response_index_hits;
    u64 http_response_index_misses;
    u64 http_response_index_max_probes;
    u64 http_response_index_peak_entries;
    u64 http_response_index_inserts;
    u64 http_response_index_removes;
    u64 http_response_index_rehashes;
    u64 http_response_header_name_coercions;
    u64 http_response_header_name_materializations;
    u64 http_response_header_replacements;
    u64 http_response_header_allocation_free_lookups;
    u64 http_response_header_max_count;
    u64 http_codec_field_spills;
    u64 http_codec_arena_spills;
    u64 http_codec_max_fields;
    u64 http_codec_max_head_bytes;
    u64 http_close_scans;
    u64 http_dispatch_enqueues;
    u64 http_dispatch_dequeues;
    u64 http_completion_enqueues;
    u64 http_completion_dequeues;
    u64 http_request_inserts;
    u64 http_request_removes;
    u64 http_request_state_allocations;
    u64 http_request_body_allocations;
    u64 http_request_packed_headers;
    u64 http_request_copy_operations;
    u64 http_request_copy_bytes;
    u64 http_request_body_transfers;
    u64 http_request_state_direct_frees;
    u64 http_socket_context_creations;
    u64 http_socket_context_reuses;
    u64 http_socket_context_releases;
    u64 http_bulk_shaped_objects;
    u64 http_bulk_shaped_slots;
    u64 http_property_definitions_avoided;
    u64 http_shape_transitions_avoided;
    u64 http_incoming_message_shape_append_batches;
    u64 http_incoming_message_shape_append_slots;
    u64 http_incoming_message_shape_append_fallbacks;
    u64 http_incoming_message_slot_growths_avoided;
    u64 http_response_constructor_shape_append_batches;
    u64 http_response_constructor_shape_append_slots;
    u64 http_response_constructor_shape_append_fallbacks;
    u64 http_response_constructor_slot_growths_avoided;
    u64 http_response_shape_append_batches;
    u64 http_response_shape_append_slots;
    u64 http_response_shape_append_fallbacks;
    u64 http_response_slot_growths_avoided;

    MalPerfTableStats table;
    MalPerfInternStoreStats intern_stores[MAL_PERF_INTERN_STORE_KIND_COUNT];
    MalPerfShapeStats shapes[MAL_PERF_SHAPE_CALLER_COUNT];
    u64 shape_transition_calls;
    u64 shape_transition_hits;
    u64 shape_transition_creates;
    u64 shape_transition_index_lookups;
    u64 shape_transition_index_hits;
    u64 shape_transition_index_probes;
    u64 shape_transition_index_builds;

    u64 ic_load_mono_hits;
    // Number-record field rows answered by a frame-local shape snapshot.
    u64 ic_inherited_setter_fills;
    u64 ic_load_own_table_hits;
    u64 ic_load_inherited_hits;
    u64 ic_load_missing_hits;
    u64 ic_load_missing_fills;
    u64 has_cache_hits;
    u64 ic_load_fallbacks;
    u64 ic_load_slow_mono_hits;
    u64 ic_load_poly_hits;
    u64 ic_load_slot_key_hits;
    // Own-slot and own-table hits whose receiver is a function object, also counted above.
    u64 ic_load_callable_shape_hits;
    u64 ic_load_mega_hits;
    u64 ic_load_mega_misses;
    u64 ic_load_plain_generic;
    u64 ic_load_primitive_hits;
    u64 ic_load_string_length_hits;
    /** Loop-head String admissions of an indexed-length loop (`i < s.length; s[i]`). */
    u64 ic_load_array_length_hits;
    u64 ic_load_byte_length_hits;
    u64 ic_load_dictionary_direct_hits;
    u64 ic_load_watched_hits;
    u64 ic_inherited_fills;
    u64 ic_inherited_reject_chain;
    u64 ic_inherited_getter_fills;
    u64 ic_load_own_getter_hits;
    u64 prototype_epoch_invalidations;

    u64 ic_store_mono_hits;
    u64 ic_store_fallbacks;
    u64 ic_store_slow_mono_hits;
    u64 ic_store_mega_hits;
    u64 ic_store_transition_hits;
    u64 ic_store_transition_fills;
    u64 ic_store_plain_generic;
    u64 ic_store_other_generic;

    u64 prototype_dependency_register_calls;
    u64 prototype_dependency_register_nodes;
    u64 prototype_dependency_unregister_calls;
    u64 prototype_dependency_unregister_scan_steps;

    u64 collection_allocations[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_finalizations[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_live_snapshots[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_mutation_events[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_iteration_starts[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_iteration_steps[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_tracking_overflows;
    u64 collection_key_kinds[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_MAP_KEY_KIND_COUNT];
    u64 collection_key_shapes[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_COLLECTION_KEY_SHAPE_COUNT];
    u64 weak_storage_descriptors[2];
    u64 weak_storage_promotions[2];
    u64 weak_storage_rebuilds[2];
    u64 weak_storage_demotions[2];
    u64 weak_storage_payload_bytes[2];
    u64 weak_storage_filtered[2];
    u64 map_storage_descriptors;
    u64 map_storage_promotions;
    u64 map_storage_small_inserts;
    u64 map_storage_hashed_inserts;
    u64 map_storage_payload_bytes;
    u64 map_storage_index_bytes;
    u64 map_storage_compactions;
    u64 map_storage_int32_lookups;
    u64 set_storage_descriptors;
    u64 set_storage_promotions;
    u64 set_storage_small_inserts;
    u64 set_storage_hashed_inserts;
    u64 set_storage_payload_bytes;
    u64 set_storage_index_bytes;
    u64 set_storage_domain_selections[6];
    u64 set_storage_domain_widenings[6];
    u64 set_storage_query_kinds[MAL_PERF_MAP_KEY_KIND_COUNT];
    u64 set_storage_int32_lookups;
    u64 array_element_writes[MAL_PERF_ARRAY_ELEMENT_KIND_COUNT];
    u64 array_element_kind_widenings;
} MalPerfStats;

#if MAL_PERF_STATS
/* Counters describe the isolate on the current mutator thread; the exit report
 * prints the copy of the thread that exits the process. */
extern MAL_ISOLATE_LOCAL MalPerfStats mal_perf_stats;
extern MAL_ISOLATE_LOCAL bool mal_perf_stats_enabled;
void mal_perf_stats_init(void);
void mal_perf_stats_reset(void);
void mal_perf_intrinsic_name(const byte *name, usize length);
void mal_perf_native_call_name(const struct MalString *name);
void mal_perf_collection_new(const void *collection, MalPerfCollectionKind kind);
void mal_perf_collection_mutation(const void *collection);
void mal_perf_collection_iteration_start(const void *collection);
void mal_perf_collection_iteration_step(const void *collection);
void mal_perf_collection_finalize(
    const void *collection, MalPerfCollectionKind kind, u8 collection_key_mask);
void mal_perf_collection_key_value(const void *collection, u64 value);
u8 mal_perf_collection_key_bit(u64 value);
void mal_perf_array_element_write(const void *array, u64 value);

#define MAL_PERF_COUNT(field) \
    do { \
        if (mal_perf_stats_enabled) { \
            mal_perf_stats.field++; \
        } \
    } while (0)

#define MAL_PERF_ADD(field, value) \
    do { \
        if (mal_perf_stats_enabled) { \
            mal_perf_stats.field += (u64) (value); \
        } \
    } while (0)
#else
extern MalPerfStats mal_perf_stats;
#define mal_perf_stats_enabled false

static inline void mal_perf_stats_init(void) {}
static inline void mal_perf_stats_reset(void) {}
static inline void mal_perf_intrinsic_name(const byte *name, usize length) {
    (void) name;
    (void) length;
}
static inline void mal_perf_native_call_name(const struct MalString *name) {
    (void) name;
}
static inline void mal_perf_collection_new(
    const void *collection, MalPerfCollectionKind kind
) {
    (void) collection;
    (void) kind;
}
static inline void mal_perf_collection_mutation(const void *collection) {
    (void) collection;
}
static inline void mal_perf_collection_iteration_start(const void *collection) {
    (void) collection;
}
static inline void mal_perf_collection_iteration_step(const void *collection) {
    (void) collection;
}
static inline void mal_perf_collection_finalize(
    const void *collection, MalPerfCollectionKind kind, u8 collection_key_mask
) {
    (void) collection;
    (void) kind;
    (void) collection_key_mask;
}
static inline void mal_perf_collection_key_value(const void *collection, u64 value) {
    (void) collection;
    (void) value;
}
static inline u8 mal_perf_collection_key_bit(u64 value) {
    (void) value;
    return 0;
}
static inline void mal_perf_array_element_write(const void *array, u64 value) {
    (void) array;
    (void) value;
}

#define MAL_PERF_COUNT(field) ((void) 0)
#define MAL_PERF_ADD(field, value) ((void) 0)
#endif

static inline void mal_perf_ic_load_mono_hit(void) {
    MAL_PERF_COUNT(ic_load_mono_hits);
}

static inline void mal_perf_ic_load_inherited_hit(void) {
    MAL_PERF_COUNT(ic_load_inherited_hits);
}

static inline void mal_perf_ic_load_primitive_hit(void) {
    MAL_PERF_COUNT(ic_load_primitive_hits);
}

static inline void mal_perf_ic_load_string_length_hit(void) {
    MAL_PERF_COUNT(ic_load_string_length_hits);
}

static inline void mal_perf_ic_load_array_length_hit(void) {
    MAL_PERF_COUNT(ic_load_array_length_hits);
}

static inline void mal_perf_ic_store_mono_hit(void) {
    MAL_PERF_COUNT(ic_store_mono_hits);
}

