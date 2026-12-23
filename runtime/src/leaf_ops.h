#pragma once

#include "./defaults.h"
#include "builtin_string.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "proxy_object.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

/*
 * Operations a generated leaf fast path finishes without collecting, calling
 * JavaScript, throwing or polling. Each answers exactly as the full operation
 * would, or returns false without writing `out` so the full entry, which runs
 * the operation with its effects, takes over from the original arguments.
 */
