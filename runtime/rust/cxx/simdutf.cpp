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

#if !SIMDUTF_SINGLE_IMPLEMENTATION
#include <pthread.h>
#endif

static inline void select_supported_backend() {
#if !SIMDUTF_SINGLE_IMPLEMENTATION
    // Upstream's first-use dispatcher accepts an unchecked backend name from
    // the environment. Every codec must run on an ISA supported by this CPU.
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    pthread_once(&once, [] {
        simdutf::get_active_implementation() = simdutf::get_available_implementations().detect_best_supported();
    });
#endif
}

bool mal_simdutf_validate(const char *input, size_t length) {
    select_supported_backend();
    return simdutf::validate_utf8(input, length);
}

size_t mal_simdutf_base64_encode(const char *input, size_t length, bool url, bool padding, char *output) {
    select_supported_backend();
    auto options = url
        ? (padding ? simdutf::base64_url_with_padding : simdutf::base64_url)
        : (padding ? simdutf::base64_default : simdutf::base64_default_no_padding);
    return simdutf::binary_to_base64(input, length, output, options);
}

bool mal_simdutf_base64_decode(const uint8_t *input, size_t length, char *output, size_t *capacity) {
    select_supported_backend();
    return simdutf::base64_to_binary_safe(reinterpret_cast<const char *>(input), length, output,
        *capacity, simdutf::base64_default_or_url_accept_garbage).error == simdutf::SUCCESS;
}

bool mal_simdutf_base64_decode16(const uint16_t *input, size_t length, char *output, size_t *capacity) {
    select_supported_backend();
    // Reject non-ASCII units so Node's low-byte fallback can interpret them.
    return simdutf::base64_to_binary_safe(reinterpret_cast<const char16_t *>(input), length, output,
        *capacity, simdutf::base64_default_or_url).error == simdutf::SUCCESS;
}

bool mal_simdutf_from_base64(const void *units, bool latin1, size_t length, bool url,
    MalB64LastChunk tail, char *output, size_t *written) {
    select_supported_backend();
    auto options = url ? simdutf::base64_url : simdutf::base64_default;
    auto mode = tail == MAL_B64_STOP ? simdutf::stop_before_partial
        : tail == MAL_B64_STRICT ? simdutf::strict : simdutf::loose;
    auto result = latin1
        ? simdutf::base64_to_binary(static_cast<const char *>(units), length, output, options, mode)
        : simdutf::base64_to_binary(static_cast<const char16_t *>(units), length, output, options, mode);
    *written = result.count;
    return result.error == simdutf::SUCCESS;
}
