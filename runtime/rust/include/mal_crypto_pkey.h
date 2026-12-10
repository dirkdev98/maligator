/*
 * mal_crypto_pkey.h - RSA, EC (P-256, P-384, P-521, secp256k1), Ed25519 and
 * X25519 keys for node:crypto's asymmetric KeyObjects, Sign/Verify, key
 * agreement and key generation, and for WebCrypto (Rust backend, Cargo feature
 * `node-crypto`).
 *
 * Contract:
 *   * A MalPkey is heap-owned by Rust and reference counted. Every handle a call
 *     returns through `out`, and every mal_pkey_retain, is one owner that releases
 *     it with mal_pkey_free. A handle is immutable once shared, so owners may use it
 *     on different threads at once.
 *   * Pointers are borrowed for one call. Byte outputs use length-probe-then-fill:
 *     a null or too-small buffer returns MAL_PKEY_BUFFER_TOO_SMALL with the
 *     needed size in *written.
 *   * Only the fixed status codes below cross the boundary.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    MAL_PKEY_OK = 0,
    MAL_PKEY_INVALID_KEY = 1,
    MAL_PKEY_UNSUPPORTED = 2,
    /* A legacy encrypted PEM whose DEK-Info names a cipher this host cannot decrypt. */
    MAL_PKEY_UNSUPPORTED_ENCRYPTION = 3,
    MAL_PKEY_BAD_SIGNATURE = 4,
    MAL_PKEY_BUFFER_TOO_SMALL = 5,
    MAL_PKEY_NOT_PRIVATE = 6,
    MAL_PKEY_INVALID_ARGUMENT = 7,
    MAL_PKEY_BAD_DECRYPT = 8,
    MAL_PKEY_PASSPHRASE_REQUIRED = 9,
    /* RSA failures, one per OpenSSL reason node:crypto reports. */
    MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE = 10,
    MAL_PKEY_DATA_TOO_SMALL_FOR_KEY_SIZE = 11,
    MAL_PKEY_DATA_TOO_LARGE_FOR_MODULUS = 12,
    MAL_PKEY_DATA_GREATER_THAN_MOD_LEN = 13,
    MAL_PKEY_DATA_TOO_SMALL = 14,
    MAL_PKEY_OAEP_DECODING_ERROR = 15,
    MAL_PKEY_INVALID_PADDING = 16,
    MAL_PKEY_BLOCK_TYPE_IS_NOT_01 = 17,
    MAL_PKEY_BAD_FIXED_HEADER_DECRYPT = 18,
    MAL_PKEY_NULL_BEFORE_BLOCK_MISSING = 19,
    MAL_PKEY_BAD_PAD_BYTE_COUNT = 20,
    MAL_PKEY_DIGEST_TOO_BIG_FOR_RSA_KEY = 21,
    /* An RSA modulus under 512 bits, OpenSSL's generation minimum. */
    MAL_PKEY_KEY_SIZE_TOO_SMALL = 22,
    /* An rsa-pss key used without PSS, with another hash, a shorter or automatic signing salt
     * length, or for encryption. */
    MAL_PKEY_ILLEGAL_PADDING_MODE = 23,
    MAL_PKEY_DIGEST_NOT_ALLOWED = 24,
    MAL_PKEY_PSS_SALT_TOO_SMALL = 25,
    MAL_PKEY_KEY_TYPE_NOT_SUPPORTED = 26,
    MAL_PKEY_INVALID_SALT_LENGTH = 27,
    /* Legacy PEM headers without `Proc-Type: 4,ENCRYPTED`, or without a `DEK-Info` line after it. */
    MAL_PKEY_PEM_NOT_ENCRYPTED = 28,
    MAL_PKEY_PEM_NOT_DEK_INFO = 29,
};

enum {
    MAL_PKEY_RSA = 1,
    MAL_PKEY_EC_P256 = 2,
    MAL_PKEY_EC_P384 = 3,
    MAL_PKEY_ED25519 = 4,
    MAL_PKEY_EC_P521 = 5,
    MAL_PKEY_EC_SECP256K1 = 6,
    MAL_PKEY_X25519 = 7,
    /* An rsa-pss key: RSA limited to PSS signatures (RFC 4055). */
    MAL_PKEY_RSA_PSS = 8,
};
enum { MAL_PKEY_FORMAT_PEM = 0, MAL_PKEY_FORMAT_DER = 1 };
enum { MAL_PKEY_TYPE_PKCS1 = 1, MAL_PKEY_TYPE_PKCS8 = 2, MAL_PKEY_TYPE_SPKI = 3, MAL_PKEY_TYPE_SEC1 = 4 };
enum {
    MAL_PKEY_HASH_NONE = 0,
    MAL_PKEY_HASH_SHA256 = 1,
    MAL_PKEY_HASH_SHA384 = 2,
    MAL_PKEY_HASH_SHA512 = 3,
    MAL_PKEY_HASH_SHA1 = 4,
    MAL_PKEY_HASH_SHA224 = 5,
};
/* Node's RSA_PKCS1_PADDING, RSA_NO_PADDING, RSA_PKCS1_OAEP_PADDING and RSA_PKCS1_PSS_PADDING values. */
enum { MAL_PKEY_PADDING_PKCS1 = 1, MAL_PKEY_PADDING_NONE = 3, MAL_PKEY_PADDING_OAEP = 4, MAL_PKEY_PADDING_PSS = 6 };
enum { MAL_PKEY_PUBLIC_ENCRYPT = 1, MAL_PKEY_PRIVATE_DECRYPT = 2, MAL_PKEY_PRIVATE_ENCRYPT = 3, MAL_PKEY_PUBLIC_DECRYPT = 4 };

typedef struct MalPkey MalPkey;

/* PEM finds the first key block; a public import also accepts private input. Encrypted PKCS#8
 * and legacy encrypted PEM need the password. A null password is absent; a non-null pointer with
 * zero length is an empty password. */
int32_t mal_pkey_import(const uint8_t *data, size_t len, uint32_t format, uint32_t type, bool private_key,
    const uint8_t *password, size_t password_len, MalPkey **out);
/* Raw JWK components, eight slots: RSA n,e,d,p,q,dp,dq,qi; EC x,y,d; Ed25519/X25519 x,-,d. */
int32_t mal_pkey_import_jwk(uint32_t kind, const uint8_t *const *parts, const size_t *lens, size_t count,
    bool private_key, MalPkey **out);
/* An EC public point in any X9.62 form or a big-endian scalar of at most the field width;
 * an Ed25519/X25519 32-byte public or private key. Private imports derive the public half. */
int32_t mal_pkey_import_raw(uint32_t kind, const uint8_t *data, size_t len, bool private_key, MalPkey **out);
int32_t mal_pkey_generate(uint32_t kind, uint32_t modulus_bits, uint32_t public_exponent, MalPkey **out);
int32_t mal_pkey_public(const MalPkey *key, MalPkey **out);
/* Adds an owner to `key` and returns it. */
MalPkey *mal_pkey_retain(const MalPkey *key);
void mal_pkey_free(MalPkey *key);

uint32_t mal_pkey_kind(const MalPkey *key);
bool mal_pkey_is_private(const MalPkey *key);
uint32_t mal_pkey_modulus_bits(const MalPkey *key);
int32_t mal_pkey_jwk_field(const MalPkey *key, uint32_t field, uint8_t *out, size_t cap, size_t *written);
int32_t mal_pkey_export(const MalPkey *key, uint32_t format, uint32_t type, bool private_key, uint8_t *out,
    size_t cap, size_t *written);
/* Private-key encryption: PKCS#8 as PBES2 with PBKDF2-HMAC-SHA256 in PEM or DER, PKCS#1 and
 * SEC1 as legacy encrypted PEM keyed through EVP_BytesToKey with MD5, as OpenSSL 3 writes them.
 * Each call draws a fresh salt and IV: a length probe and its fill differ in content only. */
enum {
    MAL_PKEY_CIPHER_AES_128_CBC = 1,
    MAL_PKEY_CIPHER_AES_192_CBC = 2,
    MAL_PKEY_CIPHER_AES_256_CBC = 3,
    MAL_PKEY_CIPHER_DES_EDE3_CBC = 4,
};
int32_t mal_pkey_export_encrypted(const MalPkey *key, uint32_t format, uint32_t type, uint32_t cipher,
    const uint8_t *password, size_t password_len, uint8_t *out, size_t cap, size_t *written);
bool mal_pkey_equals(const MalPkey *a, const MalPkey *b);
/* Restricts an rsa-pss key to one hash, MGF1 hash and minimum salt length, which its SPKI and
 * PKCS#8 encodings then carry. MAL_PKEY_INVALID_ARGUMENT once the handle has another owner. */
int32_t mal_pkey_restrict_pss(MalPkey *key, uint32_t hash, uint32_t mgf1_hash, uint32_t salt);
bool mal_pkey_pss_restriction(const MalPkey *key, uint32_t *hash, uint32_t *mgf1_hash, uint32_t *salt);

/* ECDH (the x-coordinate, as wide as the field) or X25519 between a private key and a
 * public key of the same kind: MAL_PKEY_INVALID_ARGUMENT for different kinds, and
 * MAL_PKEY_INVALID_KEY for an all-zero X25519 result. */
int32_t mal_pkey_derive(const MalPkey *private_key, const MalPkey *public_key, uint8_t *out, size_t cap,
    size_t *written);

/* `pss_salt` is an explicit PSS salt length or one of Node's sentinels: -1 for the digest length,
 * -2 for the longest salt the key allows when signing and for a recovered length when verifying. */
int32_t mal_pkey_sign(const MalPkey *key, uint32_t hash, uint32_t padding, int32_t pss_salt, bool p1363,
    const uint8_t *message, size_t message_len, uint8_t *out, size_t cap, size_t *written);
int32_t mal_pkey_verify(const MalPkey *key, uint32_t hash, uint32_t padding, int32_t pss_salt, bool p1363,
    const uint8_t *message, size_t message_len, const uint8_t *sig, size_t sig_len);

/* node:crypto's publicEncrypt, privateDecrypt, privateEncrypt and publicDecrypt on an RSA key; a
 * public operation also takes a private key. `oaep_hash` and the label apply to OAEP padding.
 * Every padding but OAEP and PKCS#1 v1.5 decryption is deterministic. The output is at most the
 * modulus length, so a buffer of (mal_pkey_modulus_bits + 7) / 8 bytes always suffices; a
 * non-RSA key is MAL_PKEY_UNSUPPORTED. PKCS#1 v1.5 decryption never reports bad padding: it
 * returns a synthetic message (implicit rejection, as OpenSSL does). */
int32_t mal_pkey_rsa_crypt(const MalPkey *key, uint32_t operation, uint32_t padding, uint32_t oaep_hash,
    const uint8_t *label, size_t label_len, const uint8_t *input, size_t input_len, uint8_t *out, size_t cap,
    size_t *written);

#ifdef __cplusplus
}
#endif
