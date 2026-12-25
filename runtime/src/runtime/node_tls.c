// Portions derived from Node.js lib/tls.js, lib/_tls_wrap.js (MIT); see THIRD_PARTY_NOTICES.md.
#include "node_tls.h"
#include "node_crypto.h"

#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "array_object.h"
#include "ascii.h"
#include "builtin_data_view.h"
#include "builtin_object.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "mal_tls.h"
#include "node_module.h"
#include "node_net.h"
#include "node_http.h"
#include "object.h"
#include "object_ops.h"
#include "posix_fs.h"
#include "tcp.h"
#include "text_buffer.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm_ops.h"

#define TLS_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

static bool node_tls_get(
    MalVm *vm, MalValue object, const char *name, MalValue *out) {
    return mal_vm_get_property(
        vm, object, mal_intrinsic_string_key(vm, (const byte *) name), out);
}

static bool node_tls_utf8(
    MalVm *vm, MalValue value, byte **bytes, usize *length) {
    if (!mal_value_is_string(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "TLS string option must be a string");
        return false;
    }
    *bytes = mal_string_to_utf8(mal_value_to_string(value), length);
    if (*bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    return true;
}

/*
 * Options this connector does not implement. Accepting one silently would be
 * the worst outcome available: every name below either supplies a credential,
 * chooses what is trusted, or constrains the negotiation, so ignoring it
 * downgrades a connection the caller believes it has configured. Refusing is
 * the only answer that cannot be mistaken for success.
 */
static const char *const NODE_TLS_UNSUPPORTED_OPTIONS[] = {
    "clientCertEngine", "privateKeyEngine",
    "crl", "dhparam", "sessionIdContext", "requestOCSP", "psk", "pskCallback",
};

bool mal_node_tls_private_key(MalVm *vm, MalValue options, MalValue *key) {
    MalValue roots[] = {options, *key, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = node_tls_get(vm, roots[0], "passphrase", &roots[2]);
    if (ok && !mal_value_is_nil(roots[1]) && !mal_value_is_nil(roots[2])) {
        if (!mal_value_is_string(roots[2])) {
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The options.passphrase property must be of type string", "ERR_INVALID_ARG_TYPE");
            ok = false;
        } else {
            roots[1] = mal_node_crypto_private_key_pem(vm, roots[1], roots[2]);
            ok = vm->completion.kind != MAL_COMPLETION_THROW;
        }
    }
    if (ok) *key = roots[1];
    mal_gc_unroot(&root);
    return ok;
}

static bool node_tls_reject_unsupported(MalVm *vm, MalValue options) {
    for (usize i = 0; i < countof(NODE_TLS_UNSUPPORTED_OPTIONS); i++) {
        MalValue value;
        if (!node_tls_get(vm, options, NODE_TLS_UNSUPPORTED_OPTIONS[i], &value)) {
            return false;
        }
        if (mal_value_is_undefined(value)) continue;
        char message[160];
        snprintf(message, sizeof(message),
                 "tls.connect: the \"%s\" option is not supported",
                 NODE_TLS_UNSUPPORTED_OPTIONS[i]);
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) message);
        return false;
    }
    return true;
}

static MalValue node_tls_string(MalVm *vm, const char *text, usize length);

/*
 * Negotiation options travel as one string so a context can carry them: four hex digits
 * each for the minimum and maximum version, the cipher-order flag ('0', '1'), a flag for
 * whether `sigalgs` is set, then the cipher, group and sigalgs lists separated by NULs.
 * OpenSSL reads each list as a C string, so a NUL inside one ends it there as well.
 */
static const struct {
const char *name;
const char *value;
} node_tls_defaults[] = {
    {"DEFAULT_MIN_VERSION", "TLSv1.2"},
    {"DEFAULT_MAX_VERSION", "TLSv1.3"},
    {"DEFAULT_ECDH_CURVE", "auto"},
    // Node 26's list verbatim: callers extend it, and the cipher-string parser keeps the
    // suites rustls implements in the order this list gives them.
    {"DEFAULT_CIPHERS",
        "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:"
        "ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:"
        "ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:"
        "DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:"
        "DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA"},
};

/* The live tls.DEFAULT_* value, or its initial value before node:tls is installed. */
static bool node_tls_default(MalVm *vm, const char *name, MalValue *out) {
    MalValue module = vm->intrinsics[MAL_INTRINSIC_NODE_TLS_MODULE];
    if (mal_value_is_object(module)) return node_tls_get(vm, module, name, out);
    for (usize i = 0; i < countof(node_tls_defaults); i++) {
        if (strcmp(node_tls_defaults[i].name, name) == 0) {
            *out = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) node_tls_defaults[i].value));
            return true;
        }
    }
    *out = mal_value_new_undefined();
    return true;
}

enum { NODE_TLS_POLICY_HEADER = 10 };

bool mal_node_tls_policy_decode(const byte *bytes, usize length, MalTlsPolicy *policy) {
    if (length < NODE_TLS_POLICY_HEADER) return false;
    char header[NODE_TLS_POLICY_HEADER + 1];
    memcpy(header, bytes, NODE_TLS_POLICY_HEADER);
    header[NODE_TLS_POLICY_HEADER] = '\0';
    unsigned min = 0, max = 0;
    if (sscanf(header, "%4x%4x", &min, &max) != 2) return false;
    const byte *lists[3] = {bytes + NODE_TLS_POLICY_HEADER, nullptr, nullptr};
    usize lengths[3] = {0, 0, 0};
    const byte *end = bytes + length;
    for (usize i = 0; i < 3; i++) {
        if (lists[i] == nullptr) return false;
        const byte *stop = memchr(lists[i], '\0', (usize) (end - lists[i]));
        lengths[i] = (usize) ((stop == nullptr ? end : stop) - lists[i]);
        if (i < 2) lists[i + 1] = stop == nullptr ? nullptr : stop + 1;
    }
    *policy = (MalTlsPolicy) {
        .min_version = (uint16_t) min, .max_version = (uint16_t) max,
        .ciphers = lists[0], .ciphers_len = lengths[0],
        .groups = lists[1], .groups_len = lengths[1],
        .sigalgs = header[9] == '1' ? lists[2] : nullptr, .sigalgs_len = lengths[2],
        .honor_cipher_order = header[8] == '1' ? 1 : header[8] == '0' ? 0 : -1,
    };
    return true;
}

// The %j rendering of lib/internal/errors.js for a rejected version or method value.
static bool node_tls_json(MalVm *vm, MalValue value, char *out, usize capacity) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    usize length = 0;
    byte *utf8 = mal_string_to_utf8(string, &length);
    if (utf8 == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    snprintf(out, capacity, mal_value_is_string(value) ? "\"%.*s\"" : "%.*s", (int) length, (const char *) utf8);
    free(utf8);
    return true;
}

// lib/_tls_common.js toV().
static bool node_tls_version(MalVm *vm, MalValue value, const char *which, u16 *out) {
    static const struct {
        const char *name;
        u16 version;
    } versions[] = {{"TLSv1", 0x0301}, {"TLSv1.1", 0x0302}, {"TLSv1.2", 0x0303}, {"TLSv1.3", 0x0304}};
    for (usize i = 0; mal_value_is_string(value) && i < countof(versions); i++) {
        if (mal_string_equals_ascii(mal_value_to_string(value), versions[i].name)) {
            *out = versions[i].version;
            return true;
        }
    }
    char shown[160], message[256];
    if (!node_tls_json(vm, value, shown, sizeof shown)) return false;
    snprintf(message, sizeof message, "%s is not a valid %s TLS protocol version", shown, which);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_TLS_INVALID_PROTOCOL_VERSION");
    return false;
}

// SecureContext::Init's secureProtocol table; 0xffff keeps the bound minVersion/maxVersion chose.
static bool node_tls_secure_protocol(MalVm *vm, MalValue method, u16 *min, u16 *max) {
    if (!mal_value_is_string(method)) return true;
    static const struct {
        const char *prefix;
        u16 min;
        u16 max;
    } methods[] = {
        {"SSLv23", 0xffff, 0x0303}, {"TLS", 0, 0x0304}, {"TLSv1", 0x0301, 0x0301},
        {"TLSv1_1", 0x0302, 0x0302}, {"TLSv1_2", 0x0303, 0x0303},
    };
    static const char *const suffixes[] = {"_method", "_server_method", "_client_method"};
    MalString *name = mal_value_to_string(method);
    char candidate[32];
    for (usize i = 0; i < countof(methods); i++) {
        for (usize j = 0; j < countof(suffixes); j++) {
            snprintf(candidate, sizeof candidate, "%s%s", methods[i].prefix, suffixes[j]);
            if (!mal_string_equals_ascii(name, candidate)) continue;
            if (methods[i].min != 0xffff) *min = methods[i].min;
            *max = methods[i].max;
            return true;
        }
    }
    char message[200];
    const char *disabled = nullptr;
    for (usize j = 0; j < countof(suffixes); j++) {
        snprintf(candidate, sizeof candidate, "SSLv2%s", suffixes[j]);
        if (mal_string_equals_ascii(name, candidate)) disabled = "SSLv2 methods disabled";
        snprintf(candidate, sizeof candidate, "SSLv3%s", suffixes[j]);
        if (mal_string_equals_ascii(name, candidate)) disabled = "SSLv3 methods disabled";
    }
    if (disabled != nullptr) {
        snprintf(message, sizeof message, "%s", disabled);
    } else {
        usize length = 0;
        byte *utf8 = mal_string_to_utf8(name, &length);
        if (utf8 == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        snprintf(message, sizeof message, "Unknown method: %.*s", (int) length, (const char *) utf8);
        free(utf8);
    }
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_TLS_INVALID_PROTOCOL_METHOD");
    return false;
}

static bool node_tls_policy_string(MalVm *vm, MalValue options, const char *name, MalValue fallback,
    MalValue *out) {
    char label[48];
    snprintf(label, sizeof label, "options.%s", name);
    if (!node_tls_get(vm, options, name, out)) return false;
    if (mal_value_is_nil(*out)) {
        *out = fallback;
        return true;
    }
    if (!mal_value_is_string(*out)) {
        mal_node_throw_invalid_arg_type(vm, label, "of type string", *out);
        return false;
    }
    return true;
}

static bool node_tls_throw_policy_error(MalVm *vm, int status) {
    switch (status) {
        case MAL_TLS_STATUS_NO_CIPHER_MATCH:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "error:0A0000B9:SSL routines::no cipher match", "ERR_SSL_NO_CIPHER_MATCH");
            return true;
        case MAL_TLS_STATUS_BAD_CURVE:
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to set ECDH curve",
                "ERR_CRYPTO_OPERATION_FAILED");
            return true;
        case MAL_TLS_STATUS_BAD_SIGALGS:
            // OpenSSL queues no reason for a bad sigalgs list, and Node reports exactly that.
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "error:00000000:lib(0)::reason(0)");
            return true;
        default:
            return false;
    }
}

/*
 * Node's createSecureContext negotiation options as an encoded policy, validated as Node
 * validates them. Defaults come from the live tls.DEFAULT_* values. `server` marks a
 * tls.Server's own context, which prefers its own cipher order by default. A bare context
 * keeps an unsatisfiable version range for the handshake to report, as OpenSSL does; a
 * server cannot fail each handshake that way on rustls, so it refuses the range up front.
 */
static bool node_tls_policy(MalVm *vm, MalValue options, bool server, MalValue *out) {
    // [0] options [1] secureProtocol [2] min [3] max [4] ciphers [5] ecdhCurve [6] sigalgs [7] scratch
    MalValue roots[8] = {options};
    for (usize i = 1; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    byte *lists[3] = {nullptr, nullptr, nullptr};
    usize lengths[3] = {0, 0, 0};
    byte *encoded = nullptr;
    bool object = mal_value_is_object(roots[0]);
    if (object && (!node_tls_get(vm, roots[0], "secureProtocol", &roots[1])
        || !node_tls_get(vm, roots[0], "minVersion", &roots[2]) || !node_tls_get(vm, roots[0], "maxVersion", &roots[3])))
        goto done;
    if (mal_value_is_truthy(roots[1])) {
        for (usize i = 2; i <= 3; i++) {
            if (mal_value_is_nil(roots[i])) continue;
            char version[160], method[160], message[400];
            if (!node_tls_json(vm, roots[i], version, sizeof version) || !node_tls_json(vm, roots[1], method, sizeof method))
                goto done;
            snprintf(message, sizeof message, "TLS protocol version %s conflicts with secureProtocol %s", version, method);
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_TLS_PROTOCOL_VERSION_CONFLICT");
            goto done;
        }
    }
    if ((mal_value_is_nil(roots[2]) && !node_tls_default(vm, "DEFAULT_MIN_VERSION", &roots[2]))
        || (mal_value_is_nil(roots[3]) && !node_tls_default(vm, "DEFAULT_MAX_VERSION", &roots[3])))
        goto done;
    u16 min = 0, max = 0;
    if (!node_tls_version(vm, roots[2], "minimum", &min) || !node_tls_version(vm, roots[3], "maximum", &max)
        || (mal_value_is_truthy(roots[1]) && !node_tls_secure_protocol(vm, roots[1], &min, &max)))
        goto done;
    if (!node_tls_default(vm, "DEFAULT_CIPHERS", &roots[7])
        || (object && !node_tls_policy_string(vm, roots[0], "ciphers", roots[7], &roots[4]))
        || !node_tls_default(vm, "DEFAULT_ECDH_CURVE", &roots[7])
        || (object && !node_tls_policy_string(vm, roots[0], "ecdhCurve", roots[7], &roots[5]))
        || (object && !node_tls_policy_string(vm, roots[0], "sigalgs", mal_value_new_undefined(), &roots[6])))
        goto done;
    if (!object) {
        if (!node_tls_default(vm, "DEFAULT_CIPHERS", &roots[4]) || !node_tls_default(vm, "DEFAULT_ECDH_CURVE", &roots[5]))
            goto done;
    }
    if (mal_value_is_string(roots[4]) && mal_string_length(mal_value_to_string(roots[4])) == 0
        && !node_tls_default(vm, "DEFAULT_CIPHERS", &roots[4]))
        goto done;
    for (usize i = 0; i < 3; i++) {
        MalValue value = roots[4 + i];
        if (!mal_value_is_string(value)) continue;
        lists[i] = mal_string_to_utf8(mal_value_to_string(value), &lengths[i]);
        if (lists[i] == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
        lengths[i] = strnlen((const char *) lists[i], lengths[i]);
    }
    // processCiphers: a list of separators alone selects no suite for either version. The
    // UTF-8 copy is not NUL-terminated, so strspn would read the heap bytes after it and
    // count a ':' left there as one more separator.
    usize separators = 0;
    while (separators < lengths[0] && lists[0][separators] == ':') separators++;
    if (lengths[0] > 0 && separators == lengths[0]) {
        char message[400];
        usize used = (usize) snprintf(message, sizeof message, "The property 'options.ciphers' is invalid. Received [ ");
        for (usize i = 0; i <= lengths[0] && used < sizeof message - 8; i++)
            used += (usize) snprintf(message + used, sizeof message - used, i == 0 ? "''" : ", ''");
        snprintf(message + used, sizeof message - used, " ]");
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
        goto done;
    }
    if (mal_value_is_string(roots[6]) && lengths[2] == 0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The property 'options.sigalgs' is invalid. Received ''", "ERR_INVALID_ARG_VALUE");
        goto done;
    }
    int honor = server ? 1 : 0;
    if (object) {
        if (!node_tls_get(vm, roots[0], "honorCipherOrder", &roots[7])) goto done;
        if (!mal_value_is_undefined(roots[7])) honor = mal_value_is_truthy(roots[7]) ? 1 : 0;
    }
    usize total = NODE_TLS_POLICY_HEADER + lengths[0] + lengths[1] + lengths[2] + 2;
    encoded = malloc(total + 1);
    if (encoded == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    snprintf((char *) encoded, NODE_TLS_POLICY_HEADER + 1, "%04x%04x%c%c", min, max, honor ? '1' : '0',
        mal_value_is_string(roots[6]) ? '1' : '0');
    usize used = NODE_TLS_POLICY_HEADER;
    for (usize i = 0; i < 3; i++) {
        if (lengths[i] > 0) memcpy(encoded + used, lists[i], lengths[i]);
        used += lengths[i];
        if (i < 2) encoded[used++] = '\0';
    }
    MalTlsPolicy policy;
    if (!mal_node_tls_policy_decode(encoded, used, &policy)) goto done;
    int status = mal_tls_policy_check(&policy);
    if (node_tls_throw_policy_error(vm, status)) goto done;
    if (server && status == MAL_TLS_STATUS_NO_PROTOCOLS) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:0A0000BF:SSL routines::no protocols available", "ERR_SSL_NO_PROTOCOLS_AVAILABLE");
        goto done;
    }
    *out = node_tls_string(vm, (const char *) encoded, used);
    ok = vm->completion.kind != MAL_COMPLETION_THROW;
done:
    for (usize i = 0; i < 3; i++) free(lists[i]);
    free(encoded);
    mal_gc_unroot(&root);
    return ok;
}

bool mal_node_tls_policy_options(MalVm *vm, MalValue options, MalValue *out) {
    return node_tls_policy(vm, options, false, out);
}

// Node's toBuf: strings become UTF-8 bytes, ArrayBuffer views are copied, anything else fails.
static bool node_tls_pfx_bytes(MalVm *vm, MalValue value, bool passphrase, byte **bytes, usize *length) {
    if (mal_value_is_string(value)) return node_tls_utf8(vm, value, bytes, length);
    MalBufferSourceSpan span;
    if ((mal_value_is_typed_array_object(value) || mal_value_is_data_view_object(value))
        && mal_buffer_source_span(value, &span) == MAL_BUFFER_SOURCE_SPAN_OK) {
        *bytes = malloc(span.length == 0 ? 1 : span.length);
        if (*bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        mal_buffer_source_span_read(&span, 0, *bytes, span.length);
        *length = span.length;
        return true;
    }
    if (passphrase) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Pass phrase must be a buffer", "ERR_INVALID_ARG_TYPE");
    } else {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Unable to load PFX certificate", "ERR_CRYPTO_OPERATION_FAILED");
    }
    return false;
}

static void node_tls_throw_pfx_error(MalVm *vm, intptr_t status) {
    switch (status) {
        case MAL_TLS_STATUS_PFX_TRUNCATED:
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "not enough data");
            break;
        case MAL_TLS_STATUS_PFX_MALFORMED:
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "wrong tag");
            break;
        case MAL_TLS_STATUS_PFX_MAC:
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "mac verify failure");
            break;
        case MAL_TLS_STATUS_PFX_DECRYPT:
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "bad decrypt");
            break;
        case MAL_TLS_STATUS_PFX_UNSUPPORTED:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Unsupported PKCS12 PFX data", "ERR_CRYPTO_UNSUPPORTED_OPERATION");
            break;
        case MAL_TLS_STATUS_PFX_NO_KEY:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Unable to load private key from PFX data", "ERR_CRYPTO_OPERATION_FAILED");
            break;
        case MAL_TLS_STATUS_PFX_NO_CERT:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Unable to load certificate from PFX data", "ERR_CRYPTO_OPERATION_FAILED");
            break;
        default:
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unknown error");
            break;
    }
}

/* Node's SecureContext.loadPKCS12. `passphrase` is used unless it is `nullptr`. */
static bool node_tls_load_pfx(MalVm *vm, MalValue pfx, const MalValue *passphrase, MalValue *cert, MalValue *key) {
    byte *bytes = nullptr;
    byte *pass = nullptr;
    byte *pem = nullptr;
    usize length = 0;
    usize pass_length = 0;
    usize key_length = 0;
    bool ok = node_tls_pfx_bytes(vm, pfx, false, &bytes, &length)
        && (passphrase == nullptr || node_tls_pfx_bytes(vm, *passphrase, true, &pass, &pass_length));
    // The PEM is about 4/3 of the DER the file holds, so the first buffer almost always fits.
    usize capacity = length * 2 + 4096;
    intptr_t produced = -1;
    while (ok) {
        pem = malloc(capacity);
        if (pem == nullptr) {
            mal_vm_throw_allocation_error(vm);
            ok = false;
            break;
        }
        produced = mal_tls_pfx_decode(bytes, length, pass, pass_length, pem, capacity, &key_length);
        if (produced < 0 || (usize) produced <= capacity) break;
        free(pem);
        pem = nullptr;
        capacity = (usize) produced;
    }
    if (ok && produced < 0) {
        node_tls_throw_pfx_error(vm, produced);
        ok = false;
    }
    if (ok) {
        *key = node_tls_string(vm, (const char *) pem, key_length);
        ok = vm->completion.kind != MAL_COMPLETION_THROW;
    }
    if (ok) {
        *cert = node_tls_string(vm, (const char *) pem + key_length, (usize) produced - key_length);
        ok = vm->completion.kind != MAL_COMPLETION_THROW;
    }
    free(bytes);
    free(pass);
    free(pem);
    return ok;
}

bool mal_node_tls_pfx(MalVm *vm, MalValue options, MalValue *cert, MalValue *key) {
    if (!mal_value_is_object(options)) return true;
    // [0] options [1] pfx [2] passphrase [3] entry [4] entry passphrase
    MalValue roots[] = {options, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = node_tls_get(vm, roots[0], "pfx", &roots[1]) && node_tls_get(vm, roots[0], "passphrase", &roots[2]);
    if (ok && !mal_value_is_nil(roots[1]) && !mal_value_is_array_object(roots[1])) {
        ok = node_tls_load_pfx(vm, roots[1], mal_value_is_truthy(roots[2]) ? &roots[2] : nullptr, cert, key);
    } else if (ok && mal_value_is_array_object(roots[1])) {
        // Entries are `buf` or `{buf, passphrase}`. Each replaces the previous identity, as
        // OpenSSL does for files whose keys share a type.
        u32 count = mal_array_object_length(mal_value_to_array_object(roots[1]));
        for (u32 i = 0; ok && i < count; i++) {
            roots[4] = mal_value_new_undefined();
            ok = mal_vm_get_property(vm, roots[1], mal_key_index(i), &roots[3]);
            if (ok && mal_value_is_object(roots[3])) {
                MalValue buf;
                ok = node_tls_get(vm, roots[3], "passphrase", &roots[4]) && node_tls_get(vm, roots[3], "buf", &buf);
                if (ok && mal_value_is_truthy(buf)) roots[3] = buf;
            }
            if (!ok) break;
            if (!mal_value_is_truthy(roots[4])) roots[4] = roots[2];
            ok = node_tls_load_pfx(vm, roots[3], mal_value_is_undefined(roots[4]) ? nullptr : &roots[4], cert, key);
        }
    }
    mal_gc_unroot(&root);
    return ok;
}

/*
 * ALPNProtocols in TLS wire format (each name behind a one-byte length), as a
 * string so it can sit on a server object. Node accepts an array of names or
 * byte views, or a view that already holds the wire list. Names stay below 128
 * bytes so every length prefix survives the UTF-8 round trip. `*out` stays
 * undefined when the option is absent, which offers no ALPN.
 */
static bool node_tls_alpn_wire(MalVm *vm, MalValue value, MalValue *out) {
    *out = mal_value_new_undefined();
    if (mal_value_is_nil(value)) return true;
    byte wire[1024];
    usize length = 0;
    MalBufferSourceSpan span;
    if (mal_value_is_typed_array_object(value) || mal_value_is_data_view_object(value)) {
        if (mal_buffer_source_span(value, &span) != MAL_BUFFER_SOURCE_SPAN_OK || span.length > sizeof(wire)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "ALPNProtocols must be at most 1024 bytes");
            return false;
        }
        mal_buffer_source_span_read(&span, 0, wire, span.length);
        for (usize offset = 0, entry; offset < span.length; offset += 1 + entry) {
            entry = (u8) wire[offset];
            if (entry == 0 || entry > 127 || offset + 1 + entry > span.length) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                                   "ALPNProtocols must hold length-prefixed names of 1 to 127 bytes");
                return false;
            }
        }
        *out = node_tls_string(vm, (const char *) wire, span.length);
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    bool single = mal_value_is_string(value);
    if (!single && !mal_value_is_array_object(value)) {
        mal_node_throw_invalid_arg_type(vm, "options.ALPNProtocols",
            "an instance of Array, Buffer, TypedArray, or DataView", value);
        return false;
    }
    u32 count = single ? 1 : mal_array_object_length(mal_value_to_array_object(value));
    for (u32 i = 0; i < count; i++) {
        MalValue element = value;
        if (!single && !mal_vm_get_property(vm, value, mal_key_index(i), &element)) return false;
        byte *name = nullptr;
        usize name_length = 0;
        if (mal_value_is_string(element)) {
            name = mal_string_to_utf8(mal_value_to_string(element), &name_length);
        } else if ((mal_value_is_typed_array_object(element) || mal_value_is_data_view_object(element))
                   && mal_buffer_source_span(element, &span) == MAL_BUFFER_SOURCE_SPAN_OK) {
            name_length = span.length;
            name = malloc(name_length == 0 ? 1 : name_length);
            if (name != nullptr) mal_buffer_source_span_read(&span, 0, name, name_length);
        } else {
            mal_node_throw_invalid_arg_type(vm, "options.ALPNProtocols entries",
                "of type string or an instance of Buffer, TypedArray, or DataView", element);
            return false;
        }
        if (name == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        if (name_length == 0 || name_length > 127 || length + 1 + name_length > sizeof(wire)) {
            free(name);
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "ALPNProtocols entries must be 1 to 127 bytes");
            return false;
        }
        wire[length++] = (byte) name_length;
        memcpy(wire + length, name, name_length);
        length += name_length;
        free(name);
    }
    *out = node_tls_string(vm, (const char *) wire, length);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

bool mal_node_tls_identity_options(MalVm *vm, MalValue options) {
    MalKey key = mal_intrinsic_static_string_key(vm, "checkServerIdentity");
    bool supplied = mal_vm_has_property(vm, options, key);
    MalValue check;
    if (vm->completion.kind == MAL_COMPLETION_THROW ||
        !node_tls_get(vm, supplied ? options : vm->intrinsics[MAL_INTRINSIC_NODE_TLS_MODULE], "checkServerIdentity", &check))
        return false;
    if (!mal_value_is_callable(check)) {
        mal_node_throw_invalid_arg_type(vm, "options.checkServerIdentity", "of type function", check);
        return false;
    }
    if (!supplied) mal_intrinsic_define_data(vm, mal_value_to_object(options), "checkServerIdentity", check, TLS_VISIBLE);
    MalValue reject;
    if (!node_tls_get(vm, options, "rejectUnauthorized", &reject)) return false;
    if (!mal_value_is_undefined(reject) && !mal_value_is_boolean(reject)) {
        mal_node_throw_invalid_arg_type(vm, "options.rejectUnauthorized", "of type boolean", reject);
        return false;
    }
    if (mal_value_is_undefined(reject))
        mal_intrinsic_define_data(vm, mal_value_to_object(options), "rejectUnauthorized", mal_value_new_boolean(true), TLS_VISIBLE);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static MalValue node_tls_new_socket(MalVm *vm, MalValue prototype, bool bare) {
    MalCompletion wrapper = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_CONSTRUCTOR], nullptr, 0);
    if (wrapper.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &wrapper.value, 1);
    MalObject *socket = mal_value_to_object(wrapper.value);
    mal_object_set_prototype(socket, mal_value_to_object(prototype));
    mal_intrinsic_define_data(vm, socket, "encrypted", mal_value_new_boolean(true), TLS_VISIBLE);
    mal_intrinsic_define_data(vm, socket, "secureConnecting", mal_value_new_boolean(true), TLS_VISIBLE);
    mal_intrinsic_define_data(vm, socket, "authorized", mal_value_new_boolean(false), TLS_VISIBLE);
    mal_intrinsic_define_data(vm, socket, "authorizationError", mal_value_new_null(), TLS_VISIBLE);
    mal_intrinsic_define_data(vm, socket, "servername", mal_value_new_null(), TLS_VISIBLE);
    bool ok = vm->completion.kind != MAL_COMPLETION_THROW
        && mal_node_net_tls_init_socket(vm, wrapper.value, mal_value_new_undefined(), !bare);
    mal_gc_unroot(&root);
    return ok ? wrapper.value : mal_value_new_undefined();
}

static MalValue node_tls_client_socket(MalVm *vm, MalValue options, MalValue raw_socket,
    MalValue socket_prototype, bool bare) {
    // [0] options [1] socket [2] servername [3] ca [4] rejectUnauthorized
    // [5] ALPNProtocols [6] result socket [7] the selected ALPN protocol [8] cert [9] key
    // [10] encoded negotiation policy [11] session
    MalValue roots[] = {
        options, raw_socket, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!bare) roots[0] = mal_vm_op_copy_data_properties(vm, roots[0], nullptr, 0, 0, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW || (!bare && !mal_node_tls_identity_options(vm, roots[0]))
        || (!bare && !node_tls_get(vm, roots[0], "socket", &roots[1]))
        || !node_tls_get(vm, roots[0], "servername", &roots[2])
        || !node_tls_get(vm, roots[0], "ca", &roots[3])
        || !node_tls_get(vm, roots[0], "rejectUnauthorized", &roots[4])
        || !node_tls_get(vm, roots[0], "ALPNProtocols", &roots[5])) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    {
        MalValue raw;
        if (!node_tls_get(vm, roots[0], "cert", &raw) || !mal_node_tls_pem(vm, raw, "cert", &roots[8])
            || !node_tls_get(vm, roots[0], "key", &raw) || !mal_node_tls_pem(vm, raw, "key", &roots[9])) {
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
    }
    {
        // Explicit options win over the context's, as Node's createSecureContext(options) merges them.
        // A context's negotiation policy replaces the options', since Node builds no second context.
        MalValue context;
        if (!node_tls_get(vm, roots[0], "secureContext", &context)
            || (mal_value_is_object(context)
                && ((mal_value_is_undefined(roots[3]) && !node_tls_get(vm, context, "_malCa", &roots[3]))
                    || (mal_value_is_undefined(roots[8]) && !node_tls_get(vm, context, "_malCert", &roots[8]))
                    || (mal_value_is_undefined(roots[9]) && !node_tls_get(vm, context, "_malKey", &roots[9]))
                    || !node_tls_get(vm, context, "_malPolicy", &roots[10])))
            || (!mal_value_is_string(roots[10]) && !node_tls_policy(vm, roots[0], false, &roots[10]))
            || !node_tls_get(vm, roots[0], "session", &roots[11])) {
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
    }
    bool direct = mal_value_is_undefined(roots[1]);
    if (!direct && !mal_value_is_object(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "tls.connect: options.socket must be a socket");
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    bool omit_sni = !mal_value_is_truthy(roots[2]);
    if ((omit_sni && !node_tls_get(vm, roots[0], "host", &roots[2]))
        || (!direct && !mal_value_is_truthy(roots[2])
            && !node_tls_get(vm, roots[1], "_host", &roots[2]))) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_truthy(roots[2]))
        roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "localhost"));
    if (!mal_node_tls_private_key(vm, roots[0], &roots[9]) || !mal_node_tls_pfx(vm, roots[0], &roots[8], &roots[9])
        || !node_tls_reject_unsupported(vm, roots[0])
        || !node_tls_alpn_wire(vm, roots[5], &roots[7])) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    bool insecure = mal_value_is_boolean(roots[4]) && !mal_value_is_truthy(roots[4]);

    byte *server_name = nullptr;
    usize server_name_length = 0;
    byte *ca_pem = nullptr;
    usize ca_pem_length = 0;
    byte *alpn = nullptr;
    usize alpn_length = 0;
    byte *cert_pem = nullptr;
    usize cert_pem_length = 0;
    byte *key_pem = nullptr;
    usize key_pem_length = 0;
    if ((mal_value_is_string(roots[8]) && !node_tls_utf8(vm, roots[8], &cert_pem, &cert_pem_length))
        || (mal_value_is_string(roots[9]) && !node_tls_utf8(vm, roots[9], &key_pem, &key_pem_length))) {
        free(cert_pem);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (!node_tls_utf8(vm, roots[2], &server_name, &server_name_length)) {
        free(cert_pem);
        free(key_pem);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (!mal_node_tls_pem(vm, roots[3], "ca", &roots[3])
        || (!mal_value_is_undefined(roots[3]) && !node_tls_utf8(vm, roots[3], &ca_pem, &ca_pem_length))) {
        free(server_name);
        free(cert_pem);
        free(key_pem);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(roots[7])
        && !node_tls_utf8(vm, roots[7], &alpn, &alpn_length)) {
        free(server_name);
        free(cert_pem);
        free(key_pem);
        free(ca_pem);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    byte *policy_bytes = nullptr;
    usize policy_length = 0;
    MalTlsPolicy policy;
    if (!node_tls_utf8(vm, roots[10], &policy_bytes, &policy_length)) {
        free(server_name);
        free(cert_pem);
        free(key_pem);
        free(ca_pem);
        free(alpn);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    bool has_policy = mal_node_tls_policy_decode(policy_bytes, policy_length, &policy);
    // A session Buffer names a ticket this process issued; anything else handshakes in full.
    const MalTlsTicket *previous = nullptr;
    MalBufferSourceSpan session_span;
    if ((mal_value_is_typed_array_object(roots[11]) || mal_value_is_data_view_object(roots[11]))
        && mal_buffer_source_span(roots[11], &session_span) == MAL_BUFFER_SOURCE_SPAN_OK && session_span.length <= 64) {
        byte token[64];
        mal_buffer_source_span_read(&session_span, 0, token, session_span.length);
        previous = mal_tls_ticket_import(token, session_span.length);
    }
    MalTlsClientOptions tls_options = {cert_pem, cert_pem_length, key_pem, key_pem_length, omit_sni, true, true,
        previous, has_policy ? &policy : nullptr};
    bool started = false;
    MalTlsClientConfig *config = nullptr;
    int status = mal_tcp_tls_create_client_config(server_name, server_name_length,
        ca_pem, ca_pem_length, alpn, alpn_length, &tls_options, insecure, &config);
    mal_tls_ticket_free(previous);
    free(policy_bytes);
    if (status == MAL_TLS_STATUS_NO_PROTOCOLS) {
        // OpenSSL fails this in its first handshake step, so Node reports it as an 'error' event.
        roots[6] = node_tls_new_socket(vm, socket_prototype, bare);
        MalValue destroy;
        if (vm->completion.kind != MAL_COMPLETION_THROW && node_tls_get(vm, roots[6], "destroy", &destroy)) {
            MalValue error = mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "error:0A0000BF:SSL routines::no protocols available", "ERR_SSL_NO_PROTOCOLS_AVAILABLE");
            if (vm->completion.kind != MAL_COMPLETION_THROW) (void) mal_vm_call_value(vm, destroy, roots[6], &error, 1);
        }
        free(server_name);
        free(ca_pem);
        free(alpn);
        free(cert_pem);
        free(key_pem);
        MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[6];
        mal_gc_unroot(&root);
        return result;
    }
    if (status == MAL_TLS_STATUS_OK) {
        roots[6] = node_tls_new_socket(vm, socket_prototype, bare);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            if (direct) {
                MalValue connected = mal_node_net_connect_tls(vm, roots[6], roots[0], config);
                config = nullptr;
                started = !mal_value_is_undefined(connected) && vm->completion.kind != MAL_COMPLETION_THROW;
            } else {
                started = mal_node_net_wrap_tls(vm, roots[1], roots[6], config, nullptr, bare);
            }
        }
    }
    mal_tls_client_config_free(&config);
    free(server_name);
    free(ca_pem);
    free(alpn);
    free(cert_pem);
    free(key_pem);
    if (!started) {
        if (vm->completion.kind != MAL_COMPLETION_THROW && !mal_node_tls_throw_credential_error(vm, status))
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                               "Failed to start TLS on socket");
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    mal_node_net_tls_identity(roots[6], roots[0], roots[2], !omit_sni);
    MalValue result = roots[6];
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_tls_connect(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    if (argc < 1 || !mal_value_is_object(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "tls.connect options must be an object");
        return mal_value_new_undefined();
    }
    MalValue prototype = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue socket = node_tls_client_socket(vm, args[0], mal_value_new_undefined(), prototype, false);
    if (vm->completion.kind != MAL_COMPLETION_THROW && argc > 1 && mal_value_is_callable(args[1])) {
        MalRootSpan root;
        mal_gc_root(&root, &socket, 1);
        MalValue once;
        if (node_tls_get(vm, socket, "once", &once)) {
            MalValue once_args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, "secureConnect")), args[1]};
            mal_vm_call_value(vm, once, socket, once_args, 2);
        }
        mal_gc_unroot(&root);
    }
    return socket;
}

/* The system bundles the TLS client trusts by default, in its search order. */
static const char *const node_tls_bundles[] = {
    "/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt", "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
};

static MalValue node_tls_string(MalVm *vm, const char *text, usize length) {
    MalString *string = mal_string_from_utf8(&vm->heap, (const byte *) text, length);
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

/* Appends every PEM certificate block of `path` to `array`, as Node lists them. */
static void node_tls_append_pem_file(MalVm *vm, const char *path, MalArrayObject *array) {
    byte *content = nullptr;
    usize length = 0;
    if (path == nullptr || mal_posix_fs_read_file(path, &content, &length) != 0) return;
    static const char begin[] = "-----BEGIN CERTIFICATE-----";
    static const char end[] = "-----END CERTIFICATE-----";
    const char *cursor = (const char *) content;
    const char *limit = (const char *) content + length;
    while (cursor < limit && vm->completion.kind != MAL_COMPLETION_THROW) {
        const char *start = memmem(cursor, (usize) (limit - cursor), begin, sizeof begin - 1);
        if (start == nullptr) break;
        const char *stop = memmem(start, (usize) (limit - start), end, sizeof end - 1);
        if (stop == nullptr) break;
        stop += sizeof end - 1;
        MalValue pem = node_tls_string(vm, start, (usize) (stop - start));
        mal_array_object_store(array, mal_key_index(mal_array_object_length(array)), pem);
        cursor = stop;
    }
    free(content);
}

static MalValue node_tls_certificates(MalVm *vm, bool system, bool extra) {
    MalValue result = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    if (system) {
        for (usize i = 0; i < countof(node_tls_bundles); i++) {
            if (access(node_tls_bundles[i], R_OK) != 0) continue;
            node_tls_append_pem_file(vm, node_tls_bundles[i], mal_value_to_array_object(result));
            break;
        }
    }
    if (extra) node_tls_append_pem_file(vm, getenv("NODE_EXTRA_CA_CERTS"), mal_value_to_array_object(result));
    mal_builtin_object_set_integrity(vm, result, true);
    mal_gc_unroot(&root);
    return result;
}

/* The runtime trusts the system bundle rather than a compiled-in Mozilla list. */
static MalValue node_tls_root_certificates(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue cached = mal_native_function_object_get_slot(self, 0);
    if (mal_value_is_undefined(cached)) {
        cached = node_tls_certificates(vm, true, false);
        mal_native_function_object_set_slot(self, 0, cached);
    }
    return cached;
}

static MalValue node_tls_get_ca_certificates(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue type = argc > 0 ? args[0] : mal_value_new_undefined();
    bool system = true, extra = true;
    if (!mal_value_is_undefined(type)) {
        MalString *name = mal_value_is_string(type) ? mal_value_to_string(type) : nullptr;
        if (name != nullptr && mal_string_equals_ascii(name, "default")) {
        } else if (name != nullptr && (mal_string_equals_ascii(name, "system") || mal_string_equals_ascii(name, "bundled"))) {
            extra = false;
        } else if (name != nullptr && mal_string_equals_ascii(name, "extra")) {
            system = false;
        } else {
            char received[320];
            if (!mal_node_describe_received(vm, type, received, sizeof received)) return mal_value_new_undefined();
            const char *shown = strncmp(received, "type ", 5) == 0 && strchr(received, '(') != nullptr
                ? strchr(received, '(') + 1 : received;
            char message[512];
            snprintf(message, sizeof message,
                "The argument 'type' is invalid. Received %.*s",
                shown != received ? (int) (strlen(shown) - 1) : (int) strlen(shown), shown);
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
            return mal_value_new_undefined();
        }
    }
    return node_tls_certificates(vm, system, extra);
}

/* rustls's suites under their OpenSSL names, in Node's lowercase sorted form. */
static const char *const node_tls_ciphers[] = {
    "ecdhe-ecdsa-aes128-gcm-sha256", "ecdhe-ecdsa-aes256-gcm-sha384", "ecdhe-ecdsa-chacha20-poly1305",
    "ecdhe-rsa-aes128-gcm-sha256", "ecdhe-rsa-aes256-gcm-sha384", "ecdhe-rsa-chacha20-poly1305",
    "tls_aes_128_gcm_sha256", "tls_aes_256_gcm_sha384", "tls_chacha20_poly1305_sha256",
};

static MalValue node_tls_get_ciphers(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    MalValue result = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    for (usize i = 0; i < countof(node_tls_ciphers); i++) {
        mal_array_object_store(mal_value_to_array_object(result), mal_key_index((u32) i),
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) node_tls_ciphers[i])));
    }
    mal_gc_unroot(&root);
    return result;
}

// Identity checks compare C strings, so an embedded NUL becomes 0x01: lib/tls.js rejects names
// holding either, and truncating at the NUL could make a different name match.
static char *node_tls_c_string(MalVm *vm, MalValue value) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return nullptr;
    usize length = 0;
    byte *utf8 = mal_string_to_utf8(string, &length);
    char *text = utf8 == nullptr ? nullptr : realloc(utf8, length + 1);
    if (text == nullptr) {
        free(utf8);
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    for (usize i = 0; i < length; i++) {
        if (text[i] == '\0') text[i] = '\x01';
    }
    text[length] = '\0';
    return text;
}

typedef struct {
    char **items;
    usize count;
    usize capacity;
} NodeTlsNames;

static void node_tls_names_free(NodeTlsNames *names) {
    for (usize i = 0; i < names->count; i++) free(names->items[i]);
    free(names->items);
}

static bool node_tls_names_push(NodeTlsNames *names, const char *text, usize length) {
    if (names->count == names->capacity) {
        usize capacity = names->capacity == 0 ? 8 : names->capacity * 2;
        char **items = realloc(names->items, capacity * sizeof *items);
        if (items == nullptr) return false;
        names->items = items;
        names->capacity = capacity;
    }
    char *item = malloc(length + 1);
    if (item == nullptr) return false;
    memcpy(item, text, length);
    item[length] = '\0';
    names->items[names->count++] = item;
    return true;
}

static int node_tls_hex_digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// JSON.parse of the quoted prefix lib/tls.js's jsonStringPattern accepts; returns the bytes
// consumed, or 0 when it does not match. Decoded NUL and non-ASCII code points become bytes no
// host name or IP address can match, which is all the decoded entries are used for.
static usize node_tls_json_string(const char *text, char *out, usize *used) {
    usize at = 1;
    for (;;) {
        unsigned char c = (unsigned char) text[at];
        if (c == '"') return at + 1;
        if (c < 0x20) return 0;
        if (c != '\\') {
            out[(*used)++] = (char) c;
            at++;
            continue;
        }
        char escape = text[at + 1];
        static const char simple[] = "\"\\/bfnrt";
        static const char decoded[] = "\"\\/\b\f\n\r\t";
        const char *match = escape == '\0' ? nullptr : strchr(simple, escape);
        if (match != nullptr) {
            out[(*used)++] = decoded[match - simple];
            at += 2;
            continue;
        }
        if (escape != 'u') return 0;
        u32 code = 0;
        for (usize i = 2; i < 6; i++) {
            int digit = node_tls_hex_digit(text[at + i]);
            if (digit < 0) return 0;
            code = code << 4 | (u32) digit;
        }
        out[(*used)++] = (char) (code == 0 ? 0x01 : code < 0x80 ? code : 0x80);
        at += 6;
    }
}

// lib/tls.js: a subjectaltname without quotes splits on ", "; one with quotes goes through
// splitEscapedAltNames, so a separator inside a JSON-quoted entry never starts a new entry.
static bool node_tls_split_alt_names(MalVm *vm, const char *text, NodeTlsNames *names) {
    usize length = strlen(text);
    char *token = malloc(length + 1);
    if (token == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    bool quoted = strchr(text, '"') != nullptr;
    usize used = 0;
    usize offset = 0;
    bool ok = true;
    while (ok && offset < length) {
        const char *separator = quoted ? strchr(text + offset, ',') : strstr(text + offset, ", ");
        const char *quote = quoted ? strchr(text + offset, '"') : nullptr;
        if (quote != nullptr && (separator == nullptr || quote < separator)) {
            usize prefix = (usize) (quote - (text + offset));
            memcpy(token + used, text + offset, prefix);
            used += prefix;
            usize consumed = node_tls_json_string(quote, token, &used);
            if (consumed == 0) {
                mal_node_throw_code(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE,
                    "Invalid subject alternative name string", "ERR_TLS_CERT_ALTNAME_FORMAT");
                ok = false;
                break;
            }
            offset = (usize) (quote - text) + consumed;
        } else if (separator != nullptr) {
            usize prefix = (usize) (separator - (text + offset));
            memcpy(token + used, text + offset, prefix);
            used += prefix;
            ok = node_tls_names_push(names, token, used);
            used = 0;
            offset = (usize) (separator - text) + 2;
        } else {
            memcpy(token + used, text + offset, length - offset);
            used += length - offset;
            offset = length;
        }
    }
    if (ok) ok = node_tls_names_push(names, token, used);
    if (!ok && vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_throw_allocation_error(vm);
    free(token);
    return ok;
}

/* An IP in canonical text form, or "" when `text` is not an address. */
static void node_tls_canonical_ip(const char *text, char *out, usize capacity) {
    unsigned char address[sizeof(struct in6_addr)];
    out[0] = '\0';
    if (inet_pton(AF_INET, text, address) == 1) inet_ntop(AF_INET, address, out, (socklen_t) capacity);
    else if (inet_pton(AF_INET6, text, address) == 1) inet_ntop(AF_INET6, address, out, (socklen_t) capacity);
}

static usize node_tls_split_host(char *host, char **parts, usize capacity) {
    usize length = strlen(host);
    if (length > 0 && host[length - 1] == '.') host[--length] = '\0';
    for (char *c = host; *c != '\0'; c++) {
        if (*c >= 'A' && *c <= 'Z') *c = (char) (*c + 32);
    }
    usize count = 0;
    char *cursor = host;
    for (;;) {
        char *dot = strchr(cursor, '.');
        if (count < capacity) parts[count] = cursor;
        count++;
        if (dot == nullptr) break;
        *dot = '\0';
        cursor = dot + 1;
    }
    return count;
}

/* lib/tls.js check(): RFC 6125 host matching with a single leftmost-label wildcard. */
static bool node_tls_check_host(char *const *host_parts, usize host_count, const char *pattern_text) {
    if (pattern_text == nullptr || pattern_text[0] == '\0') return false;
    char pattern[512];
    // A truncated pattern could name a different host.
    if (strlen(pattern_text) >= sizeof pattern) return false;
    snprintf(pattern, sizeof pattern, "%s", pattern_text);
    char *pattern_parts[64];
    usize pattern_count = node_tls_split_host(pattern, pattern_parts, countof(pattern_parts));
    if (pattern_count != host_count || pattern_count > countof(pattern_parts)) return false;
    for (usize i = 0; i < pattern_count; i++) {
        if (pattern_parts[i][0] == '\0') return false;
        for (const unsigned char *c = (const unsigned char *) pattern_parts[i]; *c != '\0'; c++) {
            if (*c < 0x21 || *c > 0x7f) return false;
        }
    }
    for (usize i = host_count - 1; i > 0; i--) {
        if (strcmp(host_parts[i], pattern_parts[i]) != 0) return false;
    }
    const char *host_label = host_parts[0];
    const char *pattern_label = pattern_parts[0];
    const char *star = strchr(pattern_label, '*');
    if (star == nullptr || strstr(pattern_label, "xn--") != nullptr) return strcmp(host_label, pattern_label) == 0;
    if (strchr(star + 1, '*') != nullptr || pattern_count <= 2) return false;
    usize prefix = (usize) (star - pattern_label);
    usize suffix = strlen(star + 1);
    usize host_length = strlen(host_label);
    return prefix + suffix <= host_length && strncmp(host_label, pattern_label, prefix) == 0
        && strcmp(host_label + host_length - suffix, star + 1) == 0;
}

static MalValue node_tls_altname_error(MalVm *vm, const char *reason, const char *host, MalValue cert) {
    usize capacity = strlen(reason) + 64;
    char *message = malloc(capacity);
    if (message == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    snprintf(message, capacity, "Hostname/IP does not match certificate's altnames: %s", reason);
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_TLS_CERT_ALTNAME_INVALID");
    free(message);
    MalValue roots[] = {vm->completion.value, cert};
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(roots[0])) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "reason",
            node_tls_string(vm, reason, strlen(reason)), TLS_VISIBLE);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "host",
            node_tls_string(vm, host, strlen(host)), TLS_VISIBLE);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "cert", roots[1], TLS_VISIBLE);
    }
    mal_gc_unroot(&root);
    return roots[0];
}

/* tls.checkServerIdentity(hostname, cert): undefined when the cert names the host, else the error. */
static MalValue node_tls_check_server_identity(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue cert = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue roots[] = {cert, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    char *host = node_tls_c_string(vm, argc > 0 ? args[0] : mal_value_new_undefined());
    char *alt_names = nullptr;
    char *cn = nullptr;
    NodeTlsNames names = {0};
    const char **dns = nullptr;
    char (*ips)[INET6_ADDRSTRLEN] = nullptr;
    MalValue result = mal_value_new_undefined();
    if (host == nullptr) goto done;
    if (!node_tls_get(vm, roots[0], "subject", &roots[1]) || !node_tls_get(vm, roots[0], "subjectaltname", &roots[2])) {
        goto done;
    }
    if (mal_value_is_truthy(roots[2]) && (alt_names = node_tls_c_string(vm, roots[2])) == nullptr) goto done;
    if (mal_value_is_object(roots[1])) {
        if (!node_tls_get(vm, roots[1], "CN", &roots[3])) goto done;
        if (mal_value_is_truthy(roots[3]) && !mal_value_is_array_object(roots[3])
            && (cn = node_tls_c_string(vm, roots[3])) == nullptr) {
            goto done;
        }
    }
    usize host_length = strlen(host);
    if (host_length > 0 && host[host_length - 1] == '.') host[--host_length] = '\0';
    if (alt_names != nullptr && !node_tls_split_alt_names(vm, alt_names, &names)) goto done;
    dns = calloc(names.count + 1, sizeof *dns);
    ips = calloc(names.count + 1, sizeof *ips);
    usize dns_count = 0, ip_count = 0;
    if (dns == nullptr || ips == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    for (usize i = 0; i < names.count; i++) {
        const char *entry = names.items[i];
        if (strncmp(entry, "DNS:", 4) == 0) {
            dns[dns_count++] = entry + 4;
        } else if (strncmp(entry, "IP Address:", 11) == 0) {
            node_tls_canonical_ip(entry + 11, ips[ip_count++], sizeof ips[0]);
        }
    }
    bool valid = false;
    char *reason = nullptr;
    char canonical_host[INET6_ADDRSTRLEN];
    node_tls_canonical_ip(host, canonical_host, sizeof canonical_host);
    if (canonical_host[0] != '\0') {
        for (usize i = 0; i < ip_count && !valid; i++) valid = strcmp(ips[i], canonical_host) == 0;
        if (!valid) {
            usize capacity = 64 + host_length + ip_count * (INET6_ADDRSTRLEN + 2);
            reason = malloc(capacity);
            if (reason != nullptr) {
                usize used = (usize) snprintf(reason, capacity, "IP: %s is not in the cert's list: ", host);
                for (usize i = 0; i < ip_count; i++) {
                    used += (usize) snprintf(reason + used, capacity - used, "%s%s", i > 0 ? ", " : "", ips[i]);
                }
            }
        }
    } else if (dns_count > 0 || cn != nullptr || mal_value_is_array_object(roots[3])) {
        char host_copy[512];
        snprintf(host_copy, sizeof host_copy, "%s", host);
        char *host_parts[64];
        usize host_count = host_length < sizeof host_copy
            ? node_tls_split_host(host_copy, host_parts, countof(host_parts)) : countof(host_parts) + 1;
        if (host_count <= countof(host_parts)) {
            if (dns_count > 0) {
                for (usize i = 0; i < dns_count && !valid; i++) valid = node_tls_check_host(host_parts, host_count, dns[i]);
            } else if (cn != nullptr) {
                valid = node_tls_check_host(host_parts, host_count, cn);
            } else {
                u32 length = mal_array_object_length(mal_value_to_array_object(roots[3]));
                for (u32 i = 0; i < length && !valid; i++) {
                    MalValue item;
                    mal_array_object_dense_get(mal_value_to_array_object(roots[3]), i, &item);
                    char *text = node_tls_c_string(vm, item);
                    valid = text != nullptr && node_tls_check_host(host_parts, host_count, text);
                    free(text);
                }
            }
        }
        if (!valid) {
            const char *source = dns_count > 0 ? alt_names : cn != nullptr ? cn : "";
            usize capacity = strlen(source) + host_length + 64;
            reason = malloc(capacity);
            if (reason != nullptr) {
                snprintf(reason, capacity, dns_count > 0 ? "Host: %s. is not in the cert's altnames: %s"
                    : "Host: %s. is not cert's CN: %s", host, source);
            }
        }
    } else {
        reason = strdup("Cert does not contain a DNS name");
    }
    if (!valid) {
        result = reason == nullptr ? mal_value_new_undefined() : node_tls_altname_error(vm, reason, host, roots[0]);
        if (reason == nullptr) mal_vm_throw_allocation_error(vm);
    }
    free(reason);
done:
    free(dns);
    free(ips);
    node_tls_names_free(&names);
    free(host);
    free(alt_names);
    free(cn);
    mal_gc_unroot(&root);
    return result;
}

static const char *node_tls_verify_reason(const char *code) {
    if (!strcmp(code, "DEPTH_ZERO_SELF_SIGNED_CERT")) return "self-signed certificate";
    if (!strcmp(code, "SELF_SIGNED_CERT_IN_CHAIN")) return "self-signed certificate in certificate chain";
    if (!strcmp(code, "UNABLE_TO_GET_ISSUER_CERT_LOCALLY")) return "unable to get local issuer certificate";
    if (!strcmp(code, "CERT_HAS_EXPIRED")) return "certificate has expired";
    if (!strcmp(code, "CERT_NOT_YET_VALID")) return "certificate is not yet valid";
    if (!strcmp(code, "CERT_SIGNATURE_FAILURE")) return "certificate signature failure";
    if (!strcmp(code, "CERT_REVOKED")) return "certificate revoked";
    if (!strcmp(code, "INVALID_PURPOSE")) return "unsuitable certificate purpose";
    return "unable to verify the first certificate";
}

void mal_node_tls_server_verdict(MalVm *vm, MalValue socket, const MalTlsClient *session) {
    bool authorized = mal_tls_session_info(session, MAL_TLS_INFO_PEER_CERTIFIED, nullptr, 0) >= 0;
    mal_intrinsic_define_data(vm, mal_value_to_object(socket), "authorized", mal_value_new_boolean(authorized), TLS_VISIBLE);
    byte code[64];
    intptr_t length = authorized ? -1 : mal_tls_session_info(session, MAL_TLS_INFO_AUTHORIZATION_ERROR, code, sizeof(code));
    MalValue error = length > 0 && (usize) length <= sizeof(code)
        ? node_tls_string(vm, (const char *) code, (usize) length) : mal_value_new_null();
    mal_intrinsic_define_data(vm, mal_value_to_object(socket), "authorizationError", error, TLS_VISIBLE);
}

MalValue mal_node_tls_verify_peer(MalVm *vm, const MalTlsClient *session, MalValue socket,
    MalValue options, MalValue hostname, bool verified_identity) {
    MalValue undefined = mal_value_new_undefined();
    MalValue roots[] = {hostname, undefined, undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    char code[64];
    intptr_t length = mal_tls_session_info(session, MAL_TLS_INFO_AUTHORIZATION_ERROR,
        (byte *)code, sizeof(code) - 1);
    if (session == nullptr || length >= (intptr_t)sizeof(code)) {
        roots[3] = mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "TLS connection closed before verification", "ECONNRESET");
    } else if (length >= 0) {
        code[length] = 0;
        roots[3] = mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            node_tls_verify_reason(code), code);
    } else if (!verified_identity) {
        roots[1] = mal_node_tls_peer_certificate(vm, session, false);
        if (vm->completion.kind == MAL_COMPLETION_THROW
            || !node_tls_get(vm, options, "checkServerIdentity", &roots[2])) goto done;
        MalCompletion verdict = mal_vm_call_value(vm, roots[2], options, roots, 2);
        if (verdict.kind == MAL_COMPLETION_THROW) goto done;
        roots[3] = verdict.value;
    }
    bool failed = mal_value_is_truthy(roots[3]);
    mal_intrinsic_define_data(vm, mal_value_to_object(socket), "authorized", mal_value_new_boolean(!failed), TLS_VISIBLE);
    if (failed) {
        if (!node_tls_get(vm, roots[3], "code", &roots[4])
            || (!mal_value_is_truthy(roots[4]) && !node_tls_get(vm, roots[3], "message", &roots[4]))) goto done;
        mal_intrinsic_define_data(vm, mal_value_to_object(socket), "authorizationError", roots[4], TLS_VISIBLE);
        if (session != nullptr && node_tls_get(vm, options, "rejectUnauthorized", &roots[4])
            && roots[4] == mal_value_new_boolean(false))
            roots[3] = undefined;
    } else {
        mal_intrinsic_define_data(vm, mal_value_to_object(socket), "authorizationError", mal_value_new_null(), TLS_VISIBLE);
    }
done:
    mal_gc_unroot(&root);
    return roots[3];
}



static const char *const node_tls_credentials[] = {"_malCert", "_malKey", "_malCa"};

static bool node_tls_pem_entry(MalVm *vm, MalValue value, const char *name, MalValue *out) {
    if (mal_value_is_string(value)) {
        *out = value;
        return true;
    }
    MalBufferSourceSpan span;
    if ((!mal_value_is_typed_array_object(value) && !mal_value_is_data_view_object(value))
        || mal_buffer_source_span(value, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        char label[32];
        snprintf(label, sizeof(label), "options.%s", name);
        mal_node_throw_invalid_arg_type(vm, label, "a string or an ArrayBuffer view", value);
        return false;
    }
    byte *bytes = malloc(span.length == 0 ? 1 : span.length);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    mal_buffer_source_span_read(&span, 0, bytes, span.length);
    *out = node_tls_string(vm, (const char *) bytes, span.length);
    free(bytes);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

bool mal_node_tls_pem(MalVm *vm, MalValue value, const char *name, MalValue *out) {
    if (mal_value_is_nil(value)) {
        *out = mal_value_new_undefined();
        return true;
    }
    if (!mal_value_is_array_object(value)) return node_tls_pem_entry(vm, value, name, out);
    MalValue entries[] = {value, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, entries, countof(entries));
    MalTextBuffer pem = {.heap = &vm->heap};
    u32 count = mal_array_object_length(mal_value_to_array_object(value));
    bool ok = true;
    for (u32 i = 0; i < count; i++) {
        if (!mal_vm_get_property(vm, entries[0], mal_key_index(i), &entries[1])
            || !node_tls_pem_entry(vm, entries[1], name, &entries[1])) {
            ok = false;
            break;
        }
        if (i != 0) mal_text_buffer_push(&pem, '\n');
        mal_text_buffer_append_string(&pem, mal_value_to_string(entries[1]));
    }
    if (ok && pem.status != MAL_TEXT_BUFFER_OK) {
        mal_vm_throw_allocation_error(vm);
        ok = false;
    }
    if (ok) *out = mal_value_from_string(mal_text_buffer_finish(&vm->heap, &pem));
    mal_text_buffer_dispose(&pem);
    mal_gc_unroot(&root);
    return ok;
}

static bool node_tls_credential_values(MalVm *vm, MalValue options, MalValue *values) {
    for (usize i = 0; i < 3; i++) values[i] = mal_value_new_undefined();
    // Like Node's tls.Server, a server reads its own credentials and ignores `secureContext`.
    if (!mal_value_is_object(options)) return true;
    static const char *const names[] = {"cert", "key", "ca"};
    for (usize i = 0; i < 3; i++) {
        MalValue raw;
        if (!node_tls_get(vm, options, names[i], &raw) || !mal_node_tls_pem(vm, raw, names[i], &values[i])) {
            return false;
        }
    }
    return mal_node_tls_private_key(vm, options, &values[1]) && mal_node_tls_pfx(vm, options, &values[0], &values[1]);
}

bool mal_node_tls_throw_credential_error(MalVm *vm, int status) {
    switch (status) {
        case MAL_TLS_STATUS_BAD_CERT:
        case MAL_TLS_STATUS_BAD_CA:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "error:0480006C:PEM routines::no start line", "ERR_OSSL_PEM_NO_START_LINE");
            return true;
        case MAL_TLS_STATUS_BAD_KEY:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "error:1E08010C:DECODER routines::unsupported", "ERR_OSSL_UNSUPPORTED");
            return true;
        case MAL_TLS_STATUS_KEY_MISMATCH:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "error:05800074:x509 certificate routines::key values mismatch", "ERR_OSSL_X509_KEY_VALUES_MISMATCH");
            return true;
        default:
            return false;
    }
}

static bool node_tls_validate_credentials(MalVm *vm, const MalValue *values) {
    byte *pem[3] = {nullptr, nullptr, nullptr};
    usize lengths[3] = {0, 0, 0};
    bool ok = true;
    for (usize i = 0; ok && i < 3; i++) {
        if (mal_value_is_string(values[i])) ok = node_tls_utf8(vm, values[i], &pem[i], &lengths[i]);
    }
    if (ok) {
        MalTlsServerConfig *config = nullptr;
        int status = mal_tls_server_config_create(pem[0], lengths[0], pem[1], lengths[1],
            pem[2], lengths[2], nullptr, 0, lengths[2] > 0, 1, nullptr, &config);
        mal_tls_server_config_free(&config);
        if (mal_node_tls_throw_credential_error(vm, status)) ok = false;
        else if (status != MAL_TLS_STATUS_OK) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to create TLS context");
            ok = false;
        }
    }
    for (usize i = 0; i < 3; i++) free(pem[i]);
    return ok;
}

/* `prototype` is SecureContext.prototype or undefined for a server's private context.
 * `server` marks a tls.Server's own context, as `node_tls_policy` reads it. */
static MalValue node_tls_secure_context(MalVm *vm, MalValue options, MalValue prototype, bool server) {
    MalValue roots[] = {options, prototype, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (node_tls_policy(vm, roots[0], server, &roots[6]) && node_tls_credential_values(vm, roots[0], &roots[2])
        && node_tls_validate_credentials(vm, &roots[2])) {
        MalObject *context = mal_value_is_object(roots[1])
            ? mal_object_new(&vm->heap, mal_value_to_object(roots[1])) : mal_intrinsic_new_object(vm);
        roots[5] = mal_value_from_object(context);
        mal_intrinsic_define_data(vm, context, (const byte *) "context",
            mal_value_from_object(mal_intrinsic_new_object(vm)), TLS_VISIBLE);
        for (usize i = 0; i < 3; i++) {
            mal_intrinsic_define_data(vm, context, (const byte *) node_tls_credentials[i], roots[2 + i],
                MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        }
        mal_intrinsic_define_data(vm, context, (const byte *) "_malPolicy", roots[6],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        result = roots[5];
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_tls_secure_context_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc;
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    return node_tls_secure_context(vm, mal_value_new_undefined(), mal_vm_function_prototype(vm, target), false);
}

static MalValue node_tls_create_secure_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalValue constructor = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return node_tls_secure_context(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_vm_function_prototype(vm, constructor), false);
}

// Node's Server.prototype.addContext; the pattern stays a string that net_sni_matches reads.
MalValue mal_node_tls_server_add_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    MalValue roots[] = {receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_truthy(roots[1])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "\"servername\" is required parameter for Server.addContext", "ERR_TLS_REQUIRED_SERVER_NAME");
        goto done;
    }
    if (!mal_value_is_string(roots[1])) {
        MalString *text = mal_ops_to_string(&vm->heap, roots[1]);
        if (text == nullptr || vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[1] = mal_value_from_string(text);
    }
    bool secure_context = mal_value_is_object(roots[2])
        && mal_object_get_own(mal_value_to_object(roots[2]),
            mal_intrinsic_string_key(vm, (const byte *) node_tls_credentials[0])).present;
    if (!secure_context) {
        roots[2] = node_tls_secure_context(vm, roots[2], mal_value_new_undefined(), false);
        if (mal_value_is_undefined(roots[2])) goto done;
    }
    if (!node_tls_get(vm, roots[0], "_contexts", &roots[3]) || !mal_value_is_object(roots[3])) goto done;
    MalValue pair[] = {roots[1], roots[2]};
    roots[4] = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), pair, 2));
    MalValue push;
    if (!node_tls_get(vm, roots[3], "push", &push)) goto done;
    if (mal_vm_call_value(vm, push, roots[3], &roots[4], 1).kind != MAL_COMPLETION_THROW) {
        mal_node_http_server_enable_sni(roots[0]);
    }
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

// The credentials subset of Node's Server.prototype.setSecureContext (lib/_tls_wrap.js).
MalValue mal_node_tls_server_set_secure_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(options) || mal_value_is_callable(options)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"options\" argument must be of type object.", "ERR_INVALID_ARG_TYPE");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {receiver, options, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = node_tls_secure_context(vm, roots[1], mal_value_new_undefined(), true);
    if (!mal_value_is_undefined(roots[2]) && mal_value_is_object(roots[0])) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "_sharedCreds", roots[2],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        (void) mal_node_net_server_refresh_tls(vm, roots[0]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

bool mal_node_tls_server_setup(MalVm *vm, MalValue server, MalValue options) {
    // [0] server [1] options [2] credentials [3] scratch
    MalValue roots[] = {server, options, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    roots[2] = node_tls_secure_context(vm, roots[1], mal_value_new_undefined(), true);
    if (mal_value_is_undefined(roots[2])) goto done;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "_sharedCreds", roots[2],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    if (mal_value_is_object(roots[1]) && !node_tls_get(vm, roots[1], "ALPNProtocols", &roots[3])) goto done;
    if (!node_tls_alpn_wire(vm, roots[3], &roots[3])) goto done;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "_malAlpn", roots[3],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    bool request_cert = false;
    bool reject_unauthorized = true;
    if (mal_value_is_object(roots[1])) {
        if (!node_tls_get(vm, roots[1], "requestCert", &roots[3])) goto done;
        request_cert = mal_value_is_truthy(roots[3]);
        if (!node_tls_get(vm, roots[1], "rejectUnauthorized", &roots[3])) goto done;
        reject_unauthorized = !mal_value_is_boolean(roots[3]) || mal_value_is_truthy(roots[3]);
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "requestCert",
        mal_value_new_boolean(request_cert), TLS_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "rejectUnauthorized",
        mal_value_new_boolean(reject_unauthorized), TLS_VISIBLE);
    roots[3] = mal_value_new_undefined();
    if (mal_value_is_object(roots[1]) && !node_tls_get(vm, roots[1], "SNICallback", &roots[3])) goto done;
    if (!mal_value_is_undefined(roots[3]) && !mal_value_is_callable(roots[3])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"options.SNICallback\" property must be of type function.", "ERR_INVALID_ARG_TYPE");
        goto done;
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "_malSNICallback", roots[3],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    // Node's `options.handshakeTimeout || 120000`: a falsy value means the default and a
    // negative one disables the deadline.
    roots[3] = mal_value_new_undefined();
    if (mal_value_is_object(roots[1]) && !node_tls_get(vm, roots[1], "handshakeTimeout", &roots[3])) goto done;
    if (!mal_value_is_truthy(roots[3])) {
        roots[3] = mal_value_from_i32(120000);
    } else if (!mal_ops_is_number(roots[3])) {
        mal_node_throw_invalid_arg_type(vm, "options.handshakeTimeout", "of type number", roots[3]);
        goto done;
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "_malHandshakeTimeout", roots[3],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "_contexts",
        mal_value_from_array_object(mal_array_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]))), TLS_VISIBLE);
    ok = vm->completion.kind != MAL_COMPLETION_THROW;
done:
    mal_gc_unroot(&root);
    return ok;
}

static MalValue node_tls_server_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver;
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue options = argc > 0 && !mal_value_is_callable(args[0]) ? args[0] : mal_value_new_undefined();
    MalValue listener = argc > 0 && mal_value_is_callable(args[0]) ? args[0]
        : argc > 1 && mal_value_is_callable(args[1]) ? args[1] : mal_value_new_undefined();
    MalValue roots[] = {mal_vm_function_prototype(vm, target), options, listener};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *prototype = mal_value_is_object(roots[0]) ? mal_value_to_object(roots[0])
        : mal_value_to_object(mal_node_net_server_prototype());
    roots[0] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    // Node's tlsConnectionListener: every accepted socket is a TLSSocket before it is secure.
    MalValue connection_listener = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (!mal_node_net_server_init(vm, roots[0], roots[1], connection_listener)
        || !mal_node_tls_server_setup(vm, roots[0], roots[1])) {
        goto done;
    }
    if (mal_value_is_callable(roots[2])) {
        MalValue on;
        if (!node_tls_get(vm, roots[0], "on", &on)) goto done;
        MalValue on_args[] = {
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "secureConnection")), roots[2]};
        if (mal_vm_call_value(vm, on, roots[0], on_args, 2).kind == MAL_COMPLETION_THROW) goto done;
    }
    result = roots[0];
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_tls_create_server(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalValue constructor = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalCompletion constructed = mal_vm_construct_value(vm, constructor, args, argc);
    return constructed.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : constructed.value;
}

static MalValue node_tls_class(
    MalVm *vm, MalObject *module, const char *name, i32 length, MalNativeFunctionCallback callback,
    MalValue parent, const char *factory_name, i32 factory_length, MalNativeFunctionCallback factory,
    const MalValue *slots, u32 slot_count) {
    MalValue parent_prototype = mal_value_new_undefined();
    MalValue parent_constructor = mal_value_new_undefined();
    if (mal_value_is_object(parent)) {
        parent_prototype = parent;
        (void) node_tls_get(vm, parent, "constructor", &parent_constructor);
    }
    MalValue roots[] = {
        mal_value_from_object(mal_value_is_object(parent_prototype)
            ? mal_object_new(&vm->heap, mal_value_to_object(parent_prototype)) : mal_intrinsic_new_object(vm)),
        parent_constructor, mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback, slots, slot_count);
    mal_native_function_object_set_constructor(constructor);
    roots[2] = mal_value_from_native_function_object(constructor);
    if (mal_value_is_object(roots[1])) mal_object_set_prototype((MalObject *) constructor, mal_value_to_object(roots[1]));
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "constructor", roots[2],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, module, (const byte *) name, roots[2], TLS_VISIBLE);
    if (factory != nullptr) {
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) factory_name), factory_length, factory, &roots[2], 1));
        mal_intrinsic_define_data(vm, module, (const byte *) factory_name, roots[3], TLS_VISIBLE);
    }
    MalValue result = roots[2];
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_tls_connection_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalValue prototype = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (argc > 0 && mal_value_is_object(args[0]) && mal_value_is_object(prototype)) {
        mal_object_set_prototype(mal_value_to_object(args[0]), mal_value_to_object(prototype));
        (void) mal_node_net_tls_init_socket(vm, args[0], receiver, false);
    }
    return mal_value_new_undefined();
}

static MalValue node_tls_socket_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver;
    if (argc == 0 || !mal_value_is_object(args[0])) {
        mal_node_throw_invalid_arg_type(vm, "socket", "a connected net.Socket", argc > 0 ? args[0] : mal_value_new_undefined());
        return mal_value_new_undefined();
    }
    MalValue roots[5] = {0};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = argc > 1 && mal_value_is_object(args[1])
        ? mal_vm_op_copy_data_properties(vm, args[1], nullptr, 0, 0, 0)
        : mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[1] = mal_vm_function_prototype(vm, mal_value_is_undefined(new_target) ? callee : new_target);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !node_tls_get(vm, roots[0], "isServer", &roots[2])) goto done;
    if (!mal_value_is_truthy(roots[2])) {
        roots[4] = node_tls_client_socket(vm, roots[0], args[0], roots[1], true);
        goto done;
    }
    if (!node_tls_reject_unsupported(vm, roots[0]) || !node_tls_get(vm, roots[0], "secureContext", &roots[2])) goto done;
    if (!mal_value_is_object(roots[2])) roots[2] = node_tls_secure_context(vm, roots[0], mal_value_new_undefined(), true);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !node_tls_get(vm, roots[0], "ALPNProtocols", &roots[3])
        || !node_tls_alpn_wire(vm, roots[3], &roots[3])) goto done;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), "_malAlpn", roots[3], MAL_PROPERTY_CONFIGURABLE);
    roots[4] = node_tls_new_socket(vm, roots[1], true);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalTlsServerConfig *config = mal_node_net_context_config(vm, roots[0], roots[2], nullptr);
    if (config != nullptr && !mal_node_net_wrap_tls(vm, args[0], roots[4], nullptr, config, true)
        && vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to wrap connected socket");
    }
    mal_tls_server_config_free(&config);
done:
    mal_gc_unroot(&root);
    return roots[4];
}

static void node_tls_install_server(
    MalVm *vm, MalObject *module, const MalHostLaunchContext *launch, MalValue socket_prototype) {
    mal_host_install_node_net(vm, nullptr, 0, launch);
    MalValue listener = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "tlsConnectionListener"), 1, node_tls_connection_listener,
        &socket_prototype, 1));
    MalRootSpan root;
    mal_gc_root(&root, &listener, 1);
    MalValue server = node_tls_class(vm, module, "Server", 2, node_tls_server_constructor,
        mal_node_net_server_prototype(), "createServer", 2, node_tls_create_server, &listener, 1);
    mal_gc_unroot(&root);
    if (mal_value_is_object(server)) {
        MalValue prototype = mal_vm_function_prototype(vm, server);
        if (mal_value_is_object(prototype)) {
            mal_intrinsic_define_method_n(vm, mal_value_to_object(prototype), (const byte *) "setSecureContext", 1,
                mal_node_tls_server_set_secure_context);
            mal_intrinsic_define_method_n(vm, mal_value_to_object(prototype), (const byte *) "addContext", 2,
                mal_node_tls_server_add_context);
        }
    }
    (void) node_tls_class(vm, module, "SecureContext", 4, node_tls_secure_context_constructor,
        mal_value_new_undefined(), "createSecureContext", 1, node_tls_create_secure_context, nullptr, 0);
}

// Rustls here is built without certificate compression, so no algorithm is negotiable.
static MalValue node_tls_get_certificate_compression_algorithms(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    return mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
}

static void node_tls_install_extras(MalVm *vm, MalObject *module) {
    mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "getCertificateCompressionAlgorithms", 0,
        node_tls_get_certificate_compression_algorithms);
    mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "getCiphers", 0, node_tls_get_ciphers);
    mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "getCACertificates", 0, node_tls_get_ca_certificates);
    mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "checkServerIdentity", 2, node_tls_check_server_identity);
    for (usize i = 0; i < countof(node_tls_defaults); i++) {
        mal_intrinsic_define_data(vm, module, (const byte *) node_tls_defaults[i].name,
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) node_tls_defaults[i].value)), TLS_VISIBLE);
    }
    mal_intrinsic_define_data(vm, module, (const byte *) "CLIENT_RENEG_LIMIT", mal_value_from_i32(3), TLS_VISIBLE);
    mal_intrinsic_define_data(vm, module, (const byte *) "CLIENT_RENEG_WINDOW", mal_value_from_i32(600), TLS_VISIBLE);
    MalValue cache = mal_value_new_undefined();
    MalValue getter = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "get"), 0, node_tls_root_certificates, &cache, 1));
    MalRootSpan root;
    mal_gc_root(&root, &getter, 1);
    MalPropertyDesc desc = mal_intrinsic_accessor_desc(getter, mal_value_new_undefined(),
        MAL_PROPERTY_ENUMERABLE);
    mal_object_define_own(module, mal_intrinsic_string_key(vm, (const byte *) "rootCertificates"), &desc);
    mal_gc_unroot(&root);
}

// Named bindings are snapshots, so the lazy rootCertificates getter runs only when imported.
static void node_tls_publish_lazy(MalVm *vm, const MalHostInstallSlot *slots, i32 count, MalValue module) {
    for (i32 i = 0; i < count; i++) {
        if (strcmp(slots[i].name, "rootCertificates") != 0) continue;
        MalValue value = mal_value_new_undefined();
        if (mal_vm_get_property(vm, module, mal_intrinsic_string_key(vm, (const byte *) "rootCertificates"), &value)) {
            vm->globals[slots[i].slot] = value;
        }
    }
}

void mal_host_install_node_tls(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    mal_node_net_install_tls(vm);
    if (mal_node_module_install_cached(vm, "node:tls", slots, count)) {
        node_tls_publish_lazy(vm, slots, count, mal_node_module_get_cached(vm, "node:tls"));
        return;
    }
    MalValue cached = vm->intrinsics[MAL_INTRINSIC_NODE_TLS_MODULE];
    if (!mal_value_is_undefined(cached)) {
        MAL_NODE_MODULE_PUBLISH(vm, "node:tls", slots, count, cached, node_tls);
        node_tls_publish_lazy(vm, slots, count, cached);
        return;
    }
    mal_host_install_node_net(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue module = roots[0];
    roots[1] = node_tls_class(vm, mal_value_to_object(module), "TLSSocket", 2, node_tls_socket_constructor,
        vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_PROTOTYPE], nullptr, 0, nullptr, nullptr, 0);
    roots[1] = mal_vm_function_prototype(vm, roots[1]);
    mal_node_net_tls_methods(vm, mal_value_to_object(roots[1]));
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "connect"), 0, node_tls_connect, &roots[1], 1));
    mal_intrinsic_define_data(
        vm, mal_value_to_object(module), (const byte *) "connect", roots[2],
        TLS_VISIBLE);
    node_tls_install_extras(vm, mal_value_to_object(module));
    node_tls_install_server(vm, mal_value_to_object(module), launch, roots[1]);
    vm->intrinsics[MAL_INTRINSIC_NODE_TLS_MODULE] = module;
    MAL_NODE_MODULE_PUBLISH(vm, "node:tls", slots, count, module, node_tls);
    node_tls_publish_lazy(vm, slots, count, module);
    mal_gc_unroot(&root);
}
