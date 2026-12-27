#include "node_module.h"

#include <string.h>
#include "heap_string.h"

// Node loads its newer modules only by their `node:` id; the compiler's
// NODE_PREFIX_ONLY_BUILTIN_IDS names the same ones.
static bool node_builtin_requires_prefix(const char *bare) {
    return strcmp(bare, "sea") == 0 || strcmp(bare, "sqlite") == 0
        || strcmp(bare, "test") == 0 || strncmp(bare, "test/", 5) == 0;
}

/*
 * A complete module this isolate installed or provides from source, named by its `node:` id
 * or the bare spelling Node also accepts.
 */
MalValue mal_node_module_get_linked(MalVm *vm, MalString *name) {
    char id[64] = "node:";
    char *spelled = id + 5;
    usize length = mal_string_length(name);
    if (length >= sizeof(id) - 5) return mal_value_new_undefined();
    const c16 *units = mal_string_code_units(name);
    for (usize i = 0; i < length; i++) {
        if (units[i] == 0 || units[i] > 0x7f) return mal_value_new_undefined();
        spelled[i] = (char) units[i];
    }
    spelled[length] = '\0';
    if (strncmp(spelled, "node:", 5) == 0) {
        MalValue cached = mal_node_module_get_complete(vm, spelled);
        if (!mal_value_is_undefined(cached)) return cached;
        return mal_node_module_get_source_builtin(vm, name);
    }
    if (node_builtin_requires_prefix(spelled)) return mal_value_new_undefined();
    MalValue cached = mal_node_module_get_complete(vm, id);
    if (!mal_value_is_undefined(cached)) return cached;
    return mal_node_module_get_source_builtin(vm, name);
}

MalValue mal_node_module_get_source_builtin(MalVm *vm, MalString *name) {
    return vm->linked_source_builtin == nullptr ? mal_value_new_undefined()
        : vm->linked_source_builtin(vm, name);
}
