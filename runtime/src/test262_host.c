#include "test262_host.h"

#include "array_buffer_object.h"
#include "builtin_eval.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "utf8.h"
#include "value.h"
#include "vm.h"
#include "vm_ops.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/*
 * The ` print=<hex>` fields of the next completion record, one per print call whose
 * argument starts with `prefix`. Standard output can't carry them: there an argument is
 * indistinguishable from a line of a longer one, or from what the console wrote. Agents
 * print from their own threads.
 */
static struct {
    pthread_mutex_t lock;
    char *fields;
    usize length;
} async_prints = {.lock = PTHREAD_MUTEX_INITIALIZER};

static void mal_test262_record_print(const byte *bytes, usize length) {
    static const char prefix[] = "Test262:Async";
    static const char field[] = " print=";
    if (length < sizeof prefix - 1 || memcmp(bytes, prefix, sizeof prefix - 1) != 0) return;
    pthread_mutex_lock(&async_prints.lock);
    usize start = async_prints.length;
    usize end = start + sizeof field - 1 + 2 * length;
    char *fields = realloc(async_prints.fields, end);
    // A lost failure would leave a later completion print to pass the test.
    if (fields == nullptr) abort();
    memcpy(fields + start, field, sizeof field - 1);
    char *hex = fields + start + sizeof field - 1;
    for (usize i = 0; i < length; i++) {
        u8 octet = (u8) bytes[i];
        *hex++ = "0123456789abcdef"[octet >> 4];
        *hex++ = "0123456789abcdef"[octet & 15];
    }
    async_prints.fields = fields;
    async_prints.length = end;
    pthread_mutex_unlock(&async_prints.lock);
}

/** Ends the completion record with the async prints since the previous one. */
static void mal_test262_end_record(void) {
    pthread_mutex_lock(&async_prints.lock);
    if (async_prints.length > 0) fwrite(async_prints.fields, 1, async_prints.length, stdout);
    fputc('\n', stdout);
    free(async_prints.fields);
    async_prints.fields = nullptr;
    async_prints.length = 0;
    pthread_mutex_unlock(&async_prints.lock);
}

void mal_test262_report_completion(MalVm *vm, const char *phase) {
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        fprintf(stdout, "\n##COMPLETION %s NORMAL", phase);
        mal_test262_end_record();
        return;
    }

    MalCompletion original = vm->completion;
    MalValue roots[] = {original.value, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 3);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    byte *name = nullptr;
    usize length = 0;
    if (mal_value_is_object(roots[0]) &&
        mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, "constructor"), &roots[1]) &&
        mal_value_is_callable(roots[1]) &&
        mal_vm_get_property(vm, roots[1], mal_intrinsic_string_key(vm, "name"), &roots[2]) &&
        mal_value_is_string(roots[2])) {
        name = mal_string_to_utf8(mal_value_to_string(roots[2]), &length);
    }
    original.value = roots[0];
    vm->completion = original;
    fprintf(stdout, "\n##COMPLETION %s THROW ", phase);
    if (name == nullptr || length == 0) {
        fputc('-', stdout);
    } else {
        for (usize i = 0; i < length; i++) fprintf(stdout, "%02x", name[i]);
    }
    mal_test262_end_record();
    free(name);
    mal_gc_unroot(&root_span);
}

static MalValue mal_test262_print(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalString *string;
    if (!mal_vm_to_string(vm, arg_count > 0 ? args[0] : mal_value_new_undefined(), &string)) {
        return mal_value_new_undefined();
    }
    usize length;
    byte *bytes = mal_string_to_utf8(string, &length);
    if (bytes != nullptr) {
        fwrite(bytes, 1, length, stdout);
        mal_test262_record_print(bytes, length);
        free(bytes);
    }
    fputc('\n', stdout);
    return mal_value_new_undefined();
}

#if MAL_REALMS
static MalValue mal_test262_create_realm(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
);

static MalValue mal_test262_eval_script(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) this_value;
    (void) new_target;

    MalValue source = arg_count > 0 ? args[0] : mal_value_new_undefined();
    MalRealm *realm = mal_vm_callee_realm(vm, callee);
    MalRootSpan root_span;
    mal_gc_root(&root_span, &source, 1);
    mal_gc_native_rooted_begin(vm);
    MalCompletion completion = mal_realm_eval_script(vm, realm, source);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&root_span);
    return completion.value;
}

#endif

static MalValue mal_test262_gc(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;

    mal_gc_collect(vm);
    return mal_value_new_undefined();
}

static MalValue mal_test262_detach_array_buffer(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    if (arg_count < 1 || !mal_value_is_array_buffer_object(args[0])) {
        mal_vm_throw_error(
            vm,
            MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "$262.detachArrayBuffer requires an ArrayBuffer");
        return mal_value_new_undefined();
    }

    MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(args[0]);
    if (buffer->shared) {
        mal_vm_throw_error(
            vm,
            MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "$262.detachArrayBuffer cannot detach a SharedArrayBuffer");
        return mal_value_new_undefined();
    }

    mal_array_buffer_object_detach(&vm->heap, buffer);
    return mal_value_new_null();
}

static MalTest262HostExtension g_test262_host_extension;

void mal_test262_set_host_extension(MalTest262HostExtension extension) {
    g_test262_host_extension = extension;
}

void mal_test262_install(MalVm *vm) {
    MalValue global_value = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    MalObject *global = mal_value_to_object(global_value);
    mal_intrinsic_define_method_n(vm, global, "print", 1, mal_test262_print);
    MalObject *host = mal_intrinsic_new_object(vm);
    MalValue host_value = mal_value_from_object(host);
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;

    // Publish first so the partially initialized host remains a realm root.
    mal_intrinsic_define_data(vm, global, "$262", host_value, flags);
    mal_intrinsic_define_data(vm, host, "global", global_value, flags);
#if MAL_REALMS
    mal_intrinsic_define_method_n(vm, host, "createRealm", 0, mal_test262_create_realm);
    mal_intrinsic_define_method_n(vm, host, "evalScript", 1, mal_test262_eval_script);
    #endif
    mal_gc_expect_explicit_collections(vm);
    mal_intrinsic_define_method_n(vm, host, "gc", 0, mal_test262_gc);
    mal_intrinsic_define_method_n(
        vm,
        host,
        "detachArrayBuffer",
        1,
        mal_test262_detach_array_buffer);
    if (g_test262_host_extension != nullptr) g_test262_host_extension(vm, host);
}

#if MAL_REALMS
static void mal_test262_install_realm(MalVm *vm, void *data) {
    (void) data;
    mal_test262_install(vm);
}

static MalValue mal_test262_create_realm(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;

    MalRealm *realm = mal_realm_create(vm, mal_test262_install_realm, nullptr);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }

    MalPropertyLookup host = mal_object_get_own(
        mal_value_to_object(mal_realm_global(realm)),
        mal_intrinsic_string_key(vm, "$262"));
    return host.present ? host.desc.value : mal_value_new_undefined();
}

#endif
