#pragma once

#include "object.h"

typedef struct MalEnv MalEnv;
typedef struct MalVm MalVm;

/** Fresh indices and the parameter map share the cell with the initial named slots. */
typedef struct MalArgumentsObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalEnv *env;
    i32 *parameter_map;
    i32 map_count;
    u32 dense_count;
    // The native compiler's capture vector contains one boxed environment per binding.
    bool indirect_map;
    MalValue named[3];
    MalValue elements[];
} MalArgumentsObject;

MalArgumentsObject *mal_arguments_object_new(
    MalVm *vm, MalEnv *env, const i32 *parameter_map, i32 map_count,
    const MalValue *values, i32 count, bool mapped, MalValue callee);

static inline bool mal_object_is_arguments(const MalObject *object) {
    return object->header.type == MAL_HEAP_ARGUMENTS_OBJECT;
}

static inline i32 mal_arguments_object_mapped_slot(
    const MalArgumentsObject *arguments, MalKey key) {
    if (key.kind != MAL_KEY_INDEX) return -1;
    u32 index = mal_key_index_value(key);
    return index < (u32) arguments->map_count ? arguments->parameter_map[index] : -1;
}

MalValue mal_arguments_object_read_parameter(const MalArgumentsObject *arguments, i32 slot);
void mal_arguments_object_write_parameter(MalArgumentsObject *arguments, i32 slot, MalValue value);

static inline void mal_arguments_element_store(MalArgumentsObject *arguments, u32 index, MalValue value) {
    mal_gc_write_barrier(arguments->elements[index]);
    arguments->elements[index] = value;
    mal_gc_card(&arguments->object.header, value);
}

static inline void mal_arguments_object_unmap(MalArgumentsObject *arguments, MalKey key) {
    if (key.kind == MAL_KEY_INDEX && mal_key_index_value(key) < (u32) arguments->map_count) {
        arguments->parameter_map[mal_key_index_value(key)] = -1;
    }
}
