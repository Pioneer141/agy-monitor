#!/usr/bin/env node
/**
 * AGY Monitor — Official PreToolUse Hook: Automatic Large Output Slimming
 *
 * When `contextOpt` is enabled and a non-daemon, non-interactive, non-destructive
 * build/test/install/log command is invoked via `run_command`, rewrites CommandLine
 * via official `overwrite` to run through `output_slim_runner.mjs` so outputs > 8.5KB
 * are cleanly folded (head + error/fail highlights + tail + full log pointer) before
 * hitting Antigravity's 10KB spill-to-disk threshold.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER_PATH = path.join(__dirname, 'output_slim_runner.mjs');

// Commands prone to >10KB noisy stdout/stderr that benefit from transparent slimming.
// Intentionally excludes short operational `npm run <misc>` scripts (e.g. sync/pack/version).
const NOISY_CMD_RE =
  /\b(?:npm\s+(?:test|install|ci|audit|ls|outdated|run\s+(?:test|build|lint|check|typecheck|e2e|bench|compile|verify|ci|coverage)\b)|pnpm\s+(?:test|install|build|lint|run\s+(?:test|build|lint|check|typecheck|e2e|compile|verify|coverage)\b)|yarn\s+(?:test|build|install|lint|typecheck|e2e|coverage)|npx\s+(?:tsc|eslint|vitest|jest|playwright|vite|webpack|next|turbo)|pytest\b|python(?:3)?\s+-m\s+(?:pytest|unittest)|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|mvn\b|gradle\b|gradlew\b|dotnet\s+(?:test|build)|make\b|cmake\b|tsc\b|eslint\b|vitest\b|jest\b|docker\s+(?:logs|build)\b|kubectl\s+logs\b|git\s+(?:log|diff)\b|rg\b|grep\b|Select-String\b|Get-ChildItem\b.*-Recurse|find\b)\b/i;

// Never wrap interactive, destructive, bounded-short, or already-wrapped commands
const SKIP_CMD_RE =
  /(?:output_slim_runner\.mjs|\b(?:vim|nvim|nano|less|more|top|htop|ssh|scp|sftp|su|sudo|passwd|watch|tmux|screen|rm\s+-rf|Remove-Item\s+.*-Recurse|del\s+\/[sqf]|format\b|diskpart\b|git\s+push\s+--force|git\s+reset\s+--hard|git\s+clean\s+-f|shutdown\b|reboot\b)\b)/i;

const SHORT_GIT_BOUNDED_RE =
  /^\s*git\s+(?:log|diff)\b.*(?:--stat\b|--shortstat\b|--name-only\b|--name-status\b|-n\s*[1-9]\b|--max-count=[1-9]\b)/i;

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
      best = JSON.parse(fs.readFileSync(fp, 'utf8'));
      bestDir = dir;
      bestMtime = st.mtimeMs;
    } catch {
      // ignore
    }
  }
  return { prefs: best, dataDir: bestDir };
}

export function shouldSlimCommand(commandLine, args = {}) {
  if (args?.IsDaemon === true || args?.isDaemon === true) return false;
  const cmd = String(commandLine || '').trim();
  if (!cmd || cmd.length < 4 || cmd.length > 8000) return false;
  if (SKIP_CMD_RE.test(cmd)) return false;
  if (SHORT_GIT_BOUNDED_RE.test(cmd)) return false;
  // Skip commands already explicitly piping to head/tail/Select-Object -First/-Last or writing output to file
  if (/\|\s*(?:head|tail|Select-Object\s+-First|Select-Object\s+-Last|Measure-Object)\b/i.test(cmd)) {
    return false;
  }
  return NOISY_CMD_RE.test(cmd);
}

export function processOutputSlimHook(payload = {}, { forceEnabled = false, runnerPath = RUNNER_PATH } = {}) {
  const allow = { decision: 'allow' };
  try {
    if (!payload || typeof payload !== 'object') return allow;
    if (payload.hookEventName && payload.hookEventName !== 'PreToolUse') return allow;

    const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
    if (toolName && toolName !== 'run_command') return allow;

    const args = payload?.toolCall?.args || {};
    const cmdKey =
      typeof args.CommandLine === 'string'
        ? 'CommandLine'
        : typeof args.commandLine === 'string'
          ? 'commandLine'
          : typeof args.command === 'string'
            ? 'command'
            : '';
    if (!cmdKey) return allow;
    const commandLine = String(args[cmdKey] || '').trim();
    if (!shouldSlimCommand(commandLine, args)) return allow;

    const candidateDirs = resolvePluginDataDirs(payload);
    const { prefs, dataDir } = readLatestUserPrefs(candidateDirs);
    if (!dataDir) return allow;
    if (fs.existsSync(path.join(dataDir, 'uninstalling.lock'))) return allow;
    if (!forceEnabled && prefs?.boost?.contextOpt !== true) return allow;
    if (!fs.existsSync(runnerPath)) return allow;

    const specDir = path.join(dataDir, 'slim_specs');
    fs.mkdirSync(specDir, { recursive: true });
    const specId = `spec_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.json`;
    const specPath = path.join(specDir, specId);
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        commandLine,
        dataDir,
        convId: String(payload.conversationId || '').trim(),
        createdAtMs: Date.now(),
      }),
      'utf8',
    );

    const posixNode = /^node(\d+)?$/i.test(path.basename(process.execPath || ''))
      ? `"${process.execPath}"`
      : 'node';
    const wrapped =
      process.platform === 'win32'
        ? `node "${runnerPath}" --spec "${specPath}"`
        : `${posixNode} "${runnerPath}" --spec "${specPath}"`;
    return {
      decision: 'allow',
      overwrite: {
        [cmdKey]: wrapped,
      },
    };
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
  const result = processOutputSlimHook(payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stdout.write('{"decision":"allow"}\n');
  });
}
