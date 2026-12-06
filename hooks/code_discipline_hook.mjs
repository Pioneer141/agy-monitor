#!/usr/bin/env node
/**
 * Official Antigravity PostToolUse + PreInvocation Hook for AGY Console "增强 -> 工程纪律" (codeDiscipline).
 *
 * Zero-invasive, 100% local, zero extra LLM calls:
 *  - PostToolUse (matcher: run_command|mcp_agy-monitor_boost_mcp_boost_run_checks):
 *    tracks consecutive failures of the same verification/build/test command within a conversation.
 *    Resets streak immediately whenever a check command succeeds.
 *    Because Antigravity executes PostToolUse before flushing tool results to transcript.jsonl,
 *    unresolved step indices are queued and evaluated on the immediately following PreInvocation.
 *  - PreInvocation:
 *    when the same command has failed >= 2 consecutive times without an intervening pass,
 *    injects ONE ultra-concise Chinese circuit-breaker systemMessage telling the agent to stop
 *    blind trial-and-error edits and state its root-cause hypothesis first (rate-limited at streak 2, 4, 6...).
 *  - Fast-path exits cleanly (`{}`) in <5ms when `codeDiscipline` is OFF.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_RECENT = 20;
const MAX_CONVS = 30;
const MAX_PENDING_CHECKS_PER_CONV = 6;
const CONV_TTL_MS = 24 * 3600 * 1000;
const STREAK_WINDOW_MS = 20 * 60 * 1000;
const PENDING_CHECK_TTL_MS = 5 * 60 * 1000;
const TRANSCRIPT_TAIL_BYTES = 128 * 1024;
const BREAKER_THRESHOLD = 2;

const COMPACTION_COMMAND_RE = /^\/(?:compact|clear|reset)\b/i;

const READONLY_NON_CHECK_BIN_RE = /^(?:rg|grep|egrep|fgrep|findstr|select-string|cat|type|get-content|head|tail|more|less|ls|dir|pwd|get-childitem|get-location|echo|write-output|which|where|get-command|stat|wc)$/i;

const MULTI_SUBCOMMAND_BINS = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'node', 'python', 'python3', 'py', 'uv',
  'pytest', 'cargo', 'go', 'dotnet', 'gradle', 'gradlew', 'mvn', 'cmake', 'make',
  'flutter', 'android', 'docker', 'kubectl', 'tsc', 'eslint', 'vitest', 'jest',
]);

const ZERO_EXIT_RE = /(?:^|\r?\n)Command exited with code 0\.?(?:\r?\n|$)/i;

const COMMAND_FAIL_RE =
  /(?:command\s+exited\s+with\s+code\s+(?:-[1-9][0-9]*|[1-9][0-9]*)|exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*(?:-[1-9][0-9]*|[1-9][0-9]*)|"isError"\s*:\s*true|\bCommand failed\b|\bFAIL\b\s*(?:\(|\[|:|\d+)|\[FAIL\]|❌|✗\s+\d+|AssertionError|SyntaxError:|ReferenceError:|TypeError:|ERR_TEST_FAILURE|npm ERR!|error TS\d{4}:|error\[E\d{4}\]:)/i;

const CHECK_PASS_RE =
  /(?:\[PASS\]|\b0\s+fail(?:ed|ures?)?\b|\bfail\s+0\b|\bpassed\b.*(?:0\s+failed|all\s+pass))/i;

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
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      fs.copyFileSync(tmp, filePath);
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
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

function parseStepIdx(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

/**
 * Extract a concise stable signature for a shell / check command, skipping trivial read-only probes.
 */
export function extractCheckCommandSignature(rawCommandLine) {
  const raw = String(rawCommandLine || '').trim();
  if (!raw) return { signature: '', bin: '', ignored: true };

  const segments = raw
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
  if (!chosen) chosen = segments[0] || raw;
  chosen = chosen.replace(/^&\s+/, '').trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/.test(chosen)) {
    chosen = chosen.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/, '').trim();
  }

  const tokens = [];
  const tokRe = /"([^"]+)"|'([^']+)'|([^\s]+)/g;
  let m;
  while ((m = tokRe.exec(chosen)) !== null && tokens.length < 5) {
    const tok = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (tok) tokens.push(tok);
  }
  if (tokens.length === 0) return { signature: '', bin: '', ignored: true };

  const baseBin = path.basename(tokens[0].replace(/^["']|["']$/g, '').replace(/\\/g, '/')).toLowerCase();
  const binNoExt = baseBin.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '');
  if (READONLY_NON_CHECK_BIN_RE.test(binNoExt)) {
    return { signature: binNoExt, bin: binNoExt, ignored: true };
  }

  if (binNoExt === 'git') {
    const sub = (tokens.slice(1).find((t) => t && !t.startsWith('-')) || '').toLowerCase();
    if (/^(?:status|diff|log|show|branch|rev-parse|ls-files|remote|tag|describe)$/i.test(sub)) {
      return { signature: `git ${sub}`, bin: 'git', ignored: true };
    }
    return { signature: sub ? `git ${sub}` : 'git', bin: 'git', ignored: false };
  }

  if (MULTI_SUBCOMMAND_BINS.has(binNoExt)) {
    const subParts = [binNoExt];
    for (let i = 1; i < tokens.length && subParts.length < 3; i += 1) {
      const tok = tokens[i];
      if (!tok) continue;
      if (tok === '--test' || tok === '--check' || tok === '--build') {
        subParts.push(tok);
        continue;
      }
      if (tok.startsWith('-')) continue;
      if (/[\\/]/.test(tok)) {
        subParts.push(path.basename(tok.replace(/\\/g, '/')));
      } else {
        subParts.push(tok.toLowerCase());
      }
      if (binNoExt !== 'npm' && binNoExt !== 'pnpm' && binNoExt !== 'yarn' && binNoExt !== 'bun') {
        break;
      }
      if (subParts.length === 2 && tok.toLowerCase() !== 'run') {
        break;
      }
    }
    return { signature: subParts.join(' ').slice(0, 48), bin: binNoExt, ignored: false };
  }

  return { signature: binNoExt.slice(0, 48), bin: binNoExt, ignored: false };
}

function extractCommandFromToolCall(toolCall) {
  const rawName = String(toolCall?.name || '').trim().toLowerCase();
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  if (rawName === 'run_command') {
    return String(args.CommandLine || args.command || args.commandLine || '').trim();
  }
  if (rawName === 'mcp_agy-monitor_boost_mcp_boost_run_checks' || rawName === 'boost_run_checks') {
    const cmds = Array.isArray(args.commands) ? args.commands : [];
    const first = cmds.find((c) => {
      if (typeof c === 'string' && c.trim()) return true;
      if (c && typeof c === 'object' && typeof c.command === 'string' && c.command.trim()) return true;
      return false;
    });
    if (typeof first === 'string') return first.trim();
    if (first && typeof first === 'object') return String(first.command || '').trim();
  }
  return '';
}

/**
 * Classify a tool execution outcome as `'fail'`, `'pass'`, or `'unknown'`.
 */
export function classifyToolOutcome({ toolName = '', errorText = '', outputText = '' } = {}) {
  const err = String(errorText || '').trim();
  const out = String(outputText || '');
  const lowerTool = String(toolName || '').toLowerCase();

  if (err) return 'fail';
  if (!out.trim()) return 'unknown';

  const isBoostCheck = lowerTool.includes('boost_run_checks');
  if (isBoostCheck) {
    if (/\[FAIL\]|❌|FAIL\s+\d+|检查失败|failed/i.test(out) && !/\[PASS\].*0\s*fail/i.test(out)) {
      if (/\[FAIL\]|❌|\b(?:[1-9]\d*)\s+fail(?:ed)?\b|\bexit(?:ed)?\s+(?:code\s*)?[1-9]/i.test(out)) {
        return 'fail';
      }
    }
    if (/\[PASS\]|全绿|全部通过|0\s+fail/i.test(out)) {
      return 'pass';
    }
  }

  if (ZERO_EXIT_RE.test(out)) {
    return 'pass';
  }
  if (COMMAND_FAIL_RE.test(out)) {
    return 'fail';
  }
  if (CHECK_PASS_RE.test(out)) {
    return 'pass';
  }
  return 'unknown';
}

function isToolResultTranscriptEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const t = String(entry.type || '').toUpperCase();
  if (t.includes('TOOL_RESULT') || t.includes('TOOL_RESPONSE') || t.includes('FUNCTION_RESPONSE')) return true;
  if (t.includes('RUN_COMMAND') || t.includes('COMMAND_STATUS') || t.includes('MCP_TOOL')) return true;
  if (typeof entry.tool_call_id === 'string' && typeof entry.content === 'string') return true;
  return false;
}

function readTranscriptOutputForStep(transcriptPath, { stepIdx = -1, toolCallId = '' } = {}) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return { found: false, content: '' };
  const hasStepIdx = Number.isInteger(stepIdx) && stepIdx >= 0;
  const hasToolCallId = typeof toolCallId === 'string' && toolCallId.length > 0;
  if (!hasStepIdx && !hasToolCallId) return { found: false, content: '' };

  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0) return { found: false, content: '' };
    const readLen = Math.min(st.size, TRANSCRIPT_TAIL_BYTES);
    const offset = Math.max(0, st.size - readLen);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isToolResultTranscriptEntry(parsed)) continue;
        if (hasStepIdx && Number(parsed.step_index) === stepIdx) {
          return { found: true, content: String(parsed.content || '') };
        }
        if (hasToolCallId && line.includes(toolCallId)) {
          return { found: true, content: String(parsed.content || '') };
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

function loadDisciplineState(filePath, nowMs) {
  const raw = readJsonSafe(filePath);
  const convCutoff = nowMs - CONV_TTL_MS;
  const convs = {};
  if (raw?.convs && typeof raw.convs === 'object') {
    const entries = Object.entries(raw.convs)
      .filter(([, v]) => v && typeof v === 'object' && Number(v.updatedAtMs || 0) >= convCutoff)
      .sort((a, b) => Number(b[1].updatedAtMs || 0) - Number(a[1].updatedAtMs || 0))
      .slice(0, MAX_CONVS);
    for (const [cid, v] of entries) {
      const pending = Array.isArray(v.pendingChecks)
        ? v.pendingChecks
            .filter(
              (item) =>
                item &&
                Number.isInteger(item.stepIdx) &&
                item.stepIdx >= 0 &&
                typeof item.signature === 'string' &&
                item.signature &&
                Number(item.atMs || 0) >= nowMs - PENDING_CHECK_TTL_MS,
            )
            .slice(-MAX_PENDING_CHECKS_PER_CONV)
        : [];
      convs[cid] = {
        lastSig: String(v.lastSig || ''),
        streak: Math.max(0, Number(v.streak || 0)),
        lastFailAtMs: Math.max(0, Number(v.lastFailAtMs || 0)),
        lastWarnedStreak: Math.max(0, Number(v.lastWarnedStreak || 0)),
        updatedAtMs: Math.max(0, Number(v.updatedAtMs || 0)),
        pendingChecks: pending,
      };
    }
  }

  return {
    version: 1,
    updatedAtMs: Math.max(0, Number(raw?.updatedAtMs || 0)),
    breakerCount: Math.max(0, Number(raw?.breakerCount || 0)),
    convs,
    recent: (Array.isArray(raw?.recent) ? raw.recent : []).slice(0, MAX_RECENT),
  };
}

function applyOutcomeToConv(state, convId, { signature, outcome, nowMs }) {
  const prev = state.convs[convId] || {
    lastSig: '',
    streak: 0,
    lastFailAtMs: 0,
    lastWarnedStreak: 0,
    updatedAtMs: nowMs,
    pendingChecks: [],
  };

  if (outcome === 'pass') {
    prev.lastSig = '';
    prev.streak = 0;
    prev.lastWarnedStreak = 0;
    prev.updatedAtMs = nowMs;
    state.convs[convId] = prev;
    state.updatedAtMs = nowMs;
    return;
  }

  if (outcome === 'fail') {
    const withinWindow = prev.lastFailAtMs > 0 && nowMs - prev.lastFailAtMs <= STREAK_WINDOW_MS;
    if (withinWindow && prev.lastSig === signature) {
      prev.streak = Math.max(1, prev.streak) + 1;
    } else {
      prev.lastSig = signature;
      prev.streak = 1;
      prev.lastWarnedStreak = 0;
    }
    prev.lastFailAtMs = nowMs;
    prev.updatedAtMs = nowMs;
    state.convs[convId] = prev;
    state.updatedAtMs = nowMs;
  }
}

/**
 * Pure testable evaluator for `code_discipline_hook.mjs` supporting PostToolUse & PreInvocation.
 */
export function evaluateCodeDisciplineHook(
  payload,
  { pluginDataDir, appDataDir, nowMs = Date.now() } = {},
) {
  const eventName = String(payload?.hookEventName || '').trim();
  const fallbackEmpty = eventName === 'PreToolUse' ? { decision: 'allow' } : {};

  const inferredAppData = appDataDir || inferAppDataFromTranscript(payload?.transcriptPath);
  const candidateDirs = resolvePluginDataDirs(pluginDataDir, inferredAppData);
  const { prefs, activeDataDir } = readLatestUserPrefs(candidateDirs);
  if (!activeDataDir) return fallbackEmpty;

  if (fs.existsSync(path.join(activeDataDir, 'uninstalling.lock'))) {
    return fallbackEmpty;
  }

  if (prefs?.boost?.codeDiscipline !== true) {
    return fallbackEmpty;
  }

  const stateFile = path.join(activeDataDir, 'code_discipline_state.json');
  const convId =
    typeof payload?.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : 'default';

  if (eventName === 'PostToolUse') {
    const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
    if (
      toolName &&
      toolName !== 'run_command' &&
      toolName !== 'mcp_agy-monitor_boost_mcp_boost_run_checks' &&
      toolName !== 'boost_run_checks'
    ) {
      return {};
    }

    const commandLine = extractCommandFromToolCall(payload?.toolCall);
    if (!commandLine) return {};
    const sigInfo = extractCheckCommandSignature(commandLine);
    if (sigInfo.ignored || !sigInfo.signature) return {};

    const errorText = typeof payload?.error === 'string' ? payload.error : '';
    const directOutput =
      typeof payload?.toolResult === 'string'
        ? payload.toolResult
        : typeof payload?.output === 'string'
          ? payload.output
          : '';
    const stepIdx = parseStepIdx(payload?.stepIdx);
    const toolCallId = typeof payload?.toolCall?.id === 'string' ? payload.toolCall.id : '';

    let outcome = classifyToolOutcome({ toolName, errorText, outputText: directOutput });

    if (outcome === 'unknown' && payload?.transcriptPath && (stepIdx >= 0 || toolCallId)) {
      const stepRec = readTranscriptOutputForStep(payload.transcriptPath, { stepIdx, toolCallId });
      if (stepRec.found) {
        outcome = classifyToolOutcome({ toolName, errorText, outputText: stepRec.content });
      }
    }

    if (outcome === 'fail' || outcome === 'pass') {
      const state = loadDisciplineState(stateFile, nowMs);
      applyOutcomeToConv(state, convId, { signature: sigInfo.signature, outcome, nowMs });
      writeJsonAtomicSync(stateFile, state);
      return {};
    }

    // Deferred transcript lookup on the next PreInvocation once the host flushes the step output
    if (stepIdx >= 0) {
      const state = loadDisciplineState(stateFile, nowMs);
      const conv = state.convs[convId] || {
        lastSig: '',
        streak: 0,
        lastFailAtMs: 0,
        lastWarnedStreak: 0,
        updatedAtMs: nowMs,
        pendingChecks: [],
      };
      const filtered = conv.pendingChecks.filter((item) => item.stepIdx !== stepIdx);
      filtered.push({
        stepIdx,
        toolName,
        signature: sigInfo.signature,
        errorText: errorText.slice(0, 400),
        atMs: nowMs,
      });
      conv.pendingChecks = filtered.slice(-MAX_PENDING_CHECKS_PER_CONV);
      conv.updatedAtMs = nowMs;
      state.convs[convId] = conv;
      state.updatedAtMs = nowMs;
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

    const state = loadDisciplineState(stateFile, nowMs);
    const conv = state.convs[convId];
    if (!conv) return {};

    let dirty = false;
    const queued = Array.isArray(conv.pendingChecks) ? conv.pendingChecks : [];
    if (queued.length > 0) {
      conv.pendingChecks = [];
      dirty = true;
      if (payload?.transcriptPath) {
        for (const item of queued) {
          const stepRec = readTranscriptOutputForStep(payload.transcriptPath, { stepIdx: item.stepIdx });
          if (!stepRec.found) continue;
          const outcome = classifyToolOutcome({
            toolName: item.toolName || '',
            errorText: item.errorText || '',
            outputText: stepRec.content,
          });
          if (outcome === 'fail' || outcome === 'pass') {
            applyOutcomeToConv(state, convId, { signature: item.signature, outcome, nowMs });
          }
        }
      }
    }

    const latestConv = state.convs[convId];
    if (
      latestConv &&
      latestConv.lastSig &&
      latestConv.streak >= BREAKER_THRESHOLD &&
      nowMs - latestConv.lastFailAtMs <= STREAK_WINDOW_MS &&
      latestConv.streak >= latestConv.lastWarnedStreak + BREAKER_THRESHOLD
    ) {
      latestConv.lastWarnedStreak = latestConv.streak;
      latestConv.updatedAtMs = nowMs;
      state.breakerCount += 1;
      state.updatedAtMs = nowMs;
      state.recent = [
        {
          ts: nowMs,
          convId: convId.slice(0, 36),
          signature: latestConv.lastSig,
          streak: latestConv.streak,
        },
        ...state.recent,
      ].slice(0, MAX_RECENT);
      writeJsonAtomicSync(stateFile, state);

      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: `【AGY工程纪律·连错熔断】「${latestConv.lastSig}」已连续失败 ${latestConv.streak} 次。请先暂停盲目试错改代码，先用 1~2 句明确写出报错根因假设与最小定位/验证方法，再动手修改。`,
            },
          },
        ],
      };
    }

    if (dirty) {
      writeJsonAtomicSync(stateFile, state);
    }
    return {};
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
    output = evaluateCodeDisciplineHook(payload) || output;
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
