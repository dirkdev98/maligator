// glibc declares realpath under -std=c2x only for an X/Open feature level.
#if defined(__linux__) && !defined(_XOPEN_SOURCE)
#define _XOPEN_SOURCE 700
#endif

#include "portable_executor.h"
#include "portable_ops.h"

#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef MAL_RUNNER_COMPANION
#include <errno.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif
#endif

/* The pack's table points to the runner's rows for the life of the process.
 * Once the image has loaded, rows it did not select have no callbacks or members. */
static MalPocInstaller installer_slots[MAL_RUNNER_INSTALLER_COUNT + 1];
const MalPocInstaller *const mal_poc_installer_rows[] = MAL_RUNNER_IMAGE_INSTALLERS;
const int32_t mal_poc_installer_count = MAL_RUNNER_LINKED_INSTALLER_COUNT;
static const MalPocInstaller *const available_installers[] = MAL_RUNNER_INSTALLER_ROWS;
static const MalPortableBinding *startup;
#if MAL_RUNNER_ASSETS
const uint8_t *mal_poc_asset_bytes;
#endif

static uint8_t *read_file(const char *path, size_t *size) {
    FILE *file = fopen(path, "rb");
    if (file == nullptr) return nullptr;
    uint8_t *bytes = nullptr;
    if (fseek(file, 0, SEEK_END) == 0) {
        long length = ftell(file);
        if (length > 0 && fseek(file, 0, SEEK_SET) == 0) {
            bytes = malloc((size_t) length);
            if (bytes != nullptr && fread(bytes, 1, (size_t) length, file) == (size_t) length)
                *size = (size_t) length;
            else {
                free(bytes);
                bytes = nullptr;
            }
        }
    }
    fclose(file);
    return bytes;
}

#ifdef MAL_RUNNER_COMPANION
static char *runner_path(void) {
#if defined(__APPLE__)
    uint32_t size = 0;
    (void) _NSGetExecutablePath(nullptr, &size);
    char *path = malloc(size);
    if (path == nullptr) return nullptr;
    char *resolved = _NSGetExecutablePath(path, &size) == 0 ? realpath(path, nullptr) : nullptr;
    free(path);
    return resolved;
#else
    return realpath("/proc/self/exe", nullptr);
#endif
}

[[noreturn]] static void launch_companion(char **argv) {
    char *path = runner_path();
    if (path == nullptr) {
        fputs("maligator runner: cannot locate the full runner beside this executable\n", stderr);
        exit(2);
    }
    // realpath supplies an absolute path even when the runner was invoked through PATH.
    const size_t directory = (size_t) (strrchr(path, '/') - path) + 1;
    char *companion = malloc(directory + sizeof MAL_RUNNER_COMPANION);
    if (companion == nullptr) {
        fputs("maligator runner: out of memory\n", stderr);
        exit(2);
    }
    memcpy(companion, path, directory);
    memcpy(companion + directory, MAL_RUNNER_COMPANION, sizeof MAL_RUNNER_COMPANION);
    execv(companion, argv);
    fprintf(stderr, "maligator runner: cannot execute %s: %s\n", companion, strerror(errno));
    exit(2);
}
#endif

void mal_poc_launch(MalPocLaunch *launch) {
    if (launch->argc < 2 || launch->argv[1][0] == '\0') {
        fputs("usage: maligator-runner <app.image> [arguments...]\n", stderr);
        exit(2);
    }
    const char *path = launch->argv[1];
    size_t size = 0;
    uint8_t *bytes = read_file(path, &size);
    if (bytes == nullptr) {
        fprintf(stderr, "maligator runner: cannot read %s\n", path);
        exit(2);
    }
    MalPortablePlan *plan;
    const char *error = mal_portable_plan_load(bytes, size, nullptr, &plan);
    free(bytes);
    if (error != nullptr) {
        fprintf(stderr, "maligator runner: %s: %s\n", path, error);
        exit(2);
    }
    for (uint32_t index = 0; index < MAL_RUNNER_INSTALLER_COUNT; index++) {
        const MalPocInstaller *row = available_installers[index];
        bool selected = mal_portable_plan_installer(plan, index);
        if (row == nullptr) {
#ifdef MAL_RUNNER_COMPANION
            if (selected) launch_companion(launch->argv);
#endif
        } else {
            installer_slots[index] = selected ? *row :
                (MalPocInstaller) {.version = row->version, .name = ""};
        }
    }
#if MAL_RUNNER_ASSETS
    mal_poc_asset_bytes = mal_portable_plan_assets(plan);
    if (mal_poc_asset_bytes != nullptr && !mal_poc_prepare_assets()) {
        fprintf(stderr, "maligator runner: %s: invalid asset table\n", path);
        exit(2);
    }
#endif
    startup = mal_portable_prepare_startup(plan, launch);
    mal_portable_plan_release(plan);
    if (startup == nullptr) {
        fprintf(stderr, "maligator runner: %s: out of memory\n", path);
        exit(2);
    }
    // The image path is the runner's argument; the program's own start after it.
    launch->argv[1] = launch->argv[0];
    launch->argv++;
    launch->argc--;
}

MalValue mal_app_main(MalVm *vm) {
    return mal_portable_run(vm, startup);
}

#ifdef MAL_RUNNER_FIXTURE
int mal_poc_run_fixture_main(int argc, char **argv);

int main(int argc, char **argv) {
    MalPocLaunch launch = {.argc = argc, .argv = argv, .source_root = mal_poc_source_root};
    mal_poc_launch(&launch);
    // The fixture owns VM startup and may enter through mal_vm_init directly.
    mal_poc_prepare(&launch);
    return mal_poc_run_fixture_main(launch.argc, launch.argv);
}
#endif
