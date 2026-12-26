#!/bin/sh
# Works with an installed CLI from an empty directory on, the way someone does who just
# installed it. `scripts/release-clean-machine.ts` starts it with a command that runs the
# CLI on a machine that has nothing else, and with a directory on a disk that has room for
# a project, but not for its executable.
set -eu
project=$1
maligator=$2
small=$3
mkdir -p "$project"
cd "$project"

expect() {
	[ "$1" = "$2" ] && return
	echo "expected '$2', got '$1'" >&2
	exit 1
}

"$maligator" init
greeting=$("$maligator" run)
expect "$greeting" "Hello, Maligator"
"$maligator" test
executable=$("$maligator" build --production)
greeting=$("$executable")
expect "$greeting" "Hello, Maligator"

cd "$small"
"$maligator" init
if message=$("$maligator" build 2>&1); then
	echo "built $message on a disk that has no room for it" >&2
	exit 1
fi
expect "$message" "error: the disk that holds $small/.cache/mal-build/development is full; free some space and try again"
cd "$project"

"$maligator" dev >dev.log 2>&1 &
session=$!
shows() {
	attempts=0
	until grep -q "$1" dev.log; do
		attempts=$((attempts + 1))
		if [ "$attempts" -gt 600 ]; then
			echo "dev never printed '$1':" >&2
			cat dev.log >&2
			exit 1
		fi
		sleep 0.1
	done
}
shows "Hello, Maligator"
echo 'console.log("Hello again");' >src/index.ts
shows "Hello again"
# A tracer ignores the signal, so its child gets it. The list has no newline, which makes
# `read` fail after it filled the variable.
target=
children=/proc/$session/task/$session/children
[ -r "$children" ] && read -r target rest <"$children" || true
target=${target:-$session}
kill -INT "$target"
attempts=0
while kill -0 "$target" 2>/dev/null; do
	attempts=$((attempts + 1))
	if [ "$attempts" -gt 100 ]; then
		echo "dev is still running after Ctrl-C" >&2
		kill -KILL "$target"
		exit 1
	fi
	sleep 0.1
done
wait "$session" || true
