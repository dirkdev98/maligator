#include "arguments_object.h"

#include "intrinsics.h"
#include "vm.h"

static MalShape *mal_arguments_shape(MalVm *vm, bool mapped) {
    MalShape **cached = &vm->arguments_shapes[mapped];
    if (*cached != nullptr) return *cached;
    u8 flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;
    MalShape *shape = mal_shape_add_property(mal_shape_root(&vm->heap),
        mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH), flags);
    MalKey iterator = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR);
    mal_value_to_symbol(iterator.value)->shape_resident = true;
    shape = mal_shape_add_property(shape, iterator, flags);
    *cached = mal_shape_add_property(shape, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_CALLEE),
        mapped ? flags : MAL_PROPERTY_ACCESSOR);
    return *cached;
}

MalArgumentsObject *mal_arguments_object_new(
    MalVm *vm, MalEnv *env, const i32 *parameter_map, i32 map_count,
    const MalValue *values, i32 count, bool mapped, MalValue callee) {
    MalShape *shape = mal_arguments_shape(vm, mapped);
    if (map_count > count) map_count = count;
    u64 bytes = sizeof(MalArgumentsObject) + (u64) count * sizeof(MalValue) +
        (u64) map_count * sizeof(i32);
    if (bytes > SIZE_MAX) abort();
    MalArgumentsObject *arguments = mal_heap_alloc(&vm->heap, (usize) bytes, MAL_HEAP_ARGUMENTS_OBJECT);
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    mal_object_init(&vm->heap, &arguments->object, MAL_HEAP_ARGUMENTS_OBJECT, prototype);
    arguments->object.is_arguments = true;
    arguments->env = env;
    arguments->map_count = map_count;
    arguments->indirect_map = false;
    arguments->parameter_map = (i32 *) (arguments->elements + count);
    if (map_count != 0) memcpy(arguments->parameter_map, parameter_map, (usize) map_count * sizeof(i32));
    if (count != 0) memcpy(arguments->elements, values, (usize) count * sizeof(MalValue));
    arguments->dense_count = (u32) count;
    arguments->named[0] = mal_value_from_i32(count);
    arguments->named[1] = vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE_VALUES];
    arguments->named[2] = mapped ? callee : mal_native_function_object_get_slot(
        mal_value_to_native_function_object(vm->intrinsics[MAL_INTRINSIC_THROW_TYPE_ERROR]), 0);
    arguments->object_storage.fields = arguments->named;
    arguments->object.slot_capacity = 3;
    mal_object_set_shape(&arguments->object, shape);
    mal_gc_remember_if_old(&arguments->object.header);
    return arguments;
}

static MalEnv *mal_arguments_parameter_env(const MalArgumentsObject *arguments, i32 *slot) {
    MalEnv *env = arguments->env;
    if (arguments->indirect_map) {
        env = (MalEnv *) mal_value_to_heap(env->slots[*slot]);
        *slot = 0;
    }
    return env;
}

MalValue mal_arguments_object_read_parameter(const MalArgumentsObject *arguments, i32 slot) {
    const MalEnv *env = mal_arguments_parameter_env(arguments, &slot);
    return env->slots[slot];
}

void mal_arguments_object_write_parameter(MalArgumentsObject *arguments, i32 slot, MalValue value) {
    MalEnv *env = mal_arguments_parameter_env(arguments, &slot);
    mal_gc_write_barrier(env->slots[slot]);
    env->slots[slot] = value;
    mal_gc_card(&env->header, value);
}
