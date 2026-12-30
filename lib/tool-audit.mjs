/**
 * agy-slim :: tool-audit
 *
 * Audits Antigravity transcripts: which tools are actually called, how slow they are,
 * how often they fail, and how many schema bytes a slim agent profile saves.
 *
 * Zero dependencies. Node 22+.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Measured Antigravity native tool schema sizes (bytes of JSON sent to the model). */
export const BASELINE_SCHEMA_BYTES = Object.freeze({
  read_file: 6132,
  edit_file: 2410,
  update_steps: 2348,
  run_command: 1842,
  schedule: 1738,
  write_file: 1715,
  invoke_subagent: 1612,
  define_subagent: 892,
  ask_question: 724,
  manage_task: 695,
  manage_subagents: 612,
  call_mcp_tool: 438,
  send_message: 386,
  search_web: 342,
  read_resource: 298,
  list_resources: 246,
});

/** Tool set kept by the `slim-main` agent template (plus the always-present MCP bridge). */
export const SLIM_MAIN_TOOLS = Object.freeze([
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'search_web',
  'invoke_subagent',
  'manage_subagents',
  'send_message',
  'call_mcp_tool',
]);

/** Verdict thresholds (exported so callers and tests can reason about them). */
export const THRESHOLDS = Object.freeze({
  slowP95Ms: 4000,
  watchErrorRate: 0.25,
  lazyShare: 0.02,
  lazyMinTotalCalls: 50,
});

const CALL_KEYS = ['tool_calls', 'toolCalls', 'calls'];
const RESULT_TYPES = /tool_(result|response|output)|function_result/i;

function toMs(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return value > 1e11 ? value : value * 1000;
  const t = Date.parse(String(value));
  return Number.isNaN(t) ? null : t;
}

function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return 0;
  const rank = Math.max(1, Math.ceil(p * n));
  return sortedAsc[Math.min(n, rank) - 1];
}

function flatten(node, out, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 6) return;
  if (Array.isArray(node)) {
    for (const item of node) flatten(item, out, depth + 1);
    return;
  }
  out.push(node);
  for (const key of ['steps', 'messages', 'entries', 'events', 'transcript', 'items']) {
    if (Array.isArray(node[key])) for (const item of node[key]) flatten(item, out, depth + 1);
  }
  if (Array.isArray(node.content)) {
    for (const item of node.content) {
      if (item && typeof item === 'object' && !Array.isArray(item)) out.push(item);
    }
  }
}

function extractCalls(entry) {
  const calls = [];
  const push = (name, args, id) => {
    if (typeof name !== 'string' || !name) return;
    calls.push({ name, args: args && typeof args === 'object' ? args : {}, id: id ?? null });
  };
  for (const key of CALL_KEYS) {
    const raw = entry[key];
    if (!Array.isArray(raw)) continue;
    for (const c of raw) {
      if (!c || typeof c !== 'object') continue;
      if (c.function && typeof c.function === 'object') {
        let args = c.function.arguments;
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args);
          } catch {
            args = {};
          }
        }
        push(c.function.name, args, c.id ?? c.tool_call_id ?? null);
      } else {
        push(c.name ?? c.tool_name ?? c.toolName, c.args ?? c.arguments ?? c.input ?? c.parameters, c.id ?? c.tool_call_id ?? null);
      }
    }
  }
  if (Array.isArray(entry.content)) {
    for (const item of entry.content) {
      if (item && typeof item === 'object' && (item.type === 'tool_use' || item.type === 'tool_call')) {
        push(item.name, item.input ?? item.args, item.id ?? null);
      }
    }
  }
  if (calls.length === 0 && typeof entry.name === 'string' && /tool_call|tool_use/i.test(String(entry.type ?? ''))) {
    push(entry.name, entry.args ?? entry.arguments ?? entry.input, entry.id ?? null);
  }
  return calls;
}

function isErrorResult(entry) {
  if (entry.is_error === true || entry.isError === true) return true;
  if (entry.error) return true;
  const status = String(entry.status ?? entry.state ?? '').toLowerCase();
  if (status === 'error' || status === 'failed' || status === 'failure') return true;
  const text = typeof entry.output === 'string' ? entry.output : typeof entry.text === 'string' ? entry.text : '';
  return /^\s*(error|traceback|exception)\b/i.test(text) && text.length < 400;
}

function resultId(entry) {
  for (const key of ['tool_call_id', 'toolCallId', 'call_id', 'callId', 'id']) {
    const v = entry[key];
    if (typeof v === 'string' || typeof v === 'number') return String(v);
  }
  return null;
}

function resultName(entry) {
  for (const key of ['tool_name', 'toolName', 'name']) {
    if (typeof entry[key] === 'string') return entry[key];
  }
  return null;
}

/** Parse one transcript file into a flat, time-ordered step list. */
export async function parseTranscriptFile(file) {
  const text = await fs.readFile(file, 'utf8');
  const raw = [];
  const trimmed = text.trimStart();
  if (trimmed.startsWith('[') || (trimmed.startsWith('{') && !text.includes('\n{'))) {
    try {
      flatten(JSON.parse(text), raw);
    } catch {
      /* fall through to NDJSON */
    }
  }
  if (raw.length === 0) {
    for (const line of text.split('\n')) {
      const l = line.trim();
      if (!l) continue;
      const brace = l.indexOf('{');
      if (brace < 0) continue;
      try {
        flatten(JSON.parse(l.slice(brace)), raw);
      } catch {
        /* skip unparsable line */
      }
    }
  }
  const steps = raw.map((entry) => ({
    createdAt: toMs(entry.created_at ?? entry.createdAt ?? entry.timestamp ?? entry.time),
    type: String(entry.type ?? entry.kind ?? ''),
    entry,
  }));
  return steps;
}

function normalizeToolName(call) {
  if (call.name !== 'call_mcp_tool') return call.name;
  const args = call.args || {};
  const server = args.ServerName ?? args.serverName ?? args.server ?? args.server_name;
  const tool = args.ToolName ?? args.toolName ?? args.tool ?? args.tool_name;
  if (typeof server === 'string' && typeof tool === 'string' && server && tool) return `${server}.${tool}`;
  if (typeof tool === 'string' && tool) return `mcp.${tool}`;
  return 'call_mcp_tool';
}

async function collectTranscriptFiles(brainDir, transcriptFiles, days, nowMs) {
  const files = [];
  if (Array.isArray(transcriptFiles) && transcriptFiles.length) {
    for (const f of transcriptFiles) if (typeof f === 'string' && f) files.push(path.resolve(f));
    return files;
  }
  if (!brainDir) return files;
  const root = path.resolve(brainDir);
  const cutoff = nowMs - days * 86400_000;
  const walk = async (dir) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        await walk(abs);
        continue;
      }
      if (!/\.(jsonl|json|ndjson|log|txt)$/i.test(e.name)) continue;
      try {
        const st = await fs.stat(abs);
        if (st.mtimeMs >= cutoff) files.push(abs);
      } catch {
        /* ignore */
      }
    }
  };
  await walk(root);
  return files;
}

function schemaBytesOf(tool) {
  return Buffer.byteLength(JSON.stringify(tool), 'utf8');
}

/** Collect `{ name, schemaBytes }` for every MCP tool found under `mcpDir`. */
export async function scanMcpDir(mcpDir) {
  const out = [];
  if (!mcpDir) return out;
  let entries;
  try {
    entries = await fs.readdir(mcpDir, { withFileTypes: true });
  } catch {
    return out;
  }
  const harvest = (list, origin) => {
    if (!Array.isArray(list)) return;
    for (const t of list) {
      if (!t || typeof t !== 'object' || typeof t.name !== 'string') continue;
      if (!t.inputSchema && !t.parameters && !t.input_schema) continue;
      out.push({ name: t.name, schemaBytes: schemaBytesOf(t), origin });
    }
  };
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!e.isFile()) continue;
    const abs = path.join(mcpDir, e.name);
    if (/\.json$/i.test(e.name)) {
      try {
        const parsed = JSON.parse(await fs.readFile(abs, 'utf8'));
        harvest(Array.isArray(parsed) ? parsed : parsed.tools, e.name);
      } catch {
        /* ignore */
      }
      continue;
    }
    if (/\.(mjs|cjs|js)$/i.test(e.name)) {
      try {
        const mod = await import(pathToFileURL(abs).href);
        for (const key of Object.keys(mod)) {
          const v = mod[key];
          if (Array.isArray(v)) harvest(v, e.name);
        }
      } catch {
        /* ignore: not importable / side-effectful module */
      }
    }
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/**
 * Audit transcripts and produce a full report.
 * @param {{brainDir?: string, transcriptFiles?: string[], mcpDir?: string, days?: number, nowMs?: number}} opts
 */
export async function auditTranscripts(opts = {}) {
  const { brainDir, transcriptFiles, mcpDir } = opts;
  const days = Number.isFinite(opts.days) && opts.days > 0 ? Math.trunc(opts.days) : 7;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  const files = await collectTranscriptFiles(brainDir, transcriptFiles, days, nowMs);
  const perTool = new Map();
  const pending = [];
  let totalSteps = 0;
  let totalCalls = 0;
  let plannerSteps = 0;

  const bucket = (name) => {
    let b = perTool.get(name);
    if (!b) {
      b = { name, calls: 0, errors: 0, durations: [] };
      perTool.set(name, b);
    }
    return b;
  };

  for (const file of files) {
    let steps;
    try {
      steps = await parseTranscriptFile(file);
    } catch {
      continue;
    }
    steps = steps.filter((s) => s.createdAt === null || s.createdAt <= nowMs + 60_000);
    steps.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    pending.length = 0;

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      totalSteps += 1;
      const isPlanner = /planner_response/i.test(step.type);
      if (isPlanner) plannerSteps += 1;

      if (RESULT_TYPES.test(step.type) || isErrorResult(step.entry)) {
        const id = resultId(step.entry);
        const name = resultName(step.entry);
        let idx = id ? pending.findIndex((p) => p.id === id) : -1;
        if (idx === -1 && name) idx = pending.findIndex((p) => p.name === name || p.rawName === name);
        if (idx !== -1) {
          const [p] = pending.splice(idx, 1);
          if (isErrorResult(step.entry)) p.bucket.errors += 1;
        }
      }

      const calls = extractCalls(step.entry);
      if (calls.length === 0) continue;
      const next = steps[i + 1];
      const delta =
        next && step.createdAt !== null && next.createdAt !== null && next.createdAt >= step.createdAt
          ? next.createdAt - step.createdAt
          : null;
      for (const call of calls) {
        const name = normalizeToolName(call);
        const b = bucket(name);
        b.calls += 1;
        totalCalls += 1;
        if (delta !== null) b.durations.push(delta);
        pending.push({ id: call.id === null ? null : String(call.id), name, rawName: call.name, bucket: b });
      }
    }
  }

  const mcpTools = await scanMcpDir(mcpDir);
  const mcpBytes = mcpTools.reduce((sum, t) => sum + t.schemaBytes, 0);

  const tools = [...perTool.values()].map((b) => {
    const durations = b.durations.slice().sort((x, y) => x - y);
    const p50Ms = percentile(durations, 0.5);
    const p95Ms = percentile(durations, 0.95);
    const errorRate = b.calls > 0 ? b.errors / b.calls : 0;
    const share = totalCalls > 0 ? b.calls / totalCalls : 0;
    return {
      name: b.name,
      calls: b.calls,
      share: Number(share.toFixed(4)),
      errors: b.errors,
      errorRate: Number(errorRate.toFixed(4)),
      samples: durations.length,
      p50Ms,
      p95Ms,
      schemaBytes: b.name.includes('.')
        ? (mcpTools.find((t) => t.name === b.name.split('.').pop())?.schemaBytes ?? 0)
        : (BASELINE_SCHEMA_BYTES[b.name] ?? 0),
    };
  });

  tools.sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : 1));
  for (const t of tools) {
    if (t.calls === 0) t.verdict = 'drop_or_lazy';
    else if (t.share < THRESHOLDS.lazyShare && totalCalls >= THRESHOLDS.lazyMinTotalCalls) t.verdict = 'drop_or_lazy';
    else if (t.p95Ms >= THRESHOLDS.slowP95Ms || t.errorRate >= THRESHOLDS.watchErrorRate) t.verdict = 'slow_watch';
    else t.verdict = 'keep';
  }

  const baselineSchemaBytes = Object.values(BASELINE_SCHEMA_BYTES).reduce((a, b) => a + b, 0) + mcpBytes;
  const slimSchemaBytes =
    SLIM_MAIN_TOOLS.reduce((sum, name) => sum + (BASELINE_SCHEMA_BYTES[name] ?? 0), 0) + mcpBytes;
  const savedSchemaBytes = baselineSchemaBytes - slimSchemaBytes;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    windowDays: days,
    filesScanned: files.length,
    totalSteps,
    plannerSteps,
    totalCalls,
    callRate: totalSteps > 0 ? Number((totalCalls / totalSteps).toFixed(4)) : 0,
    tools,
    mcpTools,
    baselineSchemaBytes,
    slimSchemaBytes,
    savedSchemaBytes,
    thresholds: THRESHOLDS,
  };
}

/** Render an audit report as Markdown. */
export function formatAuditMarkdown(report) {
  const lines = [];
  lines.push('# agy-slim tool audit');
  lines.push('');
  lines.push(`- generated: ${report.generatedAt}`);
  lines.push(`- window: last ${report.windowDays} day(s)`);
  lines.push(`- transcripts scanned: ${report.filesScanned}`);
  lines.push(`- steps: ${report.totalSteps} (planner: ${report.plannerSteps})`);
  lines.push(`- tool calls: ${report.totalCalls} (call rate ${report.callRate})`);
  lines.push('');
  lines.push('| tool | calls | share | errors | error rate | p50 ms | p95 ms | verdict |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const t of report.tools) {
    lines.push(
      `| ${t.name} | ${t.calls} | ${t.share} | ${t.errors} | ${t.errorRate} | ${t.p50Ms} | ${t.p95Ms} | ${t.verdict} |`,
    );
  }
  if (report.tools.length === 0) lines.push('| (no tool calls found) | 0 | 0 | 0 | 0 | 0 | 0 | drop_or_lazy |');
  lines.push('');
  lines.push('## schema budget');
  lines.push('');
  lines.push(`- default full tool set: ${report.baselineSchemaBytes} B`);
  lines.push(`- slim-main profile: ${report.slimSchemaBytes} B`);
  lines.push(`- saved on every request: ${report.savedSchemaBytes} B`);
  if (report.mcpTools.length) {
    lines.push('');
    lines.push('## mcp tools');
    lines.push('');
    for (const t of report.mcpTools) lines.push(`- ${t.name}: ${t.schemaBytes} B`);
  }
  lines.push('');
  return lines.join('\n');
}

export default { auditTranscripts, formatAuditMarkdown, BASELINE_SCHEMA_BYTES, SLIM_MAIN_TOOLS, THRESHOLDS };
