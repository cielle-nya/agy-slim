#!/bin/sh
# agy-slim :: safety-guard fast path (POSIX sh, zero bashisms, 0 fork on clean input)
# usage: sh safety-guard-fast.sh [node /path/to/safety-guard.mjs]
# Whitelist-first: anything even mildly suspicious is piped to the full downstream AST guard.
INPUT="$(cat)"

HIT=0
# rm: raw form, JSON-escaped form (\"rm\" / rm\t), and any glued separator
case "$INPUT" in
  *'rm '*|*'rm	'*|*'/rm'*|*'"rm"'|*'\"rm\"'*|*'rm -'*|*';rm'*|*'&rm'*|*'|rm'*|*'rm\t'*) HIT=1 ;;
esac
case "$INPUT" in
  *'mv '*|*'mv	'*|*'/mv'*|*'cp '*|*'cp	'*|*'/cp'*|*'dd '*|*'/dd'*|*'dd	'*|*'dd\t'*) HIT=1 ;;
esac
case "$INPUT" in
  *mkfs*|*mke2fs*|*fdisk*|*parted*|*boot*|*MKFS*|*FASTBOOT*|*BOOTCTL*) HIT=1 ;;
esac
case "$INPUT" in
  *switch-user*|*create-user*|*remove-user*|*antigravity-cli*|*settings.json*) HIT=1 ;;
esac
case "$INPUT" in
  *oauth*|*installation_id*|*jetski_state*|*builtin*) HIT=1 ;;
esac
case "$INPUT" in
  *'/dev/'*|*'\/dev\/'*|*dev/block*|*dev/sd*|*dev/nvme*|*dev/mmcblk*|*'>'*|*tee*|*sed*) HIT=1 ;;
esac
case "$INPUT" in
  *python*|*node*|*perl*|*ruby*|*bash*|*'sh '*|*'/sh'*) HIT=1 ;;
esac
case "$INPUT" in
  *'su '*|*sudo*|*ssh*|*eval*|*base64*|*'$('*|*'`'*) HIT=1 ;;
esac
case "$INPUT" in
  *'\u00'*|*'\x'*|*chmod*|*chown*|*truncate*|*unlink*|*rmdir*|*shred*) HIT=1 ;;
esac

if [ "$HIT" -eq 0 ] && [ -n "${AGY_GUARD_EXTRA_KEYWORDS:-}" ]; then
  # pure POSIX split on ',' and '|' (no forks, no ${var//x/y} bashism)
  REST="$AGY_GUARD_EXTRA_KEYWORDS"
  while [ -n "$REST" ]; do
    SEG="${REST%%,*}"
    while [ -n "$SEG" ]; do
      KW="${SEG%%|*}"
      if [ -n "$KW" ]; then
        case "$INPUT" in
          *"$KW"*) HIT=1; break ;;
        esac
      fi
      case "$SEG" in
        *'|'*) SEG="${SEG#*|}" ;;
        *) SEG='' ;;
      esac
    done
    [ "$HIT" -eq 1 ] && break
    case "$REST" in
      *,*) REST="${REST#*,}" ;;
      *) REST='' ;;
    esac
  done
fi

if [ "$HIT" -eq 1 ]; then
  if [ "$#" -gt 0 ]; then
    printf '%s' "$INPUT" | "$@"
  else
    printf '{}\n'
  fi
  exit 0
fi

# clean input (ls / git status / rg / grep / cat / write_file ...): 0 fork, allow immediately
printf '{}\n'
exit 0
