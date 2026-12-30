#!/bin/sh
# agy-slim :: pre-invocation fast path (POSIX sh, zero bashisms, 0 fork on short circuit)
# usage: sh pre-invocation-fast.sh [delegate_cmd ...]
# FUSE/noexec safe: always invoke as `sh <path>`.
INPUT="$(cat)"

# --- 2ms short circuit #1: any mid-conversation invocation (invocationNum > 0) ---
case "$INPUT" in
  *'"invocationNum":'[1-9]*|*'"invocationNum": '[1-9]*|*'"invocation_num":'[1-9]*|*'"invocation_num": '[1-9]*)
    printf '{}\n'
    exit 0
    ;;
esac

# --- 2ms short circuit #2: optional transcript size threshold ---
if [ -n "${AGY_MIN_TRANSCRIPT_BYTES:-}" ]; then
  case "$INPUT" in
    *'"transcriptPath"'*)
      TP="${INPUT#*\"transcriptPath\"}"
      TP="${TP#*\"}"
      TP="${TP%%\"*}"
      if [ -n "$TP" ] && [ -f "$TP" ]; then
        # transcript.jsonl is append-only: if raw size < threshold, effectiveSize <= raw size < threshold
        SZ="$(wc -c < "$TP" 2>/dev/null || printf '0')"
        SZ="${SZ## }"
        if [ "${SZ:-0}" -lt "${AGY_MIN_TRANSCRIPT_BYTES}" ] 2>/dev/null; then
          printf '{}\n'
          exit 0
        fi
      fi
      ;;
  esac
fi

# --- not short circuited: delegate if a downstream command was given ---
if [ "$#" -gt 0 ]; then
  printf '%s' "$INPUT" | "$@"
else
  printf '{}\n'
fi
