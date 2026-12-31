#pragma once

#include "./defaults.h"
#include "intrinsics.h"

#define MAL_JSON_CIRCULAR_HEADLINE "Converting circular structure to JSON"

/** Create the JSON namespace object with stringify and parse. */
void mal_builtin_json_install(MalVm *vm);

/** Parse text with the intrinsic JSON parser, without observing JSON.parse mutations. */
MalValue mal_builtin_json_parse_intrinsic(MalVm *vm, MalValue text);

bool mal_builtin_json_project(MalVm *vm, MalValue callee, MalValue text,
    const u8 *recipe, usize length, MalValue *fields, usize capacity);

MalValue mal_builtin_json_stringify_intrinsic(MalVm *vm, MalValue value);
