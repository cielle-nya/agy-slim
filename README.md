# agy-slim — Antigravity CLI Slim Toolkit

Zero-dependency toolkit that makes an Antigravity CLI install *lean*:

* **one** hot batch-read MCP tool instead of a dozen `read_file` round trips,
* **2 ms** POSIX `sh` hook short circuits instead of ~120 ms Node hook boots,
* **three** ultra-thin agent profiles that strip ~12 KB of tool schema from every request,
* an **auditor** that tells you which tools to drop, and an installer with **byte-exact rollback**.

Requires Node **22+** and a POSIX `sh` (`dash`/`ash`/`busybox` fine). No build step, no dependencies.

```
node --test tests/agy-slim.test.mjs     # 100% offline test suite
```

## Architecture

```
agy-slim/
├── mcp/slim-fs-mcp.mjs        MCP server: batch read + auto-ls + native image blocks
├── hooks/
│   ├── pre-invocation-fast.sh  0-fork short circuit on mid-conversation invocations
│   ├── safety-guard-fast.sh    0-fork whitelist; anything risky -> full downstream guard
│   └── rtk-fast.sh             0-fork unless git/cargo/npm/... is actually invoked
├── agents/                     slim-main / chat / codeonly / media profiles
├── lib/tool-audit.mjs          transcript + schema auditor (P50/P95, verdicts)
└── bin/agy-slim.mjs            audit | install | rollback
```

### 1. `slim-fs` MCP server

Two tools, **< 1 KB of JSON schema total** (vs. 6 KB for a single native `read_file`).

| tool | arguments | behaviour |
| --- | --- | --- |
| `slim_read` | `path?`, `paths?`, `start?`, `end?`, `maxBytes?` | batch-read many files in one call; a **directory** is auto-`ls`ed; an **image** returns a native MCP `{type:"image"}` block (10 MB cap); text gets `start`/`end` line slices with `12: ` line numbers and a 32 KB default cap |
| `slim_ls` | `path?`, `depth?` (1..3), `pattern?`, `limit?` (1..500) | compact `dir/` / `file (1.2KB)` listing; skips `.git` and `node_modules` unless you point at them |

Embed it in your own MCP server:

```js
import { SLIM_FS_TOOLS, executeSlimFsTool } from 'agy-slim/mcp';

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: SLIM_FS_TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (req) =>
  executeSlimFsTool(req.params.name, req.params.arguments));
```

…or run it standalone over stdio. The transport auto-detects **NDJSON** *and* **`Content-Length:` framed** JSON-RPC 2.0 and answers in the same framing:

```sh
node mcp/slim-fs-mcp.mjs
# supports initialize, notifications/initialized, ping, tools/list, tools/call
```

### 2. 2 ms POSIX hooks

Each hook slurps stdin once with `INPUT="$(cat)"` and then decides with pure POSIX `case` globs — **no `grep`, no Node, no downstream process** on the common path. Invoke them as `sh <path>` so FUSE `noexec` mounts and `dash` both work.

| hook | fast path (0 fork, <2 ms) | falls through to |
| --- | --- | --- |
| `pre-invocation-fast.sh` | `invocationNum > 0`, or transcript below `AGY_MIN_TRANSCRIPT_BYTES` while no `/tmp/agy-ctx-warn-*` state exists | `sh pre-invocation-fast.sh node your-hook.mjs` |
| `safety-guard-fast.sh` | plain `ls`, `git status/diff/log`, `rg`, `grep`, `cat`, `head`, `tail`, `wc`, `pwd`, `which`, `write_file`, `edit_file` | `sh safety-guard-fast.sh node safety-guard.mjs` |
| `rtk-fast.sh` | no `git `/`cargo `/`npm `/`pnpm `/`pytest`/`tsc`/`jest`/`ruff `/`mypy`/`go `, **or** any `\|`, `&&`, `;` | `sh rtk-fast.sh node rtk-pre-tool-use.mjs` |

The safety guard is *strict by construction*: `rm` (raw, `"rm"` and JSON-escaped `rm\t`), `mv`, `cp`, `dd`, `mkfs`, `mke2fs`, `fdisk`, `parted`, `boot*`, `sudo`, `su`, `ssh`, `eval`, `base64`, `$(`, backticks, `\x`/`\u00`, `chmod`, `chown`, `truncate`, `unlink`, `/dev/`, redirections, `tee`, `sed`, interpreters (`python`/`node`/`perl`/`ruby`/`bash`/`sh`) and config-touching keywords (`settings.json`, `oauth`, `installation_id`, `jetski_state`, `builtin`, `antigravity-cli`, user switch/create/remove) **always** reach the full downstream AST guard. Add your own words with `AGY_GUARD_EXTRA_KEYWORDS="foo,bar|baz"`.

All three hooks are pure POSIX: no bashisms (`${var//x/y}` is never used), no `grep`, no extra processes on the fast path — so `dash`, `busybox sh` and `sh <path>` on a `noexec` FUSE mount all work.

### 3. Slim agent profiles

| profile | body | tools |
| --- | --- | --- |
| `agents/main.md` | 322 B | `write_file`, `edit_file`, `run_command`, `manage_task`, `search_web`, `invoke_subagent`, `manage_subagents`, `send_message` |
| `agents/chat.md` | 181 B | `search_web` (+ always-on `slim-fs`) |
| `agents/codeonly.md` | 80 B | `run_command`, `edit_file` |
| `agents/media.md` | 51 B | `read_file`, `send_message` |

`read_file`, `update_steps`, `schedule`, `define_subagent` and `ask_question` are dropped from the default set: that is **12 378 B of tool schema saved on every single request** (22 430 B → 10 052 B, before MCP tools).

## Performance

| path | before | after |
| --- | --- | --- |
| mid-conversation pre-invocation hook | ~120 ms (Node boot) | **< 2 ms**, 0 fork |
| safety guard on a clean `git status` | ~120 ms | **< 2 ms**, 0 fork |
| read 6 files | 6 × `read_file` round trips | 1 × `slim_read {paths:[…]}` |
| look at a PNG | base64 dump in text | native MCP image block |
| opening tool schema | 22.4 KB | 10.1 KB |

## Install

```sh
node bin/agy-slim.mjs install --target ~/.gemini/config
```

The installer

1. backs up every file it may touch into `<target>/.agy-slim-backup/<ts>/` plus a `manifest.json`,
2. copies `agents/*.md`, `hooks/agy-slim/*.sh` and `mcp/slim-fs-mcp.mjs`,
3. idempotently merges `mcp_config.json` (`slim-fs` server) and `hooks.json` (fast-path wrappers).

Re-running `install` is safe; each run takes a fresh backup.

### One-shot rollback

```sh
node bin/agy-slim.mjs rollback --target ~/.gemini/config
```

Restores every backed-up file **byte for byte** and deletes files that did not exist before the install. The consumed backup is removed, so rollback is idempotent.

## `agy-slim audit`

```sh
node bin/agy-slim.mjs audit --brain-dir ~/.gemini/antigravity/brain --mcp-dir ~/.gemini/config/mcp --days 7
node bin/agy-slim.mjs audit --json
```

Example output:

```
# agy-slim tool audit

- window: last 7 day(s)
- transcripts scanned: 12
- tool calls: 318 (call rate 0.42)

| tool | calls | share | errors | error rate | p50 ms | p95 ms | verdict |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| run_command | 120 | 0.3774 | 6 | 0.05 | 410 | 2300 | keep |
| slim-fs.slim_read | 96 | 0.3019 | 0 | 0 | 18 | 60 | keep |
| update_steps | 3 | 0.0094 | 0 | 0 | 12 | 20 | drop_or_lazy |
| schedule | 1 | 0.0031 | 1 | 1 | 9800 | 9800 | slow_watch |

## schema budget

- default full tool set: 22430 B
- slim-main profile: 10052 B
- saved on every request: 12378 B
```

Verdicts: `drop_or_lazy` (never or almost never called), `slow_watch` (p95 ≥ 4 s or error rate ≥ 25 %), `keep`.

Programmatic use:

```js
import { auditTranscripts, formatAuditMarkdown } from 'agy-slim/audit';

const report = await auditTranscripts({ brainDir, mcpDir, days: 7 });
console.log(formatAuditMarkdown(report));
```

## License

MIT © 2026 cielle-nya
