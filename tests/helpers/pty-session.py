"""Runs one command on a fresh pseudo-terminal and replays a keystroke script.

A forked session leader owns the terminal the way an interactive shell does: it runs
the command as the foreground job, with the terminal's slave side as stdin, stdout
and stderr, and reads `stty -g` before the job starts and after it ends. The leader
outlives the job because the exit of a session leader revokes its terminal, and the
next open of a pseudo-terminal resets its mode.

The session is one JSON argument:

    {"command": [...], "steps": [...], "timeoutMs": 10000}

Steps run in order: {"expect": text} waits until the output so far contains text,
{"send": text} types it, {"sleep": ms} waits and {"signal": name} signals the
command. The result on stdout is JSON with the transcript the terminal showed, the
exit status or terminating signal, both modes as `stty -g` prints them, and whether
the job left the mode as it found it.

With `--probe` it only reports whether a pseudo-terminal can be opened here.
"""

import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

JOB_CONTROL_SIGNALS = (
    signal.SIGINT,
    signal.SIGQUIT,
    signal.SIGTSTP,
    signal.SIGTTIN,
    signal.SIGTTOU,
)


def stty(terminal):
    return subprocess.run(
        ["stty", "-g"], stdin=terminal, capture_output=True, text=True, check=True
    ).stdout.strip()


def settled_mode(terminal):
    # The kernel may set PENDIN on a switch back to canonical mode, to retype input
    # the next read sees; it is no setting a program chose.
    mode = termios.tcgetattr(terminal)
    mode[3] &= ~termios.PENDIN
    return mode


def report(channel, message):
    os.write(channel, (json.dumps(message) + "\n").encode())


def lead_session(slave, session, channel):
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for number in JOB_CONTROL_SIGNALS:
        signal.signal(number, signal.SIG_IGN)
    before = stty(slave)
    settled = settled_mode(slave)

    def enter_foreground():
        os.setpgid(0, 0)
        os.tcsetpgrp(0, os.getpid())
        for number in JOB_CONTROL_SIGNALS:
            signal.signal(number, signal.SIG_DFL)

    job = subprocess.Popen(
        session["command"],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        preexec_fn=enter_foreground,
        cwd=session.get("cwd"),
    )
    report(channel, {"pid": job.pid})
    job.wait()
    report(
        channel,
        {
            "status": job.returncode,
            "modeBefore": before,
            "modeAfter": stty(slave),
            "modeRestored": settled_mode(slave) == settled,
        },
    )


def run(session):
    deadline = time.monotonic() + session.get("timeoutMs", 10_000) / 1000
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    reports, channel = os.pipe()
    leader = os.fork()
    if leader == 0:
        try:
            os.close(master)
            os.close(reports)
            lead_session(slave, session, channel)
        finally:
            os._exit(0)
    os.close(slave)
    os.close(channel)

    output = bytearray()
    pending = bytearray()
    messages = {}
    timed_out = False

    def remaining():
        return deadline - time.monotonic()

    def pump(wait):
        ready, _, _ = select.select([master, reports], [], [], max(wait, 0))
        if master in ready:
            try:
                output.extend(os.read(master, 65536))
            except OSError:
                pass
        if reports in ready:
            pending.extend(os.read(reports, 65536))
            while b"\n" in pending:
                line, _, rest = pending.partition(b"\n")
                pending[:] = rest
                messages.update(json.loads(line))

    def finished():
        return "status" in messages

    while "pid" not in messages and not finished() and remaining() > 0:
        pump(min(0.05, remaining()))
    for step in session.get("steps", []):
        if "expect" in step:
            wanted = step["expect"].encode()
            while wanted not in output and not finished() and remaining() > 0:
                pump(min(0.05, remaining()))
            if wanted not in output:
                break
        elif "send" in step:
            os.write(master, step["send"].encode())
        elif "sleep" in step:
            end = time.monotonic() + step["sleep"] / 1000
            while time.monotonic() < end:
                pump(end - time.monotonic())
        elif "signal" in step and "pid" in messages:
            os.kill(messages["pid"], getattr(signal, step["signal"]))

    while not finished() and remaining() > 0:
        pump(min(0.05, remaining()))
    if not finished():
        timed_out = True
        if "pid" in messages:
            os.killpg(messages["pid"], signal.SIGKILL)
        while not finished() and remaining() > -5:
            pump(0.05)
    # Output the job wrote just before it exited can still sit in the terminal.
    while select.select([master], [], [], 0.1)[0]:
        length = len(output)
        pump(0)
        if len(output) == length:
            break
    os.close(master)
    os.close(reports)
    os.waitpid(leader, 0)
    status = messages.get("status")
    return {
        "output": output.decode("utf-8", errors="replace"),
        "status": status if status is not None and status >= 0 else None,
        "signal": signal.Signals(-status).name
        if status is not None and status < 0
        else None,
        "timedOut": timed_out,
        "modeBefore": messages.get("modeBefore"),
        "modeAfter": messages.get("modeAfter"),
        "modeRestored": messages.get("modeRestored"),
    }


def main():
    if sys.argv[1:] == ["--probe"]:
        master, slave = pty.openpty()
        os.close(master)
        os.close(slave)
        print(json.dumps({"available": True}))
        return
    print(json.dumps(run(json.loads(sys.argv[1]))))


main()
