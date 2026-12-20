/* Keep the compiler's treatment of main, including returning zero at the end,
 * while giving the runner the process entry symbol. */
#pragma redefine_extname main mal_poc_fixture_main
#include MAL_POC_FIXTURE_SOURCE

static int call_without_arguments(int (*entry)(void), int argc, char **argv) {
    (void) argc;
    (void) argv;
    return entry();
}

static int call_with_arguments(int (*entry)(int, char **), int argc, char **argv) {
    return entry(argc, argv);
}

int mal_poc_run_fixture_main(int argc, char **argv) {
    return _Generic(&main,
        int (*)(void): call_without_arguments,
        int (*)(int, char **): call_with_arguments)(&main, argc, argv);
}
