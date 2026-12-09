/*
 * mal_crypto_digest.h - the node:crypto digests beyond the C runtime's MD5, SHA-1 and SHA-2
 * family: SHA-512/t, SHA-3, SHAKE, Keccak, RIPEMD-160, BLAKE2b-512, BLAKE2s-256 and SM3 (Rust
 * backend, Cargo feature `node-crypto`).
 *
 * Contract:
 *   * A hasher lives in a caller-owned slot of MAL_DIGEST_STATE_BYTES bytes, aligned to 16.
 *     It is plain data: the caller may duplicate a slot bytewise and abandon it without a call.
 *   * mal_digest_finish consumes the hasher; the slot needs mal_digest_init before reuse.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define MAL_DIGEST_STATE_BYTES 224

enum {
    MAL_DIGEST_SHA3_224 = 1,
    MAL_DIGEST_SHA3_256 = 2,
    MAL_DIGEST_SHA3_384 = 3,
    MAL_DIGEST_SHA3_512 = 4,
    MAL_DIGEST_SHAKE128 = 5,
    MAL_DIGEST_SHAKE256 = 6,
    MAL_DIGEST_KECCAK_224 = 7,
    MAL_DIGEST_KECCAK_256 = 8,
    MAL_DIGEST_KECCAK_384 = 9,
    MAL_DIGEST_KECCAK_512 = 10,
    MAL_DIGEST_RIPEMD160 = 11,
    MAL_DIGEST_BLAKE2B512 = 12,
    MAL_DIGEST_BLAKE2S256 = 13,
    MAL_DIGEST_SM3 = 14,
    MAL_DIGEST_SHA512_224 = 15,
    MAL_DIGEST_SHA512_256 = 16,
};

bool mal_digest_init(uint32_t algorithm, void *state);
void mal_digest_update(void *state, const uint8_t *data, size_t len);
/* Writes the digest's first `len` bytes, or an XOF's first `len` output bytes. */
void mal_digest_finish(void *state, uint8_t *out, size_t len);

#ifdef __cplusplus
}
#endif
