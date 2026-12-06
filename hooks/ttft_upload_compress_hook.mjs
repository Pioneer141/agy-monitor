/**
 * Official Antigravity PreInvocation lifecycle hook for AGY Console "增强 -> 首字优化" (`ttftBoost`).
 *
 * Automatically compresses newly pasted/dropped images, videos, and audio files inside
 * `<artifactDirectoryPath>/.user_uploaded/` IN-PLACE (strictly preserving original format/MIME)
 * right before Antigravity reads them from disk to send to the upstream LLM.
 *
 * Design guarantees:
 * - Zero host injection: 100% official PreInvocation hook, works under every Anti-Ban tier.
 * - Zero Prompt Cache disruption & zero extra tokens: always outputs `{}` silently.
 * - Fast path (<5ms): skips `/compact`, skips when `ttftBoost: false`, ignores files older than
 *   15 minutes (never touches historical attachments), and skips importing heavy modules unless
 *   at least one fresh oversized upload actually needs compression.
 * - Idempotent state ledger: tracks `(size, mtimeMs)` per file in `plugin_data/agy-monitor` so
 *   no upload is ever compressed twice.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const COMPACTION_COMMAND_RE = /^\/compact(?:\s|$)/i;
const UPLOAD_FRESH_WINDOW_MS = 15 * 60 * 1000;
const MAX_FILES_PER_TURN = 4;
const TOTAL_TIME_BUDGET_MS = 24_000;
const MAX_RECENT_EVENTS = 20;

const MIN_IMAGE_BYTES = 180 * 1024;
const MAX_IMAGE_EDGE = 1280;
const MIN_VIDEO_BYTES = Math.round(1.5 * 1024 * 1024);
const MIN_AUDIO_BYTES = 512 * 1024;
const MAX_MEDIA_BYTES = 512 * 1024 * 1024;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac']);

function classifyQuickExt(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return { kind: 'image', ext };
  if (VIDEO_EXTS.has(ext)) return { kind: 'video', ext };
  if (AUDIO_EXTS.has(ext)) return { kind: 'audio', ext };
  return null;
}

function probeQuickImageDims(filePath, ext) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(65536);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const slice = buf.subarray(0, bytesRead);
    if (slice.length < 24) return null;
    if (ext === '.png') {
      if (slice[0] === 0x89 && slice[1] === 0x50 && slice[2] === 0x4e && slice[3] === 0x47) {
        return { width: slice.readUInt32BE(16), height: slice.readUInt32BE(20) };
      }
      return null;
    }
    if (ext === '.webp') {
      if (
        slice.subarray(0, 4).toString('ascii') === 'RIFF' &&
        slice.subarray(8, 12).toString('ascii') === 'WEBP' &&
        slice.length >= 30
      ) {
        const chunk = slice.subarray(12, 16).toString('ascii');
        if (chunk === 'VP8X') {
          return {
            width: 1 + (slice[24] | (slice[25] << 8) | (slice[26] << 16)),
            height: 1 + (slice[27] | (slice[28] << 8) | (slice[29] << 16)),
          };
        }
        if (chunk === 'VP8 ') {
          return { width: slice.readUInt16LE(26) & 0x3fff, height: slice.readUInt16LE(28) & 0x3fff };
        }
        if (chunk === 'VP8L') {
          const bits = slice.readUInt32LE(21);
          return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
        }
      }
      return null;
    }
    if (ext === '.jpg' || ext === '.jpeg') {
      if (slice[0] === 0xff && slice[1] === 0xd8 && slice[2] === 0xff) {
        let off = 2;
        while (off + 9 < slice.length) {
          if (slice[off] !== 0xff) {
            off += 1;
            continue;
          }
          const marker = slice[off + 1];
          if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
            return { width: slice.readUInt16BE(off + 7), height: slice.readUInt16BE(off + 5) };
          }
          if (marker === 0xd9 || marker === 0xda) break;
          const segLen = slice.readUInt16BE(off + 2);
          if (segLen < 2) break;
          off += 2 + segLen;
        }
        return { width: 0, height: 0 };
      }
      return null;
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
        const until = Date.now() + 10 * (attempt + 1);
        while (Date.now() < until) {
          // bounded backoff
        }
      }
    }
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // non-fatal state write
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

function inferAppDataFromBrainSubpath(rawPath) {
  if (!rawPath || !String(rawPath).trim()) return '';
  let cursor = path.resolve(String(rawPath).trim());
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
      // keep probing
    }
  }
  return { prefs: bestPrefs, activeDataDir: bestDir };
}

function safeConvStateFile(activeDataDir, convId) {
  const safe = String(convId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96) || 'default';
  return path.join(activeDataDir, 'ttft_upload_state', `${safe}.json`);
}

function pruneOldStates(stateDir, keepBasename, nowMs) {
  try {
    const cutoff = nowMs - 7 * 24 * 3600 * 1000;
    const files = fs.readdirSync(stateDir);
    if (files.length <= 24) return;
    for (const name of files) {
      if (name === keepBasename || !name.endsWith('.json')) continue;
      const full = path.join(stateDir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff) fs.rmSync(full, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function recordUploadCompressionEvents(activeDataDir, items, nowMs) {
  if (!activeDataDir || !Array.isArray(items) || items.length === 0) return;
  const eventsFile = path.join(activeDataDir, 'ttft_upload_events.json');
  const prev = readJsonSafe(eventsFile) || {};
  let compressedCount = Math.max(0, Number(prev.compressedCount) || 0);
  let savedBytes = Math.max(0, Number(prev.savedBytes) || 0);
  const recent = Array.isArray(prev.recent) ? [...prev.recent] : [];
  for (const it of items) {
    compressedCount += 1;
    savedBytes += Math.max(0, Number(it.savedBytes) || 0);
    recent.unshift({
      ts: nowMs,
      convId: it.convId,
      name: it.name,
      kind: it.kind,
      originalBytes: it.originalBytes,
      optimizedBytes: it.optimizedBytes,
      savedPct: it.savedPct,
      engine: it.engine,
    });
  }
  writeJsonAtomicSync(eventsFile, {
    compressedCount,
    savedBytes,
    updatedAtMs: nowMs,
    recent: recent.slice(0, MAX_RECENT_EVENTS),
  });
}

function resolveUploadDir(payload, appDataDir) {
  const artDir = typeof payload?.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath.trim() : '';
  if (artDir) {
    return path.join(path.resolve(artDir), '.user_uploaded');
  }
  const convId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (convId && appDataDir) {
    return path.join(path.resolve(appDataDir), 'brain', convId, '.user_uploaded');
  }
  return '';
}

export async function evaluateTtftUploadHook(payload = {}, options = {}) {
  if (!payload || typeof payload !== 'object') return {};
  if (payload.hookEventName && payload.hookEventName !== 'PreInvocation') return {};
  const lastUserInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput.trim() : '';
  if (COMPACTION_COMMAND_RE.test(lastUserInput)) return {};

  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const appDataDir =
    (typeof options.appDataDir === 'string' && options.appDataDir.trim()) ||
    inferAppDataFromBrainSubpath(payload.artifactDirectoryPath) ||
    inferAppDataFromBrainSubpath(payload.transcriptPath) ||
    inferAppDataFromExecDir(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) ||
    process.env.AGY_MONITOR_APP_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity');

  const uploadDir =
    (typeof options.uploadDir === 'string' && options.uploadDir.trim()) ||
    resolveUploadDir(payload, appDataDir);
  if (!uploadDir) return {};

  let uploadDirStat;
  try {
    uploadDirStat = fs.statSync(uploadDir);
  } catch {
    return {};
  }
  if (!uploadDirStat.isDirectory()) return {};

  const freshWindowMs =
    typeof options.freshWindowMs === 'number' && Number.isFinite(options.freshWindowMs)
      ? options.freshWindowMs
      : UPLOAD_FRESH_WINDOW_MS;
  // Fast-path (<1ms): if `.user_uploaded/` itself has not been modified within the fresh window,
  // exit immediately before even reading user_prefs.json, readdirSync, or per-file statSync.
  if (freshWindowMs > 0 && nowMs - uploadDirStat.mtimeMs > freshWindowMs) {
    return {};
  }

  const candidateDirs = resolvePluginDataDirs(options.pluginDataDir, appDataDir);
  const { prefs, activeDataDir } = readLatestUserPrefs(candidateDirs);
  // Default ON when ttftBoost is unset (aligned with DEFAULT_BOOST_CONFIG.ttftBoost === true);
  // immediately disable if user toggled ttftBoost off even before host reloads hooks.json.
  if (prefs?.boost && prefs.boost.ttftBoost === false) {
    return {};
  }

  const convId =
    typeof payload.conversationId === 'string' && payload.conversationId.trim()
      ? payload.conversationId.trim()
      : 'default';
  const statePath = safeConvStateFile(activeDataDir, convId);
  const prevState = readJsonSafe(statePath) || {};
  if (
    typeof prevState.lastDirMtimeMs === 'number' &&
    Math.abs(prevState.lastDirMtimeMs - uploadDirStat.mtimeMs) < 2 &&
    prevState.files &&
    typeof prevState.files === 'object'
  ) {
    return {};
  }

  let names;
  try {
    names = fs.readdirSync(uploadDir);
  } catch {
    return {};
  }
  if (!names || names.length === 0) return {};

  const processed = prevState.files && typeof prevState.files === 'object' ? { ...prevState.files } : {};
  const minImageBytes =
    typeof options.minImageBytes === 'number' && Number.isFinite(options.minImageBytes)
      ? options.minImageBytes
      : MIN_IMAGE_BYTES;
  const minVideoBytes =
    typeof options.minVideoBytes === 'number' && Number.isFinite(options.minVideoBytes)
      ? options.minVideoBytes
      : MIN_VIDEO_BYTES;
  const minAudioBytes =
    typeof options.minAudioBytes === 'number' && Number.isFinite(options.minAudioBytes)
      ? options.minAudioBytes
      : MIN_AUDIO_BYTES;
  const maxEdge =
    typeof options.maxEdge === 'number' && Number.isFinite(options.maxEdge) ? options.maxEdge : MAX_IMAGE_EDGE;

  const candidates = [];
  let stateDirty = false;

  for (const name of names) {
    if (!name || name.includes('.agy_ttft_')) continue;
    const cls = classifyQuickExt(name);
    if (!cls) continue;
    const fullPath = path.join(uploadDir, name);
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_MEDIA_BYTES) continue;

    // Never touch historical attachments from earlier turns (>15 min old)
    if (freshWindowMs > 0 && nowMs - st.mtimeMs > freshWindowMs) continue;

    const seen = processed[name];
    if (seen && seen.size === st.size && Math.abs((seen.mtimeMs || 0) - st.mtimeMs) < 2) {
      continue;
    }

    if (cls.kind === 'image') {
      const dims = probeQuickImageDims(fullPath, cls.ext);
      if (!dims) {
        processed[name] = { size: st.size, mtimeMs: st.mtimeMs, status: 'invalid_header', ts: nowMs };
        stateDirty = true;
        continue;
      }
      const longest = Math.max(dims.width || 0, dims.height || 0);
      if (longest <= maxEdge && st.size < minImageBytes) {
        processed[name] = { size: st.size, mtimeMs: st.mtimeMs, status: 'already_small', ts: nowMs };
        stateDirty = true;
        continue;
      }
    } else if (cls.kind === 'video') {
      if (st.size < minVideoBytes) {
        processed[name] = { size: st.size, mtimeMs: st.mtimeMs, status: 'already_small', ts: nowMs };
        stateDirty = true;
        continue;
      }
    } else if (cls.kind === 'audio') {
      if (st.size < minAudioBytes) {
        processed[name] = { size: st.size, mtimeMs: st.mtimeMs, status: 'already_small', ts: nowMs };
        stateDirty = true;
        continue;
      }
    }

    candidates.push({ name, fullPath, kind: cls.kind, size: st.size, mtimeMs: st.mtimeMs });
  }

  if (candidates.length === 0) {
    if (stateDirty || prevState.lastDirMtimeMs !== uploadDirStat.mtimeMs) {
      writeJsonAtomicSync(statePath, {
        files: processed,
        lastDirMtimeMs: uploadDirStat.mtimeMs,
        updatedAtMs: nowMs,
      });
    }
    return {};
  }

  // Prioritize newest uploads first, bounded to keep within hook timeout
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = candidates.slice(0, MAX_FILES_PER_TURN);

  const compressor =
    typeof options.compressFn === 'function'
      ? options.compressFn
      : (await import('../sidecars/agy_monitor/backend/boost_tools.mjs')).compressUploadedMediaInPlace;

  const startedAt = Date.now();
  const recordedEvents = [];

  for (const cand of selected) {
    const elapsed = Date.now() - startedAt;
    const remainingMs = TOTAL_TIME_BUDGET_MS - elapsed;
    if (remainingMs < 2500) break;

    let res = null;
    try {
      res = await compressor(cand.fullPath, {
        maxEdge,
        minImageBytes,
        minVideoBytes,
        minAudioBytes,
        ffmpegBin: options.ffmpegBin || 'ffmpeg',
        timeoutMs: Math.min(20_000, Math.max(4000, remainingMs - 500)),
      });
    } catch {
      res = null;
    }

    let postStat = null;
    try {
      postStat = fs.statSync(cand.fullPath);
    } catch {
      postStat = null;
    }
    const finalSize = postStat ? postStat.size : cand.size;
    const finalMtime = postStat ? postStat.mtimeMs : cand.mtimeMs;

    processed[cand.name] = {
      size: finalSize,
      mtimeMs: finalMtime,
      status: res?.compressed ? 'compressed' : res?.reason || 'skipped',
      engine: res?.engine || '',
      ts: nowMs,
    };
    stateDirty = true;

    if (res?.compressed) {
      recordedEvents.push({
        convId,
        name: cand.name,
        kind: res.kind || cand.kind,
        originalBytes: res.originalBytes || cand.size,
        optimizedBytes: res.optimizedBytes || finalSize,
        savedBytes: Math.max(0, (res.originalBytes || cand.size) - (res.optimizedBytes || finalSize)),
        savedPct: Number(res.savedPct) || 0,
        engine: res.engine || '',
      });
    }
  }

  if (stateDirty) {
    // Keep only recent 128 tracked filenames per conversation
    const keys = Object.keys(processed);
    if (keys.length > 128) {
      keys.sort((a, b) => (processed[b]?.ts || 0) - (processed[a]?.ts || 0));
      for (const oldKey of keys.slice(128)) {
        delete processed[oldKey];
      }
    }
    let finalDirMtimeMs = null;
    if (selected.length === candidates.length) {
      try {
        finalDirMtimeMs = fs.statSync(uploadDir).mtimeMs;
      } catch {
        finalDirMtimeMs = uploadDirStat.mtimeMs;
      }
    }
    writeJsonAtomicSync(statePath, {
      files: processed,
      ...(typeof finalDirMtimeMs === 'number' ? { lastDirMtimeMs: finalDirMtimeMs } : {}),
      updatedAtMs: nowMs,
    });
    pruneOldStates(path.dirname(statePath), path.basename(statePath), nowMs);
  }

  if (recordedEvents.length > 0) {
    recordUploadCompressionEvents(activeDataDir, recordedEvents, nowMs);
  }

  // Always return `{}` silently: zero extra tokens, zero Prompt Cache disruption
  return {};
}

async function main() {
  try {
    const raw = readStdinUtf8();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    const out = await evaluateTtftUploadHook(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();

if (isEntrypoint) {
  void main();
}
