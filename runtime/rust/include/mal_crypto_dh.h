/*
 * mal_crypto_dh.h - finite-field Diffie-Hellman for node:crypto's DiffieHellman and
 * DiffieHellmanGroup, and the prime test and search behind checkPrime and generatePrime
 * (Rust backend, Cargo feature `node-crypto`).
 *
 * Contract:
 *   * Integers are unsigned big-endian bytes; leading zeros are allowed.
 *   * Pointers are borrowed for one call. Only the status codes below cross the boundary.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    MAL_DH_OK = 0,
    MAL_DH_INVALID = 1,
    MAL_DH_BUFFER_TOO_SMALL = 2,
    MAL_DH_ENTROPY = 3,
    MAL_PRIME_BITS_TOO_SMALL = 4,
    MAL_PRIME_DIV_BY_ZERO = 5,
};

/* Node's groups in index order: modp1, modp2, modp5, modp14, modp15, modp16, modp17, modp18.
 * Writes the prime (at most 1024 bytes). */
int32_t mal_dh_group_prime(uint32_t index, uint8_t *out, size_t out_cap, size_t *written);
/* OpenSSL 3's DH_check codes for (prime, generator), which Node reports as verifyError. */
int32_t mal_dh_check(const uint8_t *prime, size_t prime_len, const uint8_t *generator, size_t generator_len);
/* A `bits`-bit safe prime suited to `generator`, written as exactly (bits + 7) / 8 bytes. */
int32_t mal_dh_generate_prime(uint32_t bits, uint32_t generator, uint8_t *out, size_t out_len);
/* A random private key for (prime, generator); `out_cap` of the prime's length suffices. */
int32_t mal_dh_generate_private(const uint8_t *prime, size_t prime_len, const uint8_t *generator,
    size_t generator_len, uint8_t *out, size_t out_cap, size_t *written);
/* out = base^exponent mod prime, padded to prime_len bytes; MAL_DH_INVALID for an even prime. */
int32_t mal_dh_mod_exp(const uint8_t *prime, size_t prime_len, const uint8_t *base, size_t base_len,
    const uint8_t *exponent, size_t exponent_len, uint8_t *out);
/* 1 when the candidate is prime (Baillie-PSW), else 0. */
int32_t mal_prime_check(const uint8_t *candidate, size_t candidate_len);
/*
 * A prime as OpenSSL's BN_generate_prime_ex2 makes it: `bits` long with the top two bits set, or with `has_add`
 * congruent to rem (mod add), rem defaulting to 1 (3 when safe). A safe prime p also has (p - 1) / 2 prime.
 * `out_cap` must be at least bits / 8 + 1; the result's length goes to `written`. Never returns when the
 * residue class holds no prime of that size, as OpenSSL doesn't either.
 */
int32_t mal_prime_generate(uint32_t bits, bool safe, const uint8_t *add, size_t add_len, bool has_add,
    const uint8_t *rem, size_t rem_len, bool has_rem, uint8_t *out, size_t out_cap, size_t *written);

#ifdef __cplusplus
}
#endif
