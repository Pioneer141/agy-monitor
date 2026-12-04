/**
 * Official Antigravity PreInvocation & Stop lifecycle hook for AGY Console "掌握 (Mastery)" tab.
 *
 * - Default OFF: when mastery_config.json is missing, disabled, or using thirdparty mode,
 *   returns `{}` immediately (<10ms, zero injection, zero token overhead).
 * - `/compact` (on-demand context compaction) is skipped entirely: it is a host maintenance
 *   invocation, not a user task, so it must not receive the progress prompt nor overwrite state.
 * - PreInvocation (when enabled with `source === "self"`):
 *   1) At the start of a new user task (first invocation for a given lastUserInput), appends
 *      a concise tail systemMessage instructing the running Agent to emit a ~30-char kid-friendly
 *      opening thought + `[AGY_PROGRESS|10%|...]` before its tool calls (same turn, no stopping).
 *   2) Thereafter, only when `now - lastPromptAtMs >= frequencyMs` (30s / 1m / 3m / 5m), appends
 *      a minimal tail systemMessage asking for `[AGY_PROGRESS|<0-100>%|<10字以内通俗总结>]`
 *      alongside its next tool call. Because messages are appended strictly at the tail and never
 *      mutate history prefix, Prompt Cache hit rate stays ~99%+.
 * - Stop (when enabled with `source === "self"`):
 *   Deterministic safety net for `NO_TOOL_CALL` stalls where the model outputs only a bare
 *   `[AGY_PROGRESS|<1..99>%|...]` tag (or tag + short in-progress sentence) without issuing
 *   a tool call. Guarded by `fullyIdle`, `continuationActive`, and persisted step/input locks.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FREQ_MS = {
  '30s': 30_000,
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
};

function readStdinUtf8() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomicSync(filePath, obj) {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        renamed = true;
        break;
      } catch (err) {
        if (attempt === 4 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES')) {
          break;
        }
        const until = Date.now() + 12 * (attempt + 1);
        while (Date.now() < until) {
          // Short bounded backoff for Windows atomic rename contention
        }
      }
    }
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  } catch {
    // Non-fatal state write failure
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

function resolvePluginDataDirs(explicitDir) {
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
  const inferredExecAppData = inferAppDataFromExecDir(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (inferredExecAppData) {
    addDir(path.join(inferredExecAppData, 'plugin_data', 'agy-monitor'));
  }
  const appData =
    process.env.AGY_MONITOR_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  addDir(path.join(path.resolve(appData), 'plugin_data', 'agy-monitor'));
  return dirs;
}

function safeConvStateFile(activeDataDir, convId) {
  const safe = String(convId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96) || 'default';
  return path.join(activeDataDir, 'hook_state', `${safe}.json`);
}

function readConvHookState(activeDataDir, convId) {
  const perConvPath = safeConvStateFile(activeDataDir, convId);
  const perConv = readJsonSafe(perConvPath);
  if (perConv && typeof perConv === 'object') {
    return { prev: perConv, perConvPath };
  }
  // One-time read-only migration fallback from legacy monolithic mastery_hook_state.json
  const legacyPath = path.join(activeDataDir, 'mastery_hook_state.json');
  const legacy = readJsonSafe(legacyPath);
  const legacyEntry =
    legacy?.convs && typeof legacy.convs === 'object' && legacy.convs[convId] && typeof legacy.convs[convId] === 'object'
      ? legacy.convs[convId]
      : null;
  return { prev: legacyEntry, perConvPath };
}

function pruneOldConvStates(stateDir, keepBasename, nowMs) {
  try {
    const cutoff = nowMs - 7 * 24 * 3600 * 1000;
    const files = fs.readdirSync(stateDir);
    if (files.length <= 24) return;
    for (const name of files) {
      if (name === keepBasename || !name.endsWith('.json')) continue;
      const full = path.join(stateDir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.rmSync(full, { force: true });
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function readLatestMasteryConfig(candidateDirs) {
  let bestCfg = null;
  let bestMtime = -1;
  let bestDir = candidateDirs[0];

  for (const dir of candidateDirs) {
    const cfgPath = path.join(dir, 'mastery_config.json');
    try {
      const st = fs.statSync(cfgPath);
      if (!st.isFile()) continue;
      const parsed = readJsonSafe(cfgPath);
      if (parsed && typeof parsed === 'object' && st.mtimeMs >= bestMtime) {
        bestCfg = parsed;
        bestMtime = st.mtimeMs;
        bestDir = dir;
      }
    } catch {
      // Candidate does not exist or unreadable; keep probing
    }
  }
  return { rawCfg: bestCfg, activeDataDir: bestDir };
}

function hashText(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

/**
 * `/compact` (optionally followed by instructions) is the host's on-demand context
 * compaction command. It triggers an extra model invocation whose only job is to
 * summarize the conversation, so it is not a new user task and must never receive
 * the mastery progress prompt.
 */
const COMPACTION_COMMAND_RE = /^\/compact(?:\s|$)/i;

function isCompactionInvocation(rawUserInput) {
  return typeof rawUserInput === 'string' && COMPACTION_COMMAND_RE.test(rawUserInput.trim());
}

function isContextOptEnabled(activeDataDir) {
  if (!activeDataDir) return false;
  const prefs = readJsonSafe(path.join(activeDataDir, 'user_prefs.json'));
  return Boolean(prefs && prefs.boost && typeof prefs.boost === 'object' && prefs.boost.contextOpt === true);
}

export function evaluateMasteryHook(payload, { pluginDataDir, nowMs = Date.now() } = {}) {
  const candidateDirs = resolvePluginDataDirs(pluginDataDir);
  const { rawCfg, activeDataDir } = readLatestMasteryConfig(candidateDirs);

  const convId =
    typeof payload?.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : 'default';

  const lastUserInput = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput : '';

  // Context compaction is a host maintenance invocation, not a user task: injecting the
  // opening/periodic progress instruction here would be folded into the compaction prompt,
  // pollute the generated summary and waste tokens. Skip it without touching conversation state.
  if (isCompactionInvocation(lastUserInput)) {
    return {};
  }

  const cfg =
    rawCfg && typeof rawCfg === 'object'
      ? rawCfg
      : { enabled: false, source: 'self', frequency: '1m', thinking: 'low' };

  const { prev: existingPrev, perConvPath } = readConvHookState(activeDataDir, convId);

  if (cfg.enabled !== true || cfg.source !== 'self') {
    // If this ongoing conversation previously received [AGY_PROGRESS] prompts, emit a single
    // one-shot stop notice so the LLM immediately breaks few-shot format inertia; new conversations
    // or subsequent turns return `{}` with zero overhead.
    if (existingPrev && existingPrev.introSent === true && existingPrev.stopNoticeSent !== true) {
      writeJsonAtomicSync(perConvPath, {
        ...existingPrev,
        stopNoticeSent: true,
        updatedAtMs: nowMs,
      });
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                '【AGY掌握·已关闭】用户已关闭自动进度总结功能。从本轮开始请停止输出 `[AGY_PROGRESS|...|...]` 标签，也无需额外开场/阶段汇报，按正常对话直接回复即可。',
            },
          },
        ],
      };
    }
    return {};
  }

  const freqMs = FREQ_MS[cfg.frequency] || FREQ_MS['1m'];
  const contextOptOn = isContextOptEnabled(activeDataDir);
  const effectiveFreqMs = contextOptOn ? Math.max(freqMs, 120_000) : freqMs;
  const invocationNum = Number(payload?.invocationNum || 0);
  const inputHash = hashText(lastUserInput);
  // Skip Subagent / system invocations that have no explicit user prompt (`lastUserInput === ""`)
  // so background subagents never burn output tokens printing user-facing [AGY_PROGRESS] banners.
  if (!inputHash) {
    return {};
  }
  const prev = existingPrev || {};

  // Deduplicate identical invocationNum for the same user turn (prevents double-injection bloat)
  if (invocationNum > 0 && prev.lastInvocationNum === invocationNum && inputHash && prev.lastInputHash === inputHash) {
    return {};
  }

  const isNewUserTask =
    (inputHash && inputHash !== prev.lastInputHash) ||
    (!prev.introSent && invocationNum <= 1) ||
    prev.stopNoticeSent === true;

  let instruction = '';
  let nextConvState = null;
  if (isNewUserTask) {
    instruction =
      '【AGY掌握·开场汇报】本轮调工具前置`[AGY_PROGRESS|10%|10字内纯中文]`并空一行附30字中文首步（禁裸标签、禁发进度即停）；无钩子轮禁发。';
    nextConvState = {
      lastInputHash: inputHash || prev.lastInputHash || '',
      lastInvocationNum: invocationNum,
      introSent: true,
      stopNoticeSent: false,
      lastPromptAtMs: nowMs,
      updatedAtMs: nowMs,
    };
  } else {
    const elapsed = nowMs - Number(prev.lastPromptAtMs || 0);
    if (elapsed >= effectiveFreqMs) {
      instruction =
        '【AGY掌握】本轮调工具前置`[AGY_PROGRESS|进度%|10字以内纯中文]`并空一行附1句进展（禁裸标签、禁发进度即停）；无钩子轮勿重发。';
      nextConvState = {
        lastInputHash: inputHash || prev.lastInputHash || '',
        lastInvocationNum: invocationNum,
        introSent: true,
        stopNoticeSent: false,
        lastPromptAtMs: nowMs,
        updatedAtMs: nowMs,
      };
    }
  }

  if (!instruction) {
    return {};
  }

  writeJsonAtomicSync(perConvPath, nextConvState);
  pruneOldConvStates(path.dirname(perConvPath), path.basename(perConvPath), nowMs);

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: instruction,
        },
      },
    ],
  };
}

const PROGRESS_PREFIX_RE =
  /^[\s]*[\[\【]\s*AGY_PROGRESS\s*[|｜]\s*(\d{1,3})\s*%?\s*[|｜]\s*([^\]\】\r\n]+?)\s*[\]\】]/i;
const ACP_FOLD_TAIL_RE = /📦\s*\[ACP\][\s\S]*$/;
const NON_STALL_CONTENT_RE =
  /(已完成|已经完成|全部完成|处理完成|修复完成|请确认|请检查|请提供|请问|请先|请运行|请手动|请重启|需要你|需要您|是否需要|等你|等待你|已暂停|无法继续|没有发现|未发现|已为您|已帮你|好了|搞定)/;
const IN_PROGRESS_SIGNAL_RE =
  /(正在|马上|接下来|继续|即将|先去|再去|现立刻|稍后|开始|排查中|核查中|处理中|读取中|分析中|校验中|生成中|修复中|检查中|准备)/;
const STOP_TRANSCRIPT_TAIL_BYTES = 64 * 1024;

export function isProgressOnlyStall(content) {
  if (typeof content !== 'string') return null;
  const match = PROGRESS_PREFIX_RE.exec(content);
  if (!match) return null;

  const percent = Math.min(100, Math.max(0, Number(match[1])));
  if (!Number.isFinite(percent) || percent >= 100) return null;

  const summary = String(match[2] || '').trim();
  const rest = content.slice(match[0].length).replace(ACP_FOLD_TAIL_RE, '').trim();

  if (rest.length === 0) {
    return { percent, summary, reason: 'bare_tag' };
  }

  if (rest.length <= 120) {
    if (/[?？]/.test(rest)) return null;
    if (/\n\s*(?:[-*]|\d+\.)\s|```/.test(rest)) return null;
    if (NON_STALL_CONTENT_RE.test(rest)) return null;
    if (IN_PROGRESS_SIGNAL_RE.test(rest)) {
      return { percent, summary, reason: 'progress_only_sentence' };
    }
  }

  return null;
}

function resolveTranscriptCandidate(transcriptPath, { activeDataDir, convId } = {}) {
  if (typeof transcriptPath === 'string' && transcriptPath.trim()) {
    return transcriptPath.trim();
  }
  if (!convId || convId === 'default') return '';
  let appData = process.env.AGY_MONITOR_APP_DATA_DIR ? path.resolve(process.env.AGY_MONITOR_APP_DATA_DIR) : '';
  if (!appData && activeDataDir) {
    const parent = path.dirname(activeDataDir);
    if (path.basename(parent) === 'plugin_data') {
      appData = path.dirname(parent);
    }
  }
  if (!appData) {
    appData = path.join(os.homedir(), '.gemini', 'antigravity');
  }
  return path.join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
}

function readLastPlannerResponse(transcriptPath, opts = {}) {
  const target = resolveTranscriptCandidate(transcriptPath, opts);
  if (!target) return null;
  let fd = null;
  try {
    fd = fs.openSync(target, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return null;
    const start = Math.max(0, st.size - STOP_TRANSCRIPT_TAIL_BYTES);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let row = null;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row !== 'object') continue;
      if (row.type === 'USER_INPUT') break;
      if (row.type === 'PLANNER_RESPONSE') return row;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function evaluateMasteryStopHook(payload, { pluginDataDir, nowMs = Date.now() } = {}) {
  if (!payload || typeof payload !== 'object') return {};
  if (payload.terminationReason !== 'NO_TOOL_CALL') return {};
  if (payload.fullyIdle === false) return {};
  if (payload.continuationActive === true) return {};

  const lastUserInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  if (isCompactionInvocation(lastUserInput)) return {};

  const candidateDirs = resolvePluginDataDirs(pluginDataDir);
  const { rawCfg, activeDataDir } = readLatestMasteryConfig(candidateDirs);
  const cfg =
    rawCfg && typeof rawCfg === 'object'
      ? rawCfg
      : { enabled: false, source: 'self', frequency: '1m', thinking: 'low' };
  if (cfg.enabled !== true || cfg.source !== 'self') return {};

  const convId =
    typeof payload.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : 'default';

  const { prev: existingPrev, perConvPath } = readConvHookState(activeDataDir, convId);
  const prev = existingPrev || {};

  const lastStep = readLastPlannerResponse(payload.transcriptPath, { activeDataDir, convId });
  if (!lastStep) return {};
  if (Array.isArray(lastStep.tool_calls) && lastStep.tool_calls.length > 0) return {};

  const stepIndex = typeof lastStep.step_index === 'number' && Number.isFinite(lastStep.step_index)
    ? lastStep.step_index
    : null;
  const inputHash = hashText(lastUserInput) || prev.lastInputHash || '';

  if (stepIndex !== null && prev.lastAutoContinueStepIndex === stepIndex) return {};
  if (inputHash && prev.lastAutoContinueInputHash === inputHash) return {};

  const stall = isProgressOnlyStall(lastStep.content);
  if (!stall) return {};

  writeJsonAtomicSync(perConvPath, {
    ...prev,
    ...(stepIndex !== null ? { lastAutoContinueStepIndex: stepIndex } : {}),
    ...(inputHash ? { lastAutoContinueInputHash: inputHash } : {}),
    lastAutoContinueAtMs: nowMs,
    updatedAtMs: nowMs,
  });

  return {
    decision: 'continue',
    reason: `【AGY掌握·防断连续跑】上一条回复仅输出了未完成进度汇报（${stall.percent}%）而未附带工具调用，导致执行意外中断。请勿重复输出 \`[AGY_PROGRESS|...]\`，直接调用下一步工具继续完成任务；如确实已完成或需用户确认，请给出完整说明。`,
  };
}

function main() {
  try {
    const raw = readStdinUtf8();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    const out =
      payload?.hookEventName === 'Stop'
        ? evaluateMasteryStopHook(payload)
        : evaluateMasteryHook(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]).toLowerCase().endsWith('mastery_summary_hook.mjs');

if (isEntrypoint) {
  main();
}
