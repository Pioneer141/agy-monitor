#!/usr/bin/env node
/**
 * AGY Monitor — Official PreToolUse Hook: Shell Snapshot before Mutating Commands
 *
 * Strictly zero-invasion:
 *  - Always returns `{ decision: 'allow' }` (never blocks normal execution).
 *  - Only active when `prefs.boost.shellSnapshot === true`.
 *  - Uses non-destructive `git stash create` (does not alter working tree, index, or stash list)
 *    to capture a recoverable commit SHA right before a mutating shell command runs.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SHELL_SNAPSHOTS_FILENAME = 'shell_snapshots.json';
const MAX_SNAPSHOTS = 60;
const TTL_MS = 14 * 24 * 3600 * 1000;

const READONLY_CMD_RE =
  /^\s*(?:(?:cd|Set-Location|Push-Location)\s+[^;&|\r\n]+[;&]+\s*)*(?:git\s+(?:status|log|diff|show|branch|tag|rev-parse|remote|describe|ls-files|blame|shortlog|config\s+--get|commit|push|fetch|stash\s+list)\b|ls\b|dir\b|pwd\b|Get-ChildItem\b|Get-Location\b|Get-Content\b|cat\b|head\b|tail\b|type\b|echo\b|Write-Output\b|which\b|where\b|Get-Command\b|rg\b|grep\b|Select-String\b|findstr\b|wc\b|stat\b|node\s+(?:-v|--version)\b|npm\s+(?:-v|--version|test|run\s+(?:test|lint|check|sync)\b)|gh\s+(?:pr|issue|release|repo|run)\s+(?:view|list|status)\b)/i;

const INLINE_EVAL_RE = /^\s*(?:node\s+(?:-e|--eval)\b|python(?:3)?\s+-c\b)/i;
const INLINE_MUTATION_HINT_RE =
  /(?:writeFile|appendFile|unlink|rmSync|rmdir|mkdir|renameSync|copyFile|truncate|chmod|createWriteStream|open\([^)]*['"][wa+]|shutil\.|os\.remove|os\.unlink|Path\([^)]*\)\.write_|child_process|execSync|execFileSync|spawnSync|>>?)/i;
const SCRATCH_SCRIPT_RE =
  /^\s*(?:node|python(?:3)?)\s+["']?[^"'\r\n]*[\\/]\.gemini[\\/]antigravity[\\/]brain[\\/][^"'\r\n]*[\\/]scratch[\\/][^"'\r\n]+["']?\s*$/i;

const WRITE_HINT_RE =
  /(?:>>?|\b(?:rm|del|erase|rmdir|mv|move|cp|copy|mkdir|md|touch|sed|awk|perl|python|python3|node|pwsh|powershell|npm|pnpm|yarn|npx|cargo|go|pip|uv|git\s+(?:checkout|reset|clean|rebase|merge|apply|am|revert|rm|mv|cherry-pick|restore|pull)|Remove-Item|Move-Item|Copy-Item|Set-Content|Add-Content|Out-File|New-Item|Rename-Item|Clear-Content|Expand-Archive|Compress-Archive)\b)/i;

function resolvePluginDataDirs(payload = {}) {
  const dirs = [];
  const seen = new Set();
  const pushDir = (p) => {
    if (!p || typeof p !== 'string') return;
    const norm = path.resolve(p.trim());
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(norm);
  };

  if (process.env.AGY_MONITOR_PLUGIN_DATA_DIR) pushDir(process.env.AGY_MONITOR_PLUGIN_DATA_DIR);
  if (process.env.PLUGIN_DATA) pushDir(process.env.PLUGIN_DATA);

  const probeParent = (p, marker) => {
    if (!p || typeof p !== 'string') return;
    const parts = path.resolve(p).split(path.sep);
    const idx = parts.findIndex((seg) => seg.toLowerCase() === marker);
    if (idx > 0) {
      pushDir(path.join(parts.slice(0, idx).join(path.sep), 'plugin_data', 'agy-monitor'));
    }
  };
  probeParent(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'sidecar_data');
  probeParent(payload.transcriptPath, 'brain');

  const appData =
    process.env.AGY_MONITOR_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  pushDir(path.join(appData, 'plugin_data', 'agy-monitor'));
  return dirs;
}

function readLatestUserPrefs(candidateDirs) {
  let best = null;
  let bestDir = candidateDirs[0] || '';
  let bestMtime = -1;
  for (const dir of candidateDirs) {
    const fp = path.join(dir, 'user_prefs.json');
    try {
      if (!fs.existsSync(fp)) continue;
      const st = fs.statSync(fp);
      if (!st.isFile() || st.mtimeMs < bestMtime) continue;
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      best = parsed;
      bestDir = dir;
      bestMtime = st.mtimeMs;
    } catch {
      // ignore
    }
  }
  return { prefs: best, dataDir: bestDir };
}

export function shouldSnapshotCommand(commandLine) {
  const cmd = String(commandLine || '').trim();
  if (!cmd || cmd.length < 2) return false;
  if (READONLY_CMD_RE.test(cmd) && !/[>]|(?:;\s*|\|\|\s*|&&\s*)(?:rm|del|mv|Remove-Item|Set-Content|Out-File|git\s+(?:reset|checkout|clean|restore))/i.test(cmd)) {
    return false;
  }
  // Skip read-only inline eval probes (e.g. `node -e "console.log(...)"`) & external brain/scratch diagnostic scripts
  if (INLINE_EVAL_RE.test(cmd) && !INLINE_MUTATION_HINT_RE.test(cmd)) {
    return false;
  }
  if (SCRATCH_SCRIPT_RE.test(cmd)) {
    return false;
  }
  return WRITE_HINT_RE.test(cmd);
}

function runGitQuiet(cwd, args, timeoutMs = 1800) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function captureGitSnapshot(cwd, label = 'agy-shell-snapshot') {
  if (!cwd || !fs.existsSync(cwd)) return null;
  let repoRoot = '';
  try {
    repoRoot = runGitQuiet(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    return null;
  }
  if (!repoRoot) return null;

  let headSha = '';
  try {
    headSha = runGitQuiet(repoRoot, ['rev-parse', 'HEAD']);
  } catch {
    // Repo with no initial commit yet
    return null;
  }

  let stashSha = '';
  try {
    stashSha = runGitQuiet(repoRoot, ['stash', 'create', label]);
  } catch {
    stashSha = '';
  }

  const snapshotSha = stashSha || headSha;
  if (!snapshotSha) return null;

  let untrackedFiles = [];
  try {
    const raw = runGitQuiet(repoRoot, ['ls-files', '--others', '--exclude-standard']);
    if (raw) {
      untrackedFiles = raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 200);
    }
  } catch {
    untrackedFiles = [];
  }

  return {
    repoRoot,
    headSha,
    snapshotSha,
    isCleanAtCapture: !stashSha,
    untrackedFiles,
  };
}

function appendSnapshotRecord(dataDir, record, nowMs = Date.now()) {
  const filePath = path.join(dataDir, SHELL_SNAPSHOTS_FILENAME);
  let entries = [];
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed?.entries)) {
        entries = parsed.entries.filter(
          (e) => e && e.id && nowMs - Number(e.createdAtMs || 0) <= TTL_MS,
        );
      }
    }
  } catch {
    entries = [];
  }
  entries.push(record);
  const next = {
    version: 1,
    entries: entries.slice(-MAX_SNAPSHOTS),
    updatedAtMs: nowMs,
  };
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${nowMs}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    // Best effort only
  }
}

export function processShellSnapshotHook(payload = {}, { nowMs = Date.now(), forceEnabled = false } = {}) {
  const allow = { decision: 'allow' };
  try {
    if (!payload || typeof payload !== 'object') return allow;
    if (payload.hookEventName && payload.hookEventName !== 'PreToolUse') return allow;

    const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
    if (toolName && toolName !== 'run_command') return allow;

    const args = payload?.toolCall?.args || {};
    if (args.IsDaemon === true || args.isDaemon === true) return allow;
    const commandLine = String(
      args.CommandLine || args.commandLine || args.command || args.cmd || '',
    ).trim();
    if (!shouldSnapshotCommand(commandLine)) return allow;

    const candidateDirs = resolvePluginDataDirs(payload);
    const { prefs, dataDir } = readLatestUserPrefs(candidateDirs);
    if (!dataDir) return allow;
    if (fs.existsSync(path.join(dataDir, 'uninstalling.lock'))) return allow;
    if (!forceEnabled && prefs?.boost?.shellSnapshot !== true) return allow;

    const workDir =
      (typeof payload.cwd === 'string' && payload.cwd.trim()) ||
      (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
      '';
    if (!workDir) return allow;

    const snap = captureGitSnapshot(workDir);
    if (!snap) return allow;

    const id = `snap_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
    appendSnapshotRecord(
      dataDir,
      {
        id,
        convId: String(payload.conversationId || '').trim(),
        stepIdx: Number.isFinite(Number(payload.stepIdx)) ? Number(payload.stepIdx) : null,
        toolCallId: String(payload?.toolCall?.id || '').trim(),
        cwd: workDir,
        repoRoot: snap.repoRoot,
        command: commandLine.slice(0, 600),
        headSha: snap.headSha,
        snapshotSha: snap.snapshotSha,
        isCleanAtCapture: snap.isCleanAtCapture,
        untrackedFiles: snap.untrackedFiles,
        createdAtMs: nowMs,
      },
      nowMs,
    );
    return allow;
  } catch {
    return allow;
  }
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  const result = processShellSnapshotHook(payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stdout.write('{"decision":"allow"}\n');
  });
}
