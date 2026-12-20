#pragma once

#include "vm.h"

/*
 * Web platform globals, installed by use. The compiler retains a group's installer
 * only when the program reads one of its globals, or observes the global object in
 * a way it cannot follow, so a program that never names the Fetch API neither
 * defines nor links it. Each group builds its classes once per isolate on an
 * exports object; installing the group copies those onto the global object.
 *
 * Runtime code that needs another group's classes, such as a Response body's
 * ReadableStream, ensures that group instead of reading the global object: the
 * program may not have named it, or may have replaced it. Each group's ensure and
 * installer live in the group's own file, so linking one group links only the
 * groups it depends on.
 */

/*
 * Every Web global the runtime defines, with the compiler's installer row that
 * defines it. The compiler generates its global-to-row registry from this list
 * (scripts/generate-optional-globals.ts), so a program that names one of these
 * globals either links its row or fails to build, and a name missing here is an
 * undeclared variable to the compiler. A group's row shares the group's name, and
 * installing the group publishes exactly the names listed for it, so an export
 * left out of this list never becomes a global. Rows outside the groups define
 * their globals themselves.
 */
#define MAL_WEB_GLOBALS(GLOBAL)                                                           \
    GLOBAL(events, Event)                                                                 \
    GLOBAL(events, CustomEvent)                                                           \
    GLOBAL(events, EventTarget)                                                           \
    GLOBAL(events, DOMException)                                                          \
    GLOBAL(events, AbortSignal)                                                           \
    GLOBAL(events, AbortController)                                                       \
    GLOBAL(encoding, TextEncoder)                                                         \
    GLOBAL(encoding, TextDecoder)                                                         \
    GLOBAL(streams, ReadableStream)                                                       \
    GLOBAL(streams, ReadableStreamDefaultReader)                                          \
    GLOBAL(streams, ReadableStreamBYOBReader)                                             \
    GLOBAL(streams, ReadableStreamBYOBRequest)                                            \
    GLOBAL(streams, ReadableStreamDefaultController)                                      \
    GLOBAL(streams, ReadableByteStreamController)                                         \
    GLOBAL(streams, WritableStream)                                                       \
    GLOBAL(streams, WritableStreamDefaultWriter)                                          \
    GLOBAL(streams, WritableStreamDefaultController)                                      \
    GLOBAL(streams, TransformStream)                                                      \
    GLOBAL(streams, TransformStreamDefaultController)                                     \
    GLOBAL(streams, ByteLengthQueuingStrategy)                                            \
    GLOBAL(streams, CountQueuingStrategy)                                                 \
    GLOBAL(streams, TextEncoderStream)                                                    \
    GLOBAL(streams, TextDecoderStream)                                                    \
    GLOBAL(compression, CompressionStream)                                                \
    GLOBAL(compression, DecompressionStream)                                              \
    GLOBAL(url, URL)                                                                      \
    GLOBAL(url, URLSearchParams)                                                          \
    GLOBAL(url_pattern, URLPattern)                                                       \
    GLOBAL(fetch, Headers)                                                                \
    GLOBAL(fetch, Request)                                                                \
    GLOBAL(fetch, Response)                                                               \
    GLOBAL(fetch, Blob)                                                                   \
    GLOBAL(fetch, File)                                                                   \
    GLOBAL(fetch, FormData)                                                               \
    GLOBAL(fetch_client, fetch)                                                           \
    GLOBAL(basics, atob)                                                                  \
    GLOBAL(basics, btoa)                                                                  \
    GLOBAL(basics, queueMicrotask)                                                        \
    GLOBAL(basics, structuredClone)                                                       \
    GLOBAL(basics, navigator)                                                             \
    GLOBAL(performance, performance)                                                      \
    GLOBAL(crypto, crypto)                                                                \
    GLOBAL(crypto, Crypto)                                                                \
    GLOBAL(crypto, CryptoKey)                                                             \
    GLOBAL(crypto, SubtleCrypto)                                                          \
    GLOBAL(message_events, MessageEvent)                                                  \
    GLOBAL(message_events, CloseEvent)                                                    \
    GLOBAL(message_events, ErrorEvent)                                                    \
    GLOBAL(websocket, WebSocket)
typedef enum MalWebGroup {
    MAL_WEB_GROUP_EVENTS,
    MAL_WEB_GROUP_ENCODING,
    MAL_WEB_GROUP_STREAMS,
    MAL_WEB_GROUP_URL,
    MAL_WEB_GROUP_FETCH,
    MAL_WEB_GROUP_BASICS,
    MAL_WEB_GROUP_PERFORMANCE,
    MAL_WEB_GROUP_CRYPTO,
    MAL_WEB_GROUP_FETCH_CLIENT,
    MAL_WEB_GROUP_URL_PATTERN,
    MAL_WEB_GROUP_COUNT,
} MalWebGroup;

MalValue mal_web_queue_microtask(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee);

/* Defines the group's classes on `exports`; false after throwing. */
typedef bool (*MalWebGroupBuild)(MalVm *vm, MalObject *exports);

/* The group's exports object, built on first use; null after throwing. */
MalObject *mal_web_group_ensure(MalVm *vm, MalWebGroup group, MalWebGroupBuild build);

/* Define the globals MAL_WEB_GLOBALS lists for the group's row once per isolate. */
void mal_web_group_publish(MalVm *vm, MalWebGroup group, MalWebGroupBuild build, const char *row);

/* An own data property of a group's exports, or undefined. */
MalValue mal_web_group_export(MalVm *vm, const MalObject *exports, const char *name);

#define MAL_WEB_GROUP_DEFINE(name, group, build)                                          \
    MalObject *mal_web_##name##_ensure(MalVm *vm) {                                       \
        return mal_web_group_ensure(vm, group, build);                                    \
    }                                                                                     \
    void mal_host_install_web_##name(MalVm *vm, const MalHostInstallSlot *slots,         \
        i32 count, const MalHostLaunchContext *launch) {                                  \
        (void) slots;                                                                     \
        (void) count;                                                                     \
        (void) launch;                                                                    \
        mal_web_group_publish(vm, group, build, #name);                                   \
    }

#define MAL_WEB_GROUP_DECLARE(name)                                                       \
    MalObject *mal_web_##name##_ensure(MalVm *vm);                                        \
    void mal_host_install_web_##name(MalVm *vm, const MalHostInstallSlot *slots,         \
        i32 count, const MalHostLaunchContext *launch);

MAL_WEB_GROUP_DECLARE(events)
MAL_WEB_GROUP_DECLARE(encoding)
MAL_WEB_GROUP_DECLARE(streams)
MAL_WEB_GROUP_DECLARE(url)
MAL_WEB_GROUP_DECLARE(url_pattern)
MAL_WEB_GROUP_DECLARE(fetch)
MAL_WEB_GROUP_DECLARE(basics)
MAL_WEB_GROUP_DECLARE(performance)
MAL_WEB_GROUP_DECLARE(crypto)
MAL_WEB_GROUP_DECLARE(fetch_client)

/* maligator:internal/fetch: the fetch_client group's `fetch` for `maligator:http`,
 * without defining the global. */
void mal_host_install_maligator_internal_fetch(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
