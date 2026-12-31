#pragma once

#include <stddef.h>

/*
 * LeakSanitizer does not look inside mappings, so after `process.exit`, which cannot
 * tear a VM or its heap down, it would report the buffers that those own. A teardown
 * unmaps them first and still finds every buffer that nothing freed.
 */
#if defined(__has_feature)
#if __has_feature(address_sanitizer)
#define MAL_LEAK_ROOTS 1
#endif
#endif
#ifdef MAL_LEAK_ROOTS
extern void __lsan_register_root_region(const void *start, size_t size);
extern void __lsan_unregister_root_region(const void *start, size_t size);
#else
#define __lsan_register_root_region(start, size) ((void) 0)
#define __lsan_unregister_root_region(start, size) ((void) 0)
#endif
