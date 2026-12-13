#pragma once

#include "defaults.h"
#include "typed_array_kind.h"

struct MalString;

#ifndef MAL_PERF_STATS
#define MAL_PERF_STATS 0
#endif

#define MAL_PERF_INTERN_STORE_KIND_COUNT 3
#define MAL_PERF_SHAPE_CALLER_COUNT 6
#define MAL_PERF_IC_MODE_COUNT 10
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
    u64 hash_index_candidates;
    u64 hash_index_tombstone_reuses;
    u64 hash_index_rebuilds;

    u64 key_equals_calls;
    u64 key_pointer_hits;
    u64 key_string_fallbacks;
    u64 key_non_string_misses;

    u64 string_equals_calls;
    u64 string_pointer_hits;
    u64 string_length_misses;
    u64 string_hash_misses;
    u64 string_memcmp_calls;
    u64 string_memcmp_code_units;
    u64 string_hash_calls;
    u64 string_hash_cached_hits;
    u64 string_hash_computes;
    u64 string_iterator_nodes;
    u64 string_hash_code_units;
    u64 string_hash_dependent_computes;
    u64 string_hash_cons_flattens;
    u64 string_search_calls;
    u64 string_search_multi_unit_calls;
    u64 string_search_candidates;
    u64 string_search_first_unit_rejects;
    u64 string_search_last_unit_rejects;
    u64 string_search_memcmp_calls;
    u64 string_search_memcmp_code_units;
    u64 string_search_linear_comparisons;
    u64 string_reverse_search_calls;
    u64 string_reverse_search_candidates;
    u64 string_reverse_search_first_unit_rejects;
    u64 string_reverse_search_last_unit_rejects;
    u64 string_reverse_search_memcmp_calls;
    u64 string_reverse_search_memcmp_code_units;
    u64 string_unit_scan_word_blocks;
    u64 string_unit_scan_candidate_blocks;
    u64 string_unit_scan_scalar_code_units;
    u64 string_split_planned_matches;
    u64 string_split_plan_overflows;
    u64 string_char_code_at_direct_hits;
    u64 string_char_code_at_direct_fallbacks;
    u64 string_case_calls;
    u64 string_case_input_code_units;
    u64 string_case_reuses;
    u64 string_case_atom_hits;
    u64 intl_collation_cache_hits;
    u64 intl_collation_cache_misses;
    u64 string_case_changed_allocations;
    u64 string_case_changed_code_units;
    u64 string_case_fixed_results;
    u64 string_replace_flat_results;
    u64 string_split_flat_results;
    u64 string_allocations;
    u64 string_code_units;
    u64 string_length_0_allocations;
    u64 string_length_1_allocations;
    u64 string_length_2_4_allocations;
    u64 string_length_5_8_allocations;
    u64 string_length_9_16_allocations;
    u64 string_length_17_32_allocations;
    u64 string_length_33_64_allocations;
    u64 string_length_65_plus_allocations;
    u64 string_inline_allocations;
    u64 string_inline_code_units;
    u64 string_inline_concat_results;
    u64 string_tiny_cache_hits;
    u64 string_tiny_cache_misses;
    u64 string_tiny_cache_replacements;
    u64 string_tiny_cache_promotions;
    u64 string_small_uint_cache_hits;
    u64 string_small_uint_cache_misses;
    u64 string_copy_allocations;
    u64 string_copy_code_units;
    u64 string_ascii_allocations;
    u64 string_ascii_code_units;
    u64 string_owned_allocations;
    u64 string_owned_code_units;
    u64 string_external_allocations;
    u64 string_external_code_units;
    u64 string_dependent_allocations;
    u64 string_dependent_code_units;
    u64 string_dependent_retained_code_units;
    u64 string_cons_allocations;
    u64 string_cons_code_units;
    u64 string_slice_calls;
    u64 string_slice_requested_code_units;
    u64 string_slice_empty_results;
    u64 string_slice_full_reuses;
    u64 string_slice_dependent_results;
    u64 string_slice_copy_results;
    u64 string_flatten_calls;
    u64 string_flatten_code_units;
    u64 string_flatten_cons_nodes;
    u64 string_flatten_flat_leaves;
    u64 string_flatten_shared_copies;

    u64 json_shape_plans;
    u64 json_shape_plan_bytes;
    u64 json_shape_plan_hits;
    u64 json_escaped_key_code_units;
    u64 json_escaped_key_reuses;
    u64 json_escaped_key_capacity_bytes;
    u64 json_plan_table_bytes;
    u64 json_plain_fallbacks;
    u64 json_flat_records;
    u64 json_formatted_records;
    u64 json_plain_discarded_code_units;
    u64 json_quote_latin1_code_units;
    u64 json_quote_utf16_code_units;
    u64 json_quote_utf16_scalar_probes;
    u64 json_parser_backward_seeks;
    u64 json_reviver_index_entries;
    u64 json_reviver_index_probes;
    u64 json_parse_shape_memo_hits;

    u64 regexp_exec_calls;
    u64 regexp_fast_exec_calls;
    u64 regexp_collect_batches;
    u64 regexp_collect_matches;
    u64 regexp_ascii_exec_calls;
    u64 regexp_ascii_cache_hits;
    u64 regexp_ascii_cache_fills;
    u64 regexp_utf16_exec_calls;
    u64 regexp_utf16_cache_hits;
    u64 regexp_utf16_cache_fills;
    u64 regexp_latin1_exec_calls;
    u64 regexp_exec_result_elisions;
    u64 regexp_direct_test_calls;
    u64 regexp_literal_bindings;
    u64 regexp_literal_direct_calls;

    u64 intrinsic_ascii_calls;
    u64 intrinsic_ascii_bytes;
    u64 intrinsic_ascii_cache_hits;
    u64 intrinsic_ascii_cache_fills;
    u64 intrinsic_ascii_hits;
    u64 intrinsic_ascii_misses;
    u64 intrinsic_hot_direct_calls;
    u64 intrinsic_hot_direct_hits;

    u64 property_ensure_calls;
    u64 property_ensure_inserts;
    u64 property_ensure_hits;
    u64 property_constant_atom_hits;
    u64 property_accessor_sidecar_allocations;
    u64 property_accessor_sidecar_frees;
    u64 known_own_slot_load_probes;
    u64 known_own_slot_load_hits;
    u64 known_own_slot_load_fallbacks;
    u64 known_own_slot_store_probes;
    u64 known_own_slot_store_hits;
    u64 known_own_slot_store_fallbacks;
    u64 exact_own_slot_loads;
    u64 exact_own_slot_stores;
    u64 exact_typed_array_loads;
    u64 fixed_typed_array_region_admissions;
    u64 fixed_typed_array_region_f64_admissions;
    u64 fixed_typed_array_region_expected_admissions;
    u64 fixed_typed_array_region_views[MAL_TA_KIND_COUNT];
    u64 fixed_typed_array_affine_regions;
    u64 fixed_typed_array_stride_regions;
    u64 fixed_data_view_region_views;
    u64 dense_array_number_region_admissions;
    u64 dense_array_integer_region_back_edges;
    u64 dense_array_region_close_exits;
    u64 dense_array_integer_region_returns;
    u64 dense_array_number_region_stores;
    u64 loop_invariant_region_admissions;
    u64 loop_invariant_load_misses;
    u64 loop_builtin_call_region_admissions;
    u64 numeric_loop_region_reentries;
    u64 truncating_fusion_cold_conversions;
    u64 semantic_guard_admissions;
    u64 semantic_guard_rejections;
    u64 primordial_binding_guard_admissions;
    u64 primordial_binding_guard_rejections;
    u64 bound_function_resolutions;
    u64 bound_function_calls;
    u64 bound_function_guard_hits;
    u64 bound_function_guard_misses;
    u64 bound_function_pristine_binds;
    u64 record_iteration_region_admissions;
    u64 record_columns_admissions;
    u64 record_columns_flushes;
    u64 record_columns_polls;
    u64 object_keys_count_admissions;
    u64 object_values_count_admissions;
    u64 object_entries_count_admissions;
    u64 object_names_count_admissions;
    u64 object_symbols_count_admissions;
    u64 object_own_keys_count_admissions;
    u64 object_own_keys_snapshot_admissions;
    u64 object_own_keys_snapshot_materializations;
    u64 object_keys_snapshot_admissions;
    u64 object_keys_snapshot_materializations;
    // for-in sources whose prototype chain enumerates nothing.
    u64 for_in_own_key_snapshots;
    u64 for_in_shape_key_reuses;
    // Constructions that reused a constructor's immutable `prototype`.
    u64 constructor_prototype_hits;
    // `instanceof` checks decided as the intrinsic OrdinaryHasInstance without the operator.
    u64 instanceof_default_hits;
    u64 object_values_snapshot_admissions;
    u64 object_values_snapshot_observed;
    u64 object_entries_snapshot_observed;
    u64 object_values_snapshot_materializations;
    u64 object_entries_snapshot_admissions;
    u64 object_entries_snapshot_materializations;
    u64 object_entries_snapshot_pair_materializations;
    u64 object_names_snapshot_admissions;
    u64 object_names_snapshot_materializations;
    u64 object_symbols_snapshot_admissions;
    u64 object_symbols_snapshot_materializations;
    u64 object_from_entries_borrowed_pairs;
    u64 buffer_number_direct_accesses;
    u64 buffer_number_fast_accesses;
    u64 buffer_number_checked_accesses;
    u64 collection_constructor_map_nominations;
    u64 collection_constructor_weak_map_nominations;
    u64 collection_constructor_set_nominations;
    u64 collection_constructor_weak_set_nominations;
    u64 collection_constructor_borrowed_pairs;
    u64 set_algebra_has_callback_nominations;
    u64 array_from_async_callback_nominations;
    u64 array_from_async_callback_resumes;
    u64 string_span_character_reads;
    u64 string_span_code_point_reads;
    u64 string_span_char_at_reads;
    u64 string_span_at_reads;
    u64 string_span_substring_admissions;
    u64 string_span_substr_admissions;
    u64 string_span_trim_admissions;
    u64 string_span_trim_start_admissions;
    u64 string_span_trim_end_admissions;
    u64 string_span_trim_direct_admissions;
    u64 string_span_trim_range_admissions;
    u64 string_span_trim_split_admissions;
    u64 string_span_trim_regexp_admissions;
    u64 string_span_nested_admissions;
    u64 string_span_to_string_admissions;
    u64 string_span_value_of_admissions;
    u64 string_span_concat_calls;
    u64 string_span_replace_calls;
    u64 string_span_replace_all_calls;
    u64 string_span_deep_admissions;
    u64 string_span_index_of_searches;
    u64 string_span_last_index_of_searches;
    u64 string_span_includes_searches;
    u64 string_span_starts_with_searches;
    u64 string_span_ends_with_searches;
    u64 string_span_range_searches;
    u64 string_span_split_searches;
    u64 string_span_regexp_searches;
    u64 string_span_nested_searches;
    u64 string_span_parse_int_calls;
    u64 string_span_parse_float_calls;
    u64 string_small_decimal_numbers;
    u64 object_to_string_common_receivers;
    u64 string_span_is_finite_calls;
    u64 string_span_is_nan_calls;
    u64 string_span_repeat_calls;
    u64 string_span_pad_start_calls;
    u64 string_span_pad_end_calls;
    u64 string_span_lower_case_calls;
    u64 string_span_upper_case_calls;
    u64 string_span_normalize_calls;
    u64 string_span_is_well_formed_calls;
    u64 string_span_to_well_formed_calls;
    u64 string_span_locale_lower_case_calls;
    u64 string_span_locale_upper_case_calls;
    u64 string_span_locale_compare_calls;
    u64 string_span_locale_compare_prepared_calls;
    u64 string_span_range_parses;
    u64 string_span_split_parses;
    u64 string_span_regexp_parses;
    u64 string_span_nested_parses;
    u64 shape_case_probes;
    u64 shape_case_hits;
    u64 shape_case_fallbacks;
    u64 shape_case_load_probes;
    u64 shape_case_load_hits;
    u64 shape_case_load_fallbacks;
    u64 copy_data_linear_exclusion_checks;
    u64 copy_data_shaped_hits;
    u64 copy_data_shaped_slots;
    u64 copy_data_fallbacks;
    u64 merge_data_shaped_hits;
    u64 merge_data_shaped_slots;
    u64 merge_data_fallbacks;
    u64 merge_shape_cache_probes;
    u64 merge_shape_cache_hits;
    u64 merge_shape_cache_misses;
    u64 merge_shape_cache_builds;
    u64 array_initialization_regions;
    u64 array_initialization_large_regions;
    u64 array_initialization_incremental_regions;
    u64 property_read_region_admissions;
    u64 property_read_region_hits;
    u64 property_read_region_continuations;
    u64 property_read_region_poly_hits;
    u64 map_region_entry_hits;
    u64 map_region_entry_misses;
    u64 map_direct_hint_gets;
    u64 map_get_set_cache_checks;
    u64 map_get_set_cache_hits;
    u64 map_get_set_cache_misses;
    u64 collection_exact_receiver_hits;
    u64 collection_exact_capture_hits;
    u64 collection_exact_capture_misses;
    u64 collection_loaded_method_hits;
    u64 collection_direct_map_get_hits;
    u64 collection_direct_map_set_hits;
    u64 collection_direct_map_has_hits;
    u64 collection_direct_map_delete_hits;
    u64 collection_direct_set_add_hits;
    u64 collection_direct_set_has_hits;
    u64 collection_direct_set_delete_hits;
    u64 collection_direct_weak_map_get_hits;
    u64 collection_direct_weak_map_set_hits;
    u64 collection_direct_weak_map_has_hits;
    u64 collection_direct_weak_map_delete_hits;
    u64 collection_direct_weak_set_has_hits;
    u64 collection_direct_weak_set_add_hits;
    u64 collection_direct_weak_set_delete_hits;
    u64 collection_direct_fallbacks;
    u64 typed_array_set_direct_hits;
    u64 iterator_entry_pair_hits;
    u64 iterator_entry_pair_fallbacks;
    u64 iterator_deferred_array_begins;
    u64 iterator_deferred_string_begins;
    u64 iterator_deferred_array_materializations;
    u64 iterator_deferred_collection_begins;
    u64 iterator_deferred_collection_materializations;
    /** Built-in Map, Set, Array and String iterator objects allocated. */
    u64 iterator_objects;
    u64 iterator_retained_map_cursors;
    u64 iterator_map_scalar_drains;
    /** GetV(x, @@iterator) answered from the watched lookup cache. */
    u64 iterator_method_cached_lookups;
    /** Iterator results on the shared `{ value, done }` shape read without a property lookup. */
    u64 iterator_result_inline_reads;
    u64 iterator_retained_set_cursors;
    u64 object_empty_creations;
    u64 object_shaped_creations;
    u64 stack_object_initializations;
    u64 stack_object_materializations;
    u64 stack_object_inherited_fast_initializations;
    u64 stack_object_inherited_heap_fallbacks;
    u64 stack_object_inherited_direct_loads;
    u64 error_stack_trace_stores;
    u64 error_stack_trace_releases;
    u64 error_stack_trace_peak_live;
    u64 function_property_cache_allocations;
    u64 function_property_cache_bytes;
    u64 function_literal_cache_allocations;
    u64 function_literal_cache_bytes;
    u64 property_stub_cache_allocations;
    u64 inherited_property_stub_cache_allocations;
    u64 inherited_property_stub_cache_bytes;
    u64 interp_call_cache_allocations;
    u64 global_property_cache_allocations;
    u64 capture_environments;
    u64 scope_environments;
    u64 deferred_capture_environments;

    u64 binary_number_arithmetic_hits;
    u64 binary_number_arithmetic_fallbacks;
    u64 binary_number_comparison_hits;
    u64 binary_number_comparison_fallbacks;
    u64 binary_number_bitwise_hits;
    u64 binary_number_bitwise_fallbacks;
    u64 binary_number_other_fallbacks;

    u64 interpreter_direct_leaf_executions;
    u64 interpreter_guard_branch_fusions;
    u64 interpreter_global_tdz_fusions;
    u64 interpreter_binary_branch_fusions;
    u64 interpreter_create_object_shaped_jump_fusions;
    u64 interpreter_boundary_dispatches;
    u64 interpreter_state_syncs;
    u64 interpreter_state_reloads;
    u64 interpreter_normal_helper_continuations;
    u64 interpreter_strict_direct_hits;
    u64 interpreter_strict_string_fallbacks;
    u64 interpreter_local_load_ic_hits;
    u64 interpreter_local_store_ic_hits;
    u64 interpreter_load_ic_sync_fallbacks;
    u64 interpreter_store_ic_sync_fallbacks;
    u64 interpreter_iterator_dense_hits;
    u64 interpreter_iterator_sync_fallbacks;
#if MAL_PERF_STATS
    u64 interpreter_number_unary_hits;
    u64 interpreter_known_math_hits;
    u64 interpreter_data_view_get_hits;
    u64 interpreter_data_view_set_hits;
    u64 interpreter_typed_array_length_hits;
    u64 interpreter_inline_call_entries;
    u64 interpreter_inline_call_returns;
    u64 interpreter_add_add_fusions;
    u64 interpreter_own_slot_triple_fusions;
#endif

    u64 rest_array_allocations;
    u64 rest_array_values;
    u64 rest_forward_calls;
    u64 rest_forward_values;
    u64 rest_forward_copies;
    u64 native_spread_call_marshals;
    u64 argument_snapshot_logical_values;
    u64 argument_snapshot_destination_writes;
    u64 argument_snapshot_temporary_copies;
    u64 arguments_objects;
	u64 direct_entry_hits;
	/** Known-target calls entering a body entry, and ordinary entries adapting into one. */
	u64 body_entry_calls;
	u64 body_entry_adapter_calls;
	/** Function-index guarded calls whose callee matched no target, so they called generically. */
	u64 guarded_call_misses;
	u64 record_materializations;
	u64 numeric_sort_callback_calls;
	u64 numeric_sort_kernel_runs;
	u64 record_sort_kernel_runs;
	u64 numeric_sort_radix_runs;
	u64 numeric_sort_radix_passes;
	u64 array_sort_runtime_callback_nominations;
	u64 typed_array_sort_runtime_callback_nominations;
    u64 typed_array_sort_inline_snapshots;
	u64 string_replace_runtime_callback_nominations;
	u64 string_replace_callback_inline_results;
	u64 regexp_replace_runtime_callback_nominations;
	u64 array_from_runtime_callback_nominations;
	u64 typed_array_from_runtime_callback_nominations;
	u64 object_group_by_runtime_callback_nominations;
	u64 map_group_by_runtime_callback_nominations;
	u64 iterator_for_each_runtime_callback_nominations;
	u64 iterator_reduce_runtime_callback_nominations;
	u64 iterator_predicate_runtime_callback_nominations;
	u64 iterator_lazy_callback_nominations;
	u64 iterator_lazy_callback_resumes;
	u64 builtin_callback_foreign_realm_nominations;
	u64 json_parse_runtime_callback_nominations;
	u64 json_stringify_runtime_callback_nominations;

	u64 call_cache_probes;
    u64 call_cache_compiled_dispatches;
    u64 call_cache_native_dispatches;
    u64 call_cache_dispatch_misses;
    u64 call_cache_function_call_forwards;
    u64 call_cache_function_apply_forwards;
    u64 compiled_enter_calls;
    u64 compiled_debug_frame_entries;

    u64 coroutine_buffer_release_clear_slots;
    u64 coroutine_buffer_allocation_init_slots;

    u64 promise_await_typed_continuations;
    u64 promise_await_typed_jobs;
    u64 promise_combinator_typed_admissions;
    u64 promise_combinator_typed_jobs;
    u64 promise_job_slab_hits;
    u64 promise_job_slab_fresh_slots;
    u64 promise_job_slab_block_allocations;
    u64 promise_job_slab_block_frees;
    u64 promise_job_slab_peak_retained_bytes;
    u64 promise_native_adoption_hits;
    u64 promise_native_adoption_guard_fallbacks;
    u64 promise_resolve_identity_hits;
    u64 promise_intrinsic_species_hits;
    u64 promise_discarded_dependent_registrations;
    u64 promise_guarded_fallbacks;
    u64 promise_resolving_pairs;
    u64 promise_async_generator_direct_requests;

    u64 array_fresh_dense_stores;
    u64 array_fresh_dense_growths;
    u64 array_fresh_dense_fallbacks;
    u64 array_fresh_dense_exact_reserves;
    u64 array_fresh_dense_reserved_slots;
    u64 array_fresh_dense_growths_avoided;
    u64 array_dense_raw_growths;
    u64 array_indexed_fill_reserves;
    u64 array_indexed_fill_reserved_slots;
    u64 array_indexed_fill_allocations_avoided;
    u64 array_indexed_fill_raw_bytes_avoided;
    u64 array_indexed_fill_guard_fallbacks;
	u64 array_push_direct_hits;
    u64 array_push_direct_fallbacks;
    u64 array_includes_direct_hits;
    u64 array_includes_direct_fallbacks;
    u64 array_index_of_direct_hits;
    u64 array_index_of_direct_fallbacks;
    u64 array_last_index_of_direct_hits;
    u64 array_last_index_of_direct_fallbacks;
    u64 array_method_captures;
    u64 array_deque_direct_hits;
    u64 array_deque_direct_fallbacks;
	u64 array_contained_pushes;
	u64 array_contained_push_overflows;
	u64 array_contained_pops;
	u64 array_contained_empty_pops;
	u64 array_contained_element_reads;
    u64 array_iteration_direct_hits;
    u64 array_iteration_direct_fallbacks;
    u64 array_iteration_exact_callback_calls;
    u64 array_iteration_exact_compiled_callback_calls;
    u64 array_iteration_runtime_callback_nominations;
    u64 array_iteration_numeric_reduce_calls;
    u64 string_span_admissions;
    u64 string_span_projections;
    u64 string_span_materializations;
    u64 string_span_equal_calls;
    u64 string_builder_appends;
    u64 string_code_point_steps;
    u64 string_code_point_materializations;
    u64 string_enum_comparisons;
    u64 string_enum_materializations;
    u64 string_builder_materializations;
    u64 string_builder_projections;
    u64 string_builder_fallbacks;
    u64 array_iteration_typed_callback_hits;
    u64 array_iteration_typed_callback_fallbacks;
    u64 canonical_typed_dispatch_hits;
    u64 canonical_typed_dispatch_fallbacks;

    u64 node_event_singleton_inserts;
    u64 node_event_listener_array_allocations;
    u64 node_event_listener_array_copied_entries;
    u64 node_event_listener_promotions;
    u64 node_event_listener_demotions;

    u64 http_response_index_lookups;
    u64 http_response_index_hits;
    u64 http_response_index_misses;
    u64 http_response_index_probes;
    u64 http_response_index_max_probes;
    u64 http_response_index_peak_entries;
    u64 http_response_index_inserts;
    u64 http_response_index_removes;
    u64 http_response_index_rehashes;
    u64 http_response_header_name_coercions;
    u64 http_response_header_name_materializations;
    u64 http_response_header_insertions;
    u64 http_response_header_replacements;
    u64 http_response_header_allocation_free_lookups;
    u64 http_response_header_max_count;
    u64 http_codec_head_allocations;
    u64 http_codec_field_spills;
    u64 http_codec_arena_spills;
    u64 http_codec_body_growths;
    u64 http_codec_max_fields;
    u64 http_codec_max_head_bytes;
    u64 http_drain_calls;
    u64 http_request_state_scans;
    u64 http_close_scans;
    u64 http_close_request_state_scans;
    u64 http_request_remove_scans;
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
    u64 http_request_body_direct_frees;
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
    u64 shape_transition_comparisons;
    u64 shape_transition_max_comparisons;
    u64 shape_transition_pointer_hits;
    u64 shape_transition_content_hits;
    u64 shape_transition_index_lookups;
    u64 shape_transition_index_hits;
    u64 shape_transition_index_probes;
    u64 shape_transition_index_builds;
    u64 shape_private_evictions;
    u64 class_layout_admissions;
    u64 class_layout_rejections;
    u64 class_layout_slot_hits;
    u64 class_layout_method_hits;
    u64 class_layout_misses;
    u64 class_layout_accessor_hits;

    u64 probe_read_attempts[3];
    u64 probe_read_hits[3];
    u64 probe_read_unsupported[3];
    u64 probe_read_private_hint_hits;
    u64 probe_read_private_searches;
    u64 accessor_prefix_admissions;
    u64 accessor_prefix_checks;
    u64 accessor_prefix_invalidations;
    u64 private_load_attempts;
    u64 private_load_hint_hits;
    u64 probe_read_named_cache_hits;
    u64 probe_read_named_searches;
    u64 probe_read_named_getters;
    u64 probe_read_named_missing;

    u64 ic_load_mono_hits;
    // Number-record field rows answered by a frame-local shape snapshot.
    u64 ic_snapshot_hits;
    u64 ic_store_inherited_setter_hits;
    u64 ic_inherited_setter_fills;
    u64 ic_load_own_table_hits;
    u64 ic_load_own_table_fills;
    u64 ic_load_inherited_hits;
    u64 ic_load_missing_hits;
    u64 ic_load_missing_fills;
    u64 has_cache_hits;
    u64 has_cache_fills;
    u64 ic_load_fallbacks;
    u64 ic_load_slow_mono_hits;
    u64 ic_load_poly_hits;
    u64 ic_load_sequential_slot_hits;
    u64 ic_load_slot_key_hits;
    // Own-slot and own-table hits whose receiver is a function object, also counted above.
    u64 ic_load_callable_shape_hits;
    u64 ic_load_callable_own_table_hits;
    u64 ic_load_mega_hits;
    u64 ic_load_mega_misses;
    u64 ic_load_shape_hits;
    u64 ic_load_shape_fills;
    u64 ic_load_shape_uncacheable;
    u64 ic_load_plain_generic;
    u64 ic_load_primitive_hits;
    u64 ic_load_primitive_fills;
    u64 ic_load_primitive_uncacheable;
    u64 ic_load_string_length_hits;
    /** Loop-head String admissions of an indexed-length loop (`i < s.length; s[i]`). */
    u64 ic_load_string_loop_length_hits;
    u64 ic_load_array_length_hits;
    u64 ic_load_typed_array_length_hits;
    u64 ic_load_byte_length_hits;
    u64 ic_load_collection_size_hits;
    u64 ic_load_dictionary_direct_hits;
    u64 ic_load_index_string_hits;
    u64 ic_store_dictionary_direct_hits;
    u64 ic_store_array_length_hits;
    u64 ic_load_watched_hits;
    u64 ic_load_builtin_missing_hits;
    u64 ic_load_watched_fills;
    u64 ic_load_other_generic;
    u64 ic_inherited_fills;
    u64 ic_inherited_reject_basic;
    u64 ic_inherited_reject_key;
    u64 ic_inherited_reject_receiver;
    u64 ic_inherited_reject_resolution;
    u64 ic_inherited_reject_chain;
    u64 ic_inherited_getter_fills;
    u64 ic_load_inherited_getter_hits;
    u64 ic_load_constant_getter_reads;
    u64 ic_own_getter_fills;
    u64 ic_accessor_probe_exact_fills;
    u64 ic_accessor_probe_exact_hits;
    u64 ic_super_home_value_hits;
    u64 ic_super_home_getter_hits;
    u64 object_set_cache_hits;
    u64 object_set_cache_misses;
    u64 object_set_cache_fills;
    u64 ic_load_own_getter_hits;
    u64 prototype_epoch_invalidations;
    u64 prototype_epoch_define_invalidations;
    u64 prototype_epoch_dictionary_invalidations;
    u64 prototype_epoch_append_invalidations;
    u64 prototype_epoch_delete_invalidations;
    u64 prototype_epoch_reparent_invalidations;
    u64 prototype_epoch_shaped_invalidations;
    u64 prototype_epoch_finalize_invalidations;

    u64 ic_store_mono_hits;
    u64 ic_store_fallbacks;
    u64 ic_store_slow_mono_hits;
    u64 ic_store_poly_hits;
    u64 ic_store_mega_hits;
    u64 ic_store_mega_misses;
    u64 ic_store_shape_hits;
    u64 ic_store_shape_fills;
    u64 ic_store_shape_uncacheable;
    u64 ic_store_transition_hits;
    u64 ic_store_transition_fills;
    u64 define_property_transition_hits;
    u64 define_property_transition_fills;
    u64 ic_store_plain_generic;
    u64 ic_store_other_generic;
    u64 number_record_attempts;
    u64 number_record_admissions;
    u64 number_record_field_checks;
    u64 number_record_poly_fields;
    u64 number_record_external_admissions;

    u64 ic_mode_replacements[MAL_PERF_IC_MODE_COUNT][MAL_PERF_IC_MODE_COUNT];

    u64 prototype_dependency_register_calls;
    u64 prototype_dependency_register_nodes;
    u64 prototype_dependency_register_failures;
    u64 prototype_dependency_unregister_calls;
    u64 prototype_dependency_unregister_scan_steps;
    u64 prototype_dependency_unregister_removed;
    u64 prototype_dependency_invalidate_calls;
    u64 prototype_dependency_invalidate_scan_steps;
    u64 prototype_dependency_invalidate_removed;

    u64 collection_allocations[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_finalizations[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_live_snapshots[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_final_sizes[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_COLLECTION_SIZE_BUCKET_COUNT];
    u64 collection_peak_sizes[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_COLLECTION_SIZE_BUCKET_COUNT];
    u64 collection_lifetimes[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_COLLECTION_LIFETIME_BUCKET_COUNT];
    u64 collection_mutation_events[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_mutations[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_COLLECTION_MUTATION_BUCKET_COUNT];
    u64 collection_iteration_starts[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_iteration_steps[MAL_PERF_COLLECTION_KIND_COUNT];
    u64 collection_iterations[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_COLLECTION_ITERATION_BUCKET_COUNT];
    u64 collection_tracking_overflows;
    u64 collection_tracking_misses;
    u64 collection_key_kinds[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_MAP_KEY_KIND_COUNT];
    u64 collection_key_shapes[MAL_PERF_COLLECTION_KIND_COUNT][MAL_PERF_COLLECTION_KEY_SHAPE_COUNT];
    u64 weak_storage_descriptors[2];
    u64 weak_storage_promotions[2];
    u64 weak_storage_rebuilds[2];
    u64 weak_storage_demotions[2];
    u64 weak_storage_payload_bytes[2];
    u64 weak_storage_filtered[2];
    u64 weak_storage_gc_scan_slots[2];
    u64 weak_storage_filter_scan_slots[2];
    u64 weak_storage_rebuild_scan_slots[2];
    u64 weak_storage_demotion_scan_slots[2];
    u64 map_storage_descriptors;
    u64 map_storage_promotions;
    u64 map_storage_small_inserts;
    u64 map_storage_hashed_inserts;
    u64 map_storage_payload_bytes;
    u64 map_storage_index_bytes;
    u64 map_storage_compactions;
    u64 map_storage_domain_selections[6];
    u64 map_storage_domain_widenings[6];
    u64 map_storage_int32_lookups;
    u64 set_storage_descriptors;
    u64 set_storage_promotions;
    u64 set_storage_small_inserts;
    u64 set_storage_hashed_inserts;
    u64 set_storage_payload_bytes;
    u64 set_storage_index_bytes;
    u64 set_storage_compactions;
    u64 set_storage_domain_selections[6];
    u64 set_storage_domain_widenings[6];
    u64 set_storage_query_kinds[MAL_PERF_MAP_KEY_KIND_COUNT];
    u64 set_storage_int32_lookups;
    u64 array_element_writes[MAL_PERF_ARRAY_ELEMENT_KIND_COUNT];
    u64 array_element_kind_widenings;
    u64 array_final_kinds[MAL_PERF_ARRAY_FINAL_KIND_COUNT];
    u64 array_final_deoptimized;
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
void mal_perf_collection_new(const void *collection, MalPerfCollectionKind kind, u32 epoch);
void mal_perf_collection_mutation(const void *collection, usize size);
void mal_perf_collection_iteration_start(const void *collection);
void mal_perf_collection_iteration_step(const void *collection);
void mal_perf_collection_epoch(u32 epoch);
void mal_perf_collection_finalize(
    const void *collection,
    MalPerfCollectionKind kind,
    u32 epoch,
    usize size,
    u8 array_element_mask,
    u8 collection_key_mask,
    bool array_deoptimized);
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
    const void *collection, MalPerfCollectionKind kind, u32 epoch
) {
    (void) collection;
    (void) kind;
    (void) epoch;
}
static inline void mal_perf_collection_mutation(const void *collection, usize size) {
    (void) collection;
    (void) size;
}
static inline void mal_perf_collection_iteration_start(const void *collection) {
    (void) collection;
}
static inline void mal_perf_collection_iteration_step(const void *collection) {
    (void) collection;
}
static inline void mal_perf_collection_epoch(u32 epoch) {
    (void) epoch;
}
static inline void mal_perf_collection_finalize(
    const void *collection,
    MalPerfCollectionKind kind,
    u32 epoch,
    usize size,
    u8 array_element_mask,
    u8 collection_key_mask,
    bool array_deoptimized
) {
    (void) collection;
    (void) kind;
    (void) epoch;
    (void) size;
    (void) array_element_mask;
    (void) collection_key_mask;
    (void) array_deoptimized;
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

static inline void mal_perf_ic_load_typed_array_length_hit(void) {
    MAL_PERF_COUNT(ic_load_typed_array_length_hits);
}

static inline void mal_perf_ic_store_mono_hit(void) {
    MAL_PERF_COUNT(ic_store_mono_hits);
}

static inline void mal_perf_stack_object_init(void) {
    MAL_PERF_COUNT(stack_object_initializations);
}

static inline void mal_perf_stack_object_inherited_fast_init(void) {
    MAL_PERF_COUNT(stack_object_inherited_fast_initializations);
}

static inline void mal_perf_stack_object_inherited_heap_fallback(void) {
    MAL_PERF_COUNT(stack_object_inherited_heap_fallbacks);
}

static inline void mal_perf_stack_object_inherited_direct_load(void) {
    MAL_PERF_COUNT(stack_object_inherited_direct_loads);
}
