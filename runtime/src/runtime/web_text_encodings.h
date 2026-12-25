#pragma once

#include "builtin_data_view.h"

/* The Encoding Standard's single-byte encodings, which keep no state between chunks. */

/* The encoding a trimmed label names, or -1. */
int mal_single_byte_encoding_find(const c16 *label, usize length);

MalString *mal_single_byte_encoding_name(MalVm *vm, u8 encoding);

/* Decodes the bytes of `span`, whose buffer the caller keeps alive. `had_error` reports a
 * byte without a code point, which decodes to U+FFFD. Null with a pending throw. */
MalString *mal_single_byte_decode(MalVm *vm, u8 encoding, const MalBufferSourceSpan *span, bool *had_error);
