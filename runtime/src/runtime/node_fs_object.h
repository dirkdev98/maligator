#pragma once

#include "object.h"

/** node:fs/promises FileHandle with an internal, GC-owned descriptor. */
typedef struct MalNodeFsFileHandleObject {
    MalObject object;
    MalObjectStorage object_storage;
    int fd;
    /* fs stream states and maligator:fs descriptors share the layout without this flag
     * and leave the fields after it zero. */
    bool file_handle;
    /*
     * A FileHandle's references, as Node's kRefs: its own until close(), plus one per
     * operation in flight and per stream reading or writing it. The descriptor closes
     * once the last one goes, so a worker never uses a closed or reused descriptor.
     */
    u32 refs;
    /* readableWebStream() locks the handle for good, as in Node. */
    bool locked;
    /* The promise close() returned while references remain, else undefined. */
    MalValue close_promise;
} MalNodeFsFileHandleObject;

void mal_node_fs_file_handle_finalize(MalHeapHeader *cell);
