/*
 * mal_crypto_digest.h - every node:crypto digest except MD5, which the C runtime keeps
 * (Rust backend, Cargo feature `node-crypto`).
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
    MAL_DIGEST_SHA1 = 17,
    MAL_DIGEST_SHA224 = 18,
    MAL_DIGEST_SHA256 = 19,
    MAL_DIGEST_SHA384 = 20,
    MAL_DIGEST_SHA512 = 21,
    /* The MD5 and SHA-1 digests concatenated (36 bytes), as TLS 1.0 signs. */
    MAL_DIGEST_MD5_SHA1 = 22,
};

/* SHA-1 and SHA-2 only; init returns false for any other algorithm. A program that calls
 * only these links none of the other hashers. */
bool mal_digest_init(uint32_t algorithm, void *state);
void mal_digest_update(void *state, const uint8_t *data, size_t len);
/* Writes the digest's first `len` bytes. */
void mal_digest_finish(void *state, uint8_t *out, size_t len);

/* Every other algorithm, under the same slot contract. */
bool mal_digest_extra_init(uint32_t algorithm, void *state);
void mal_digest_extra_update(void *state, const uint8_t *data, size_t len);
/* Writes the digest's first `len` bytes, or an XOF's first `len` output bytes. */
void mal_digest_extra_finish(void *state, uint8_t *out, size_t len);

#ifdef __cplusplus
}
#endif
