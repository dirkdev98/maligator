#include "node_rejection.h"

#include "builtin_error.h"
#include "builtin_symbol.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "proxy_object.h"
#include "text_buffer.h"
#include "value_ops.h"
#include "vm_ops.h"

static void append_reason(MalVm *vm, MalTextBuffer *text, MalValue reason) {
    if (mal_value_is_symbol(reason)) {
        MalValue symbol = mal_builtin_symbol_descriptive_string(vm, reason);
        if (mal_value_is_string(symbol)) mal_text_buffer_append_string(text, mal_value_to_string(symbol));
        return;
    }
    if (!mal_value_is_object(reason)) {
        mal_text_buffer_append_string(text, mal_ops_to_string(&vm->heap, reason));
        return;
    }
    // Diagnostic formatting must not run a rejected object's conversion hooks.
    const byte *tag = nullptr;
    if (mal_value_is_array_object(reason)) tag = "[object Array]";
    else if (mal_value_is_date_object(reason)) tag = "[object Date]";
    else if (mal_value_is_regexp_object(reason)) tag = "[object RegExp]";
    if (tag != nullptr) {
        mal_text_buffer_append_ascii(text, tag);
        return;
    }
    MalKey ctor = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_CONSTRUCTOR);
    MalKey to_string = mal_intrinsic_static_string_key(vm, "toString");
    for (MalObject *obj = mal_value_to_object(reason); obj != nullptr; obj = mal_object_prototype(obj)) {
        if (mal_value_is_proxy_object(mal_value_from_object(obj))) break;
        if (obj != mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]) &&
            mal_object_get_own(obj, to_string).present) break;
        MalPropertyLookup own = mal_object_get_own(obj, ctor);
        if (!own.present) continue;
        if (!(own.desc.flags & MAL_PROPERTY_ACCESSOR) && mal_value_is_callable(own.desc.value)) {
            MalString *name = mal_vm_callable_name(vm, own.desc.value);
            if (name != nullptr && name->length != 0) {
                mal_text_buffer_append_ascii(text, "#<");
                mal_text_buffer_append_string(text, name);
                mal_text_buffer_push(text, '>');
                return;
            }
        }
        break;
    }
    mal_text_buffer_append_ascii(text, "[object Object]");
}

MalValue mal_node_rejection_error(MalVm *vm, MalValue reason) {
    if (mal_builtin_value_has_error_data(vm, reason)) return reason;
    if (mal_value_is_object(reason) && !mal_value_is_callable(reason)) {
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_get_own_property(vm, reason, mal_intrinsic_static_string_key(vm, "stack"), &present, &desc))
            return MAL_VALUE_UNDEFINED;
        if (present) return reason;
    }
    MalTextBuffer text = {.heap = &vm->heap};
    mal_text_buffer_append_ascii(&text, "This error originated either by throwing inside of an async function without a catch block, "
        "or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason \"");
    append_reason(vm, &text, reason);
    mal_text_buffer_append_ascii(&text, "\".");
    if (text.status != MAL_TEXT_BUFFER_OK || vm->completion.kind == MAL_COMPLETION_THROW) {
        MalTextBufferStatus status = text.status;
        mal_text_buffer_dispose(&text);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            if (status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW)
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
            else mal_vm_throw_allocation_error(vm);
        }
        return MAL_VALUE_UNDEFINED;
    }
    MalValue error = mal_value_from_string(mal_text_buffer_finish(&vm->heap, &text));
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    error = mal_builtin_new_error(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE]), error, true);
    if (mal_value_is_object(error)) {
        MalObject *object = mal_value_to_object(error);
        const MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE;
        mal_intrinsic_define_data(vm, object, "code", mal_value_from_string(mal_intrinsic_ascii(vm, "ERR_UNHANDLED_REJECTION")), flags);
        mal_intrinsic_define_data(vm, object, "name", mal_value_from_string(mal_intrinsic_ascii(vm, "UnhandledPromiseRejection")), flags);
    }
    mal_gc_unroot(&root);
    return error;
}
