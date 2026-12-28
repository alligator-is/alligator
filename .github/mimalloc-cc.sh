#!/bin/sh
# Linker for the static program (rust:1-alpine with the package mimalloc2-dev): puts mimalloc before the C
# library, so that `malloc` and the others come from it. The allocator of musl is two to four times slower with
# many calls at once (PLANUNG FP4). As `-C link-arg` it would come after musl, and both define `malloc`.
# Only for the program itself, not for the macros that the compiler loads:
#   cargo rustc … --bin <name> -- -C linker=<path of this file>
set -e
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
# Without huge pages of 2 MiB: a node without connections takes 25 instead of 79 MiB, at the same speed. It
# is the default then; MIMALLOC_ALLOW_THP=1 in the environment turns them on.
cc -O2 -c -x c -o "$dir/options.o" - <<'C'
#include <mimalloc.h>
__attribute__((constructor(101))) static void options(void) { mi_option_set_default(mi_option_allow_thp, 0); }
C
cc "$dir/options.o" -Wl,--whole-archive /usr/lib/libmimalloc.a -Wl,--no-whole-archive "$@"
