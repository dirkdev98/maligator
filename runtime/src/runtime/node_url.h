#pragma once

#include "vm.h"

/* Convert a WHATWG file: URL object to a malloc-owned POSIX path. The URL's
 * query and fragment are ignored, percent escapes are decoded, and encoded '/'
 * bytes are rejected. When `silent` is true, validation failures return false
 * without changing the VM completion (used by fs.existsSync). */
bool mal_node_file_url_to_path_bytes(
    MalVm *vm, MalValue value, bool silent, char **out, usize *out_length);

/** Parse a file URL without installing the JavaScript URL constructor. */
bool mal_node_file_url_string_to_path_bytes(
    MalVm *vm, MalString *input, char **out, usize *out_length);

/** Resolve against an importing file URL and decode its path. */
bool mal_node_module_url_to_path_bytes(
    MalVm *vm, MalString *input, MalString *base, char **out, usize *out_length);

/** Canonicalize an existing file in a parsed URL, preserving its query and fragment. */
bool mal_node_realpath_file_url(MalVm *vm, void *url);

void mal_host_install_node_url(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);
