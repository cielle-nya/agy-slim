#!/usr/bin/env node
/**
 * slim-fs-mcp - single-file hot batch reader + directory lister + native MCP image server.
 *
 * Dual mode:
 *   1. Embed:  import { SLIM_FS_TOOLS, executeSlimFsTool } from 'agy-slim/mcp'
 *   2. Server: node mcp/slim-fs-mcp.mjs   (stdio JSON-RPC 2.0, NDJSON *and* Content-Length frames)
 *
 * Zero dependencies. Node 22+.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const SERVER_NAME = 'slim-fs';
export const SERVER_VERSION = '0.1.0';
export const PROTOCOL_VERSION = '2024-11-05';

const DEFAULT_MAX_BYTES = 32768;
const HARD_READ_CAP = 8 * 1024 * 1024; // never slurp more than 8MB of a text file
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // single image hard cap
const MAX_DIR_ENTRIES = 200;
const DEFAULT_LS_LIMIT = 200;
const NOISE_DIRS = new Set(['.git', 'node_modules']);
const IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** Ultra-thin tool schemas: both tools together stay well below 1.2 KB of JSON. */
export const SLIM_FS_TOOLS = [
  {
    name: 'slim_read',
    description:
      'Read many files in one call. Dir => auto ls. Image => MCP image block. start/end = line slice.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'file or dir' },
        paths: { type: 'array', items: { type: 'string' }, description: 'batch' },
        start: { type: 'integer', minimum: 1 },
        end: { type: 'integer', minimum: 1 },
        maxBytes: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'slim_ls',
    description: 'List a dir fast (depth 1..3, optional pattern, noise dirs skipped).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        depth: { type: 'integer', minimum: 1, maximum: 3 },
        pattern: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
];

function textBlock(text) {
  return { type: 'text', text };
}

function errorText(p, err) {
  const code = err && err.code ? `${err.code}: ` : '';
  const msg = err && err.message ? err.message : String(err);
  return `[error] ${p}: ${code}${msg}`;
}

function formatBytes(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

function resolvePath(p) {
  if (typeof p !== 'string' || p.length === 0) throw new Error('path must be a non-empty string');
  if (p.startsWith('file://')) {
    try {
      return path.resolve(new URL(p).pathname);
    } catch {
      /* fall through */
    }
  }
  return path.resolve(process.cwd(), p);
}

function sniffImage(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6) {
    const head = buf.subarray(0, 6).toString('latin1');
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

async function readHead(abs, cap) {
  const fh = await fs.open(abs, 'r');
  try {
    const st = await fh.stat();
    const want = Math.max(0, Math.min(cap, st.size));
    const buf = Buffer.alloc(want);
    if (want > 0) await fh.read(buf, 0, want, 0);
    return { buf, size: st.size };
  } finally {
    await fh.close();
  }
}

function clampInt(value, fallback, min, max) {
  if (!Number.isFinite(value)) return fallback;
  const v = Math.trunc(value);
  if (v < min) return min;
  if (max !== undefined && v > max) return max;
  return v;
}

async function listDirBlock(abs, label) {
  const entries = await fs.readdir(abs, { withFileTypes: true });
  const rows = [];
  for (const e of entries) {
    if (e.isDirectory()) {
      rows.push({ name: e.name, line: `${e.name}/` });
      continue;
    }
    let size = 0;
    try {
      size = (await fs.stat(path.join(abs, e.name))).size;
    } catch {
      size = 0;
    }
    rows.push({ name: e.name, line: `${e.name} (${size}B)` });
  }
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const shown = rows.slice(0, MAX_DIR_ENTRIES);
  const lines = [`==> ${label} (dir, ${rows.length} entries) <==`, ...shown.map((r) => r.line)];
  if (rows.length > shown.length) lines.push(`... [${rows.length - shown.length} more]`);
  return textBlock(lines.join('\n'));
}

async function readImageBlock(abs, label) {
  const { buf, size } = await readHead(abs, MAX_IMAGE_BYTES + 1);
  if (size > MAX_IMAGE_BYTES) {
    return [textBlock(`[error] ${label}: image too large (${size}B > ${MAX_IMAGE_BYTES}B cap)`)];
  }
  const mimeType = sniffImage(buf) || IMAGE_EXT_MIME[path.extname(abs).toLowerCase()] || 'image/png';
  return [
    { type: 'image', data: buf.toString('base64'), mimeType },
    textBlock(`[image] ${label} (${size}B)`),
  ];
}

async function readTextBlock(abs, label, { start, end, maxBytes }) {
  const { buf, size } = await readHead(abs, HARD_READ_CAP);
  if (looksBinary(buf)) {
    return textBlock(`[binary] ${label} (${size}B) - not a text file, pass a text path or an image`);
  }
  const all = buf.toString('utf8').split(/\r?\n/);
  if (all.length > 1 && all[all.length - 1] === '') all.pop();
  const from = start ? start - 1 : 0;
  const to = end ? Math.min(end, all.length) : all.length;
  const picked = from >= all.length && from > 0 ? [] : all.slice(from, Math.max(from, to));
  const body = picked.map((line, i) => `${from + i + 1}: ${line}`).join('\n');
  const header = `==> ${label} (${size}B, lines ${picked.length ? from + 1 : 0}-${from + picked.length}/${all.length}) <==`;
  let out = picked.length ? `${header}\n${body}` : `${header}\n[empty range]`;
  if (Buffer.byteLength(out, 'utf8') > maxBytes) {
    let cut = Buffer.from(out, 'utf8').subarray(0, maxBytes).toString('utf8');
    cut = cut.replace(/\uFFFD+$/, '');
    out = `${cut}\n... [truncated, pass start/end]`;
  } else if (size > HARD_READ_CAP) {
    out += '\n... [truncated, pass start/end]';
  }
  return textBlock(out);
}

async function readOne(rawPath, opts) {
  const label = String(rawPath);
  let abs;
  try {
    abs = resolvePath(label);
  } catch (err) {
    return { blocks: [textBlock(errorText(label, err))], failed: true };
  }
  try {
    const st = await fs.stat(abs);
    if (st.isDirectory()) return { blocks: [await listDirBlock(abs, label)], failed: false };
    const ext = path.extname(abs).toLowerCase();
    const probe = await readHead(abs, 16);
    const mime = sniffImage(probe.buf) || IMAGE_EXT_MIME[ext] || null;
    if (mime) return { blocks: await readImageBlock(abs, label), failed: false };
    return { blocks: [await readTextBlock(abs, label, opts)], failed: false };
  } catch (err) {
    return { blocks: [textBlock(errorText(label, err))], failed: true };
  }
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function makeMatcher(pattern) {
  if (!pattern) return () => true;
  if (/[*?]/.test(pattern)) {
    const re = globToRegExp(pattern);
    return (rel, base) => re.test(rel) || re.test(base);
  }
  const needle = pattern.toLowerCase();
  return (rel, base) => rel.toLowerCase().includes(needle) || base.toLowerCase().includes(needle);
}

async function lsTool(args) {
  const raw = args && typeof args.path === 'string' && args.path ? args.path : '.';
  const depth = clampInt(args && args.depth, 1, 1, 3);
  const limit = clampInt(args && args.limit, DEFAULT_LS_LIMIT, 1, 500);
  const match = makeMatcher(args && typeof args.pattern === 'string' ? args.pattern : '');
  const root = resolvePath(raw);
  const explicitNoise = root.split(path.sep).some((seg) => NOISE_DIRS.has(seg));
  const out = [];
  let truncated = false;

  async function walk(dir, rel, level) {
    if (out.length >= limit) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (out.length >= limit) {
        truncated = true;
        return;
      }
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        const noisy = NOISE_DIRS.has(e.name) && !explicitNoise;
        if (!noisy && match(relPath, e.name)) out.push(`${relPath}/`);
        if (!noisy && level < depth) await walk(path.join(dir, e.name), relPath, level + 1);
        continue;
      }
      if (!match(relPath, e.name)) continue;
      let size = 0;
      try {
        size = (await fs.stat(path.join(dir, e.name))).size;
      } catch {
        size = 0;
      }
      out.push(`${relPath} (${formatBytes(size)})`);
    }
  }

  let st;
  try {
    st = await fs.stat(root);
  } catch (err) {
    return { content: [textBlock(errorText(raw, err))], isError: true };
  }
  if (!st.isDirectory()) {
    return { content: [textBlock(`${raw} (${formatBytes(st.size)})`)], isError: false };
  }
  await walk(root, '', 1);
  const lines = [`==> ${raw} (depth ${depth}, ${out.length} entries) <==`, ...out];
  if (truncated) lines.push('... [truncated, raise limit]');
  return { content: [textBlock(lines.join('\n'))], isError: false };
}

async function readTool(args) {
  const a = args && typeof args === 'object' ? args : {};
  const targets = [];
  if (typeof a.path === 'string' && a.path) targets.push(a.path);
  if (Array.isArray(a.paths)) {
    for (const p of a.paths) if (typeof p === 'string' && p) targets.push(p);
  }
  if (targets.length === 0) {
    return { content: [textBlock('[error] slim_read: pass `path` or `paths`')], isError: true };
  }
  const opts = {
    start: Number.isFinite(a.start) ? Math.max(1, Math.trunc(a.start)) : 0,
    end: Number.isFinite(a.end) ? Math.max(1, Math.trunc(a.end)) : 0,
    maxBytes: clampInt(a.maxBytes, DEFAULT_MAX_BYTES, 1, HARD_READ_CAP),
  };
  if (opts.end && opts.start && opts.end < opts.start) opts.end = opts.start;

  const content = [];
  let pending = [];
  let failed = 0;
  const flush = () => {
    if (pending.length) {
      content.push(textBlock(pending.join('\n')));
      pending = [];
    }
  };
  for (const target of targets) {
    const res = await readOne(target, opts);
    if (res.failed) failed += 1;
    const [first, ...rest] = res.blocks;
    if (first && first.type === 'text' && rest.length === 0) {
      pending.push(first.text);
      continue;
    }
    flush();
    for (const b of res.blocks) content.push(b);
  }
  flush();
  return { content, isError: failed > 0 && failed === targets.length };
}

/** Execute one slim-fs tool. Always resolves to `{ content: [...], isError? }`. */
export async function executeSlimFsTool(toolName, args) {
  try {
    if (toolName === 'slim_read') return await readTool(args);
    if (toolName === 'slim_ls') return await lsTool(args);
    return { content: [textBlock(`[error] unknown tool: ${String(toolName)}`)], isError: true };
  } catch (err) {
    return { content: [textBlock(errorText(String(toolName), err))], isError: true };
  }
}

/** Handle a single decoded JSON-RPC request. Returns a response object, or null for notifications. */
export async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  const ok = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const fail = (code, message) =>
    isNotification ? null : { jsonrpc: '2.0', id, error: { code, message } };

  switch (method) {
    case 'initialize': {
      const wanted = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
      return ok({
        protocolVersion: wanted || PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }
    case 'notifications/initialized':
    case 'initialized':
      return null;
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: SLIM_FS_TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      const result = await executeSlimFsTool(name, params ? params.arguments : undefined);
      return ok(result);
    }
    default:
      return fail(-32601, `Method not found: ${String(method)}`);
  }
}

function encodeFrame(obj, framed) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (!framed) return Buffer.concat([body, Buffer.from('\n')]);
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8'), body]);
}

/** Start the stdio server. `input`/`output` default to process stdio. */
export function startStdioServer(input = process.stdin, output = process.stdout) {
  let buf = Buffer.alloc(0);
  let framed = false;
  let modeDecided = false;
  const queue = [];
  let busy = false;

  const pump = async () => {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const msg = queue.shift();
      let res;
      try {
        res = await handleRpc(msg);
      } catch (err) {
        res = {
          jsonrpc: '2.0',
          id: msg && msg.id !== undefined ? msg.id : null,
          error: { code: -32603, message: err && err.message ? err.message : String(err) },
        };
      }
      if (res) output.write(encodeFrame(res, framed));
    }
    busy = false;
  };

  const drain = () => {
    for (;;) {
      if (!modeDecided) {
        const head = buf.toString('utf8', 0, Math.min(buf.length, 64)).trimStart();
        if (head.length === 0) return;
        if (/^content-length\s*:/i.test(head)) framed = true;
        modeDecided = true;
      }
      if (framed) {
        const sep = buf.indexOf('\r\n\r\n');
        const sepLf = buf.indexOf('\n\n');
        const idx = sep !== -1 ? sep : sepLf;
        if (idx === -1) return;
        const headerText = buf.toString('utf8', 0, idx);
        const m = /content-length\s*:\s*(\d+)/i.exec(headerText);
        const skip = sep !== -1 ? 4 : 2;
        if (!m) {
          buf = buf.subarray(idx + skip);
          continue;
        }
        const len = Number(m[1]);
        if (buf.length < idx + skip + len) return;
        const body = buf.toString('utf8', idx + skip, idx + skip + len);
        buf = buf.subarray(idx + skip + len);
        try {
          queue.push(JSON.parse(body));
        } catch {
          queue.push({ __parseError: true });
        }
        continue;
      }
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.toString('utf8', 0, nl).trim();
      buf = buf.subarray(nl + 1);
      if (!line) continue;
      if (/^content-length\s*:/i.test(line)) {
        framed = true;
        buf = Buffer.concat([Buffer.from(`${line}\r\n\r\n`), buf]);
        continue;
      }
      try {
        queue.push(JSON.parse(line));
      } catch {
        queue.push({ __parseError: true });
      }
    }
  };

  input.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    drain();
    pump();
  });
  input.on('end', () => {
    drain();
    pump();
  });
  return { isFramed: () => framed };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  startStdioServer();
}

export default { SLIM_FS_TOOLS, executeSlimFsTool, handleRpc, startStdioServer };
