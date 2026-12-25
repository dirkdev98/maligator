#pragma once

#include "./defaults.h"

/*
 * Standard output and error may be nonblocking: another process that shares the pipe or
 * terminal can make them so at any time. A full one then refuses bytes for a moment, where
 * this program's own writes have to wait, as they would on a blocking descriptor.
 */

/* Writes everything to `fd`. Returns 0 or the errno that ended it. */
int mal_standard_stream_write(int fd, const byte *bytes, usize length);

/* Has stdio's stdout and stderr write that way too, also when exit() flushes them. */
void mal_standard_streams_protect(void);
