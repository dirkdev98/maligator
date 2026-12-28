#include "../pack_installers.h"
#include "../pack_operation_scope.h"
#include "runtime/maligator_assets.h"

#include <limits.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

/* The linker supplies this pointer through the program's asset object. The runner
 * supplies it through its validated image instead. Both keep the bytes for life. */
__attribute__((weak)) const u8 *mal_poc_asset_bytes;

static MalAsset *assets;
static i32 asset_count;
static bool ready;
static pthread_once_t once = PTHREAD_ONCE_INIT;

typedef struct AssetReader {
    const u8 *next;
    usize remaining;
    bool invalid;
} AssetReader;

static const u8 *take(AssetReader *r, usize size) {
    if (r->invalid || size > r->remaining) {
        r->invalid = true;
        return nullptr;
    }
    const u8 *bytes = r->next;
    r->next += size;
    r->remaining -= size;
    return bytes;
}

static u32 word(AssetReader *r) {
    const u8 *bytes = take(r, 4);
    u32 value = 0;
    if (bytes != nullptr) memcpy(&value, bytes, 4);
    return value;
}

static const char *string(AssetReader *r) {
    u32 size = word(r);
    const u8 *bytes = take(r, size);
    if (bytes == nullptr || size == 0 || memchr(bytes, 0, size) != bytes + size - 1) {
        r->invalid = true;
        return nullptr;
    }
    return (const char *) bytes;
}

static bool is_hex(const char *text, usize length) {
    if (text == nullptr || strlen(text) != length) return false;
    for (usize index = 0; index < length; index++) {
        char ch = text[index];
        if ((ch < '0' || ch > '9') && (ch < 'a' || ch > 'f')) return false;
    }
    return true;
}

static const u8 *blob(AssetReader *r, usize *size) {
    *size = word(r);
    return take(r, *size);
}

static void unpack_assets(void) {
    if (mal_poc_asset_bytes == nullptr) return;
    u32 payload_length;
    memcpy(&payload_length, mal_poc_asset_bytes, 4);
    AssetReader r = {.next = mal_poc_asset_bytes + 4, .remaining = payload_length};
    u32 count = word(&r);
    if (r.invalid || count > INT32_MAX || count > r.remaining / 23) return;
    MalAsset *table = count == 0 ? nullptr : calloc(count, sizeof(*table));
    if (count != 0 && table == nullptr) return;
    for (u32 at = 0; at < count && !r.invalid; at++) {
        MalAsset *asset = &table[at];
        asset->name = string(&r);
        asset->hash = string(&r);
        asset->version = string(&r);
        u32 directory = word(&r);
        u32 files = word(&r);
        if (!is_hex(asset->name, 32) || !is_hex(asset->hash, 64) || asset->version == nullptr ||
            asset->version[0] == '\0' || strspn(asset->version, "0123456789") != strlen(asset->version) ||
            directory > 1 || files > INT32_MAX || files > r.remaining / 22 ||
            (directory == 0 && files != 1)) {
            r.invalid = true;
            break;
        }
        asset->directory = directory != 0;
        asset->file_count = (i32) files;
        MalAssetFile *members = files == 0 ? nullptr : calloc(files, sizeof(*members));
        asset->files = members;
        if (files != 0 && members == nullptr) {
            r.invalid = true;
            break;
        }
        for (u32 member = 0; member < files && !r.invalid; member++) {
            MalAssetFile *file = &members[member];
            file->path = string(&r);
            file->digest = string(&r);
            if (!is_hex(file->digest, 64)) r.invalid = true;
            file->data = blob(&r, &file->length);
            file->brotli = blob(&r, &file->brotli_length);
            file->gzip = blob(&r, &file->gzip_length);
            if (file->brotli_length == 0) file->brotli = nullptr;
            if (file->gzip_length == 0) file->gzip = nullptr;
        }
    }
    if (r.invalid || r.remaining != 0) {
        for (u32 at = 0; at < count; at++) free((void *) table[at].files);
        free(table);
        return;
    }
    assets = table;
    asset_count = (i32) count;
    ready = true;
}

bool mal_poc_prepare_assets(void) {
    return pthread_once(&once, unpack_assets) == 0 && ready;
}

MalValue mal_poc_asset_handle(MalVm *vm, i32 function, const MalValue *operands, i32 count) {
    MAL_POC_OPERATION_SCOPE(vm, MAL_POC_ASSERT_PORTABLE_SPECIAL, function, operands, count);
    (void) function;
    if (count != 1 || !mal_value_is_string(operands[0]) || !mal_poc_prepare_assets()) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            (const byte *) "Invalid program asset table or declaration");
        return mal_value_new_undefined();
    }
    vm->live_runtime_image.assets = assets;
    vm->live_runtime_image.asset_count = asset_count;
    return MAL_OPERATION_RESULT(mal_asset_handle(vm, operands[0]));
}

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .name = MAL_POC_INSTALLER_NAME,
};
