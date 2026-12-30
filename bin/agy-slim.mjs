#!/usr/bin/env node
/**
 * agy-slim CLI
 *
 *   agy-slim audit    [--brain-dir <dir>] [--mcp-dir <dir>] [--days <n>] [--json]
 *   agy-slim install  [--target <geminiConfigDir>]
 *   agy-slim rollback [--target <geminiConfigDir>]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { auditTranscripts, formatAuditMarkdown } from '../lib/tool-audit.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKUP_DIR = '.agy-slim-backup';
const HOOK_SUBDIR = 'hooks/agy-slim';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i += 1;
      }
      continue;
    }
    out._.push(a);
  }
  return out;
}

function usage() {
  return [
    'agy-slim 0.1.0 - Antigravity CLI Slim Toolkit',
    '',
    'usage:',
    '  agy-slim audit    [--brain-dir <dir>] [--mcp-dir <dir>] [--days <n>] [--json]',
    '  agy-slim install  [--target <geminiConfigDir>]',
    '  agy-slim rollback [--target <geminiConfigDir>]',
    '',
  ].join('\n');
}

async function exists(p) {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readJson(p, fallback) {
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(p, value) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Files that `install` may modify or create inside the target config dir. */
async function planInstall(root, target) {
  const plan = [];
  const add = (rel, sourceAbs) => plan.push({ rel, sourceAbs });
  add('mcp/slim-fs-mcp.mjs', path.join(root, 'mcp', 'slim-fs-mcp.mjs'));
  const agents = await fs.readdir(path.join(root, 'agents'));
  for (const name of agents.sort()) if (name.endsWith('.md')) add(`agents/${name}`, path.join(root, 'agents', name));
  const hooks = await fs.readdir(path.join(root, 'hooks'));
  for (const name of hooks.sort()) {
    if (name.endsWith('.sh')) add(`${HOOK_SUBDIR}/${name}`, path.join(root, 'hooks', name));
  }
  return { plan, target };
}

async function copyFile(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(src, dest);
}

function mergeMcpConfig(existing, target) {
  const next = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
  const servers = next.mcpServers && typeof next.mcpServers === 'object' ? { ...next.mcpServers } : {};
  servers['slim-fs'] = {
    command: 'node',
    args: [path.join(target, 'mcp', 'slim-fs-mcp.mjs')],
    env: {},
  };
  next.mcpServers = servers;
  return next;
}

function mergeHooksConfig(existing, target) {
  const next = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
  const hookDir = path.join(target, HOOK_SUBDIR);
  const wrap = (name) => ({
    command: `sh ${path.join(hookDir, name)}`,
    fastPath: true,
  });
  const hooks = next.hooks && typeof next.hooks === 'object' ? { ...next.hooks } : {};
  hooks['pre-invocation'] = wrap('pre-invocation-fast.sh');
  hooks['safety-guard'] = wrap('safety-guard-fast.sh');
  hooks['pre-tool-use'] = wrap('rtk-fast.sh');
  next.hooks = hooks;
  return next;
}

async function install(targetArg) {
  const target = path.resolve(targetArg || process.env.AGY_CONFIG_DIR || path.join(process.env.HOME || '.', '.gemini', 'config'));
  await fs.mkdir(target, { recursive: true });

  const { plan } = await planInstall(PKG_ROOT, target);
  const touched = [
    ...plan.map((p) => p.rel),
    'mcp_config.json',
    'hooks.json',
  ];

  const ts = timestamp();
  const backupRoot = path.join(target, BACKUP_DIR, ts);
  const manifest = { version: '0.1.0', createdAt: new Date().toISOString(), target, files: [] };

  for (const rel of touched) {
    const abs = path.join(target, rel);
    const existed = await exists(abs);
    if (existed) {
      const dest = path.join(backupRoot, 'files', rel);
      await copyFile(abs, dest);
    }
    manifest.files.push({ rel, existed });
  }
  await fs.mkdir(backupRoot, { recursive: true });
  await fs.writeFile(path.join(backupRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  for (const item of plan) await copyFile(item.sourceAbs, path.join(target, item.rel));

  const mcpPath = path.join(target, 'mcp_config.json');
  await writeJson(mcpPath, mergeMcpConfig(await readJson(mcpPath, null), target));
  const hooksPath = path.join(target, 'hooks.json');
  await writeJson(hooksPath, mergeHooksConfig(await readJson(hooksPath, null), target));

  process.stdout.write(`installed into ${target}\nbackup: ${backupRoot}\n`);
  return { target, backupRoot, manifest };
}

async function latestBackup(target) {
  const root = path.join(target, BACKUP_DIR);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    const dir = path.join(root, dirs[i]);
    const manifest = await readJson(path.join(dir, 'manifest.json'), null);
    if (manifest && Array.isArray(manifest.files)) return { dir, manifest };
  }
  return null;
}

async function rollback(targetArg) {
  const target = path.resolve(targetArg || process.env.AGY_CONFIG_DIR || path.join(process.env.HOME || '.', '.gemini', 'config'));
  const found = await latestBackup(target);
  if (!found) {
    process.stderr.write(`no backup found under ${path.join(target, BACKUP_DIR)}\n`);
    return { target, restored: 0, removed: 0, ok: false };
  }
  let restored = 0;
  let removed = 0;
  for (const item of found.manifest.files) {
    const abs = path.join(target, item.rel);
    if (item.existed) {
      const src = path.join(found.dir, 'files', item.rel);
      if (await exists(src)) {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.copyFile(src, abs);
        restored += 1;
      }
    } else if (await exists(abs)) {
      await fs.rm(abs, { force: true });
      removed += 1;
    }
  }
  await fs.rm(found.dir, { recursive: true, force: true });
  process.stdout.write(`rolled back ${target} from ${found.dir} (restored ${restored}, removed ${removed})\n`);
  return { target, restored, removed, ok: true };
}

async function audit(args) {
  const report = await auditTranscripts({
    brainDir: typeof args['brain-dir'] === 'string' ? args['brain-dir'] : undefined,
    mcpDir: typeof args['mcp-dir'] === 'string' ? args['mcp-dir'] : undefined,
    days: args.days ? Number(args.days) : 7,
  });
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${formatAuditMarkdown(report)}\n`);
  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';
  switch (cmd) {
    case 'audit':
      await audit(args);
      return 0;
    case 'install':
      await install(typeof args.target === 'string' ? args.target : undefined);
      return 0;
    case 'rollback':
      await rollback(typeof args.target === 'string' ? args.target : undefined);
      return 0;
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(usage());
      return 0;
    default:
      process.stderr.write(`unknown command: ${cmd}\n${usage()}`);
      return 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
      process.exitCode = 1;
    });
}

export { install, rollback, audit, parseArgs, mergeMcpConfig, mergeHooksConfig };
