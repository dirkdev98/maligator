/*
 * mal_crypto_random.h - node:crypto's generator for large random draws (Rust backend,
 * Cargo feature `node-crypto`).
 *
 * A per-thread NIST SP 800-90A CTR_DRBG over AES-256, seeded from mal_host_entropy and
 * reseeded after a bounded output, a bounded time, and in a forked child. It never shares
 * state between threads, so any thread may call it without a lock.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Fills `out[0..length)`. Returns 0, or a positive errno when the host could not supply a
 * seed; `out` then holds no generator output. A zero-length request succeeds untouched. */
int32_t mal_crypto_random_fill(uint8_t *out, size_t length);

#ifdef __cplusplus
}
#endif
