#include "error_text.h"

#include "builtin_error.h"
#include "builtin_symbol.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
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

void mal_error_append_printed(MalVm *vm, MalTextBuffer *text, MalValue value) {
    if (mal_value_is_object(value)) {
        mal_text_buffer_append_ascii(text,
            mal_value_is_array_object(value) ? "[object Array]"
                : mal_value_is_callable(value) ? "#<Function>" : "#<Object>");
        return;
    }
    // Only a symbol without memory for its description gives another value.
    if (mal_value_is_symbol(value)) value = mal_builtin_symbol_descriptive_string(vm, value);
    append_string(text, mal_value_is_string(value) ? mal_value_to_string(value) : mal_ops_to_string(&vm->heap, value));
}

void mal_error_append_unnamed(MalVm *vm, MalTextBuffer *text, MalValue value) {
    if (mal_value_is_undefined(value)) {
        mal_text_buffer_append_ascii(text, "undefined");
        return;
    }
    bool string = mal_value_is_string(value);
    mal_text_buffer_append_ascii(text,
        string ? "string \""
            : is_number(value) ? "number "
            : mal_value_is_boolean(value) ? "boolean "
            : mal_value_is_null(value) ? "object null"
            : mal_value_is_symbol(value) ? "symbol"
            : mal_value_is_bigint(value) ? "bigint"
            : mal_value_is_callable(value) ? "function" : "object");
    if (string || is_number(value) || mal_value_is_boolean(value))
        mal_error_append_printed(vm, text, value);
    if (string) mal_text_buffer_push(text, '"');
}

void mal_error_throw_type(MalVm *vm, MalTextBuffer *text) {
    // Describing the value can have failed for lack of memory.
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_text_buffer_dispose(text);
    } else if (text->status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(text);
        mal_vm_throw_allocation_error(vm);
    } else {
        mal_vm_throw_error_value(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            mal_value_from_string(mal_text_buffer_finish(&vm->heap, text)));
    }
}

void mal_error_throw_nullish(MalVm *vm, MalValue object, MalValue key, bool write) {
    if (!write && key == vm->intrinsics[MAL_INTRINSIC_SYMBOL_ITERATOR]) {
        mal_error_throw_not_iterable(vm, object);
        return;
    }
    MalTextBuffer text = {.heap = &vm->heap};
    mal_text_buffer_append_ascii(&text, write ? "Cannot set properties of " : "Cannot read properties of ");
    mal_text_buffer_append_ascii(&text, mal_value_is_null(object) ? "null" : "undefined");
    mal_text_buffer_append_ascii(&text, write ? " (setting '" : " (reading '");
    mal_error_append_printed(vm, &text, key);
    mal_text_buffer_append_ascii(&text, "')");
    mal_error_throw_type(vm, &text);
}

MAL_ERROR_TEXT static void throw_unnamed(MalVm *vm, MalValue value, const char *fault) {
    MalTextBuffer text = {.heap = &vm->heap};
    mal_error_append_unnamed(vm, &text, value);
    mal_text_buffer_append_ascii(&text, fault);
    mal_error_throw_type(vm, &text);
}

void mal_error_throw_not_callable(MalVm *vm, MalValue value) {
    throw_unnamed(vm, value, " is not a function");
}

void mal_error_throw_callback(MalVm *vm, const MalValue *args, i32 arg_count, i32 index) {
    mal_error_throw_not_callable(vm, index < arg_count ? args[index] : MAL_VALUE_UNDEFINED);
}

void mal_error_throw_not_iterable(MalVm *vm, MalValue value) {
    throw_unnamed(vm, value, " is not iterable (cannot read property Symbol(Symbol.iterator))");
}

void mal_error_throw_in(MalVm *vm, MalValue key, MalValue target) {
    MalTextBuffer text = {.heap = &vm->heap};
    mal_text_buffer_append_ascii(&text, "Cannot use 'in' operator to search for '");
    mal_error_append_printed(vm, &text, key);
    mal_text_buffer_append_ascii(&text, "' in ");
    mal_error_append_printed(vm, &text, target);
    mal_error_throw_type(vm, &text);
}

void mal_error_throw_instance_prototype(MalVm *vm, MalValue prototype) {
    MalTextBuffer text = {.heap = &vm->heap};
    mal_text_buffer_append_ascii(&text, "Function has non-object prototype '");
    mal_error_append_printed(vm, &text, prototype);
    mal_text_buffer_append_ascii(&text, "' in instanceof check");
    mal_error_throw_type(vm, &text);
}
