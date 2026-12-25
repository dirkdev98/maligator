#pragma once

#include "text_buffer.h"
#include "vm.h"

/* Node's util.inspect / util.format engine. It holds no host installer, so console can use it
 * without linking node:util. */

typedef struct MalNodeInspectOptions {
    /** User inspect options object, or undefined. */
    MalValue options;
    bool colors;
    /** console.dir: customInspect defaults to false. */
    bool dir;
    /** console.table cell: depth 0 (-1 for objects with more than two keys), maxArrayLength 3, unbounded breakLength. */
    bool table_cell;
    /** assert's inspectValue: compact false, no custom inspect, depth 1000, sorted keys, getters. */
    bool assert_value;
} MalNodeInspectOptions;

/** Append util.inspect(value, options); false leaves the thrown completion on the VM. */
bool mal_node_util_inspect_into(
    MalVm *vm, MalTextBuffer *out, MalValue value, const MalNodeInspectOptions *options);

/** ERR_INVALID_ARG_VALUE: "The argument 'name' <reason>. Received ...", the inspected value cut
 * to 128 characters. */
void mal_node_throw_invalid_arg_value(MalVm *vm, const char *name, MalValue value, const char *reason);

/** Append util.formatWithOptions(options, ...args); `colors` forces colored inspection. */
bool mal_node_util_format_into(
    MalVm *vm, MalTextBuffer *out, MalValue options, bool colors, const MalValue *args, i32 argc);
bool mal_node_util_format_single_into(
    MalVm *vm, MalTextBuffer *out, MalValue options, bool colors, const MalValue *args, i32 argc);

MalValue mal_node_util_inspect(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);
MalValue mal_node_util_format(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);
MalValue mal_node_util_format_with_options(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

/** Format URL, URLSearchParams and Headers objects as Node's custom inspectors for them do. */
void mal_node_inspect_register_web_objects(void);

/** Define inspect.custom, inspect.defaultOptions, inspect.styles and inspect.colors on `inspect`. */
void mal_node_inspect_install_tables(MalVm *vm, MalObject *inspect);
