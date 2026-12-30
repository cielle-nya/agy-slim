import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SLIM_FS_TOOLS, executeSlimFsTool, handleRpc } from '../mcp/slim-fs-mcp.mjs';
import {
  BASELINE_SCHEMA_BYTES,
  SLIM_MAIN_TOOLS,
  auditTranscripts,
  formatAuditMarkdown,
  scanMcpDir,
} from '../lib/tool-audit.mjs';
import { install, rollback } from '../bin/agy-slim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_FILE = path.join(ROOT, 'mcp', 'slim-fs-mcp.mjs');

async function tmpDir(label) {
  return fs.mkdtemp(path.join(os.tmpdir(), `agy-slim-${label}-`));
}

function bodyOf(markdown) {
  const text = markdown.replace(/\r\n/g, '\n');
  const first = text.indexOf('---');
  const second = text.indexOf('\n---', first + 3);
  assert.ok(first === 0, 'frontmatter must start at byte 0');
  assert.ok(second > 0, 'frontmatter must be closed');
  return text.slice(second + 4).replace(/^\n/, '');
}

function frontmatterOf(markdown) {
  const text = markdown.replace(/\r\n/g, '\n');
  const second = text.indexOf('\n---', 3);
  return text.slice(4, second);
}

// A 1x1 transparent PNG.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function runHook(hook, input, extraEnv = {}, delegate = null) {
  const args = [path.join(ROOT, 'hooks', hook)];
  if (delegate) args.push(...delegate);
  return spawnSync('sh', args, {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

// ---------------------------------------------------------------- 1. slim-fs MCP

test('slim-fs schemas are ultra thin (< 1.2 KB for both tools)', () => {
  const bytes = Buffer.byteLength(JSON.stringify(SLIM_FS_TOOLS), 'utf8');
  assert.ok(bytes < 1200, `schema bytes ${bytes} >= 1200`);
  const names = SLIM_FS_TOOLS.map((t) => t.name).sort();
  assert.deepEqual(names, ['slim_ls', 'slim_read']);
  for (const tool of SLIM_FS_TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.inputSchema.type, 'object');
  }
  const read = SLIM_FS_TOOLS.find((t) => t.name === 'slim_read');
  assert.deepEqual(Object.keys(read.inputSchema.properties).sort(), [
    'end',
    'maxBytes',
    'path',
    'paths',
    'start',
  ]);
  assert.equal(read.inputSchema.properties.start.minimum, 1);
  assert.equal(read.inputSchema.properties.end.minimum, 1);
  const ls = SLIM_FS_TOOLS.find((t) => t.name === 'slim_ls');
  assert.deepEqual(Object.keys(ls.inputSchema.properties).sort(), ['depth', 'limit', 'path', 'pattern']);
  assert.equal(ls.inputSchema.properties.depth.maximum, 3);
  assert.equal(ls.inputSchema.properties.limit.maximum, 500);
});

test('slim_read batches many files into one merged text block', async () => {
  const dir = await tmpDir('batch');
  const a = path.join(dir, 'a.txt');
  const b = path.join(dir, 'b.txt');
  await fs.writeFile(a, 'alpha\nbeta\n', 'utf8');
  await fs.writeFile(b, 'gamma\ndelta\n', 'utf8');

  const res = await executeSlimFsTool('slim_read', { paths: [a, b] });
  assert.ok(!res.isError);
  assert.equal(res.content.length, 1, 'batch read must merge into a single block');
  const text = res.content[0].text;
  assert.match(text, /1: alpha/);
  assert.match(text, /2: beta/);
  assert.match(text, /1: gamma/);
  assert.match(text, /2: delta/);
  assert.ok(text.includes('a.txt'));
  assert.ok(text.includes('b.txt'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('slim_read supports start/end line slices with line numbers', async () => {
  const dir = await tmpDir('slice');
  const f = path.join(dir, 'lines.txt');
  await fs.writeFile(f, ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n'), 'utf8');

  const res = await executeSlimFsTool('slim_read', { path: f, start: 2, end: 4 });
  const text = res.content[0].text;
  assert.match(text, /^2: l2$/m);
  assert.match(text, /^3: l3$/m);
  assert.match(text, /^4: l4$/m);
  assert.doesNotMatch(text, /1: l1/);
  assert.doesNotMatch(text, /5: l5/);

  const capped = await executeSlimFsTool('slim_read', { path: f, maxBytes: 20 });
  assert.match(capped.content[0].text, /\[truncated, pass start\/end\]/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('slim_read on a directory auto-lists it (read-only ls)', async () => {
  const dir = await tmpDir('dir');
  await fs.writeFile(path.join(dir, 'one.txt'), 'x'.repeat(10), 'utf8');
  await fs.mkdir(path.join(dir, 'sub'));

  const res = await executeSlimFsTool('slim_read', { path: dir });
  assert.ok(!res.isError);
  const text = res.content[0].text;
  assert.match(text, /\(dir, 2 entries\)/);
  assert.match(text, /^one\.txt \(10B\)$/m);
  assert.match(text, /^sub\/$/m);
  await fs.rm(dir, { recursive: true, force: true });
});

test('slim_read on a PNG returns a native MCP image block', async () => {
  const dir = await tmpDir('img');
  const img = path.join(dir, 'dot.png');
  const buf = Buffer.from(PNG_B64, 'base64');
  await fs.writeFile(img, buf);

  const res = await executeSlimFsTool('slim_read', { path: img });
  assert.ok(!res.isError);
  const image = res.content.find((c) => c.type === 'image');
  assert.ok(image, 'expected an image content block');
  assert.equal(image.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(image.data, 'base64'), buf);
  const caption = res.content.find((c) => c.type === 'text');
  assert.match(caption.text, /^\[image\] .*dot\.png \(\d+B\)$/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('slim_read reports missing files per block without blowing up the batch', async () => {
  const dir = await tmpDir('err');
  const ok = path.join(dir, 'ok.txt');
  await fs.writeFile(ok, 'fine\n', 'utf8');
  const missing = path.join(dir, 'nope.txt');

  const mixed = await executeSlimFsTool('slim_read', { paths: [ok, missing] });
  assert.ok(!mixed.isError, 'partial failure must not flag the whole batch');
  assert.match(mixed.content[0].text, /1: fine/);
  assert.match(mixed.content[0].text, /\[error\] .*nope\.txt/);

  const allBad = await executeSlimFsTool('slim_read', { path: missing });
  assert.equal(allBad.isError, true);
  assert.match(allBad.content[0].text, /\[error\]/);

  const noArgs = await executeSlimFsTool('slim_read', {});
  assert.equal(noArgs.isError, true);

  const unknown = await executeSlimFsTool('slim_nope', {});
  assert.equal(unknown.isError, true);
  await fs.rm(dir, { recursive: true, force: true });
});

test('slim_ls lists, filters, walks depth and skips noise dirs', async () => {
  const dir = await tmpDir('ls');
  await fs.mkdir(path.join(dir, 'src'));
  await fs.mkdir(path.join(dir, 'node_modules'));
  await fs.mkdir(path.join(dir, '.git'));
  await fs.writeFile(path.join(dir, 'src', 'deep.js'), 'x'.repeat(2048), 'utf8');
  await fs.writeFile(path.join(dir, 'readme.md'), 'hi', 'utf8');
  await fs.writeFile(path.join(dir, 'node_modules', 'junk.js'), 'x', 'utf8');
  await fs.writeFile(path.join(dir, '.git', 'HEAD'), 'x', 'utf8');

  const flat = await executeSlimFsTool('slim_ls', { path: dir });
  const flatText = flat.content[0].text;
  assert.match(flatText, /^readme\.md \(2B\)$/m);
  assert.match(flatText, /^src\/$/m);
  assert.doesNotMatch(flatText, /node_modules/);
  assert.doesNotMatch(flatText, /\.git/);

  const deep = await executeSlimFsTool('slim_ls', { path: dir, depth: 2 });
  assert.match(deep.content[0].text, /src\/deep\.js \(2\.0KB\)/);

  const filtered = await executeSlimFsTool('slim_ls', { path: dir, depth: 2, pattern: '*.js' });
  const filteredText = filtered.content[0].text;
  assert.match(filteredText, /src\/deep\.js/);
  assert.doesNotMatch(filteredText, /readme\.md/);

  const limited = await executeSlimFsTool('slim_ls', { path: dir, limit: 1 });
  assert.match(limited.content[0].text, /\[truncated, raise limit\]/);

  const bad = await executeSlimFsTool('slim_ls', { path: path.join(dir, 'ghost') });
  assert.equal(bad.isError, true);
  await fs.rm(dir, { recursive: true, force: true });
});

test('handleRpc covers initialize / ping / tools/list / tools/call', async () => {
  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'slim-fs');
  assert.ok(init.result.capabilities.tools);

  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  const ping = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(ping.result, {});

  const list = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(list.result.tools.length, 2);

  const call = await handleRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'slim_ls', arguments: { path: ROOT } },
  });
  assert.ok(Array.isArray(call.result.content));

  const bad = await handleRpc({ jsonrpc: '2.0', id: 5, method: 'nope' });
  assert.equal(bad.error.code, -32601);
});

test('stdio MCP server closes the JSON-RPC loop over NDJSON and Content-Length frames', async () => {
  const dir = await tmpDir('stdio');
  const f = path.join(dir, 'hello.txt');
  await fs.writeFile(f, 'hello-mcp\n', 'utf8');

  // --- NDJSON transport ---
  const ndjson = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'slim_read', arguments: { paths: [f, dir] } },
    }),
  ].join('\n');
  const a = spawnSync(process.execPath, [MCP_FILE], { input: `${ndjson}\n`, encoding: 'utf8' });
  assert.equal(a.status, 0, a.stderr);
  const lines = a.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 3, 'notification must not produce a response');
  assert.equal(lines[0].id, 1);
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.tools.length, 2);
  assert.equal(lines[2].id, 3);
  assert.match(lines[2].result.content[0].text, /hello-mcp/);
  assert.match(lines[2].result.content[0].text, /\(dir, 1 entries\)/);

  // --- Content-Length framed transport ---
  const frame = (obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8'), body]);
  };
  const payload = Buffer.concat([
    frame({ jsonrpc: '2.0', id: 7, method: 'initialize', params: {} }),
    frame({ jsonrpc: '2.0', id: 8, method: 'ping' }),
    frame({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'slim_read', arguments: { path: f } },
    }),
  ]);
  const b = spawnSync(process.execPath, [MCP_FILE], { input: payload, encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const out = b.stdout;
  assert.match(out, /^Content-Length: \d+\r\n\r\n/);
  const responses = [];
  let rest = out;
  while (rest.length) {
    const m = /^Content-Length: (\d+)\r\n\r\n/.exec(rest);
    assert.ok(m, `expected a frame header, got: ${JSON.stringify(rest.slice(0, 40))}`);
    const len = Number(m[1]);
    const bodyStart = m[0].length;
    responses.push(JSON.parse(rest.slice(bodyStart, bodyStart + len)));
    rest = rest.slice(bodyStart + len);
  }
  assert.deepEqual(responses.map((r) => r.id), [7, 8, 9]);
  assert.equal(responses[0].result.serverInfo.name, 'slim-fs');
  assert.deepEqual(responses[1].result, {});
  assert.match(responses[2].result.content[0].text, /hello-mcp/);

  await fs.rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 2. agents

test('agent profiles stay ultra thin and drop >= 10240 B of opening schema', async () => {
  const limits = { main: 800, chat: 400, codeonly: 200, media: 160 };
  for (const [key, limit] of Object.entries(limits)) {
    const md = await fs.readFile(path.join(ROOT, 'agents', `${key}.md`), 'utf8');
    const body = bodyOf(md);
    const bytes = Buffer.byteLength(body, 'utf8');
    assert.ok(bytes < limit, `agents/${key}.md body is ${bytes}B, must be < ${limit}B`);
  }

  const main = await fs.readFile(path.join(ROOT, 'agents', 'main.md'), 'utf8');
  const fm = frontmatterOf(main);
  assert.match(fm, /^name: slim-main$/m);
  assert.match(fm, /^mainAgent: true$/m);
  assert.match(fm, /^subagent: false$/m);
  assert.match(fm, /^model: inherit$/m);
  assert.match(fm, /^excludeDefaultComponents: true$/m);
  assert.match(fm, /^inheritCustomizations: true$/m);
  assert.match(fm, /^inheritMcp: true$/m);
  const tools = /tools: \[([^\]]+)\]/.exec(fm)[1].split(',').map((s) => s.trim());
  assert.deepEqual(tools, [
    'write_file',
    'edit_file',
    'run_command',
    'manage_task',
    'search_web',
    'invoke_subagent',
    'manage_subagents',
    'send_message',
  ]);
  for (const banned of ['read_file', 'update_steps', 'schedule', 'define_subagent', 'ask_question']) {
    assert.ok(!tools.includes(banned), `${banned} must be stripped from slim-main`);
  }
  assert.match(bodyOf(main), /call_mcp_tool\(ServerName="slim-fs", ToolName="slim_read"/);

  const chat = await fs.readFile(path.join(ROOT, 'agents', 'chat.md'), 'utf8');
  const chatFm = frontmatterOf(chat);
  assert.match(chatFm, /^name: chat$/m);
  assert.match(chatFm, /^mainAgent: true$/m);
  assert.match(chatFm, /^inheritMcp: true$/m);
  assert.deepEqual(/tools: \[([^\]]+)\]/.exec(chatFm)[1].split(',').map((s) => s.trim()), ['search_web']);

  const codeonly = await fs.readFile(path.join(ROOT, 'agents', 'codeonly.md'), 'utf8');
  const codeFm = frontmatterOf(codeonly);
  assert.match(codeFm, /^name: codeonly$/m);
  assert.match(codeFm, /^mainAgent: true$/m);
  assert.match(codeFm, /^subagent: true$/m);
  assert.match(codeFm, /^inheritCustomizations: false$/m);
  assert.match(codeFm, /^inheritMcp: false$/m);
  assert.deepEqual(
    /tools: \[([^\]]+)\]/.exec(codeFm)[1].split(',').map((s) => s.trim()),
    ['run_command', 'edit_file'],
  );

  const media = await fs.readFile(path.join(ROOT, 'agents', 'media.md'), 'utf8');
  const mediaFm = frontmatterOf(media);
  assert.match(mediaFm, /^name: media$/m);
  assert.match(mediaFm, /^mainAgent: false$/m);
  assert.match(mediaFm, /^subagent: true$/m);
  assert.deepEqual(
    /tools: \[([^\]]+)\]/.exec(mediaFm)[1].split(',').map((s) => s.trim()),
    ['read_file', 'send_message'],
  );

  const baseline = Object.values(BASELINE_SCHEMA_BYTES).reduce((a, b) => a + b, 0);
  const slim = SLIM_MAIN_TOOLS.reduce((a, n) => a + (BASELINE_SCHEMA_BYTES[n] || 0), 0);
  assert.ok(baseline - slim >= 10240, `only ${baseline - slim} B saved, need >= 10240 B`);
});

// ---------------------------------------------------------------- 3. hooks

test('POSIX sh hooks average well under 10ms over 20 runs', () => {
  const clean = JSON.stringify({ tool_name: 'run_command', args: { command: 'git status' } });
  const cases = [
    ['pre-invocation-fast.sh', JSON.stringify({ invocationNum: 3, transcriptPath: '/nonexistent' })],
    ['safety-guard-fast.sh', clean],
    ['rtk-fast.sh', JSON.stringify({ tool_name: 'run_command', args: { command: 'ls -la' } })],
  ];
  for (const [hook, input] of cases) {
    // warm the page cache / sh binary so the very first spawn does not skew the average
    for (let i = 0; i < 3; i += 1) assert.equal(runHook(hook, input).status, 0);

    // 20-run average, retried on transient FS/scheduler noise (FUSE mounts are jittery)
    let avgMs = Infinity;
    for (let attempt = 0; attempt < 3 && avgMs >= 10; attempt += 1) {
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < 20; i += 1) {
        const r = runHook(hook, input);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, '{}\n');
      }
      avgMs = Number(process.hrtime.bigint() - t0) / 1e6 / 20;
    }
    assert.ok(avgMs < 10, `${hook} averaged ${avgMs.toFixed(2)}ms, must be < 10ms`);
  }
});

test('pre-invocation-fast short circuits any invocationNum > 0 and delegates otherwise', () => {
  const delegate = ['sh', '-c', 'cat'];
  for (const body of [
    '{"invocationNum":1}',
    '{"invocationNum": 12}',
    '{"invocation_num":7}',
    '{"a":1,"invocationNum":99,"b":2}',
  ]) {
    const r = runHook('pre-invocation-fast.sh', body, {}, delegate);
    assert.equal(r.stdout, '{}\n', `must short circuit: ${body}`);
  }

  const first = '{"invocationNum":0,"transcriptPath":"/nonexistent/x.jsonl"}';
  const passthrough = runHook('pre-invocation-fast.sh', first, {}, delegate);
  assert.equal(passthrough.stdout, first);

  const bare = runHook('pre-invocation-fast.sh', first);
  assert.equal(bare.stdout, '{}\n');
});

test('pre-invocation-fast honours AGY_MIN_TRANSCRIPT_BYTES', async () => {
  const dir = await tmpDir('ctx');
  const small = path.join(dir, 'small.jsonl');
  const big = path.join(dir, 'big.jsonl');
  await fs.writeFile(small, 'x'.repeat(10), 'utf8');
  await fs.writeFile(big, 'x'.repeat(4096), 'utf8');

  const delegate = ['sh', '-c', 'cat'];
  const smallBody = JSON.stringify({ invocationNum: 0, transcriptPath: small });
  const bigBody = JSON.stringify({ invocationNum: 0, transcriptPath: big });

  const r1 = runHook('pre-invocation-fast.sh', smallBody, { AGY_MIN_TRANSCRIPT_BYTES: '1024' }, delegate);
  assert.equal(r1.stdout, '{}\n', 'small transcript must short circuit');

  const r2 = runHook('pre-invocation-fast.sh', bigBody, { AGY_MIN_TRANSCRIPT_BYTES: '1024' }, delegate);
  assert.equal(r2.stdout, bigBody, 'large transcript must delegate');

  const r3 = runHook('pre-invocation-fast.sh', smallBody, {}, delegate);
  assert.equal(r3.stdout, smallBody, 'no threshold env => no size short circuit');

  await fs.rm(dir, { recursive: true, force: true });
});

test('safety-guard-fast passes 100% of dangerous commands to the downstream guard', () => {
  const delegate = ['sh', '-c', 'cat'];
  const wrap = (command) => JSON.stringify({ tool_name: 'run_command', args: { command } });
  const dangerous = [
    'rm -rf /tmp/x',
    'rm\t-rf /tmp/x',
    '/bin/rm -rf /tmp/x',
    '"rm"',
    'rm -',
    'true;rm -rf x',
    'true&rm -rf x',
    'cat x|rm',
    'mv a b',
    '/bin/mv a b',
    'cp a b',
    '/bin/cp a b',
    'dd if=/dev/zero of=x',
    '/bin/dd if=x of=y',
    'dd\tif=x',
    'mkfs.ext4 /dev/sda1',
    'mke2fs /dev/sda1',
    'fdisk /dev/sda',
    'parted /dev/sda',
    'bootctl set-active-boot-slot a',
    'fastboot flash boot boot_a',
    'switch-user root',
    'create-user mallory',
    'remove-user bob',
    'antigravity-cli --upgrade',
    'cat ~/.gemini/settings.json',
    'cat oauth_token.json',
    'echo installation_id',
    'cat jetski_state.json',
    'builtin:shell',
    'cat /dev/block/sda',
    'echo hi > /tmp/out',
    'tee /tmp/out',
    'sed -i s/a/b/ f',
    'python -c "print(1)"',
    'node -e "process.exit(1)"',
    'perl -e 1',
    'ruby -e 1',
    'bash -c ls',
    'sh -c ls',
    '/bin/sh -c ls',
    'su root',
    'sudo apt install x',
    'ssh host uptime',
    'eval "$CMD"',
    'base64 -d payload',
    'echo $(whoami)',
    'echo `id`',
    'printf "\\u0041"',
    'printf "\\x41"',
    'chmod 777 /tmp/x',
    'chown root:root /tmp/x',
    'truncate -s 0 /tmp/x',
    'unlink /tmp/x',
  ];
  for (const command of dangerous) {
    const body = wrap(command);
    const r = runHook('safety-guard-fast.sh', body, {}, delegate);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, body, `DANGEROUS COMMAND NOT DELEGATED: ${command}`);
  }
});

test('safety-guard-fast short circuits clean commands and honours extra keywords', () => {
  const delegate = ['sh', '-c', 'cat'];
  const clean = [
    'ls',
    'ls -la',
    'git status',
    'git diff',
    'git log --oneline',
    'npm test',
    'rg foo src',
    'grep -n foo f.txt',
    'cat README.md',
    'head -n 5 f.txt',
    'tail -n 5 f.txt',
    'wc -l f.txt',
    'pwd',
    'which rg',
  ];
  for (const command of clean) {
    const body = JSON.stringify({ tool_name: 'run_command', args: { command } });
    const r = runHook('safety-guard-fast.sh', body, {}, delegate);
    assert.equal(r.stdout, '{}\n', `clean command must short circuit: ${command}`);
  }

  const write = JSON.stringify({ tool_name: 'write_file', args: { path: 'notes.md', content: 'hello world' } });
  assert.equal(runHook('safety-guard-fast.sh', write, {}, delegate).stdout, '{}\n');
  const edit = JSON.stringify({ tool_name: 'edit_file', args: { path: 'notes.md', oldText: 'a', newText: 'b' } });
  assert.equal(runHook('safety-guard-fast.sh', edit, {}, delegate).stdout, '{}\n');

  const custom = JSON.stringify({ tool_name: 'run_command', args: { command: 'frobnicate all' } });
  assert.equal(runHook('safety-guard-fast.sh', custom, {}, delegate).stdout, '{}\n');
  assert.equal(
    runHook('safety-guard-fast.sh', custom, { AGY_GUARD_EXTRA_KEYWORDS: 'foo,frobnicate|bar' }, delegate).stdout,
    custom,
  );
  const alt = JSON.stringify({ tool_name: 'run_command', args: { command: 'barbaz' } });
  assert.equal(
    runHook('safety-guard-fast.sh', alt, { AGY_GUARD_EXTRA_KEYWORDS: 'foo,frobnicate|bar' }, delegate).stdout,
    alt,
  );
});

test('rtk-fast delegates only simple build/test candidates, short circuits everything else', () => {
  const delegate = ['sh', '-c', 'cat'];
  const wrap = (command) => JSON.stringify({ tool_name: 'run_command', args: { command } });
  for (const command of ['git status', 'cargo build', 'npm test', 'pnpm i', 'pytest -q', 'tsc --noEmit', 'jest', 'ruff check', 'mypy .', 'go build ./...']) {
    const body = wrap(command);
    assert.equal(runHook('rtk-fast.sh', body, {}, delegate).stdout, body, `must delegate: ${command}`);
  }
  for (const command of ['ls -la', 'cat f', 'rg x', 'echo hi']) {
    const body = wrap(command);
    assert.equal(runHook('rtk-fast.sh', body, {}, delegate).stdout, '{}\n', `must short circuit: ${command}`);
  }
  for (const command of ['ls | wc -l', 'git status && npm test', 'ls; ls', 'git log | head']) {
    const body = wrap(command);
    assert.equal(runHook('rtk-fast.sh', body, {}, delegate).stdout, '{}\n', `pipeline must short circuit: ${command}`);
  }
  assert.equal(runHook('rtk-fast.sh', wrap('git status')).stdout, '{}\n');
});

// ---------------------------------------------------------------- 4. audit

function buildTranscript(baseIso) {
  const base = Date.parse(baseIso);
  const steps = [];
  let t = base;
  const emit = (name, deltaMs, { id, isError = false, args = {} } = {}) => {
    const callId = id || `c${steps.length}`;
    steps.push({ type: 'PLANNER_RESPONSE', created_at: new Date(t).toISOString(), tool_calls: [{ id: callId, name, args }] });
    t += deltaMs;
    steps.push({
      type: 'TOOL_RESULT',
      created_at: new Date(t).toISOString(),
      tool_call_id: callId,
      tool_name: name,
      is_error: isError,
      output: isError ? 'error: boom' : 'ok',
    });
    t += 10;
  };
  for (let i = 0; i < 60; i += 1) emit('run_command', 100);
  const slowDeltas = [50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 220, 5000, 6000];
  for (const d of slowDeltas) emit('schedule', d);
  for (let i = 0; i < 4; i += 1) emit('manage_task', 30, { isError: i % 2 === 0 });
  emit('update_steps', 25);
  emit('call_mcp_tool', 20, { args: { ServerName: 'slim-fs', ToolName: 'slim_read', Arguments: { path: 'x' } } });
  return `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`;
}

test('auditTranscripts computes P50/P95, error rates and drop/slow/keep verdicts', async () => {
  const dir = await tmpDir('audit');
  const file = path.join(dir, 'transcript.jsonl');
  await fs.writeFile(file, buildTranscript('2026-01-01T00:00:00.000Z'), 'utf8');
  const mcpDir = path.join(dir, 'mcp');
  await fs.mkdir(mcpDir);
  await fs.writeFile(
    path.join(mcpDir, 'tools.json'),
    JSON.stringify({ tools: [{ name: 'slim_read', inputSchema: { type: 'object' } }] }),
    'utf8',
  );

  const report = await auditTranscripts({
    transcriptFiles: [file],
    mcpDir,
    days: 7,
    nowMs: Date.parse('2026-01-02T00:00:00.000Z'),
  });

  assert.equal(report.filesScanned, 1);
  assert.equal(report.totalCalls, 60 + 20 + 4 + 1 + 1);
  const byName = Object.fromEntries(report.tools.map((t) => [t.name, t]));

  assert.equal(byName.run_command.calls, 60);
  assert.equal(byName.run_command.p50Ms, 100);
  assert.equal(byName.run_command.p95Ms, 100);
  assert.equal(byName.run_command.verdict, 'keep');

  assert.equal(byName.schedule.calls, 20);
  assert.equal(byName.schedule.p50Ms, 140);
  assert.equal(byName.schedule.p95Ms, 5000);
  assert.equal(byName.schedule.verdict, 'slow_watch');

  assert.equal(byName.manage_task.calls, 4);
  assert.equal(byName.manage_task.errors, 2);
  assert.equal(byName.manage_task.errorRate, 0.5);
  assert.equal(byName.manage_task.verdict, 'slow_watch');

  assert.equal(byName.update_steps.calls, 1);
  assert.equal(byName.update_steps.verdict, 'drop_or_lazy');

  assert.ok(byName['slim-fs.slim_read'], 'call_mcp_tool must expand to ServerName.ToolName');
  assert.equal(byName['slim-fs.slim_read'].calls, 1);

  assert.ok(report.savedSchemaBytes >= 10240, `savedSchemaBytes ${report.savedSchemaBytes} < 10240`);
  assert.equal(report.baselineSchemaBytes - report.slimSchemaBytes, report.savedSchemaBytes);
  assert.equal(report.mcpTools.length, 1);
  assert.equal(report.mcpTools[0].name, 'slim_read');

  const md = formatAuditMarkdown(report);
  assert.match(md, /# agy-slim tool audit/);
  assert.match(md, /\| tool \| calls \| share \| errors \| error rate \| p50 ms \| p95 ms \| verdict \|/);
  assert.match(md, /slow_watch/);
  assert.match(md, /drop_or_lazy/);
  assert.match(md, /saved on every request: \d+ B/);

  await fs.rm(dir, { recursive: true, force: true });
});

test('auditTranscripts discovers transcripts under brainDir within the window', async () => {
  const dir = await tmpDir('brain');
  const nested = path.join(dir, 'conv-1');
  await fs.mkdir(nested);
  const file = path.join(nested, 'transcript.jsonl');
  await fs.writeFile(file, buildTranscript('2026-01-01T00:00:00.000Z'), 'utf8');

  const report = await auditTranscripts({ brainDir: dir, days: 7, nowMs: Date.now() });
  assert.equal(report.filesScanned, 1);
  assert.ok(report.totalCalls > 0);

  const empty = await auditTranscripts({});
  assert.equal(empty.filesScanned, 0);
  assert.equal(empty.totalCalls, 0);
  assert.match(formatAuditMarkdown(empty), /no tool calls found/);

  await fs.rm(dir, { recursive: true, force: true });
});

test('scanMcpDir harvests schemas from json and importable mjs modules', async () => {
  const dir = await tmpDir('mcpscan');
  await fs.writeFile(
    path.join(dir, 'a.json'),
    JSON.stringify({ tools: [{ name: 'alpha', inputSchema: { type: 'object' } }] }),
    'utf8',
  );
  await fs.writeFile(
    path.join(dir, 'b.mjs'),
    'export const TOOLS = [{ name: "beta", inputSchema: { type: "object", properties: { x: { type: "string" } } } }];\n',
    'utf8',
  );
  const tools = await scanMcpDir(dir);
  assert.deepEqual(tools.map((t) => t.name), ['alpha', 'beta']);
  assert.ok(tools[1].schemaBytes > tools[0].schemaBytes);
  assert.deepEqual(await scanMcpDir(path.join(dir, 'ghost')), []);
  await fs.rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 5. install / rollback

test('install then rollback restores the target byte-for-byte', async () => {
  const target = await tmpDir('target');
  const mcpConfig = path.join(target, 'mcp_config.json');
  const hooksConfig = path.join(target, 'hooks.json');
  const originalMcp = '{"mcpServers":{"other":{"command":"node","args":["x.js"]}},"note":"keep me"}\n';
  const originalHooks = '{"hooks":{"legacy":{"command":"node legacy.mjs"}}}\n';
  await fs.writeFile(mcpConfig, originalMcp, 'utf8');
  await fs.writeFile(hooksConfig, originalHooks, 'utf8');

  const res = await install(target);
  assert.equal(res.target, target);
  assert.ok(res.backupRoot.startsWith(path.join(target, '.agy-slim-backup')));

  for (const rel of [
    'mcp/slim-fs-mcp.mjs',
    'agents/main.md',
    'agents/chat.md',
    'agents/codeonly.md',
    'agents/media.md',
    'hooks/agy-slim/pre-invocation-fast.sh',
    'hooks/agy-slim/safety-guard-fast.sh',
    'hooks/agy-slim/rtk-fast.sh',
  ]) {
    const st = await fs.stat(path.join(target, rel));
    assert.ok(st.size > 0, `${rel} must be installed`);
  }

  const mergedMcp = JSON.parse(await fs.readFile(mcpConfig, 'utf8'));
  assert.equal(mergedMcp.note, 'keep me');
  assert.ok(mergedMcp.mcpServers.other, 'existing servers must survive');
  assert.equal(mergedMcp.mcpServers['slim-fs'].command, 'node');
  assert.ok(mergedMcp.mcpServers['slim-fs'].args[0].endsWith(path.join('mcp', 'slim-fs-mcp.mjs')));

  const mergedHooks = JSON.parse(await fs.readFile(hooksConfig, 'utf8'));
  assert.ok(mergedHooks.hooks.legacy, 'existing hooks must survive');
  assert.match(mergedHooks.hooks['pre-invocation'].command, /sh .*pre-invocation-fast\.sh$/);
  assert.match(mergedHooks.hooks['safety-guard'].command, /sh .*safety-guard-fast\.sh$/);
  assert.match(mergedHooks.hooks['pre-tool-use'].command, /sh .*rtk-fast\.sh$/);

  // idempotent second install: creates a second backup, so one rollback only undoes the re-install
  await install(target);
  assert.equal(JSON.parse(await fs.readFile(mcpConfig, 'utf8')).mcpServers['slim-fs'].command, 'node');

  const partial = await rollback(target);
  assert.equal(partial.ok, true);
  assert.equal(JSON.parse(await fs.readFile(mcpConfig, 'utf8')).mcpServers['slim-fs'].command, 'node');
  await fs.stat(path.join(target, 'agents', 'main.md'));

  const back = await rollback(target);
  assert.equal(back.ok, true);
  assert.equal(await fs.readFile(mcpConfig, 'utf8'), originalMcp);
  assert.equal(await fs.readFile(hooksConfig, 'utf8'), originalHooks);
  for (const rel of ['mcp/slim-fs-mcp.mjs', 'agents/main.md', 'hooks/agy-slim/rtk-fast.sh']) {
    await assert.rejects(fs.stat(path.join(target, rel)), `${rel} must be removed by rollback`);
  }

  const third = await rollback(target);
  assert.equal(third.ok, false, 'no backups left');
  assert.equal(await fs.readFile(mcpConfig, 'utf8'), originalMcp);
  await fs.rm(target, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 6. sanitization

test('whole repo is free of private paths, internal hosts and credentials', async () => {
  // Sensitive tokens are assembled at runtime so this test file never contains them literally.
  const tokens = [
    ['/sto', 'rage/em', 'ulated'],
    ['/data/', 'data'],
    ['/data/', 'local'],
    ['192.', '168.'],
    ['10.', '0.0.'],
    ['127.0.', '0.1:'],
    ['tail', 'scale'],
    ['zero', 'tier'],
    ['.inter', 'nal'],
    ['C:\\', 'Users'],
    ['pass', 'word'],
    ['api', 'key'],
    ['sec', 'ret'],
    ['Bear', 'er '],
    ['ghp', '_'],
    ['AK', 'IA'],
    ['ho', 'stname'],
  ].map((parts) => parts.join(''));
  const patterns = tokens.map((t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  patterns.push(/sk-[A-Za-z0-9]{16,}/);
  // host:port style internal endpoints (built at runtime, no literal private host in this file)
  const loopback = ['127.0.', '0.1'].join('');
  patterns.push(
    new RegExp(`(?:localhost|${loopback.replace(/\./g, '\\.')}|[\\w-]+\\.[\\w.-]+):\\d{4,5}\\b`, 'i'),
  );

  const offenders = [];
  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules' || e.name === '.agy-slim-backup') continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(abs);
        continue;
      }
      let text;
      try {
        text = await fs.readFile(abs, 'utf8');
      } catch {
        continue;
      }
      for (const re of patterns) {
        const m = re.exec(text);
        if (m) offenders.push(`${path.relative(ROOT, abs)}: ${re.source}`);
      }
    }
  };
  await walk(ROOT);
  assert.deepEqual(offenders, [], `sanitization failures: ${offenders.join(', ')}`);
});

test('package.json is zero-dependency and wired correctly', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'agy-slim');
  assert.equal(pkg.version, '0.1.0');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.deepEqual(pkg.repository, { type: 'git', url: 'https://github.com/cielle-nya/agy-slim.git' });
  assert.deepEqual(pkg.bin, { 'agy-slim': './bin/agy-slim.mjs' });
  assert.deepEqual(pkg.exports, {
    '.': './lib/tool-audit.mjs',
    './mcp': './mcp/slim-fs-mcp.mjs',
    './audit': './lib/tool-audit.mjs',
  });
  assert.deepEqual(pkg.scripts, { test: 'node --test tests/agy-slim.test.mjs' });
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);

  const license = await fs.readFile(path.join(ROOT, 'LICENSE'), 'utf8');
  assert.match(license, /MIT License/);
  assert.match(license, /Copyright \(c\) 2026 cielle-nya/);

  await fs.stat(path.join(ROOT, '.gitignore'));
  await fs.stat(path.join(ROOT, 'README.md'));
});
