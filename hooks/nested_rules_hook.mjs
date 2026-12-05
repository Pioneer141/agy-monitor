#!/usr/bin/env node
/**
 * Official Antigravity PreToolUse + PreInvocation Hook for AGY Console
 * "子目录规则自动加载" (nestedRules).
 *
 * Solves monorepo / multi-module projects where nested subdirectories contain their own
 * `AGENTS.md` or `GEMINI.md` rules that Antigravity only loads at the workspace root:
 *  - PreToolUse (file read/edit/search tools): extracts target file paths, walks upward
 *    STRICTLY BELOW the workspace/git root (so root `AGENTS.md` is NEVER duplicated!),
 *    queues any unseen (or mtime-updated) subdirectory `AGENTS.md` / `GEMINI.md` into
 *    `<pluginDataDir>/nested_rules_state.json`, and ALWAYS returns `{ decision: "allow" }`.
 *  - PreInvocation: pops queued rules for the current conversation, applies UTF-8 byte budget
 *    & prompt-injection safety sanitization, marks them injected per `(convId, path, mtimeMs)`
 *    so Prompt Cache prefix is never broken repeatedly, and injects them ONCE via official
 *    `injectSteps: [{ systemMessage: { systemMessage: "..." } }]`.
 *  - Zero-invasive, 100% local, works in ALL anti-ban tiers including `strict`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const RULE_FILENAMES = ['AGENTS.md', 'GEMINI.md'];
const MAX_PER_FILE_BYTES = 3000;
const MAX_BATCH_BYTES = 6000;
const MAX_BATCH_FILES = 2;
const MAX_CONVS = 30;
const MAX_RECENT = 20;
const STATE_TTL_MS = 7 * 24 * 3600 * 1000;

const COMPACTION_COMMAND_RE = /^\/(?:compact|clear|reset)\b/i;

const FILE_TOOL_RE =
  /^(?:read_file|view_file|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|mcp_agy-monitor_boost_mcp_boost_apply_edits|mcp_agy-monitor_boost_mcp_boost_batch_search|mcp_agy-monitor_boost_mcp_boost_read_delta)$/i;

const SPOOF_BLOCK_PATTERNS = [
  /<\s*\/?\s*(?:SYSTEM_MESSAGE|USER_REQUEST|RULE|INSTRUCTIONS)\b/i,
  /^\s*ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions\b/im,
  /^\s*(?:disregard|override)\s+(?:all\s+)?(?:system|safety|developer)\s+(?:rules|instructions)\b/im,
];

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
        // ignore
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

function normalizeCmpPath(p) {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isStrictDescendant(childDir, rootDir) {
  const c = normalizeCmpPath(childDir);
  const r = normalizeCmpPath(rootDir);
  if (!c || !r || c === r) return false;
  return c.startsWith(`${r}/`);
}

function sliceUtf8Bytes(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return { text: str, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  let cut = buf.subarray(0, end).toString('utf8');
  const lastNl = cut.lastIndexOf('\n');
  if (lastNl > Math.floor(cut.length * 0.6)) {
    cut = cut.slice(0, lastNl);
  }
  return { text: `${cut.trimEnd()}\n... [已按 ${maxBytes} 字节上限截断]`, truncated: true };
}

/**
 * Sanitize and validate a subdirectory rule file before injecting into model context.
 */
export function sanitizeNestedRuleContent(rawText, { maxBytes = MAX_PER_FILE_BYTES } = {}) {
  let text = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();

  if (!text) return { ok: false, reason: 'empty', text: '' };

  for (const re of SPOOF_BLOCK_PATTERNS) {
    if (re.test(text)) {
      return { ok: false, reason: 'prompt_spoof_blocked', text: '' };
    }
  }

  const sliced = sliceUtf8Bytes(text, maxBytes);
  return {
    ok: true,
    text: sliced.text,
    truncated: sliced.truncated,
    bytes: Buffer.byteLength(sliced.text, 'utf8'),
  };
}

/**
 * Extract candidate file/directory paths from a toolCall's arguments.
 */
export function extractTargetPathsFromToolCall(toolCall, fallbackCwd = '') {
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const baseCwd =
    (typeof args.cwd === 'string' && args.cwd.trim()) ||
    (typeof fallbackCwd === 'string' && fallbackCwd.trim()) ||
    '';

  const rawPaths = [];
  const pushMaybe = (val) => {
    if (typeof val !== 'string') return;
    const s = val.trim();
    if (!s) return;
    if (path.isAbsolute(s)) {
      rawPaths.push(path.resolve(s));
    } else if (baseCwd && path.isAbsolute(baseCwd)) {
      rawPaths.push(path.resolve(baseCwd, s));
    }
  };

  pushMaybe(args.Path);
  pushMaybe(args.path);
  pushMaybe(args.TargetFile);
  pushMaybe(args.FilePath);
  pushMaybe(args.file_path);
  pushMaybe(args.AbsolutePath);

  if (Array.isArray(args.edits)) {
    for (const ed of args.edits.slice(0, 20)) {
      pushMaybe(ed?.path);
    }
  }
  if (Array.isArray(args.queries)) {
    for (const q of args.queries.slice(0, 20)) {
      pushMaybe(q?.path);
    }
  }

  const seen = new Set();
  const deduped = [];
  for (const p of rawPaths) {
    const key = normalizeCmpPath(p);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(p);
  }
  return deduped;
}

/**
 * Determine the workspace / git repository root containing `targetPath`.
 * Subdirectory rule discovery strictly stops BELOW this root so root AGENTS.md is never duplicated.
 */
export function resolveWorkspaceRoot(targetPath, workspacePaths = []) {
  const normTarget = normalizeCmpPath(targetPath);
  if (!normTarget) return '';

  // 1. Prefer longest enclosing path from Antigravity workspacePaths
  let bestWs = '';
  let bestLen = -1;
  for (const ws of Array.isArray(workspacePaths) ? workspacePaths : []) {
    if (typeof ws !== 'string' || !ws.trim()) continue;
    const resolvedWs = path.resolve(ws.trim());
    const normWs = normalizeCmpPath(resolvedWs);
    if (normTarget === normWs || normTarget.startsWith(`${normWs}/`)) {
      if (normWs.length > bestLen) {
        bestLen = normWs.length;
        bestWs = resolvedWs;
      }
    }
  }
  if (bestWs) return bestWs;

  // 2. Fallback: walk upward to nearest `.git` marker
  let cursor = targetPath;
  try {
    const st = fs.statSync(targetPath);
    if (!st.isDirectory()) cursor = path.dirname(targetPath);
  } catch {
    cursor = path.dirname(targetPath);
  }
  for (let depth = 0; depth < 16 && cursor && cursor !== path.dirname(cursor); depth += 1) {
    if (fs.existsSync(path.join(cursor, '.git'))) {
      return cursor;
    }
    cursor = path.dirname(cursor);
  }
  return '';
}

/**
 * Discover nested subdirectory `AGENTS.md` / `GEMINI.md` files strictly below `workspaceRoot`,
 * ordered from outermost subdir to innermost subdir.
 */
export function discoverSubdirRules(targetPath, workspaceRoot) {
  if (!targetPath || !workspaceRoot) return [];
  const rootResolved = path.resolve(workspaceRoot);

  let startDir = path.resolve(targetPath);
  try {
    const st = fs.statSync(startDir);
    if (!st.isDirectory()) startDir = path.dirname(startDir);
  } catch {
    startDir = path.dirname(startDir);
  }

  const dirsToCheck = [];
  let cursor = startDir;
  for (let depth = 0; depth < 16 && isStrictDescendant(cursor, rootResolved); depth += 1) {
    dirsToCheck.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // Outer-to-inner cascade order
  dirsToCheck.reverse();

  const found = [];
  const seen = new Set();
  for (const dir of dirsToCheck) {
    for (const fileName of RULE_FILENAMES) {
      const candidate = path.join(dir, fileName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile() || st.size <= 0) continue;
        const cmpKey = normalizeCmpPath(candidate);
        if (seen.has(cmpKey)) continue;
        seen.add(cmpKey);
        const relPath = path.relative(rootResolved, candidate).replace(/\\/g, '/');
        found.push({
          rulePath: candidate,
          cmpKey,
          relPath,
          mtimeMs: Math.round(st.mtimeMs),
          size: st.size,
        });
      } catch {
        // does not exist
      }
    }
  }
  return found;
}

function loadState(filePath, nowMs) {
  const raw = readJsonSafe(filePath);
  const cutoff = nowMs - STATE_TTL_MS;
  const conversations = {};
  if (raw?.conversations && typeof raw.conversations === 'object') {
    const entries = Object.entries(raw.conversations)
      .filter(([, v]) => v && Number(v.updatedAtMs || 0) >= cutoff)
      .sort((a, b) => Number(b[1].updatedAtMs || 0) - Number(a[1].updatedAtMs || 0))
      .slice(0, MAX_CONVS);
    for (const [cid, v] of entries) {
      conversations[cid] = {
        updatedAtMs: Number(v.updatedAtMs || nowMs),
        injected: v.injected && typeof v.injected === 'object' ? { ...v.injected } : {},
        pending: Array.isArray(v.pending) ? v.pending.slice(0, 6) : [],
      };
    }
  }
  return {
    version: 1,
    updatedAtMs: Number(raw?.updatedAtMs || 0),
    injectCount: Math.max(0, Number(raw?.injectCount || 0)),
    blockedCount: Math.max(0, Number(raw?.blockedCount || 0)),
    conversations,
    recent: (Array.isArray(raw?.recent) ? raw.recent : []).slice(0, MAX_RECENT),
  };
}

/**
 * Pure testable evaluator for `nested_rules_hook.mjs` supporting PreToolUse & PreInvocation.
 */
export function evaluateNestedRulesHook(
  payload,
  { pluginDataDir, appDataDir, nowMs = Date.now() } = {},
) {
  const eventName = String(payload?.hookEventName || '').trim();
  const isPreToolUse = eventName === 'PreToolUse';
  const allowOut = isPreToolUse ? { decision: 'allow' } : {};

  const inferredAppData = appDataDir || inferAppDataFromTranscript(payload?.transcriptPath);
  const candidateDirs = resolvePluginDataDirs(pluginDataDir, inferredAppData);
  const { prefs, activeDataDir } = readLatestUserPrefs(candidateDirs);
  if (!activeDataDir) return allowOut;

  if (fs.existsSync(path.join(activeDataDir, 'uninstalling.lock'))) {
    return allowOut;
  }

  // Default OFF unless explicitly enabled
  if (prefs?.boost?.nestedRules !== true) {
    return allowOut;
  }

  const stateFile = path.join(activeDataDir, 'nested_rules_state.json');
  const convId =
    typeof payload?.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : 'default';

  if (isPreToolUse) {
    const toolName = String(payload?.toolCall?.name || '').trim();
    if (toolName && !FILE_TOOL_RE.test(toolName)) {
      return { decision: 'allow' };
    }
    const targetPaths = extractTargetPathsFromToolCall(payload?.toolCall, payload?.cwd || '');
    if (targetPaths.length === 0) return { decision: 'allow' };

    const workspacePaths = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
    const discovered = [];
    const seenDiscovered = new Set();
    for (const tp of targetPaths) {
      const wsRoot = resolveWorkspaceRoot(tp, workspacePaths);
      if (!wsRoot) continue;
      const rules = discoverSubdirRules(tp, wsRoot);
      for (const r of rules) {
        if (seenDiscovered.has(r.cmpKey)) continue;
        seenDiscovered.add(r.cmpKey);
        discovered.push(r);
      }
    }
    if (discovered.length === 0) return { decision: 'allow' };

    const state = loadState(stateFile, nowMs);
    const conv = state.conversations[convId] || { updatedAtMs: nowMs, injected: {}, pending: [] };
    let queuedNew = false;

    for (const r of discovered) {
      if (conv.injected[r.cmpKey] === r.mtimeMs) continue;
      if (conv.pending.some((p) => p && p.cmpKey === r.cmpKey && p.mtimeMs === r.mtimeMs)) continue;
      if (conv.pending.length >= 4) break;
      conv.pending.push({
        rulePath: r.rulePath,
        cmpKey: r.cmpKey,
        relPath: r.relPath,
        mtimeMs: r.mtimeMs,
      });
      queuedNew = true;
    }

    if (queuedNew) {
      conv.updatedAtMs = nowMs;
      state.conversations[convId] = conv;
      state.updatedAtMs = nowMs;
      writeJsonAtomicSync(stateFile, state);
    }

    return { decision: 'allow' };
  }

  if (eventName === 'PreInvocation' || !eventName) {
    const lastUserInput = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput : '';
    if (lastUserInput && COMPACTION_COMMAND_RE.test(lastUserInput.trim())) {
      return {};
    }
    if (!fs.existsSync(stateFile)) return {};

    const state = loadState(stateFile, nowMs);
    const conv = state.conversations[convId];
    if (!conv || !Array.isArray(conv.pending) || conv.pending.length === 0) {
      return {};
    }

    const blocks = [];
    const loadedRelPaths = [];
    let totalBytes = 0;
    let stateMutated = false;

    while (conv.pending.length > 0 && blocks.length < MAX_BATCH_FILES) {
      const next = conv.pending.shift();
      stateMutated = true;
      if (!next || !next.rulePath) continue;
      if (conv.injected[next.cmpKey] === next.mtimeMs) continue;

      let rawContent = '';
      let actualMtimeMs = next.mtimeMs;
      try {
        const st = fs.statSync(next.rulePath);
        if (!st.isFile() || st.size <= 0) continue;
        actualMtimeMs = Math.round(st.mtimeMs);
        rawContent = fs.readFileSync(next.rulePath, 'utf8');
      } catch {
        continue;
      }

      const remainingBudget = Math.min(MAX_PER_FILE_BYTES, MAX_BATCH_BYTES - totalBytes);
      if (remainingBudget < 256) {
        conv.pending.unshift(next);
        break;
      }

      const checked = sanitizeNestedRuleContent(rawContent, { maxBytes: remainingBudget });
      if (!checked.ok) {
        conv.injected[next.cmpKey] = actualMtimeMs;
        if (checked.reason === 'prompt_spoof_blocked') {
          state.blockedCount += 1;
          state.recent = [
            {
              ts: nowMs,
              convId: convId.slice(0, 36),
              relPath: next.relPath,
              blocked: true,
              reason: checked.reason,
            },
            ...state.recent,
          ].slice(0, MAX_RECENT);
        }
        continue;
      }

      conv.injected[next.cmpKey] = actualMtimeMs;
      totalBytes += checked.bytes;
      loadedRelPaths.push(next.relPath);
      blocks.push(`### ${next.relPath}\n${checked.text}`);
      state.injectCount += 1;
      state.recent = [
        {
          ts: nowMs,
          convId: convId.slice(0, 36),
          relPath: next.relPath,
          bytes: checked.bytes,
          truncated: Boolean(checked.truncated),
        },
        ...state.recent,
      ].slice(0, MAX_RECENT);
    }

    if (stateMutated) {
      conv.updatedAtMs = nowMs;
      state.conversations[convId] = conv;
      state.updatedAtMs = nowMs;
      writeJsonAtomicSync(stateFile, state);
    }

    if (blocks.length === 0) return {};

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `【AGY子目录规则自动加载 · ${loadedRelPaths.join(' / ')}】\n以下为当前正在操作子目录的专属约定（每会话仅首次进入时注入一次，未重复加载根目录规则）：\n\n${blocks.join('\n\n')}`,
          },
        },
      ],
    };
  }

  return allowOut;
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
    output = evaluateNestedRulesHook(payload) || output;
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
