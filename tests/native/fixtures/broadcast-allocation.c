#include "intrinsics.h"
#include "mal_poc.h"
#include "workers.h"

static bool reject_growth;
static usize initial_capacity;
static usize retained_at_failure;

static bool reject_recipient_allocation(usize retained, usize capacity) {
    if ((retained != 0) != reject_growth) return false;
    if (retained == 0) initial_capacity = capacity;
    retained_at_failure = retained;
    mal_workers_test_recipient_allocation_hook = nullptr;
    return true;
}

static MalValue fail_target_allocation(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) receiver; (void) argc; (void) new_target; (void) callee;
    reject_growth = mal_value_is_truthy(args[0]);
    mal_workers_test_recipient_allocation_hook = reject_recipient_allocation;
    return mal_value_new_undefined();
}

static MalValue failure_probe(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    if (mal_workers_test_recipient_allocation_hook != nullptr) return mal_value_new_undefined();
    return mal_value_from_f64((f64) (reject_growth ? retained_at_failure : initial_capacity));
}

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    MalVm *vm = mal_poc_isolate_vm(isolate);
    MalObject *global = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    mal_intrinsic_define_method_n(vm, global, "failTargetAllocation", 1, fail_target_allocation);
    mal_intrinsic_define_method_n(vm, global, "recipientAllocationProbe", 0, failure_probe);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    return status;
}
