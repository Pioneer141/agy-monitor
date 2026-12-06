#!/usr/bin/env node
/**
 * AGY Monitor — Transparent Command Output Slimmer Runner
 *
 * Executes the original shell command faithfully (preserving exact exit code):
 *  - If combined stdout+stderr <= 8.5KB: emits exact raw output unmodified.
 *  - If > 8.5KB: writes full raw log to <pluginDataDir>/slim_logs/ and outputs
 *    a high-signal folded summary (head + error/fail/warn highlights + tail + log path)
 *    keeping output safely under Antigravity's 10KB spill threshold.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const SLIM_THRESHOLD_BYTES = 8500;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const HEAD_LINES = 22;
const TAIL_LINES = 32;
const MAX_SIGNAL_LINES = 40;
const SIGNAL_LINE_RE =
  /(?:\b(?:error|err!|fail|failed|failure|exception|traceback|panic|fatal|assert|AssertionError|TypeError|ReferenceError|SyntaxError|warning|warn|not ok|✖|✘|×|ERR_|ENOENT|EACCES|0xC0000142)\b|^\s*at\s+.+:\d+:\d+)/i;

export function compressCommandOutput(rawText, { logFilePath = '', exitCode = 0 } = {}) {
  const text = String(rawText || '');
  const origBytes = Buffer.byteLength(text, 'utf8');
  if (origBytes <= SLIM_THRESHOLD_BYTES) {
    return {
      slimmed: false,
      origBytes,
      slimBytes: origBytes,
      output: text,
    };
  }

  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const head = lines.slice(0, HEAD_LINES);
  const tailStart = Math.max(HEAD_LINES, totalLines - TAIL_LINES);
  const tail = lines.slice(tailStart);

  const signalLines = [];
  for (let i = HEAD_LINES; i < tailStart; i += 1) {
    const ln = lines[i];
    if (SIGNAL_LINE_RE.test(ln)) {
      signalLines.push(`[L${i + 1}] ${ln.slice(0, 260)}`);
      if (signalLines.length >= MAX_SIGNAL_LINES) break;
    }
  }

  const parts = [];
  parts.push(...head);
  const omittedCount = Math.max(0, tailStart - HEAD_LINES);
  if (omittedCount > 0) {
    parts.push('');
    parts.push(`... [已折叠中间 ${omittedCount} 行常规输出] ...`);
    if (signalLines.length > 0) {
      parts.push(`[提取到 ${signalLines.length} 条关键报错/告警行]`);
      parts.push(...signalLines);
    }
    parts.push('');
  }
  parts.push(...tail);

  let folded = parts.join('\n');
  // Hard budget guard to guarantee output stays cleanly below 10KB spill cap
  const MAX_FOLDED_CHARS = 7400;
  if (folded.length > MAX_FOLDED_CHARS) {
    folded = `${folded.slice(0, 3200)}\n\n... [按 8.5KB 预算精简截断] ...\n\n${folded.slice(-3600)}`;
  }

  const slimBytesInitial = Buffer.byteLength(folded, 'utf8');
  const savedPct = origBytes > 0 ? Math.max(0, Math.round(((origBytes - slimBytesInitial) / origBytes) * 100)) : 0;
  const footer = [
    '',
    `[AGY大日志瘦身] 原始 ${(origBytes / 1024).toFixed(1)}KB (${totalLines} 行) → ${(slimBytesInitial / 1024).toFixed(1)}KB（省 ${savedPct}%，exit=${exitCode}）${logFilePath ? ` | 完整日志: ${logFilePath}` : ''}`,
  ].join('\n');
  const output = `${folded}${footer}\n`;
  const slimBytes = Buffer.byteLength(output, 'utf8');
  return {
    slimmed: true,
    origBytes,
    slimBytes,
    savedBytes: Math.max(0, origBytes - slimBytes),
    totalLines,
    output,
  };
}

function recordSlimStats(dataDir, { slimmed, origBytes, slimBytes, commandLine }) {
  if (!dataDir) return;
  const statsPath = path.join(dataDir, 'output_slim_stats.json');
  const nowMs = Date.now();
  let cur = {
    version: 1,
    totalIntercepted: 0,
    totalSlimmed: 0,
    totalSavedBytes: 0,
    recent: [],
    updatedAtMs: nowMs,
  };
  try {
    if (fs.existsSync(statsPath)) {
      const parsed = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        cur = {
          version: 1,
          totalIntercepted: Number(parsed.totalIntercepted || 0),
          totalSlimmed: Number(parsed.totalSlimmed || 0),
          totalSavedBytes: Number(parsed.totalSavedBytes || 0),
          recent: Array.isArray(parsed.recent) ? parsed.recent.slice(0, 12) : [],
          updatedAtMs: nowMs,
        };
      }
    }
  } catch {
    // ignore
  }
  cur.totalIntercepted += 1;
  if (slimmed) {
    const saved = Math.max(0, origBytes - slimBytes);
    cur.totalSlimmed += 1;
    cur.totalSavedBytes += saved;
    cur.recent.unshift({
      command: String(commandLine || '').replace(/\s+/g, ' ').trim().slice(0, 100),
      origBytes,
      slimBytes,
      savedBytes: saved,
      atMs: nowMs,
    });
    cur.recent = cur.recent.slice(0, 12);
  }
  cur.updatedAtMs = nowMs;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${statsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), 'utf8');
    fs.renameSync(tmp, statsPath);
  } catch {
    // ignore
  }
}

function pruneOldLogs(logDir, maxFiles = 30) {
  try {
    if (!fs.existsSync(logDir)) return;
    const files = fs
      .readdirSync(logDir)
      .map((name) => {
        const fp = path.join(logDir, name);
        try {
          return { fp, mtimeMs: fs.statSync(fp).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(maxFiles)) {
      try {
        fs.unlinkSync(stale.fp);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

async function runFromSpec(specPath) {
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  } catch (err) {
    process.stderr.write(`AGY output slim runner: failed to read spec: ${err?.message || err}\n`);
    process.exit(1);
  }
  try {
    fs.unlinkSync(specPath);
  } catch {
    // ignore cleanup error
  }

  const commandLine = String(spec?.commandLine || '').trim();
  const dataDir = String(spec?.dataDir || '').trim();
  if (!commandLine) {
    process.exit(0);
  }

  let child;
  if (process.platform === 'win32') {
    const encoded = Buffer.from(commandLine, 'utf16le').toString('base64');
    child = spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: ['inherit', 'pipe', 'pipe'],
    });
  } else {
    const userShell = typeof process.env.SHELL === 'string' ? process.env.SHELL.trim() : '';
    const userShellBase = userShell ? path.basename(userShell).toLowerCase() : '';
    const posixShell =
      userShell &&
      path.isAbsolute(userShell) &&
      (userShellBase === 'bash' || userShellBase === 'zsh' || userShellBase === 'sh') &&
      fs.existsSync(userShell)
        ? userShell
        : fs.existsSync('/bin/bash')
          ? '/bin/bash'
          : fs.existsSync('/bin/zsh')
            ? '/bin/zsh'
            : '/bin/sh';
    child = spawn(posixShell, ['-c', commandLine], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ['inherit', 'pipe', 'pipe'],
    });
  }

  const chunks = [];
  let totalBytes = 0;
  let logStream = null;
  let logFilePath = '';

  const ensureLogFile = () => {
    if (logStream || !dataDir) return;
    try {
      const logDir = path.join(dataDir, 'slim_logs');
      fs.mkdirSync(logDir, { recursive: true });
      logFilePath = path.join(logDir, `cmd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.log`);
      logStream = fs.createWriteStream(logFilePath, { encoding: 'utf8' });
      for (const c of chunks) {
        logStream.write(c);
      }
      pruneOldLogs(logDir, 30);
    } catch {
      logStream = null;
      logFilePath = '';
    }
  };

  const onChunk = (buf) => {
    totalBytes += buf.length;
    if (totalBytes > SLIM_THRESHOLD_BYTES) {
      ensureLogFile();
    }
    if (logStream) {
      try {
        logStream.write(buf);
      } catch {
        // ignore
      }
    }
    if (totalBytes <= MAX_CAPTURE_BYTES) {
      chunks.push(buf);
    }
  };

  child.stdout?.on('data', onChunk);
  child.stderr?.on('data', onChunk);

  child.on('error', (err) => {
    process.stderr.write(`${err?.message || err}\n`);
    process.exit(1);
  });

  child.on('close', (code) => {
    const exitCode = Number.isInteger(code) ? code : 1;
    const finish = () => {
      const combined = Buffer.concat(chunks).toString('utf8');
      const res = compressCommandOutput(combined, { logFilePath, exitCode });
      recordSlimStats(dataDir, {
        slimmed: res.slimmed,
        origBytes: Math.max(totalBytes, res.origBytes),
        slimBytes: res.slimBytes,
        commandLine,
      });
      process.stdout.write(res.output);
      process.exit(exitCode);
    };
    if (logStream) {
      logStream.end(finish);
    } else {
      finish();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const specIdx = process.argv.indexOf('--spec');
  const specPath = specIdx >= 0 ? process.argv[specIdx + 1] : '';
  if (!specPath) {
    process.exit(0);
  }
  runFromSpec(specPath).catch(() => process.exit(1));
}
