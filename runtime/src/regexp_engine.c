#include "regexp_engine.h"

static const MalBuiltinMemberList *regexp_members(MalBuiltinMemberGroup group) {
    switch (group) {
#define MAL_REGEXP_MEMBER_CASE(name, family) \
    case MAL_BUILTIN_MEMBER_##name: return &mal_builtin_member_list_##name;
    MAL_REGEXP_MEMBER_GROUPS(MAL_REGEXP_MEMBER_CASE)
#undef MAL_REGEXP_MEMBER_CASE
    default: return nullptr;
    }
}

static const MalRegExpEngine regexp_engine = {
    .compile = mal_regexp_compile,
    .check = mal_regexp_check,
    .retain = mal_regexp_retain,
    .release = mal_regexp_release,
    .scratch_delta = mal_regexp_scratch_delta,
    .exec_utf16 = mal_regexp_exec,
    .exec_latin1 = mal_regexp_exec_latin1,
    .exec_fast_utf16 = mal_regexp_exec_fast,
    .exec_fast_latin1 = mal_regexp_exec_fast_latin1,
    .lacks_prefix_byte = mal_regexp_lacks_prefix_byte,
    .collect_fast = mal_regexp_collect_fast,
    .copy_captures = mal_regexp_copy_captures,
    .capture_name_count = mal_regexp_capture_name_count,
    .capture_name = mal_regexp_capture_name,
    .install_intrinsics = mal_builtin_regexp_install,
    .member_list = regexp_members,
    .create = mal_regexp_create,
    .shared = mal_regexp_shared,
    .string_leaves = mal_regexp_string_leaves,
    .exact_string_dispatch = mal_regexp_try_exact_string_dispatch,
    .canonical_match_all = mal_regexp_try_canonical_match_all,
    .exact_iterator_step = mal_regexp_try_exact_iterator_step,
};

// The installer reference pulls in this archive member. Static embedders can
// enter the VM without running host installers, so publish it at process startup.
__attribute__((constructor)) static void regexp_register_engine(void) {
    atomic_store_explicit(&mal_regexp_engine, &regexp_engine, memory_order_relaxed);
}

void mal_host_install_regexp(struct MalVm *vm, const struct MalHostInstallSlot *slots,
    i32 count, const struct MalHostLaunchContext *launch) {
    (void) vm;
    (void) slots;
    (void) count;
    (void) launch;
    regexp_register_engine();
}
