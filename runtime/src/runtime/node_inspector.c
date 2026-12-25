#include "node_inspector.h"
#include "node_module.h"

#include "gc.h"
#include "intrinsics.h"

static MalValue node_inspector_inactive(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm;
    (void) receiver;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    return mal_value_new_undefined();
}

void mal_host_install_node_inspector(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:inspector", slots, count)) return;
    MalValue module = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &module, 1);
    MalObject *object = mal_value_to_object(module);
    mal_intrinsic_define_visible_method_n(vm, object, "close", 0, node_inspector_inactive);
    mal_intrinsic_define_visible_method_n(vm, object, "url", 0, node_inspector_inactive);
    MAL_NODE_MODULE_PUBLISH(vm, "node:inspector", slots, count, module, node_inspector);
    mal_gc_unroot(&root);
}
