#!/bin/sh
# agy-slim :: rtk fast path (POSIX sh, zero bashisms, 0 fork unless a wrapped build/test tool is called)
# usage: sh rtk-fast.sh [node /path/to/rtk-pre-tool-use.mjs]
INPUT="$(cat)"

# compound / piped / chained commands are left completely alone (no rewrite, 0 fork)
case "$INPUT" in
  *'|'*|*'&&'*|*';'*)
    printf '{}\n'
    exit 0
    ;;
esac

# only git/cargo/npm/pnpm/pytest/tsc/jest/ruff/mypy/go candidates are worth rewriting
CAND=0
case "$INPUT" in
  *'git '*|*'cargo '*|*'npm '*|*'pnpm '*|*pytest*|*tsc*|*jest*|*'ruff '*|*mypy*|*'go '*) CAND=1 ;;
esac

if [ "$CAND" -eq 1 ] && [ "$#" -gt 0 ]; then
  printf '%s' "$INPUT" | "$@"
  exit 0
fi

printf '{}\n'
exit 0
