#!/bin/sh
set -eu

case "${0##*/}" in
	cc)
		kind=clang
		tool=$POLICY_CLANG
		;;
	cxx)
		kind=clang
		tool=$POLICY_CLANGXX
		;;
	ld)
		kind=link
		tool=$POLICY_LD
		;;
esac

if [ "$kind" = clang ]; then
	# Keep cc1 inside the timed process. Linker work runs in its own process.
	set -- -Qunused-arguments -fintegrated-cc1 "--ld-path=$POLICY_LINK_WRAPPER" "$@"
fi
report="$POLICY_TOOL_REPORT/${kind}-$$.time"
exec /usr/bin/time -l -o "$report" "$tool" "$@"
