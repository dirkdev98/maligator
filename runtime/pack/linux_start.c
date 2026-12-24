/*
 * The entry point of a Linux executable, in place of glibc's own `Scrt1.o`. Parts of
 * that object have a license without an exception for the programs that link it.
 *
 * glibc runs before this code: its loader set up the C library and passes the function
 * that runs destructors in a register.
 */

typedef void Initializer(int argc, char **argv, char **envp);

/* The linker defines both around the constructors of the program. */
extern Initializer *const __init_array_start[] __attribute__((visibility("hidden")));
extern Initializer *const __init_array_end[] __attribute__((visibility("hidden")));

extern int main(int argc, char **argv, char **envp);
extern int __libc_start_main(int (*main)(int, char **, char **), int argc, char **argv,
                             Initializer *init, void (*fini)(void),
                             void (*rtld_fini)(void), void *stack_end);

/*
 * glibc before 2.34 leaves the constructors of an executable to the function it is
 * given here. Later releases run it as well, and their own loop only without one.
 */
static void run_constructors(int argc, char **argv, char **envp) {
    for (Initializer *const *init = __init_array_start; init != __init_array_end; init++)
        (*init)(argc, argv, envp);
}

__attribute__((noreturn, used)) static void start_program(void **stack,
                                                          void (*rtld_fini)(void)) {
    int argc = (int)*(long *)stack;
    __libc_start_main(main, argc, (char **)(stack + 1), run_constructors, 0, rtld_fini,
                      stack);
    __builtin_trap();
}

/*
 * The kernel leaves the argument count at the stack pointer. A call needs the frame
 * chain ended and, on x86-64, the stack aligned first.
 */
__asm__(".text\n"
        ".globl _start\n"
        ".type _start, %function\n"
        "_start:\n"
        ".cfi_startproc\n"
#if defined(__x86_64__)
        ".cfi_undefined rip\n"
        "xorl %ebp, %ebp\n"
        "movq %rdx, %rsi\n"
        "movq %rsp, %rdi\n"
        "andq $-16, %rsp\n"
        "callq start_program\n"
#elif defined(__aarch64__)
        ".cfi_undefined x30\n"
        "mov x29, #0\n"
        "mov x30, #0\n"
        "mov x1, x0\n"
        "mov x0, sp\n"
        "bl start_program\n"
#else
#error "no entry point for this processor"
#endif
        ".cfi_endproc\n"
        ".size _start, .-_start\n");
