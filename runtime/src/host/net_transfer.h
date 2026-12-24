#pragma once

#include "./defaults.h"

typedef struct MalTlsClient MalTlsClient;

/*
 * A connected socket between two owners. HTTP fills it when an upgrade or CONNECT ends its
 * part of a connection, and mal_tcp_adopt continues the connection from it. Whoever holds
 * the record owns everything in it: a field that is taken is cleared, and
 * mal_net_transfer_drop closes and frees the rest. Only mal_tcp_adopt_tls takes a session,
 * so that a program without TLS does not link one.
 *
 * Bytes leave in the order `output`, records still queued in the TLS session, `pending`.
 * They arrive in the order `head`, plaintext still in the TLS session, `input`, the socket.
 */
typedef struct MalNetTransfer {
    /* -1 for a connection whose transport is a JavaScript stream. */
    int fd;
    MalTlsClient *tls;
    /* The socket's end was read before a close_notify, so the session has nothing unread. */
    bool socket_ended;
    /* Application bytes read past the message that ended HTTP's part. */
    byte *head;
    usize head_length;
    /* TLS records read from the socket and not yet given to the session. */
    byte *input;
    usize input_length;
    /* TLS records taken from the session and not yet sent. */
    byte *output;
    usize output_length;
    /* Application bytes accepted for sending, not yet encrypted for a TLS connection. */
    byte *pending;
    usize pending_length;
    /* Application bytes the connection has carried, with `head` and `pending`. */
    u64 bytes_read;
    u64 bytes_written;
    /* The connection does not keep the program alive. */
    bool unreferenced;
} MalNetTransfer;

void mal_net_transfer_drop(MalNetTransfer *transfer);
