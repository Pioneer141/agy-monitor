#!/usr/bin/env node
/**
 * Official Antigravity PostToolUse + PreInvocation Hook for AGY Console "沙盒防撞墙" (sandboxMemory).
 *
 * Zero-invasive, 100% local, zero extra LLM calls:
 *  - PostToolUse (matcher: run_command): detects Windows Low-IL DLL init crashes (0xC0000142 /
 *    -1073741502 / STATUS_DLL_INIT_FAILED) and sandbox/permission failures (EPERM / EACCES /
 *    Operation not permitted / Read-only file system / Access is denied), recording normalized
 *    command signatures per workspace into `<pluginDataDir>/sandbox_memory.json`. Always outputs
 *    `{}` so tool results are never overwritten.
 *  - PreInvocation: injects ONE concise Chinese `systemMessage` when a command just hit the
 *    sandbox wall or when entering a conversation in a workspace with known sandbox-failing
 *    commands, guiding the agent to use medium-IL `boost_run_checks` or ask for unsandboxed
 *    execution instead of wasting turns retrying inside the sandbox.
 *  - Fast-path exits cleanly (`{}` / `{ decision: "allow" }`) in <5ms when `sandboxMemory` is OFF.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_ENTRIES = 40;
const MAX_RECENT = 20;
const MAX_CONVS = 30;
const MAX_PENDING_CHECKS_PER_CONV = 6;
const ENTRY_TTL_MS = 14 * 24 * 3600 * 1000;
const PENDING_HINT_TTL_MS = 15 * 60 * 1000;
const PENDING_CHECK_TTL_MS = 5 * 60 * 1000;
const TRANSCRIPT_TAIL_BYTES = 128 * 1024;

const COMPACTION_COMMAND_RE = /^\/(?:compact|clear|reset)\b/i;

const MULTI_SUBCOMMAND_BINS = new Set([
  'git',
  'adb',
  'npm',
  'pnpm',
  'yarn',
  'cargo',
  'docker',
  'podman',
  'kubectl',
  'cmake',
  'dotnet',
  'python',
  'python3',
  'py',
  'pip',
  'pip3',
  'uv',
  'winget',
  'choco',
  'scoop',
  'gradle',
  'gradlew',
  'mvn',
  'go',
  'flutter',
  'android',
  'gh',
  'az',
  'gcloud',
  'aws',
  'wsl',
  'powershell',
  'pwsh',
]);

const GLOBAL_LOW_IL_BINS = new Set([
  'adb',
  'adb.exe',
  'moc',
  'moc.exe',
  'uic',
  'uic.exe',
  'rcc',
  'rcc.exe',
  'qmlimportscanner',
  'qmlimportscanner.exe',
  'qmake',
  'qmake.exe',
  'windeployqt',
  'windeployqt.exe',
  'windbg',
  'cdb',
]);

const READONLY_SEARCH_BIN_RE = /^(?:rg|grep|egrep|fgrep|findstr|select-string|cat|type|get-content|head|tail|more|less)$/i;

const SANDBOX_FAILURE_RULES = [
  {
    code: 'win_low_il_dll_init',
    label: 'Windows 低完整性 DLL 初始化失败 (0xC0000142)',
    re: /\b(?:0x[cC]0000142|3221225794|STATUS_DLL_INIT_FAILED)\b|(?<![0-9])-1073741502\b|DLL initialization routine failed/i,
  },
  {
    code: 'win_low_il_sandbox',
    label: 'Windows 沙盒/低完整性权限受限',
    re: /\b(?:Low Mandatory Level|AppContainer|CreateProcess[^\n]{0,80}Access is denied)\b|(?:sandbox[^\n]{0,60}(?:denied|blocked|failed|restricted|read-only|not permitted))|(?:(?:denied|blocked|restricted)[^\n]{0,60}sandbox)/i,
  },
  {
    code: 'adb_daemon_sandbox',
    label: 'ADB 守护进程在沙盒内连接受限',
    re: /adb(?:\.exe)?[^\n]{0,120}(?:failed to check server version|cannot connect to daemon|protocol fault|cannot bind)/i,
  },
  {
    code: 'fs_perm_sandbox',
    label: '沙盒权限或只读文件系统拦截 (EPERM/EACCES)',
    re: /\b(?:EPERM|EACCES|EROFS)\b|Operation not permitted|Read-only file system|Access is denied|拒绝访问|cannot create temp file|Permission denied/i,
  },
];

const ZERO_EXIT_RE = /(?:^|\r?\n)Command exited with code 0\.?(?:\r?\n|$)/i;

const EXIT_FAILURE_HINT_RE =
  /(?:command\s+exited\s+with\s+code\s+(?:-[1-9][0-9]*|[1-9][0-9]*)|exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*(?:-[1-9][0-9]*|[1-9][0-9]*)|"isError"\s*:\s*true|Command failed|terminated with|returned non-zero)/i;

const SELF_INJECTED_MARKER_RE = /【AGY沙盒防撞墙(?:记忆)?】/;

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomicSync(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      fs.copyFileSync(tmp, filePath);
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  } catch {
    // non-fatal
  }
}

function inferAppDataFromExecDir(rawDir) {
  if (!rawDir || !String(rawDir).trim()) return '';
  let cursor = path.resolve(String(rawDir).trim());
  while (cursor && cursor !== path.dirname(cursor)) {
    if (path.basename(cursor) === 'sidecar_data') {
      return path.dirname(cursor);
    }
    cursor = path.dirname(cursor);
  }
  return '';
}

function inferAppDataFromTranscript(transcriptPath) {
  if (!transcriptPath || !String(transcriptPath).trim()) return '';
  let cursor = path.resolve(String(transcriptPath).trim());
  while (cursor && cursor !== path.dirname(cursor)) {
    if (path.basename(cursor) === 'brain') {
      return path.dirname(cursor);
    }
    cursor = path.dirname(cursor);
  }
  return '';
}

function resolvePluginDataDirs(explicitDir, appDataDir) {
  if (explicitDir && String(explicitDir).trim()) {
    return [path.resolve(String(explicitDir).trim())];
  }
  const dirs = [];
  const addDir = (raw) => {
    if (!raw || !String(raw).trim()) return;
    const resolved = path.resolve(String(raw).trim());
    if (!dirs.some((d) => d.toLowerCase() === resolved.toLowerCase())) {
      dirs.push(resolved);
    }
  };
  addDir(process.env.AGY_MONITOR_PLUGIN_DATA_DIR);
  addDir(process.env.PLUGIN_DATA);
  const inferredExec = inferAppDataFromExecDir(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (inferredExec) {
    addDir(path.join(inferredExec, 'plugin_data', 'agy-monitor'));
  }
  const resolvedAppData =
    appDataDir ||
    process.env.AGY_MONITOR_APP_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity');
  addDir(path.join(path.resolve(resolvedAppData), 'plugin_data', 'agy-monitor'));
  return dirs;
}

function readLatestUserPrefs(candidateDirs) {
  let bestPrefs = null;
  let bestMtime = -1;
  let bestDir = candidateDirs[0];
  for (const dir of candidateDirs) {
    const prefsPath = path.join(dir, 'user_prefs.json');
    try {
      const st = fs.statSync(prefsPath);
      if (!st.isFile()) continue;
      const parsed = readJsonSafe(prefsPath);
      if (parsed && typeof parsed === 'object' && st.mtimeMs >= bestMtime) {
        bestPrefs = parsed;
        bestMtime = st.mtimeMs;
        bestDir = dir;
      }
    } catch {
      // continue probing
    }
  }
  return { prefs: bestPrefs, activeDataDir: bestDir };
}

function normalizeWorkspaceKey(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  try {
    return path.resolve(s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  } catch {
    return s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
}

function resolveWorkspaceKey(payload) {
  const ws = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  for (const item of ws) {
    const norm = normalizeWorkspaceKey(item);
    if (norm) return norm;
  }
  return normalizeWorkspaceKey(payload?.cwd || '');
}

/**
 * Extract a stable, compact command signature from a raw shell command line,
 * stripping directory switches, quotes, full executable paths, and noisy arguments.
 */
export function extractCommandSignature(rawCommandLine) {
  let cmd = String(rawCommandLine || '').trim();
  if (!cmd) return { signature: '', bin: '', preview: '' };

  const preview = cmd.replace(/\s+/g, ' ').slice(0, 120);

  // Strip leading `cd ... ;` / `Set-Location ... ;` / `& ` / `cmd /c ` wrappers
  let segments = cmd
    .split(/(?:&&|\|\||;|\r?\n)/)
    .map((s) => s.trim())
    .filter(Boolean);

  let chosen = '';
  for (const seg of segments) {
    if (/^(?:cd|chdir|pushd|popd|set-location|sl|export|set|\$env:[a-z0-9_]+\s*=)\b/i.test(seg)) {
      continue;
    }
    chosen = seg;
    break;
  }
  if (!chosen) chosen = segments[0] || cmd;

  // Strip PowerShell call operator `& ` and leading VAR=val assignments
  chosen = chosen.replace(/^&\s+/, '').trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.test(chosen)) {
    chosen = chosen.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/, '').trim();
  }

  // Tokenize first 6 tokens respecting quotes so leading flag+value pairs (e.g. `adb -s <id> devices`, `git -C <dir> push`) resolve cleanly
  const tokens = [];
  const tokRe = /"([^"]+)"|'([^']+)'|([^\s]+)/g;
  let m;
  while ((m = tokRe.exec(chosen)) !== null && tokens.length < 6) {
    const tok = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (tok) tokens.push(tok);
  }
  if (tokens.length === 0) return { signature: '', bin: '', preview };

  const rawBin = tokens[0].replace(/^["']|["']$/g, '');
  const baseBin = path.basename(rawBin.replace(/\\/g, '/')).toLowerCase();
  const binNoExt = baseBin.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '');

  // Keep `.exe` when executable isn't a common cross-platform multi-subcommand CLI
  const displayBin = MULTI_SUBCOMMAND_BINS.has(binNoExt) ? binNoExt : baseBin;

  if (MULTI_SUBCOMMAND_BINS.has(binNoExt)) {
    const VALUE_TAKING_FLAGS = new Set([
      '-s', '-c', '-h', '-p', '-t', '-f', '-m', '-n', '-u', '-w',
      '--cwd', '--prefix', '--dir', '--host', '--port', '--profile', '--context', '--namespace', '--manifest-path',
    ]);
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) continue;
      if (tok === '--build' || tok === '--install' || tok === '--test') {
        return { signature: `${displayBin} ${tok}`, bin: displayBin, preview };
      }
      if (tok.startsWith('-')) {
        if (VALUE_TAKING_FLAGS.has(tok.toLowerCase()) && !tok.includes('=')) {
          i += 1;
        }
        continue;
      }
      if (/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,31}$/.test(tok) && !tok.includes('/') && !tok.includes('\\')) {
        return { signature: `${displayBin} ${tok.toLowerCase()}`, bin: displayBin, preview };
      }
      break;
    }
  }

  return { signature: displayBin, bin: displayBin, preview };
}

/**
 * Inspect error + exact tool step output to detect a genuine sandbox / Low-IL failure.
 */
export function detectSandboxFailure({ errorText = '', outputText = '', commandLine = '' } = {}) {
  const errStr = String(errorText || '').trim();
  const outStr = String(outputText || '').trim();
  const sigInfo = extractCommandSignature(commandLine);

  // Never treat our own injected system reminder text as a command failure
  if (!errStr && SELF_INJECTED_MARKER_RE.test(outStr)) {
    return null;
  }

  // Guard against false positives when read-only search commands simply print source text like "EPERM"
  if (!errStr && READONLY_SEARCH_BIN_RE.test(sigInfo.bin.replace(/\.exe$/i, ''))) {
    return null;
  }

  // A command that explicitly exited with code 0 (and no host error) is never a sandbox crash,
  // even if its stdout prints documentation/changelogs mentioning 0xC0000142 or EPERM.
  if (!errStr && ZERO_EXIT_RE.test(outStr)) {
    return null;
  }

  const combined = errStr ? `${errStr}\n${outStr}` : outStr;
  if (!combined) return null;

  // If no explicit `error` field from host, require a real non-zero exit/failure indicator in output
  if (!errStr && !EXIT_FAILURE_HINT_RE.test(outStr)) {
    return null;
  }

  for (const rule of SANDBOX_FAILURE_RULES) {
    if (rule.re.test(combined)) {
      return {
        reasonCode: rule.code,
        reasonLabel: rule.label,
        signature: sigInfo.signature || 'run_command',
        bin: sigInfo.bin || '',
        commandPreview: sigInfo.preview,
      };
    }
  }
  return null;
}

function parseStepIdx(raw) {
  if (Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return -1;
}

function isToolResultTranscriptEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const type = String(entry.type || '').toUpperCase();
  const source = String(entry.source || '').toUpperCase();
  if (
    type === 'SYSTEM_MESSAGE' ||
    type === 'PLANNER_RESPONSE' ||
    type === 'USER_INPUT' ||
    source === 'SYSTEM_SDK' ||
    source === 'USER_EXPLICIT'
  ) {
    return false;
  }
  return typeof entry.content === 'string';
}

/**
 * Strictly locate the exact transcript tool-result record for a specific `stepIdx`
 * (or legacy `toolCallId`). NEVER falls back to arbitrary trailing lines, preventing
 * cross-step pollution and self-triggered feedback loops from prior SYSTEM_MESSAGE rows.
 */
function readTranscriptOutputForStep(transcriptPath, { stepIdx = -1, toolCallId = '' } = {}) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { found: false, content: '' };
  }
  const hasStepIdx = Number.isInteger(stepIdx) && stepIdx >= 0;
  const hasToolCallId = Boolean(toolCallId && typeof toolCallId === 'string');
  if (!hasStepIdx && !hasToolCallId) {
    return { found: false, content: '' };
  }

  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0) return { found: false, content: '' };
    const bytesToRead = Math.min(st.size, TRANSCRIPT_TAIL_BYTES);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(bytesToRead);
      fs.readSync(fd, buf, 0, bytesToRead, st.size - bytesToRead);
      const raw = buf.toString('utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isToolResultTranscriptEntry(parsed)) continue;
        if (hasStepIdx) {
          if (Number(parsed.step_index) === stepIdx) {
            return { found: true, content: parsed.content };
          }
        } else if (hasToolCallId && line.includes(toolCallId)) {
          return { found: true, content: parsed.content };
        }
      }
      return { found: false, content: '' };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { found: false, content: '' };
  }
}

function loadMemoryState(filePath, nowMs) {
  const raw = readJsonSafe(filePath);
  const cutoff = nowMs - ENTRY_TTL_MS;
  const entries = (Array.isArray(raw?.entries) ? raw.entries : []).filter(
    (e) => e && typeof e.signature === 'string' && e.signature && Number(e.lastSeenAtMs || 0) >= cutoff,
  );
  const recent = (Array.isArray(raw?.recent) ? raw.recent : []).slice(0, MAX_RECENT);

  const pendingConvHints = {};
  if (raw?.pendingConvHints && typeof raw.pendingConvHints === 'object') {
    for (const [cid, item] of Object.entries(raw.pendingConvHints)) {
      if (item && Number(item.atMs || 0) >= nowMs - PENDING_HINT_TTL_MS) {
        pendingConvHints[cid] = item;
      }
    }
  }

  const pendingChecks = {};
  if (raw?.pendingChecks && typeof raw.pendingChecks === 'object') {
    for (const [cid, list] of Object.entries(raw.pendingChecks)) {
      if (!Array.isArray(list)) continue;
      const valid = list
        .filter(
          (item) =>
            item &&
            Number.isInteger(item.stepIdx) &&
            item.stepIdx >= 0 &&
            typeof item.commandLine === 'string' &&
            item.commandLine &&
            Number(item.atMs || 0) >= nowMs - PENDING_CHECK_TTL_MS,
        )
        .slice(-MAX_PENDING_CHECKS_PER_CONV);
      if (valid.length > 0) {
        pendingChecks[cid] = valid;
      }
    }
  }

  const hintedConvs = {};
  if (raw?.hintedConvs && typeof raw.hintedConvs === 'object') {
    const sortedConvs = Object.entries(raw.hintedConvs)
      .filter(([, v]) => v && Number(v.atMs || 0) >= cutoff)
      .sort((a, b) => Number(b[1].atMs || 0) - Number(a[1].atMs || 0))
      .slice(0, MAX_CONVS);
    for (const [cid, item] of sortedConvs) {
      hintedConvs[cid] = item;
    }
  }

  return {
    version: 1,
    updatedAtMs: Number(raw?.updatedAtMs || 0),
    captureCount: Math.max(0, Number(raw?.captureCount || 0)),
    hintCount: Math.max(0, Number(raw?.hintCount || 0)),
    entries,
    pendingConvHints,
    pendingChecks,
    hintedConvs,
    recent,
  };
}

function recordSandboxHit(state, { hit, workspaceKey, convId, nowMs }) {
  const entryKey = `${workspaceKey || '*'}|${hit.signature}`;
  const existing = state.entries.find((e) => e.key === entryKey);
  if (existing) {
    existing.hits = Math.max(1, Number(existing.hits || 0)) + 1;
    existing.lastSeenAtMs = nowMs;
    existing.reasonCode = hit.reasonCode;
    existing.reasonLabel = hit.reasonLabel;
    existing.commandPreview = hit.commandPreview;
  } else {
    state.entries.unshift({
      key: entryKey,
      signature: hit.signature,
      bin: hit.bin,
      workspace: workspaceKey,
      reasonCode: hit.reasonCode,
      reasonLabel: hit.reasonLabel,
      commandPreview: hit.commandPreview,
      hits: 1,
      firstSeenAtMs: nowMs,
      lastSeenAtMs: nowMs,
    });
  }
  state.entries.sort((a, b) => Number(b.lastSeenAtMs || 0) - Number(a.lastSeenAtMs || 0));
  state.entries = state.entries.slice(0, MAX_ENTRIES);
  state.captureCount += 1;
  state.updatedAtMs = nowMs;
  state.pendingConvHints[convId] = {
    signature: hit.signature,
    reasonCode: hit.reasonCode,
    reasonLabel: hit.reasonLabel,
    atMs: nowMs,
  };
  state.recent = [
    {
      ts: nowMs,
      convId: convId.slice(0, 36),
      signature: hit.signature,
      reasonCode: hit.reasonCode,
      reasonLabel: hit.reasonLabel,
      commandPreview: hit.commandPreview,
    },
    ...state.recent,
  ].slice(0, MAX_RECENT);
}

function isGlobalLowIlEntry(entry) {
  const base = String(entry?.bin || entry?.signature || '').split(/\s+/)[0].toLowerCase();
  return GLOBAL_LOW_IL_BINS.has(base) || entry?.reasonCode === 'win_low_il_dll_init';
}

function buildActiveEntriesForWorkspace(entries, workspaceKey) {
  const matched = entries.filter((e) => {
    if (!e || !e.signature) return false;
    if (workspaceKey && e.workspace === workspaceKey) return true;
    if (isGlobalLowIlEntry(e)) return true;
    return false;
  });
  matched.sort((a, b) => Number(b.hits || 0) - Number(a.hits || 0) || Number(b.lastSeenAtMs || 0) - Number(a.lastSeenAtMs || 0));
  // Deduplicate by signature (prefer workspace-specific entry)
  const seen = new Set();
  const deduped = [];
  for (const e of matched) {
    if (seen.has(e.signature)) continue;
    seen.add(e.signature);
    deduped.push(e);
  }
  return deduped.slice(0, 6);
}

function hashSignatures(entries) {
  const raw = entries.map((e) => `${e.signature}:${e.reasonCode}`).join('|');
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12);
}

/**
 * Pure testable evaluator for `sandbox_memory_hook.mjs` supporting PostToolUse & PreInvocation.
 */
export function evaluateSandboxMemoryHook(
  payload,
  { pluginDataDir, appDataDir, nowMs = Date.now() } = {},
) {
  const eventName = String(payload?.hookEventName || '').trim();
  const isPreToolUse = eventName === 'PreToolUse';
  const fallbackEmpty = isPreToolUse ? { decision: 'allow' } : {};

  const inferredAppData = appDataDir || inferAppDataFromTranscript(payload?.transcriptPath);
  const candidateDirs = resolvePluginDataDirs(pluginDataDir, inferredAppData);
  const { prefs, activeDataDir } = readLatestUserPrefs(candidateDirs);
  if (!activeDataDir) return fallbackEmpty;

  if (fs.existsSync(path.join(activeDataDir, 'uninstalling.lock'))) {
    return fallbackEmpty;
  }

  // Default OFF unless explicitly enabled
  if (prefs?.boost?.sandboxMemory !== true) {
    return fallbackEmpty;
  }

  const stateFile = path.join(activeDataDir, 'sandbox_memory.json');
  const convId =
    typeof payload?.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : 'default';
  const workspaceKey = resolveWorkspaceKey(payload);

  if (eventName === 'PostToolUse') {
    const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
    if (toolName && toolName !== 'run_command') {
      return {};
    }
    const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
    const commandLine = String(args.CommandLine || args.command || args.commandLine || '').trim();
    if (!commandLine) return {};

    const errorText = typeof payload?.error === 'string' ? payload.error : '';
    const stepIdx = parseStepIdx(payload?.stepIdx);
    const toolCallId = typeof payload?.toolCall?.id === 'string' ? payload.toolCall.id : '';

    // 1. Direct detection when host `error` already carries a sandbox signature
    let hit = detectSandboxFailure({ errorText, outputText: '', commandLine });
    if (hit) {
      const state = loadMemoryState(stateFile, nowMs);
      recordSandboxHit(state, { hit, workspaceKey, convId, nowMs });
      writeJsonAtomicSync(stateFile, state);
      return {};
    }

    // 2. If the exact step is already flushed in transcript.jsonl, inspect ONLY that step
    if (payload?.transcriptPath && (stepIdx >= 0 || toolCallId)) {
      const stepRec = readTranscriptOutputForStep(payload.transcriptPath, { stepIdx, toolCallId });
      if (stepRec.found) {
        hit = detectSandboxFailure({ errorText, outputText: stepRec.content, commandLine });
        if (hit) {
          const state = loadMemoryState(stateFile, nowMs);
          recordSandboxHit(state, { hit, workspaceKey, convId, nowMs });
          writeJsonAtomicSync(stateFile, state);
        }
        return {};
      }
    }

    // 3. Antigravity runs PostToolUse BEFORE committing the step output to transcript.jsonl
    //    (so overwriteResult can apply). Queue the exact stepIdx for deferred verification in
    //    the immediately following PreInvocation once the step output is flushed to disk.
    if (stepIdx >= 0) {
      const sigInfo = extractCommandSignature(commandLine);
      if (!errorText && READONLY_SEARCH_BIN_RE.test(sigInfo.bin.replace(/\.exe$/i, ''))) {
        return {};
      }
      const state = loadMemoryState(stateFile, nowMs);
      const list = Array.isArray(state.pendingChecks[convId]) ? state.pendingChecks[convId] : [];
      const filtered = list.filter((item) => item.stepIdx !== stepIdx);
      filtered.push({
        stepIdx,
        commandLine: commandLine.slice(0, 240),
        errorText: errorText.slice(0, 400),
        workspaceKey,
        atMs: nowMs,
      });
      state.pendingChecks[convId] = filtered.slice(-MAX_PENDING_CHECKS_PER_CONV);
      writeJsonAtomicSync(stateFile, state);
    }
    return {};
  }

  if (eventName === 'PreInvocation' || !eventName) {
    const lastUserInput = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput : '';
    if (lastUserInput && COMPACTION_COMMAND_RE.test(lastUserInput.trim())) {
      return {};
    }
    if (!fs.existsSync(stateFile)) return {};

    const state = loadMemoryState(stateFile, nowMs);
    let stateDirty = false;

    // Drain any deferred PostToolUse step checks now that the host has flushed transcript.jsonl
    const queuedChecks = Array.isArray(state.pendingChecks[convId]) ? state.pendingChecks[convId] : [];
    if (queuedChecks.length > 0) {
      delete state.pendingChecks[convId];
      stateDirty = true;
      if (payload?.transcriptPath) {
        for (const item of queuedChecks) {
          const stepRec = readTranscriptOutputForStep(payload.transcriptPath, { stepIdx: item.stepIdx });
          if (!stepRec.found) continue;
          const hit = detectSandboxFailure({
            errorText: item.errorText || '',
            outputText: stepRec.content,
            commandLine: item.commandLine,
          });
          if (hit) {
            recordSandboxHit(state, {
              hit,
              workspaceKey: item.workspaceKey || workspaceKey,
              convId,
              nowMs,
            });
          }
        }
      }
    }

    const hasBatchOps = prefs?.boost?.batchOps === true;
    const altAdvice = hasBatchOps
      ? '优先改用中等权限的 `boost_run_checks` 执行，或明确向用户请求非沙盒/提权执行'
      : '请勿在受限沙盒中原样重试，直接说明受限原因并请求用户批准非沙盒执行';

    // Case 1: Immediate post-failure hint right after PostToolUse/deferred check captured a sandbox wall
    const pending = state.pendingConvHints[convId];
    if (pending && pending.signature) {
      delete state.pendingConvHints[convId];
      const activeEntries = buildActiveEntriesForWorkspace(state.entries, workspaceKey);
      state.hintedConvs[convId] = {
        sigHash: hashSignatures(activeEntries),
        atMs: nowMs,
      };
      state.hintCount += 1;
      state.updatedAtMs = nowMs;
      writeJsonAtomicSync(stateFile, state);

      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: `【AGY沙盒防撞墙】上一条命令「${pending.signature}」触发了${pending.reasonLabel}。已记录到本地防撞墙记忆；${altAdvice}。`,
            },
          },
        ],
      };
    }

    // Case 2: Proactive one-shot reminder per conversation for known workspace sandbox-failing commands
    const activeEntries = buildActiveEntriesForWorkspace(state.entries, workspaceKey);
    if (activeEntries.length === 0) {
      if (stateDirty) writeJsonAtomicSync(stateFile, state);
      return {};
    }
    const sigHash = hashSignatures(activeEntries);
    const prevHint = state.hintedConvs[convId];
    if (prevHint && prevHint.sigHash === sigHash) {
      if (stateDirty) writeJsonAtomicSync(stateFile, state);
      return {};
    }

    state.hintedConvs[convId] = { sigHash, atMs: nowMs };
    state.hintCount += 1;
    state.updatedAtMs = nowMs;
    writeJsonAtomicSync(stateFile, state);

    const listText = activeEntries
      .slice(0, 5)
      .map((e) => `\`${e.signature}\`(${e.reasonCode === 'win_low_il_dll_init' ? '0xC0000142' : '权限受限'}×${e.hits})`)
      .join('、');

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `【AGY沙盒防撞墙记忆】当前环境以下命令行工具曾在受限沙盒中失败：${listText}。如本轮需调用它们，${altAdvice}，避免重复撞墙浪费回合。`,
          },
        },
      ],
    };
  }

  return fallbackEmpty;
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  let payload = {};
  try {
    const raw = readStdinSync();
    if (raw && raw.trim()) {
      payload = JSON.parse(raw);
    }
  } catch {
    payload = {};
  }
  const eventName = String(payload?.hookEventName || '').trim();
  let output = eventName === 'PreToolUse' ? { decision: 'allow' } : {};
  try {
    output = evaluateSandboxMemoryHook(payload) || output;
  } catch {
    output = eventName === 'PreToolUse' ? { decision: 'allow' } : {};
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const isDirectEntry =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  main();
}
