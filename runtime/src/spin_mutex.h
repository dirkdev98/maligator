#pragma once

#include <pthread.h>

#include "./defaults.h"

/*
 * Locks a mutex whose critical sections are a few list operations but which several
 * threads take once per job, such as a work queue shared by a pool and its owner. A
 * contended pthread mutex blocks in the kernel, a round trip far longer than those
 * sections, so a short spin first keeps most handoffs in user space. Sections that may
 * block or make a system call take the mutex with pthread_mutex_lock instead.
 */
static inline void mal_mutex_lock_spinning(pthread_mutex_t *mutex) {
    for (u32 attempt = 0; attempt < 100; attempt++) {
        if (pthread_mutex_trylock(mutex) == 0) return;
#if defined(__aarch64__)
        __asm__ __volatile__("isb" ::: "memory");
#elif defined(__x86_64__) || defined(__i386__)
        __builtin_ia32_pause();
#endif
    }
    pthread_mutex_lock(mutex);
}
