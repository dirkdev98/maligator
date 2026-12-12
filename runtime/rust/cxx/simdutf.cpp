#include "../include/mal_simdutf.h"

#define SIMDUTF_NO_LIBCXX 1
#define SIMDUTF_FEATURE_ASCII 0
#define SIMDUTF_FEATURE_DETECT_ENCODING 0
#define SIMDUTF_FEATURE_LATIN1 0
#define SIMDUTF_FEATURE_UTF16 0
#define SIMDUTF_FEATURE_UTF32 0

// Clang 20 (including Zig 0.15) requires evex512 on the Icelake intrinsics.
#if defined(__clang__) && __clang_major__ == 20 && defined(__x86_64__)
#define SIMDUTF_IMPLEMENTATION_ICELAKE 0
#endif
#include "../../vendor/simdutf/simdutf.cpp"

bool mal_simdutf_validate(const char *input, size_t length) {
    return simdutf::validate_utf8(input, length);
}

size_t mal_simdutf_base64_encode(const char *input, size_t length, bool url, bool padding, char *output) {
    auto options = url
        ? (padding ? simdutf::base64_url_with_padding : simdutf::base64_url)
        : (padding ? simdutf::base64_default : simdutf::base64_default_no_padding);
    return simdutf::binary_to_base64(input, length, output, options);
}

bool mal_simdutf_base64_decode(const uint8_t *input, size_t length, char *output, size_t *capacity) {
    return simdutf::base64_to_binary_safe(reinterpret_cast<const char *>(input), length, output,
        *capacity, simdutf::base64_default_or_url_accept_garbage).error == simdutf::SUCCESS;
}

bool mal_simdutf_base64_decode16(const uint16_t *input, size_t length, char *output, size_t *capacity) {
    // Reject non-ASCII units so Node's low-byte fallback can interpret them.
    return simdutf::base64_to_binary_safe(reinterpret_cast<const char16_t *>(input), length, output,
        *capacity, simdutf::base64_default_or_url).error == simdutf::SUCCESS;
}
