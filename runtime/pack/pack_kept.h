#pragma once

/*
 * Keep volatile homes in scanned stack words across a slow helper. Restore them before the
 * caller can test completion or change body versions. The first argument comes in the result
 * register and the VM in its own, since the registers that C takes them in may be homes, which
 * the shim saves first. Link the frame across helper tail calls.
 */
#if defined(__APPLE__)
#define MAL_KEPT_PREFIX "_"
#define MAL_KEPT_TYPE(name) ""
#define MAL_KEPT_SIZE(name) ""
#else
#define MAL_KEPT_PREFIX ""
#define MAL_KEPT_TYPE(name) ".type " name ", %function\n"
#define MAL_KEPT_SIZE(name) ".size " name ", .-" name "\n"
#endif

#if defined(__aarch64__)
#define MAL_KEPT_FRAME \
    "\tstp x29, x30, [sp, #-16]!\n" \
    "\t.cfi_def_cfa_offset 16\n\t.cfi_offset 29, -16\n\t.cfi_offset 30, -8\n" \
    "\tmov x29, sp\n\t.cfi_def_cfa_register 29\n"
#define MAL_KEPT_UNFRAME \
    "\tldp x29, x30, [sp], #16\n" \
    "\t.cfi_def_cfa 31, 0\n\t.cfi_restore 29\n\t.cfi_restore 30\n\tret\n"
#define MAL_KEPT_CALL "\tbl "
#elif defined(__x86_64__) && !defined(__APPLE__)
#define MAL_KEPT_FRAME \
    "\tpushq %rbp\n\t.cfi_def_cfa_offset 16\n\t.cfi_offset %rbp, -16\n" \
    "\tmovq %rsp, %rbp\n\t.cfi_def_cfa_register %rbp\n"
#define MAL_KEPT_UNFRAME "\tpopq %rbp\n\t.cfi_def_cfa %rsp, 8\n\t.cfi_restore %rbp\n\tretq\n"
#define MAL_KEPT_CALL "\tcall "
#endif

#define MAL_KEPT_SYMBOL(helper, suffix) MAL_KEPT_PREFIX #helper suffix
/* `first` answers what needs no register besides the caller's scratch, before anything is saved. */
#define MAL_KEPT_ASM(helper, suffix, first, save, load) \
    __asm__(".text\n.p2align 2\n.globl " MAL_KEPT_SYMBOL(helper, suffix) "\n" \
        MAL_KEPT_TYPE(MAL_KEPT_SYMBOL(helper, suffix)) \
        MAL_KEPT_SYMBOL(helper, suffix) ":\n.cfi_startproc\n" \
        first MAL_KEPT_FRAME save MAL_KEPT_CALL MAL_KEPT_PREFIX #helper "\n" load MAL_KEPT_UNFRAME \
        ".cfi_endproc\n" MAL_KEPT_SIZE(MAL_KEPT_SYMBOL(helper, suffix)));

#if defined(__aarch64__)
#define MAL_KEPT(helper, first) \
    MAL_KEPT_ASM(helper, "_kept_general", first, MAL_POC_KEPT_ARM64_SAVE_GENERAL, MAL_POC_KEPT_ARM64_LOAD_GENERAL) \
    MAL_KEPT_ASM(helper, "_kept", first, MAL_POC_KEPT_ARM64_SAVE_ALL, MAL_POC_KEPT_ARM64_LOAD_ALL) \
    MAL_KEPT_ASM(helper, "_kept_narrow", "", MAL_POC_KEPT_ARM64_SAVE_NARROW, MAL_POC_KEPT_ARM64_LOAD_NARROW)
#elif defined(__x86_64__) && !defined(__APPLE__)
#define MAL_KEPT(helper, first) \
    MAL_KEPT_ASM(helper, "_kept_general", first, MAL_POC_KEPT_X64_SAVE_GENERAL, MAL_POC_KEPT_X64_LOAD_GENERAL) \
    MAL_KEPT_ASM(helper, "_kept", first, MAL_POC_KEPT_X64_SAVE_ALL, MAL_POC_KEPT_X64_LOAD_ALL)
#else
#define MAL_KEPT(helper, first)
#endif

MAL_POC_KEPT_HELPERS(MAL_KEPT)

/* What the compiler's own assembler made of `shared-code.ts`. It runs on the caller's frame. */
#define MAL_SHARED(name, code) \
    __asm__(".text\n.p2align 2\n.globl " MAL_KEPT_PREFIX #name "\n" MAL_KEPT_TYPE(MAL_KEPT_PREFIX #name) \
        MAL_KEPT_PREFIX #name ":\n.cfi_startproc\n" code ".cfi_endproc\n" MAL_KEPT_SIZE(MAL_KEPT_PREFIX #name));
#if defined(__aarch64__) || (defined(__x86_64__) && !defined(__APPLE__))
MAL_POC_SHARED_CODE(MAL_SHARED)
extern __typeof__(*(MalCompiledFunction) nullptr) mal_poc_shared_unresolved_call, mal_poc_shared_native_direct_call,
    mal_poc_shared_native_call, mal_poc_shared_forwarded_call, mal_poc_shared_bound_call;
#endif
