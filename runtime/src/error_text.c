#include "error_text.h"

#include "builtin_error.h"
#include "builtin_symbol.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "module_namespace_object.h"
#include "object_ops.h"
#include "proxy_object.h"
#include "value_ops.h"
#include "vm_ops.h"

/* A message stays readable, and allocatable, whatever string the program used. */
#define PRINTED_STRING_LIMIT 1024

static bool is_number(MalValue value) {
    return mal_value_is_int32(value) || mal_value_is_f64(value);
}

MAL_ERROR_TEXT static void append_string(MalTextBuffer *text, const MalString *string) {
    usize length = mal_string_length(string);
    if (length <= PRINTED_STRING_LIMIT) {
        mal_text_buffer_append_string(text, string);
        return;
    }
    mal_text_buffer_append_range(text, string, 0, PRINTED_STRING_LIMIT);
    mal_text_buffer_append_ascii(text, "...");
}

/* The value of a data property, own or inherited, or undefined; a proxy has none. */
MAL_ERROR_TEXT static MalValue data_property(MalValue object, MalKey key) {
    MalPropertyResolution found = mal_object_resolve_property(mal_value_to_object(object), key);
    return found.found && !(found.desc.flags & MAL_PROPERTY_ACCESSOR) ? found.desc.value : MAL_VALUE_UNDEFINED;
}

void mal_error_append_constructor(MalVm *vm, MalTextBuffer *text, MalValue object) {
    MalValue name = data_property(object, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_CONSTRUCTOR));
    if (mal_value_is_callable(name)) name = data_property(name, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NAME));
    if (mal_value_is_string(name) && mal_string_length(mal_value_to_string(name)) != 0)
        append_string(text, mal_value_to_string(name));
    else mal_text_buffer_append_ascii(text, "Object");
}

MAL_ERROR_TEXT static void append_object(MalVm *vm, MalTextBuffer *text, MalValue object) {
    const char *known = mal_value_is_array_object(object) ? "[object Array]"
        : mal_value_is_module_namespace_object(object) ? "[object Module]"
        : mal_value_is_callable(object) ? "#<Function>" : nullptr;
    if (known != nullptr) {
        mal_text_buffer_append_ascii(text, known);
        return;
    }
    mal_text_buffer_append_ascii(text, "#<");
    mal_error_append_constructor(vm, text, object);
    mal_text_buffer_push(text, '>');
}

void mal_error_append_printed(MalVm *vm, MalTextBuffer *text, MalValue value) {
    if (mal_value_is_object(value)) {
        append_object(vm, text, value);
        return;
    }
    // Only a symbol without memory for its description gives another value.
    if (mal_value_is_symbol(value)) value = mal_builtin_symbol_descriptive_string(vm, value);
    append_string(text, mal_value_is_string(value) ? mal_value_to_string(value) : mal_ops_to_string(&vm->heap, value));
}

/* The operator's own text would be interned, in programs that never use it. */
MAL_ERROR_TEXT static const char *type_name(MalValue value) {
    return mal_value_is_undefined(value) ? "undefined"
        : mal_value_is_string(value) ? "string"
        : is_number(value) ? "number"
        : mal_value_is_boolean(value) ? "boolean"
        : mal_value_is_symbol(value) ? "symbol"
        : mal_value_is_bigint(value) ? "bigint"
        : mal_value_is_callable(value) ? "function" : "object";
}

void mal_error_append_unnamed(MalVm *vm, MalTextBuffer *text, MalValue value) {
    mal_text_buffer_append_ascii(text, type_name(value));
    bool string = mal_value_is_string(value);
    if (!string && !is_number(value) && !mal_value_is_boolean(value) && !mal_value_is_null(value)) return;
    mal_text_buffer_append_ascii(text, string ? " \"" : " ");
    mal_error_append_printed(vm, text, value);
    if (string) mal_text_buffer_push(text, '"');
}

MAL_ERROR_TEXT static void throw_text(MalVm *vm, MalIntrinsic prototype, MalTextBuffer *text) {
    // Describing the value can have failed for lack of memory.
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_text_buffer_dispose(text);
    } else if (text->status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(text);
        mal_vm_throw_allocation_error(vm);
    } else {
        mal_vm_throw_error_value(vm, prototype,
            mal_value_from_string(mal_text_buffer_finish(&vm->heap, text)));
    }
}

void mal_error_throw_type(MalVm *vm, MalTextBuffer *text) {
    throw_text(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, text);
}

void mal_error_throw_words(
    MalVm *vm, MalIntrinsic prototype, const char *words, MalValue first, MalValue second
) {
    MalTextBuffer text = {.heap = &vm->heap};
    for (; *words != 0; words++) {
        if (*words != '%') {
            mal_text_buffer_push(&text, (u8) *words);
            continue;
        }
        switch (*++words) {
            case '1': mal_error_append_printed(vm, &text, first); break;
            case '2': mal_error_append_printed(vm, &text, second); break;
            case 'a':
                if (mal_value_is_nil(second)) {
                    mal_error_append_printed(vm, &text, second);
                    break;
                }
                mal_text_buffer_append_ascii(&text, mal_value_is_object(second) ? "an " : "a ");
                [[fallthrough]];
            case 't': mal_text_buffer_append_ascii(&text, type_name(second)); break;
            default: mal_error_append_unnamed(vm, &text, first); break;
        }
    }
    throw_text(vm, prototype, &text);
}

void mal_error_throw_type_words(MalVm *vm, const char *words, MalValue first, MalValue second) {
    mal_error_throw_words(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, words, first, second);
}

/* V8's words for a refusal by an object that is no proxy, or by a primitive. */
MAL_ERROR_TEXT static const char *refusal_words(MalVm *vm, MalValue object, MalKey *key, MalRefusal refused) {
    static const char *const undeletable = "Cannot delete property '%1' of %2";
    static const char *const read_only = "Cannot assign to read only property '%1' of %t '%2'";
    bool length = mal_array_key_is_length(*key);
    if (!mal_value_is_object(object)) {
        if (refused == MAL_REFUSED_DELETE) return "Cannot delete property '%1' of [object String]";
        return mal_value_is_string(object) && (length || (key->kind == MAL_KEY_INDEX &&
                mal_key_index_value(*key) < mal_string_length(mal_value_to_string(object))))
            ? read_only : "Cannot create property '%1' on %t '%2'";
    }
    if (refused == MAL_REFUSED_DELETE) return undeletable;

    MalPropertyResolution found = mal_object_resolve_property(mal_value_to_object(object), *key);
    bool fixed = !mal_object_is_extensible(mal_value_to_object(object));
    const MalArrayObject *array = mal_value_is_array_object(object) ? mal_value_to_array_object(object) : nullptr;
    length = length && array != nullptr;
    if (refused == MAL_REFUSED_DEFINE) {
        return !length && !found.own && (fixed || array != nullptr)
            ? "Cannot define property %1, object is not extensible" : "Cannot redefine property: %1";
    }
    if (length) {
        if (!array->length_writable) return read_only;
        // Shortening an array stops behind the element that can't go.
        *key = mal_key_index(mal_array_object_length(array) - 1);
        return undeletable;
    }
    if (found.found) {
        MalPropertyFlags flags = mal_property_flags_shown(found.desc.flags);
        if (flags & MAL_PROPERTY_ACCESSOR) return "Cannot set property %1 of %2 which has only a getter";
        if (!(flags & MAL_PROPERTY_WRITABLE)) return read_only;
    }
    if (fixed && !mal_value_is_module_namespace_object(object))
        return "Cannot add property %1, object is not extensible";
    if (array != nullptr) {
        *key = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH);
        return read_only;
    }
    return "Cannot assign to property '%1' of %2";
}

void mal_error_throw_refused(MalVm *vm, MalValue object, MalKey key, MalRefusal refused) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    if (mal_value_is_proxy_object(object)) {
        mal_proxy_traps.throw_refused(vm, mal_value_to_proxy_object(object), key, refused);
        return;
    }
    const char *words = refusal_words(vm, object, &key, refused);
    mal_error_throw_type_words(vm, words, key.value, object);
}

void mal_error_throw_nullish(MalVm *vm, MalValue object, MalValue key, bool write) {
    if (!write && key == vm->intrinsics[MAL_INTRINSIC_SYMBOL_ITERATOR]) {
        mal_error_throw_not_iterable(vm, object);
        return;
    }
    mal_error_throw_type_words(
        vm, write ? "Cannot set properties of %2 (setting '%1')" : "Cannot read properties of %2 (reading '%1')",
        key, object);
}

void mal_error_throw_not_callable(MalVm *vm, MalValue value) {
    mal_error_throw_type_words(vm, "%u is not a function", value, value);
}

void mal_error_throw_not_constructor(MalVm *vm, MalValue value) {
    mal_error_throw_type_words(vm, "%1 is not a constructor", value, value);
}

void mal_error_throw_uncallable_receiver(MalVm *vm, const char *method, MalValue receiver) {
    mal_error_throw_type_words(
        vm, "Function.prototype.%1 was called on %2, which is %a and not a function",
        mal_value_from_string(mal_intrinsic_ascii(vm, method)), receiver);
}

void mal_error_throw_callback(MalVm *vm, const MalValue *args, i32 arg_count, i32 index) {
    mal_error_throw_not_callable(vm, index < arg_count ? args[index] : MAL_VALUE_UNDEFINED);
}

void mal_error_throw_comparator(MalVm *vm, MalValue comparator) {
    mal_error_throw_type_words(
        vm, "The comparison function must be either a function or undefined: %1", comparator, comparator);
}

void mal_error_throw_not_iterable(MalVm *vm, MalValue value) {
    mal_error_throw_type_words(
        vm, "%u is not iterable (cannot read property Symbol(Symbol.iterator))", value, value);
}

void mal_error_throw_iterator_result(MalVm *vm, MalValue result) {
    mal_error_throw_type_words(vm, "Iterator result %1 is not an object", result, result);
}

void mal_error_throw_in(MalVm *vm, MalValue key, MalValue target) {
    mal_error_throw_type_words(vm, "Cannot use 'in' operator to search for '%1' in %2", key, target);
}

void mal_error_throw_instance_prototype(MalVm *vm, MalValue prototype) {
    mal_error_throw_type_words(
        vm, "Function has non-object prototype '%1' in instanceof check", prototype, prototype);
}
