#include "mal_bridge.h"

#include "gc.h"
#include "intrinsics.h"
#include "object.h"
#include "profile.h"
#include "value.h"

static const MalPropertyFlags MAL_BRIDGE_VISIBLE =
    MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;

#if MAL_PROFILE
static bool mal_profile_phase_argument(MalVm *vm, const MalValue *args, i32 argc, u32 *out) {
    if (argc < 1 || !mal_value_is_int32(args[0])) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "mal profile phase ID must be a positive integer");
        return false;
    }
    i32 phase_id = mal_value_to_i32(args[0]);
    if (phase_id <= 0) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "mal profile phase ID must be positive");
        return false;
    }
    *out = (u32) phase_id;
    return true;
}

static MalValue mal_profile_phase_begin(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    u32 phase_id;
    if (mal_profile_phase_argument(vm, args, argc, &phase_id)) {
        mal_profile_phase(vm, phase_id, true);
    }
    return mal_value_new_undefined();
}

static MalValue mal_profile_phase_end(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    u32 phase_id;
    if (mal_profile_phase_argument(vm, args, argc, &phase_id)) {
        mal_profile_phase(vm, phase_id, false);
    }
    return mal_value_new_undefined();
}
#endif

void mal_host_install_maligator(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;

    MalValue roots[1] = {mal_value_new_undefined()};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    roots[0] = mal_value_from_object(mal_intrinsic_new_object(vm));
#if MAL_PROFILE
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[0]),
        (const byte *) "_profilePhaseBegin", 1, mal_profile_phase_begin);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[0]),
        (const byte *) "_profilePhaseEnd", 1, mal_profile_phase_end);
#endif
    MalObject *global_this = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    mal_intrinsic_define_data(
        vm, global_this, (const byte *) "mal", roots[0], MAL_BRIDGE_VISIBLE);
    mal_gc_unroot(&root_span);
}
