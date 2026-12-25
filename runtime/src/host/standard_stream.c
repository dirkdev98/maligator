#if !defined(__APPLE__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include "standard_stream.h"

#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <unistd.h>

int mal_standard_stream_write(int fd, const byte *bytes, usize length) {
    while (length > 0) {
        ssize_t written = write(fd, bytes, length);
        if (written > 0) {
            bytes += written;
            length -= (usize) written;
        } else if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd ready = {.fd = fd, .events = POLLOUT};
            if (poll(&ready, 1, -1) < 0 && errno != EINTR) return errno;
        } else if (written == 0 || errno != EINTR) {
            return written == 0 ? EIO : errno;
        }
    }
    return 0;
}

#if defined(__APPLE__)
static int stream_write(void *cookie, const char *bytes, int length) {
    int error = mal_standard_stream_write(fileno(cookie), (const byte *) bytes, (usize) length);
    if (error != 0) errno = error;
    return error == 0 ? length : -1;
}

// funopen() makes a stream without a descriptor, and other code asks for these two's.
static void streams_protect(void) {
    stdout->_write = stream_write;
    stderr->_write = stream_write;
}
#else
static ssize_t stream_write(void *cookie, const char *bytes, size_t length) {
    int error = mal_standard_stream_write((int) (intptr_t) cookie, (const byte *) bytes, length);
    if (error != 0) errno = error;
    return error == 0 ? (ssize_t) length : 0;
}

static FILE *stream_open(FILE *original, int fd, int mode) {
    FILE *stream = fopencookie((void *) (intptr_t) fd, "w", (cookie_io_functions_t) {.write = stream_write});
    if (stream == nullptr) return original;
    (void) setvbuf(stream, nullptr, mode, BUFSIZ);
    return stream;
}

static void streams_protect(void) {
    stdout = stream_open(stdout, STDOUT_FILENO, isatty(STDOUT_FILENO) ? _IOLBF : _IOFBF);
    stderr = stream_open(stderr, STDERR_FILENO, _IONBF);
}
#endif

void mal_standard_streams_protect(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    (void) pthread_once(&once, streams_protect);
}
