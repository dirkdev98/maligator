#include "builtin_bigint.h"
#include "builtin_intl.h"

#include "builtin_intl.h"
#include "error_text.h"
#include "gc.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "primitive_wrapper_object.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

static bool mal_bigint_primitive_to_bigint(MalVm *vm, MalValue value, MalBigInt **out) {
    static const char inconvertible[] = "Cannot convert %1 to a BigInt";
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    *out = nullptr;
    if (mal_value_is_bigint(value)) {
        *out = mal_value_to_bigint(value);
    } else if (mal_value_is_boolean(value)) {
        *out = mal_bigint_new(&vm->heap, mal_value_to_boolean(value) ? 1 : 0);
    } else if (mal_value_is_string(value)) {
        bool valid;
        MalString *string = mal_value_to_string(value);
        *out = mal_bigint_parse(&vm->heap, mal_string_code_units(string), mal_string_length(string), &valid);
        if (!valid) mal_error_throw_words(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, inconvertible, value, value);
    } else {
        mal_error_throw_type_words(vm, inconvertible, value, value);
    }
    mal_gc_unroot(&root);
    return *out != nullptr;
}

bool mal_bigint_to_bigint(MalVm *vm, MalValue value, MalBigInt **out) {
    MalValue primitive;
    if (!mal_vm_to_primitive(vm, value, MAL_TO_PRIMITIVE_NUMBER, &primitive)) return false;
    return mal_bigint_primitive_to_bigint(vm, primitive, out);
}

static MalValue mal_builtin_bigint_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;

    if (!mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "BigInt is not a constructor");
        return mal_value_new_undefined();
    }

    MalValue value = arg_count >= 1 ? args[0] : mal_value_new_undefined();

    MalValue primitive;
    if (!mal_vm_to_primitive(vm, value, MAL_TO_PRIMITIVE_NUMBER, &primitive))
        return mal_value_new_undefined();
    if (mal_ops_is_number(primitive))
        return mal_value_from_bigint(mal_bigint_from_number(&vm->heap, mal_ops_number_as_f64(primitive)));
    MalBigInt *result;
    return mal_bigint_primitive_to_bigint(vm, primitive, &result)
        ? mal_value_from_bigint(result) : mal_value_new_undefined();
}

/**
 * thisBigIntValue(value): the BigInt receiver shared by the prototype methods.
 * A BigInt primitive answers directly; a BigInt wrapper object answers with its
 * [[BigIntData]] (e.g. Object(1n), or a sloppy method whose primitive `this` was
 * boxed by OrdinaryCallBindThis). Anything else is a TypeError.
 */
static bool mal_builtin_bigint_this(MalVm *vm, MalValue this_value, MalBigInt **out) {
    if (mal_value_is_bigint(this_value)) {
        *out = mal_value_to_bigint(this_value);
        return true;
    }

    if (mal_value_is_primitive_wrapper(this_value)) {
        MalPrimitiveWrapperObject *wrapper = mal_value_to_primitive_wrapper(this_value);
        if (wrapper->kind == MAL_PRIMITIVE_WRAPPER_BIGINT) {
            *out = mal_value_to_bigint(wrapper->primitive_data);
            return true;
        }
    }

    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not a BigInt");
    return false;
}

MalValue mal_builtin_bigint_to_string_radix(MalVm *vm, MalValue receiver, i32 radix) {
    MalBigInt *value;
    if (!mal_builtin_bigint_this(vm, receiver, &value)) return mal_value_new_undefined();
    MalString *text = mal_bigint_to_string(&vm->heap, value, radix);
    return text != nullptr ? mal_value_from_string(text) : mal_value_new_undefined();
}

static MalValue mal_builtin_bigint_prototype_to_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;

    MalBigInt *value;
    if (!mal_builtin_bigint_this(vm, this_value, &value)) {
        return mal_value_new_undefined();
    }

    MalValue rooted_value = mal_value_from_bigint(value);
    MalRootSpan root;
    mal_gc_root(&root, &rooted_value, 1);
    i32 radix = 10;
    if (arg_count >= 1 && !mal_value_is_undefined(args[0])) {
        // ToIntegerOrInfinity(radix) starts with ToNumber, which throws a
        // TypeError on a Symbol or BigInt radix (rather than a RangeError).
        f64 requested;
        if (!mal_vm_to_number(vm, args[0], &requested)) {
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
        // ToIntegerOrInfinity truncates toward zero (NaN → 0) before the range
        // check, so e.g. 10.9 is a valid radix.
        f64 integral = mal_ops_number_to_integer_or_infinity(requested);
        if (integral < 2 || integral > 36) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "toString() radix must be between 2 and 36");
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
        radix = (i32) integral;
    }

    MalString *text = mal_bigint_to_string(&vm->heap, value, radix);
    mal_gc_unroot(&root);
    return text != nullptr ? mal_value_from_string(text) : mal_value_new_undefined();
}

static MalValue mal_builtin_bigint_prototype_to_locale_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalBigInt *value;
    if (!mal_builtin_bigint_this(vm, this_value, &value)) {
        return mal_value_new_undefined();
    }
    MalValue locales = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue options = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    return mal_intl_number_to_locale_string(vm, mal_value_from_bigint(value), locales, options);
}

static MalValue mal_builtin_bigint_prototype_value_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;

    if (mal_value_is_bigint(this_value)) {
        return this_value;
    }
    if (mal_value_is_primitive_wrapper(this_value)) {
        MalPrimitiveWrapperObject *wrapper = mal_value_to_primitive_wrapper(this_value);
        if (wrapper->kind == MAL_PRIMITIVE_WRAPPER_BIGINT) {
            return wrapper->primitive_data;
        }
    }

    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not a BigInt");
    return mal_value_new_undefined();
}

MalValue mal_builtin_bigint_width_number(MalVm *vm, f64 number, MalValue input, bool is_signed) {
    f64 index = mal_ops_number_to_integer_or_infinity(number);
    if (index < 0 || index > MAL_NUMBER_MAX_SAFE_INTEGER) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid bit count");
        return mal_value_new_undefined();
    }
    // Callers keep their input rooted, so only a converted BigInt needs a root here.
    if (mal_value_is_bigint(input))
        return mal_value_from_bigint(
            mal_bigint_width(&vm->heap, mal_value_to_bigint(input), (u64) index, is_signed));
    MalBigInt *value;
    // Index validation precedes conversion, including for a zero width.
    if (!mal_bigint_to_bigint(vm, input, &value)) return mal_value_new_undefined();
    MalValue rooted_value = mal_value_from_bigint(value);
    MalRootSpan root;
    mal_gc_root(&root, &rooted_value, 1);
    MalBigInt *result = mal_bigint_width(&vm->heap, value, (u64) index, is_signed);
    mal_gc_unroot(&root);
    return mal_value_from_bigint(result);
}

static MalValue mal_builtin_bigint_width(MalVm *vm, const MalValue *args, i32 arg_count, bool is_signed) {
    MalValue input = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &input, 1);
    f64 number;
    MalValue result = mal_value_new_undefined();
    if (mal_vm_to_number(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &number)) {
        result = mal_builtin_bigint_width_number(vm, number, input, is_signed);
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_builtin_bigint_as_uint_n(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    return mal_builtin_bigint_width(vm, args, arg_count, false);
}

static MalValue mal_builtin_bigint_as_int_n(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    return mal_builtin_bigint_width(vm, args, arg_count, true);
}

void mal_builtin_bigint_install(MalVm *vm) {
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "BigInt"),
        1,
        mal_builtin_bigint_constructor
    );

    vm->intrinsics[MAL_INTRINSIC_BIGINT_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_BIGINT_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", vm->intrinsics[MAL_INTRINSIC_BIGINT_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_BIGINT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    mal_intrinsic_define_method_n(vm, (MalObject *) constructor, "asUintN", 2, mal_builtin_bigint_as_uint_n);
    mal_intrinsic_define_method_n(vm, (MalObject *) constructor, "asIntN", 2, mal_builtin_bigint_as_int_n);

    mal_intrinsic_define_method_n(vm, prototype, "toString", 0, mal_builtin_bigint_prototype_to_string);
    mal_intrinsic_define_method_n(vm, prototype, "toLocaleString", 0, mal_builtin_bigint_prototype_to_locale_string);
    mal_intrinsic_define_method_n(vm, prototype, "valueOf", 0, mal_builtin_bigint_prototype_value_of);

    MalPropertyDesc tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, "BigInt")),
        MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag_desc);
}

#include "generated/known_native_builtin_bigint_c.inc"

static MalValue mal_vm_bigint_unary(MalVm *vm, MalUnaryOp op, MalValue value) {
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    const MalBigInt *operand = mal_value_to_bigint(value);
    MalBigInt *result;
    if (op == MAL_UNARY_NEGATE) result = mal_bigint_negate(&vm->heap, operand);
    else if (op == MAL_UNARY_BIT_NOT) result = mal_bigint_not(&vm->heap, operand);
    else {
        MalBigInt unit = {.sign = op == MAL_UNARY_INCREMENT ? 1 : -1,
            .digit_count = 1, .data.inline_digits = {1}};
        result = mal_bigint_add(&vm->heap, operand, &unit);
    }
    mal_gc_unroot(&root);
    return mal_value_from_bigint(result);
}

static const MalBigIntOperations bigint_operations = {
    .create = mal_bigint_new,
    .from_digits = mal_bigint_from_digits,
    .parse = mal_bigint_parse,
    .coerce = mal_bigint_to_bigint,
    .to_string = mal_bigint_to_string,
    .to_number = mal_bigint_to_number,
    .compare_number = mal_bigint_compare_number,
    .binary = mal_vm_bigint_binary,
    .unary = mal_vm_bigint_unary,
};

MAL_LANGUAGE_COMPONENT_UNIT(mal_host_install_intrinsic_bigint, MAL_LANGUAGE_COMPONENT_BIGINT, mal_builtin_bigint_install, &bigint_operations)
