#include "node_process_env.h"

#include <string.h>

#include "intrinsics.h"
#include "object.h"
#include "utf8.h"
#include "vm_ops.h"

// The process environment. On Darwin the real environ of an executable is reached
// through _NSGetEnviron(); the bare `extern char **environ` only resolves in a
// non-dylib main image, so the crt_externs form is the portable one here.
#if defined(__APPLE__)
#include <crt_externs.h>
char **mal_process_environ(void) {
    return *_NSGetEnviron();
}
#else
extern char **environ;
char **mal_process_environ(void) {
    return environ;
}
#endif

static const MalPropertyFlags visible_data =
    MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;

void mal_process_define_env(MalVm *vm, MalObject *process) {
    MalObject *env = mal_intrinsic_new_object(vm);
    MalValue roots[] = {mal_value_from_object(env), MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // Keep ordinary read caches while ensuring a shape store cannot bypass coercion.
    MalTable *variables = mal_object_properties(env);
    variables->process_environment = true;
    variables->named_reads = MAL_TABLE_KEEPS_NAMES;

    char **entries = mal_process_environ();
    for (usize i = 0; entries != nullptr && entries[i] != nullptr; i++) {
        const char *entry = entries[i];
        const char *eq = strchr(entry, '=');
        if (eq == nullptr || eq == entry) continue;
        MalString *name = mal_string_from_utf8(&vm->heap, (const byte *) entry, (usize) (eq - entry));
        if (name == nullptr) {
            mal_vm_throw_allocation_error(vm);
            break;
        }
        roots[1] = mal_value_from_string(name);
        MalString *value = mal_string_from_utf8(&vm->heap, (const byte *) eq + 1, strlen(eq + 1));
        if (value == nullptr) {
            mal_vm_throw_allocation_error(vm);
            break;
        }
        roots[2] = mal_value_from_string(value);
        MalKey key;
        if (!mal_vm_value_to_property_key(vm, roots[1], &key)) break;
        mal_object_set(env, key, roots[2]);
    }

    if (vm->completion.kind == MAL_COMPLETION_NORMAL)
        mal_intrinsic_define_data(vm, process, "env", roots[0], visible_data);
    mal_gc_unroot(&root);
}
