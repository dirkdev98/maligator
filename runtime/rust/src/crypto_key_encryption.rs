//! Password-based private-key encryption as OpenSSL 3 writes and reads it for
//! node:crypto: PKCS#8 PBES2 (PBKDF2-HMAC-SHA256 with 2048 iterations and a
//! 16-byte salt, over a CBC cipher) and the legacy RFC 1421 PEM encryption of
//! PKCS#1 and SEC1 keys (`Proc-Type: 4,ENCRYPTED` and `DEK-Info` headers, keyed
//! through EVP_BytesToKey with MD5, one round and the IV's first eight bytes as
//! salt). PBES2 decryption stays with the `pkcs8` crate in `crypto_pkey`.

use alloc::{format, vec, vec::Vec};
use cbc::cipher::block_padding::Pkcs7;
use cbc::cipher::{
    BlockCipherDecrypt, BlockCipherEncrypt, BlockModeDecrypt, BlockModeEncrypt, KeyInit, KeyIvInit,
};
use md5::{Digest, Md5};
use pkcs8::der::Encode;
use pkcs8::pkcs5::pbes2;
use zeroize::Zeroizing;

use crate::crypto_pkey::{
    seq, tlv, MAL_PKEY_BAD_DECRYPT, MAL_PKEY_INVALID_ARGUMENT, MAL_PKEY_INVALID_KEY,
    MAL_PKEY_PASSPHRASE_REQUIRED, MAL_PKEY_PEM_NOT_DEK_INFO, MAL_PKEY_PEM_NOT_ENCRYPTED,
    MAL_PKEY_UNSUPPORTED_ENCRYPTION,
};

pub const CIPHER_AES_128_CBC: u32 = 1;
pub const CIPHER_AES_192_CBC: u32 = 2;
pub const CIPHER_AES_256_CBC: u32 = 3;
pub const CIPHER_DES_EDE3_CBC: u32 = 4;

/// OpenSSL 3's PKCS5_DEFAULT_ITER and PBES2 salt length.
const PBKDF2_ITERATIONS: u32 = 2048;
const PBKDF2_SALT_LEN: usize = 16;

/// The key and IV lengths of a cipher code, or `None` for an unknown code.
fn cipher_lengths(cipher: u32) -> Option<(usize, usize)> {
    match cipher {
        CIPHER_AES_128_CBC => Some((16, 16)),
        CIPHER_AES_192_CBC => Some((24, 16)),
        CIPHER_AES_256_CBC => Some((32, 16)),
        CIPHER_DES_EDE3_CBC => Some((24, 8)),
        _ => None,
    }
}

/// The DEK-Info name OpenSSL writes for a cipher code.
fn dek_name(cipher: u32) -> &'static str {
    match cipher {
        CIPHER_AES_128_CBC => "AES-128-CBC",
        CIPHER_AES_192_CBC => "AES-192-CBC",
        CIPHER_AES_256_CBC => "AES-256-CBC",
        _ => "DES-EDE3-CBC",
    }
}

/// OpenSSL looks DEK-Info names up case-insensitively, aliases included.
fn dek_cipher(name: &[u8]) -> Option<u32> {
    const NAMES: &[(&[u8], u32)] = &[
        (b"aes-128-cbc", CIPHER_AES_128_CBC),
        (b"aes128", CIPHER_AES_128_CBC),
        (b"aes-192-cbc", CIPHER_AES_192_CBC),
        (b"aes192", CIPHER_AES_192_CBC),
        (b"aes-256-cbc", CIPHER_AES_256_CBC),
        (b"aes256", CIPHER_AES_256_CBC),
        (b"des-ede3-cbc", CIPHER_DES_EDE3_CBC),
        (b"des3", CIPHER_DES_EDE3_CBC),
    ];
    NAMES
        .iter()
        .find(|(known, _)| known.eq_ignore_ascii_case(name))
        .map(|&(_, cipher)| cipher)
}

fn cbc_encrypt_with<C: BlockCipherEncrypt + KeyInit>(
    key: &[u8],
    iv: &[u8],
    plain: &[u8],
) -> Result<Vec<u8>, i32> {
    let encryptor =
        cbc::Encryptor::<C>::new_from_slices(key, iv).map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?;
    let block = C::block_size();
    let mut buffer = vec![0u8; (plain.len() / block + 1) * block];
    buffer[..plain.len()].copy_from_slice(plain);
    let length = encryptor
        .encrypt_padded::<Pkcs7>(&mut buffer, plain.len())
        .map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?
        .len();
    buffer.truncate(length);
    Ok(buffer)
}

fn cbc_decrypt_with<C: BlockCipherDecrypt + KeyInit>(
    key: &[u8],
    iv: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>, i32> {
    let decryptor =
        cbc::Decryptor::<C>::new_from_slices(key, iv).map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?;
    let mut buffer = ciphertext.to_vec();
    let length = decryptor
        .decrypt_padded::<Pkcs7>(&mut buffer)
        .map_err(|_| MAL_PKEY_BAD_DECRYPT)?
        .len();
    buffer.truncate(length);
    Ok(buffer)
}

fn cbc_encrypt(cipher: u32, key: &[u8], iv: &[u8], plain: &[u8]) -> Result<Vec<u8>, i32> {
    match cipher {
        CIPHER_AES_128_CBC => cbc_encrypt_with::<aes::Aes128>(key, iv, plain),
        CIPHER_AES_192_CBC => cbc_encrypt_with::<aes::Aes192>(key, iv, plain),
        CIPHER_AES_256_CBC => cbc_encrypt_with::<aes::Aes256>(key, iv, plain),
        _ => cbc_encrypt_with::<des::TdesEde3>(key, iv, plain),
    }
}

fn cbc_decrypt(cipher: u32, key: &[u8], iv: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, i32> {
    match cipher {
        CIPHER_AES_128_CBC => cbc_decrypt_with::<aes::Aes128>(key, iv, ciphertext),
        CIPHER_AES_192_CBC => cbc_decrypt_with::<aes::Aes192>(key, iv, ciphertext),
        CIPHER_AES_256_CBC => cbc_decrypt_with::<aes::Aes256>(key, iv, ciphertext),
        _ => cbc_decrypt_with::<des::TdesEde3>(key, iv, ciphertext),
    }
}

/// EVP_BytesToKey(cipher, MD5, salt, password, 1): D_i = MD5(D_{i-1} || password || salt).
fn bytes_to_key(password: &[u8], salt: &[u8], length: usize) -> Zeroizing<Vec<u8>> {
    let mut key = Zeroizing::new(Vec::with_capacity(length + 16));
    let mut previous: Option<[u8; 16]> = None;
    while key.len() < length {
        let mut md5 = Md5::new();
        if let Some(block) = previous {
            md5.update(block);
        }
        md5.update(password);
        md5.update(salt);
        let block: [u8; 16] = md5.finalize().into();
        key.extend_from_slice(&block);
        previous = Some(block);
    }
    key.truncate(length);
    key
}

fn hex_value(digit: u8) -> Option<u8> {
    match digit {
        b'0'..=b'9' => Some(digit - b'0'),
        b'a'..=b'f' => Some(digit - b'a' + 10),
        b'A'..=b'F' => Some(digit - b'A' + 10),
        _ => None,
    }
}

fn trim(mut text: &[u8]) -> &[u8] {
    while let [b' ' | b'\t' | b'\r', rest @ ..] = text {
        text = rest;
    }
    while let [rest @ .., b' ' | b'\t' | b'\r'] = text {
        text = rest;
    }
    text
}

/// Splits a PEM body into its header lines and its base64 payload, which follows the
/// first blank line.
pub fn split_headers(body: &[u8]) -> (&[u8], &[u8]) {
    let mut offset = 0;
    let mut seen_header = false;
    for line in body.split(|&byte| byte == b'\n') {
        let end = offset + line.len() + 1;
        if trim(line).is_empty() {
            if seen_header {
                return (&body[..offset], body.get(end..).unwrap_or(&[]));
            }
        } else {
            seen_header = true;
        }
        offset = end;
    }
    (body, &[])
}

/// Decrypts a legacy encrypted PEM payload in the order OpenSSL's PEM_get_EVP_CIPHER_INFO
/// and PEM_do_header check it: the Proc-Type, the DEK-Info cipher and IV, then the password.
pub fn legacy_decrypt(
    headers: &[u8],
    ciphertext: &[u8],
    password: Option<&[u8]>,
) -> Result<Zeroizing<Vec<u8>>, i32> {
    let mut lines = headers
        .split(|&byte| byte == b'\n')
        .map(trim)
        .filter(|line| !line.is_empty());
    let proc_type = lines.next().unwrap_or(&[]);
    let Some(value) = proc_type.strip_prefix(b"Proc-Type:") else {
        return Err(MAL_PKEY_PEM_NOT_ENCRYPTED);
    };
    if trim(value) != b"4,ENCRYPTED" {
        return Err(MAL_PKEY_PEM_NOT_ENCRYPTED);
    }
    let Some(dek) = lines.next().and_then(|line| line.strip_prefix(b"DEK-Info:")) else {
        return Err(MAL_PKEY_PEM_NOT_DEK_INFO);
    };
    let dek = trim(dek);
    let comma = dek.iter().position(|&byte| byte == b',').unwrap_or(dek.len());
    let cipher = dek_cipher(&dek[..comma]).ok_or(MAL_PKEY_UNSUPPORTED_ENCRYPTION)?;
    let (key_len, iv_len) = cipher_lengths(cipher).ok_or(MAL_PKEY_UNSUPPORTED_ENCRYPTION)?;
    let hex = dek.get(comma + 1..).unwrap_or(&[]);
    if hex.len() < iv_len * 2 {
        return Err(MAL_PKEY_INVALID_KEY);
    }
    let mut iv = vec![0u8; iv_len];
    for (index, byte) in iv.iter_mut().enumerate() {
        let high = hex_value(hex[index * 2]).ok_or(MAL_PKEY_INVALID_KEY)?;
        let low = hex_value(hex[index * 2 + 1]).ok_or(MAL_PKEY_INVALID_KEY)?;
        *byte = high << 4 | low;
    }
    let password = password.ok_or(MAL_PKEY_PASSPHRASE_REQUIRED)?;
    let key = bytes_to_key(password, &iv[..8], key_len);
    cbc_decrypt(cipher, &key, &iv, ciphertext).map(Zeroizing::new)
}

fn random(length: usize) -> Result<Vec<u8>, i32> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = vec![0u8; length];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?;
    Ok(bytes)
}

/// A legacy encrypted PEM's header lines (through the blank line) and its ciphertext.
pub fn legacy_encrypt(
    cipher: u32,
    password: &[u8],
    der: &[u8],
) -> Result<(alloc::string::String, Vec<u8>), i32> {
    let (key_len, iv_len) = cipher_lengths(cipher).ok_or(MAL_PKEY_INVALID_ARGUMENT)?;
    let iv = random(iv_len)?;
    let key = bytes_to_key(password, &iv[..8], key_len);
    let mut hex = alloc::string::String::with_capacity(iv_len * 2);
    for byte in &iv {
        hex.push_str(&format!("{byte:02X}"));
    }
    let headers = format!("Proc-Type: 4,ENCRYPTED\nDEK-Info: {},{hex}\n\n", dek_name(cipher));
    Ok((headers, cbc_encrypt(cipher, &key, &iv, der)?))
}

/// An EncryptedPrivateKeyInfo over `der` (a PrivateKeyInfo), with fresh salt and IV.
pub fn pbes2_encrypt(cipher: u32, password: &[u8], der: &[u8]) -> Result<Vec<u8>, i32> {
    let (_, iv_len) = cipher_lengths(cipher).ok_or(MAL_PKEY_INVALID_ARGUMENT)?;
    let salt = random(PBKDF2_SALT_LEN)?;
    let iv = random(iv_len)?;
    let kdf = pbes2::Pbkdf2Params::hmac_sha256(PBKDF2_ITERATIONS, &salt)
        .map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?
        .into();
    let encryption = if cipher == CIPHER_DES_EDE3_CBC {
        pbes2::EncryptionScheme::DesEde3Cbc {
            iv: iv.as_slice().try_into().map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?,
        }
    } else {
        let iv: [u8; 16] = iv.as_slice().try_into().map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?;
        match cipher {
            CIPHER_AES_128_CBC => pbes2::EncryptionScheme::Aes128Cbc { iv },
            CIPHER_AES_192_CBC => pbes2::EncryptionScheme::Aes192Cbc { iv },
            _ => pbes2::EncryptionScheme::Aes256Cbc { iv },
        }
    };
    let params = pbes2::Parameters { kdf, encryption };
    let ciphertext = params
        .encrypt(password, der)
        .map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?;
    let algorithm = pkcs8::pkcs5::EncryptionScheme::from(params)
        .to_der()
        .map_err(|_| MAL_PKEY_INVALID_ARGUMENT)?;
    Ok(seq(&[&algorithm, &tlv(0x04, &ciphertext)]))
}

