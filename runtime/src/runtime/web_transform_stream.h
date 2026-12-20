#pragma once

#include "vm.h"

/* Installs TransformStream, its controller, and the text streams. */
void mal_transform_stream_install(MalVm *vm, MalObject *global_this);

MalObject *mal_web_compression_ensure(MalVm *vm);

void mal_host_install_web_compression(MalVm *vm, const MalHostInstallSlot *slots,
    i32 count, const MalHostLaunchContext *launch);

/* A deserialized TransformStream holding the transferred `readable` and `writable`. */
MalValue mal_transform_stream_from_transferred(MalVm *vm, MalValue readable, MalValue writable);
