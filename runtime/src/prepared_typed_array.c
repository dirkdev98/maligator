#include "array_buffer_object.h"
#include "builtin_array.h"
#include "gc.h"
#include "heap_string.h"
#include "typed_array_object.h"
#include "vm_ops.h"

MalValue mal_poc_prepared_view_safe(MalVm *vm) {
    return mal_value_new_boolean(
        vm->semantic_epochs.primordial_bindings == MAL_SEMANTIC_EPOCH_INITIAL &&
        mal_vm_watched_methods_intact(vm) &&
        mal_builtin_array_iterator_protocol_guard(vm) &&
        mal_vm_string_iteration_intact(vm));
}

MalValue mal_poc_prepared_view_data(MalVm *vm, MalValue kind_value, MalValue text) {
    if (!mal_value_is_int32(kind_value) || !mal_value_is_string(text)) abort();
    i32 kind = mal_value_to_i32(kind_value);
    if (kind < MAL_TA_INT8 || kind > MAL_TA_UINT32) abort();
    const u32 width = mal_typed_array_element_size((MalTypedArrayKind) kind);
    const MalString *string = mal_value_to_string(text);
    const usize length = mal_string_length(string);
    if (length > UINT32_MAX || length % width != 0 || !string->latin1) abort();

    MalValue roots[] = {text, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalArrayBufferObject *buffer = mal_array_buffer_object_new_uninitialized(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        (u32) length, (u32) length, false, false, false);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (length != 0 && buffer->data == nullptr) {
        mal_vm_throw_allocation_error(vm);
    } else {
        roots[1] = mal_value_from_array_buffer_object(buffer);
        if (length != 0) mal_string_copy_latin1_to(string, (u8 *) buffer->data);
        // The buffer has no published view until its complete byte range has been copied.
        MalObject *prototype = mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_PROTOTYPE_BASE + kind]);
        result = mal_value_from_typed_array_object(mal_typed_array_object_new(
            &vm->heap, prototype, buffer, (MalTypedArrayKind) kind, 0, (u32) length / width, false));
    }
    mal_gc_unroot(&span);
    return result;
}
