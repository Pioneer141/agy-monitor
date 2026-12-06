/**
 * Zero-dependency Boost tools engine for AGY Console ("增强" Tab):
 * 1. batchOps        - Batched multi-query search, atomic multi-file edits (+ verify), concurrent checks
 * 2. ttftBoost       - Local image WebP/JPEG downscaling & compression to cut Gemini TTFT
 * 3. auditSaver      - Read-only Stage 1/2/3 safety-review telemetry & 4x custom-agent risk monitor
 * 4. quotaAutoResume - Single-account quota reset auto-resume watcher (zero-ban-risk)
 * 5. codeDiscipline  - Pure-rule engineering discipline (read-before-edit, evidence-backed, anti-overdefense)
 * 6. nativeFastIo    - Pure-rule native read/search batching for fewer turns & less review waiting
 * 7. dangerGuard     - Local PreToolUse destructive command & secret exfiltration guard
 * 8. sessionHandoff  - Local cleaned conversation digest MCP + UUID mention PreInvocation auto-hint
 *
 * All features default to OFF (zero overhead until explicitly enabled by the user).
 */

import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SEARCH_INLINE_BYTES,
  autoRecordLedgerEvent,
  deriveLedgerScopeKey,
  distillGitDiffOutput,
  distillSearchHitLines,
  formatSearchHitLine,
  resetReadDeltaCache,
  runContextLedger,
  runReadDelta,
  seedReadDeltaSnapshot,
  summarizeCheckOutput,
} from './context_opt.mjs';

export {
  DEFAULT_SEARCH_INLINE_BYTES,
  autoRecordLedgerEvent,
  deriveLedgerScopeKey,
  distillGitDiffOutput,
  distillSearchHitLines,
  formatSearchHitLine,
  resetReadDeltaCache,
  runContextLedger,
  runReadDelta,
  seedReadDeltaSnapshot,
  summarizeCheckOutput,
};

export const RECOMMENDED_BOOST_KEYS = Object.freeze([
  'contextOpt',
  'sessionHandoff',
  'ttftBoost',
  'batchOps',
  'nativeFastIo',
  'codeDiscipline',
]);

export const OPTIONAL_BOOST_KEYS = Object.freeze([
  'dangerGuard',
  'auditSaver',
  'quotaAutoResume',
  'sandboxMemory',
  'nestedRules',
  'shellSnapshot',
  'chatUxBoost',
]);

export const HOST_INJECT_BOOST_KEYS = Object.freeze(['chatUxBoost']);

export const BOOST_KEYS = Object.freeze([
  ...RECOMMENDED_BOOST_KEYS,
  ...OPTIONAL_BOOST_KEYS,
]);

export const DEFAULT_BOOST_CONFIG = Object.freeze({
  contextOpt: true,
  sessionHandoff: true,
  ttftBoost: true,
  batchOps: true,
  nativeFastIo: true,
  codeDiscipline: true,
  dangerGuard: false,
  auditSaver: false,
  quotaAutoResume: false,
  sandboxMemory: false,
  nestedRules: false,
  shellSnapshot: false,
  chatUxBoost: false,
});

export const COMPACT_MAX_BYTES = 8800;
export const GENEROUS_MAX_BYTES = 40000;

export const BOOST_RULES_START = '<!-- AGY-MONITOR-BOOST:START -->';
export const BOOST_RULES_END = '<!-- AGY-MONITOR-BOOST:END -->';

const MAX_SEARCH_QUERIES = 20;
const MAX_EDIT_FILES = 50;
const MAX_CHECK_COMMANDS = 12;
const MAX_WALK_FILES = 3000;
const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;

const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  'coverage',
]);

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'blame',
  'shortlog',
  'describe',
  'tag',
  'remote',
]);

const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function normalizeBoostConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_BOOST_CONFIG };
  }
  return {
    contextOpt: raw.contextOpt === true,
    batchOps: raw.batchOps === true,
    ttftBoost: raw.ttftBoost === true,
    auditSaver: raw.auditSaver === true,
    quotaAutoResume: raw.quotaAutoResume === true,
    codeDiscipline: raw.codeDiscipline === true,
    nativeFastIo: raw.nativeFastIo === true,
    dangerGuard: raw.dangerGuard === true,
    sessionHandoff: raw.sessionHandoff === true,
    sandboxMemory: raw.sandboxMemory === true,
    nestedRules: raw.nestedRules === true,
    shellSnapshot: raw.shellSnapshot === true,
    chatUxBoost: raw.chatUxBoost === true,
  };
}

export function hasAnyBoostEnabled(boost) {
  const b = normalizeBoostConfig(boost);
  return BOOST_KEYS.some((k) => b[k] === true);
}

export function hasAnyBoostRuleEnabled(boost) {
  const b = normalizeBoostConfig(boost);
  return (
    b.contextOpt ||
    b.batchOps ||
    b.ttftBoost ||
    b.auditSaver ||
    b.codeDiscipline ||
    b.nativeFastIo ||
    b.sessionHandoff
  );
}

/**
 * Strip ANSI escape codes, normalize spinner CR frames, collapse blank lines,
 * and strictly enforce a UTF-8 byte budget using Head-Tail folding.
 */
export function stripAnsiAndNoise(rawText) {
  const text = String(rawText ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/[^\n]*\r(?!\n)/g, '')
    .replace(/\n{3,}/g, '\n\n');
  return text.trimEnd();
}

function sliceUtf8Head(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function sliceUtf8Tail(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

export function compactTextOutput(rawText, { maxBytes = COMPACT_MAX_BYTES } = {}) {
  const limit = Math.max(256, Math.floor(Number(maxBytes) || COMPACT_MAX_BYTES));
  const cleaned = stripAnsiAndNoise(rawText);
  const totalBytes = Buffer.byteLength(cleaned, 'utf8');
  if (totalBytes <= limit) {
    return { text: cleaned, truncated: false, originalBytes: totalBytes, outputBytes: totalBytes };
  }

  const markerEstimate = 96;
  const budget = Math.max(128, limit - markerEstimate);
  const headBudget = Math.floor(budget * 0.48);
  const tailBudget = Math.max(64, budget - headBudget);

  let head = sliceUtf8Head(cleaned, headBudget);
  const lastNl = head.lastIndexOf('\n');
  if (lastNl > Math.floor(head.length * 0.5)) {
    head = head.slice(0, lastNl);
  }

  let tail = sliceUtf8Tail(cleaned, tailBudget);
  const firstNl = tail.indexOf('\n');
  if (firstNl >= 0 && firstNl < Math.floor(tail.length * 0.4)) {
    tail = tail.slice(firstNl + 1);
  }

  const keptBytes = Buffer.byteLength(head, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const omittedBytes = Math.max(1, totalBytes - keptBytes);
  const marker = `\n... [已折叠 ${omittedBytes} 字节，仅保留首尾关键信息] ...\n`;
  let combined = `${head}${marker}${tail}`;
  if (Buffer.byteLength(combined, 'utf8') > limit) {
    const tightHead = sliceUtf8Head(head, Math.max(48, Math.floor((limit - Buffer.byteLength(marker, 'utf8')) * 0.48)));
    const tightTail = sliceUtf8Tail(tail, Math.max(48, limit - Buffer.byteLength(marker, 'utf8') - Buffer.byteLength(tightHead, 'utf8')));
    combined = `${tightHead}${marker}${tightTail}`;
  }

  return {
    text: combined,
    truncated: true,
    originalBytes: totalBytes,
    outputBytes: Buffer.byteLength(combined, 'utf8'),
  };
}

function resolveSafePath(cwd, targetPath) {
  const baseDir = path.resolve(cwd || process.cwd());
  if (!targetPath || typeof targetPath !== 'string') return baseDir;
  const resolved = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(baseDir, targetPath);
  return resolved;
}

function globToRegex(pattern) {
  let pat = String(pattern || '').trim().replace(/\\/g, '/');
  if (!pat) return /.*/i;
  if (!/[*?[\]{}]/.test(pat)) {
    const escaped = pat.replace(/[.+^$|()\\]/g, '\\$&');
    return new RegExp(escaped, 'i');
  }
  let out = '^';
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (pat[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('.+^$|()\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  try {
    return new RegExp(out, 'i');
  } catch {
    return /.*/i;
  }
}

async function walkFiles(rootDir, { maxFiles = MAX_WALK_FILES } = {}) {
  const files = [];
  const queue = [rootDir];
  while (queue.length > 0 && files.length < maxFiles) {
    const cur = queue.shift();
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      if (ent.name.startsWith('.') && ent.name !== '.github' && ent.name !== '.env.example') {
        if (ent.isDirectory()) continue;
      }
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (!IGNORE_DIRS.has(ent.name)) queue.push(full);
      } else if (ent.isFile()) {
        files.push(full);
      }
    }
  }
  return files;
}

function execFileSimple(cmd, args, { cwd, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err ? err.message : '',
        });
      },
    );
  });
}

function killProcessTreeBestEffort(child, onDone = null) {
  const done = () => {
    if (typeof onDone === 'function') onDone();
  };
  if (!child) {
    done();
    return;
  }
  const pid = Number(child.pid) || 0;
  if (process.platform === 'win32') {
    if (pid > 0) {
      try {
        // Must run taskkill /T BEFORE child.kill(), otherwise Windows breaks the parent->child tree link
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, () => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          done();
        });
        return;
      } catch {
        // fall through to direct kill
      }
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
    done();
    return;
  }
  if (pid > 0) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const hardKill = setTimeout(() => {
    if (pid > 0) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    done();
  }, 400);
  hardKill.unref?.();
}

const WIN_POWERSHELL_HINT_RE =
  /(\$env:|\$PSVersionTable|\$_|\$\(|@\{|@\(|`|\b(?:Get|Set|New|Remove|Add|Clear|Copy|Move|Rename|Invoke|Select|Where|ForEach|Sort|Measure|Format|Out|Write|Start|Stop|Test|Import|Export|ConvertTo|ConvertFrom|Resolve|Join|Split)-[A-Za-z]+\b|\s-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|in|and|or|not|replace|split|join)\b|[*3-6]>&1)/i;

function hasUnquotedSemicolon(cmd) {
  let quote = '';
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ';') {
      return true;
    }
  }
  return false;
}

/**
 * Decide whether a Windows shell command requires powershell.exe instead of lightweight cmd.exe.
 * Using cmd.exe for standard commands (npm/node/git/cargo/pytest) saves ~700-1000ms of PowerShell
 * cold-start per command while cleanly executing .cmd/.bat shims without Node CVE-2024-27980 EINVAL.
 */
export function shouldUsePowerShellOnWin(command) {
  const s = String(command || '').trim();
  if (!s) return false;
  if (/^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/i.test(s)) return false;
  if (WIN_POWERSHELL_HINT_RE.test(s)) return true;
  if (hasUnquotedSemicolon(s)) return true;
  return false;
}

function runShellCommand(command, { cwd, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    const isWin = process.platform === 'win32';
    const child = isWin
      ? shouldUsePowerShellOnWin(command)
        ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
            cwd,
            windowsHide: true,
            detached: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(command, {
            shell: process.env.ComSpec || 'cmd.exe',
            cwd,
            windowsHide: true,
            detached: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
      : spawn('/bin/sh', ['-lc', command], {
          cwd,
          windowsHide: true,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

    const outChunks = [];
    const errChunks = [];
    let totalBytes = 0;
    const capBytes = 1024 * 1024;
    let timedOut = false;
    let settled = false;
    let forceResolveTimer = null;
    let exitGraceTimer = null;

    const finish = (code, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceResolveTimer) clearTimeout(forceResolveTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (spawnErr) {
        resolve({
          ok: false,
          exitCode: 1,
          timedOut,
          durationMs: Date.now() - start,
          output: spawnErr?.message || 'spawn failed',
        });
        return;
      }
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const combined = [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n' : '');
      resolve({
        ok: !timedOut && code === 0,
        exitCode: timedOut ? 124 : Number(code ?? 1),
        timedOut,
        durationMs: Date.now() - start,
        output: combined,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTreeBestEffort(child, () => {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // ignore
        }
        finish(124);
      });
      // Guarantee settlement even if taskkill itself stalls on Windows
      forceResolveTimer = setTimeout(() => {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // ignore
        }
        finish(124);
      }, 2500);
      forceResolveTimer.unref?.();
    }, Math.max(1000, Math.min(120000, timeoutMs)));

    child.stdout?.on('data', (d) => {
      if (totalBytes < capBytes) {
        outChunks.push(d);
        totalBytes += d.length;
      }
    });
    child.stderr?.on('data', (d) => {
      if (totalBytes < capBytes) {
        errChunks.push(d);
        totalBytes += d.length;
      }
    });

    child.on('error', (err) => finish(1, err));
    // If the main shell exits cleanly while a detached grandchild keeps stdio pipes open,
    // settle with the real exit code after a brief 800ms flush grace instead of hitting timeout 124.
    child.on('exit', (code) => {
      if (settled || timedOut || exitGraceTimer) return;
      exitGraceTimer = setTimeout(() => {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // ignore
        }
        finish(code);
      }, 800);
      exitGraceTimer.unref?.();
    });
    child.on('close', (code) => finish(code));
  });
}

function tokenizeSimpleArgs(str) {
  const args = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(str || ''))) !== null) {
    args.push(m[1] ?? m[2] ?? m[3]);
  }
  return args;
}

const OUTLINE_SYMBOL_PATTERNS = [
  // JS / TS / MJS / CJS
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
  /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  // Python
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/,
  // C# / Java / C++
  /^\s*(?:public|private|protected|internal)\s+(?:static\s+|async\s+|virtual\s+|override\s+|sealed\s+|partial\s+|readonly\s+)*(?:class|struct|interface|enum|record|[A-Za-z_][\w<>,?.\[\]\s]*?)\s+([A-Za-z_][\w]*)\s*(?:\(|[:{]|where\b)/,
  // Go / Rust
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/,
  /^\s*(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z_][\w:<>,\s]*)/,
  // Markdown headings (# - ###)
  /^(#{1,3})\s+(.+)/,
];

export function extractCodeOutline(content, { maxSymbols = 80 } = {}) {
  const lines = String(content ?? '').split(/\r?\n/);
  const symbols = [];
  const cap = Math.max(10, Math.min(200, Number(maxSymbols) || 80));
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.length > 260) continue;
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith('//') ||
      trimmed.startsWith('*') ||
      trimmed.startsWith('/*') ||
      trimmed.startsWith('<!--')
    ) {
      continue;
    }
    for (const re of OUTLINE_SYMBOL_PATTERNS) {
      if (re.test(line)) {
        symbols.push(`L${i + 1}: ${trimmed.slice(0, 120)}`);
        break;
      }
    }
    if (symbols.length >= cap) break;
  }
  return { totalLines: lines.length, symbols };
}

/**
 * 1A. Batched heterogeneous search (text / regex / glob / fuzzy / read-only git / file outline).
 */
export async function runBatchSearch({
  queries = [],
  cwd = process.cwd(),
  compact = false,
  smartDistill = false,
  maxBytes: explicitMaxBytes = 0,
  cacheDir = '',
} = {}) {
  const list = Array.isArray(queries) ? queries.slice(0, MAX_SEARCH_QUERIES) : [];
  if (list.length === 0) {
    return { ok: false, error: 'queries 数组不能为空' };
  }
  const baseCwd = path.resolve(cwd || process.cwd());
  const maxBytes =
    Number(explicitMaxBytes) > 0
      ? Math.max(512, Math.floor(Number(explicitMaxBytes)))
      : smartDistill
        ? DEFAULT_SEARCH_INLINE_BYTES
        : compact
          ? COMPACT_MAX_BYTES
          : GENEROUS_MAX_BYTES;
  const perQueryBudget = Math.max(900, Math.floor((maxBytes - 200) / Math.max(1, list.length)));
  const fileCache = new Map();

  const getFilesForDir = async (targetPath) => {
    if (!fileCache.has(targetPath)) {
      const st = await fs.stat(targetPath).catch(() => null);
      if (st && st.isFile()) {
        fileCache.set(targetPath, [targetPath]);
      } else {
        fileCache.set(targetPath, await walkFiles(targetPath));
      }
    }
    return fileCache.get(targetPath);
  };

  const results = await Promise.all(
    list.map(async (q, idx) => {
      const type = String(q?.type || 'text').toLowerCase();
      const isGitShorthand =
        type === 'git_status' ||
        type === 'git_log' ||
        type === 'git_diff' ||
        type === 'git_branch' ||
        type === 'git_show';
      let pattern = String(
        q?.pattern ??
          (type === 'glob' ? q?.glob : '') ??
          (type === 'git' || isGitShorthand ? q?.gitArgs ?? q?.git_cmd ?? q?.command ?? q?.args : '') ??
          '',
      ).trim();
      if (type === 'git' && /^git\s+/i.test(pattern)) {
        pattern = pattern.replace(/^git\s+/i, '').trim();
      }
      const targetDir = resolveSafePath(baseCwd, q?.path || '');
      const limit = Math.max(1, Math.min(80, Number(q?.maxResults) || (type === 'outline' ? 60 : 20)));
      const globRe = type !== 'glob' && q?.glob ? globToRegex(q.glob) : null;

      if (type === 'outline') {
        const outlineTarget = q?.path ? targetDir : pattern ? resolveSafePath(baseCwd, pattern) : '';
        if (!outlineTarget) {
          return { index: idx, type, pattern, ok: false, error: 'outline 需要提供 path 或 pattern（目标文件路径）' };
        }
        const st = await fs.stat(outlineTarget).catch(() => null);
        if (!st || !st.isFile()) {
          return { index: idx, type, pattern: pattern || q?.path || '', ok: false, error: '目标文件不存在或非普通文件' };
        }
        if (st.size > MAX_FILE_READ_BYTES) {
          return { index: idx, type, pattern: pattern || q?.path || '', ok: false, error: '文件超出 2MB 上限' };
        }
        const content = await fs.readFile(outlineTarget, 'utf8').catch(() => null);
        if (content === null || content.includes('\x00')) {
          return { index: idx, type, pattern: pattern || q?.path || '', ok: false, error: '无法以 UTF-8 文本读取目标文件' };
        }
        const { totalLines, symbols } = extractCodeOutline(content, { maxSymbols: limit });
        const rel = path.relative(baseCwd, outlineTarget).replace(/\\/g, '/') || path.basename(outlineTarget);
        return {
          index: idx,
          type,
          pattern: rel,
          ok: true,
          count: symbols.length,
          matches: [`[totalLines=${totalLines}, symbols=${symbols.length}]`, ...symbols],
        };
      }

      if (type === 'git' || isGitShorthand) {
        let effectiveGitPattern = pattern;
        if (type === 'git_status') {
          effectiveGitPattern = pattern ? `status ${pattern}` : 'status --short';
        } else if (type === 'git_log') {
          const n = Math.max(1, Math.min(50, Number(q?.limit || q?.maxResults) || 10));
          effectiveGitPattern = pattern ? `log ${pattern}` : `log --oneline -n ${n}`;
        } else if (type === 'git_diff') {
          effectiveGitPattern = pattern ? `diff ${pattern}` : 'diff --stat';
        } else if (type === 'git_branch') {
          effectiveGitPattern = pattern ? `branch ${pattern}` : 'branch --show-current';
        } else if (type === 'git_show') {
          effectiveGitPattern = pattern ? `show ${pattern}` : 'show --stat HEAD';
        } else if (!effectiveGitPattern) {
          effectiveGitPattern = 'status --short';
        }

        const tokens = tokenizeSimpleArgs(effectiveGitPattern);
        const sub = (tokens[0] || '').toLowerCase();
        if (!ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
          return { index: idx, type, pattern: effectiveGitPattern, ok: false, error: `只允许只读 git 子命令，已拒绝: ${sub || '(empty)'}` };
        }
        const r = await execFileSimple('git', tokens, { cwd: targetDir, timeoutMs: 12000 });
        const rawOut = stripAnsiAndNoise(r.stdout || r.stderr);
        if (smartDistill && rawOut) {
          const dist = await distillGitDiffOutput(rawOut, {
            maxBytes: perQueryBudget,
            cacheDir,
            label: `git_${sub}`,
          });
          return {
            index: idx,
            type,
            pattern: effectiveGitPattern,
            ok: r.ok,
            output: dist.text,
            rawLogPath: dist.rawLogPath || '',
          };
        }
        return {
          index: idx,
          type,
          pattern: effectiveGitPattern,
          ok: r.ok,
          output: rawOut,
        };
      }

      if (!pattern) {
        return { index: idx, type, ok: false, error: 'pattern 不能为空' };
      }

      const files = await getFilesForDir(targetDir);

      if (type === 'glob' || type === 'fuzzy') {
        const re =
          type === 'fuzzy'
            ? new RegExp(
                pattern
                  .split(/\s+/)
                  .filter(Boolean)
                  .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                  .join('.*'),
                'i',
              )
            : globToRegex(pattern);
        const matched = [];
        for (const f of files) {
          const rel = path.relative(targetDir, f).replace(/\\/g, '/');
          if (re.test(rel) || re.test(path.basename(rel))) {
            matched.push(rel);
            if (matched.length >= limit) break;
          }
        }
        return { index: idx, type, pattern, ok: true, count: matched.length, matches: matched };
      }

      let matcher;
      if (type === 'regex') {
        try {
          matcher = new RegExp(pattern, q?.caseSensitive ? '' : 'i');
        } catch (err) {
          return { index: idx, type, pattern, ok: false, error: `无效正则: ${err?.message || err}` };
        }
      } else {
        const needle = q?.caseSensitive ? pattern : pattern.toLowerCase();
        matcher = {
          test: (line) => (q?.caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle)),
        };
      }

      const hits = [];
      const filesOnly = q?.outputMode === 'files_with_matches';
      for (const f of files) {
        if (hits.length >= limit) break;
        const rel = path.relative(targetDir, f).replace(/\\/g, '/') || path.basename(f);
        if (globRe && !globRe.test(rel) && !globRe.test(path.basename(rel))) continue;
        let stat;
        try {
          stat = await fs.stat(f);
        } catch {
          continue;
        }
        if (stat.size > MAX_FILE_READ_BYTES) continue;
        let content;
        try {
          content = await fs.readFile(f, 'utf8');
        } catch {
          continue;
        }
        if (content.includes('\x00')) continue;
        const lines = content.split(/\r?\n/);
        for (let ln = 0; ln < lines.length; ln += 1) {
          if (matcher.test(lines[ln])) {
            if (filesOnly) {
              hits.push(rel);
              break;
            }
            hits.push(
              smartDistill
                ? formatSearchHitLine(rel, ln + 1, lines[ln], type === 'text' ? pattern : '')
                : `${rel}:${ln + 1}: ${lines[ln].trim().slice(0, 180)}`,
            );
            if (hits.length >= limit) break;
          }
        }
      }
      if (smartDistill && !filesOnly && hits.length > 0) {
        const dist = await distillSearchHitLines(hits, {
          maxBytes: perQueryBudget,
          cacheDir,
          label: `search_${idx + 1}`,
        });
        return { index: idx, type, pattern, ok: true, count: hits.length, matches: dist.matches, rawLogPath: dist.rawLogPath || '' };
      }
      return { index: idx, type, pattern, ok: true, count: hits.length, matches: hits };
    }),
  );

  const lines = [];
  for (const r of results) {
    lines.push(`[#${r.index + 1} ${r.type} "${r.pattern || ''}"] ${r.ok ? 'OK' : `ERR: ${r.error}`}`);
    if (Array.isArray(r.matches)) {
      if (r.matches.length === 0) lines.push('  (无匹配)');
      else r.matches.forEach((m) => lines.push(`  ${m}`));
    } else if (r.output) {
      lines.push(r.output);
    }
  }

  const folded = compactTextOutput(lines.join('\n'), { maxBytes });
  return {
    ok: true,
    queryCount: list.length,
    compact,
    truncated: folded.truncated,
    outputBytes: folded.outputBytes,
    text: folded.text,
  };
}

/**
 * 1B. Atomic multi-file multi-hunk edits with optional inline verification command.
 */
export async function runApplyEdits({
  edits = [],
  cwd = process.cwd(),
  dryRun = false,
  verify = '',
  compact = false,
  smartFilter = false,
  cacheDir = '',
} = {}) {
  const list = Array.isArray(edits) ? edits.slice(0, MAX_EDIT_FILES) : [];
  if (list.length === 0) {
    return { ok: false, error: 'edits 数组不能为空' };
  }

  const baseCwd = path.resolve(cwd || process.cwd());
  const maxBytes = compact ? COMPACT_MAX_BYTES : GENEROUS_MAX_BYTES;
  const stagedByPath = new Map();
  const errors = [];

  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx];
    const relOrAbs = String(item?.path || '').trim();
    if (!relOrAbs) {
      errors.push(`#${idx + 1}: path 不能为空`);
      continue;
    }
    const fullPath = resolveSafePath(baseCwd, relOrAbs);
    const pathKey = process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
    const relPath = path.relative(baseCwd, fullPath) || relOrAbs;

    if (typeof item.content === 'string' && item.create) {
      const normContent = item.content.replace(/\r\n/g, '\n');
      stagedByPath.set(pathKey, {
        fullPath,
        relPath,
        usesCrlf: item.content.includes('\r\n'),
        text: normContent,
        origContent: null,
        nextContent: item.content,
        created: true,
        hunksApplied: 1,
      });
      continue;
    }

    let entry = stagedByPath.get(pathKey) || null;
    if (!entry) {
      let raw;
      try {
        raw = await fs.readFile(fullPath, 'utf8');
      } catch (err) {
        errors.push(`${relOrAbs}: 读取失败 (${err?.code || err?.message})`);
        continue;
      }
      entry = {
        fullPath,
        relPath,
        usesCrlf: raw.includes('\r\n'),
        text: raw.replace(/\r\n/g, '\n'),
        origContent: raw,
        nextContent: raw,
        created: false,
        hunksApplied: 0,
        driftCorrected: 0,
      };
    }

    let hunks = Array.isArray(item.hunks) ? item.hunks : [];
    if (hunks.length === 0 && typeof item.target === 'string' && item.target.length > 0 && item.replacement !== undefined) {
      hunks = [
        {
          target: item.target,
          replacement: item.replacement,
          startLine: item.startLine,
          endLine: item.endLine,
          replaceAll: item.replaceAll,
        },
      ];
    }
    if (hunks.length === 0) {
      errors.push(`${relOrAbs}: hunks 不能为空（请传 hunks: [{ target, replacement }] 或扁平 target/replacement）`);
      continue;
    }

    let text = entry.text;
    let fileFailed = false;
    for (let hi = 0; hi < hunks.length; hi += 1) {
      const h = hunks[hi];
      const target = String(h?.target ?? '').replace(/\r\n/g, '\n');
      const replacement = String(h?.replacement ?? '').replace(/\r\n/g, '\n');
      if (!target) {
        errors.push(`${relOrAbs} hunk #${hi + 1}: target 不能为空`);
        fileFailed = true;
        break;
      }

      if (h?.replaceAll) {
        if (!text.includes(target)) {
          errors.push(`${relOrAbs} hunk #${hi + 1}: 未找到匹配文本`);
          fileFailed = true;
          break;
        }
        text = text.split(target).join(replacement);
        continue;
      }

      const hasLineWindow =
        (Number.isInteger(h?.startLine) && h.startLine > 1) ||
        (Number.isInteger(h?.endLine) && h.endLine > 0);
      let searchStart = 0;
      let searchEnd = text.length;
      if (hasLineWindow) {
        const lines = text.split('\n');
        if (Number.isInteger(h?.startLine) && h.startLine > 1) {
          searchStart = lines.slice(0, h.startLine - 1).join('\n').length + 1;
        }
        if (Number.isInteger(h?.endLine) && h.endLine > 0) {
          searchEnd = lines.slice(0, h.endLine).join('\n').length;
        }
        if (searchEnd < searchStart) searchEnd = text.length;
      }

      const slice = text.slice(searchStart, searchEnd);
      const firstPos = slice.indexOf(target);
      let absPos = -1;

      if (firstPos !== -1) {
        if (slice.indexOf(target, firstPos + 1) !== -1) {
          errors.push(
            `${relOrAbs} hunk #${hi + 1}: 目标文本${hasLineWindow ? '在指定行区间内' : ''}出现多处匹配，请补充更多上下文行或显式设置 replaceAll: true`,
          );
          fileFailed = true;
          break;
        }
        absPos = searchStart + firstPos;
      } else if (hasLineWindow) {
        // Line-number drift fallback: auto-correct ONLY when target has a strictly unique exact match in the whole file
        const fullFirst = text.indexOf(target);
        if (fullFirst !== -1) {
          if (text.indexOf(target, fullFirst + 1) !== -1) {
            errors.push(
              `${relOrAbs} hunk #${hi + 1}: 指定行区间内未命中，且全文存在多处匹配无法自动纠偏，请修正行号或补充上下文`,
            );
            fileFailed = true;
            break;
          }
          absPos = fullFirst;
          entry.driftCorrected = (entry.driftCorrected || 0) + 1;
        }
      }

      if (absPos === -1) {
        errors.push(`${relOrAbs} hunk #${hi + 1}: 未找到匹配文本`);
        fileFailed = true;
        break;
      }
      text = text.slice(0, absPos) + replacement + text.slice(absPos + target.length);
    }

    if (!fileFailed) {
      entry.text = text;
      entry.nextContent = entry.usesCrlf ? text.replace(/\n/g, '\r\n') : text;
      entry.hunksApplied += hunks.length;
      stagedByPath.set(pathKey, entry);
    }
  }

  const staged = [...stagedByPath.values()];

  // Atomic guarantee: if any file failed validation, touch 0 files on disk
  if (errors.length > 0) {
    const foldedErr = compactTextOutput(`原子校验失败（0 个文件被修改）：\n${errors.join('\n')}`, { maxBytes });
    return { ok: false, filesModified: 0, errors, text: foldedErr.text };
  }

  if (!dryRun) {
    for (const s of staged) {
      if (typeof s.origContent === 'string') {
        seedReadDeltaSnapshot(s.fullPath, s.origContent);
      }
      await fs.mkdir(path.dirname(s.fullPath), { recursive: true });
      await fs.writeFile(s.fullPath, s.nextContent, 'utf8');
    }
  }

  const summaryLines = staged.map((s) => {
    const driftTag = s.driftCorrected > 0 ? `, ${s.driftCorrected} drift-corrected` : '';
    return `${dryRun ? '[dryRun] ' : ''}${s.created ? 'CREATE' : 'EDIT'} ${s.relPath} (${s.hunksApplied} hunk${s.hunksApplied > 1 ? 's' : ''}${driftTag})`;
  });

  let verifyResult = null;
  if (!dryRun && typeof verify === 'string' && verify.trim()) {
    const verifyCmd = verify.trim();
    verifyResult = await runShellCommand(verifyCmd, { cwd: baseCwd, timeoutMs: 60000 });
    if (smartFilter) {
      const sum = await summarizeCheckOutput(verifyResult.output, {
        ok: verifyResult.ok,
        exitCode: verifyResult.exitCode,
        timedOut: verifyResult.timedOut,
        durationMs: verifyResult.durationMs,
        label: 'verify',
        command: verifyCmd,
        cacheDir,
      });
      summaryLines.push(sum.text);
    } else {
      summaryLines.push(
        `[verify] ${verifyResult.ok ? 'PASS' : `FAIL (exit ${verifyResult.exitCode})`} (${verifyResult.durationMs}ms)`,
      );
      if (!verifyResult.ok || !compact) {
        if (verifyResult.output) summaryLines.push(verifyResult.output);
      }
    }
  }

  const folded = compactTextOutput(summaryLines.join('\n'), { maxBytes });
  return {
    ok: !verifyResult || verifyResult.ok,
    dryRun: Boolean(dryRun),
    filesModified: dryRun ? 0 : staged.length,
    modifiedPaths: staged.map((s) => s.relPath),
    verifyOutcome: verifyResult
      ? {
          command: verify.trim(),
          ok: verifyResult.ok,
          exitCode: verifyResult.exitCode,
          durationMs: verifyResult.durationMs,
        }
      : null,
    truncated: folded.truncated,
    outputBytes: folded.outputBytes,
    text: folded.text,
  };
}

/**
 * 1C. Concurrent shell checks with bounded pool and Head-Tail error folding.
 */
export async function runChecks({
  commands = [],
  cwd = process.cwd(),
  concurrency = 4,
  timeoutSec = 60,
  compact = false,
  smartFilter = false,
  cacheDir = '',
} = {}) {
  const list = Array.isArray(commands)
    ? commands
        .slice(0, MAX_CHECK_COMMANDS)
        .map((c, idx) =>
          typeof c === 'string'
            ? { label: `cmd#${idx + 1}`, command: c.trim() }
            : { label: String(c?.label || `cmd#${idx + 1}`), command: String(c?.command || '').trim() },
        )
        .filter((c) => c.command)
    : [];

  if (list.length === 0) {
    return { ok: false, error: 'commands 数组不能为空' };
  }

  const baseCwd = path.resolve(cwd || process.cwd());
  const poolSize = Math.max(1, Math.min(6, Number(concurrency) || 4));
  const timeoutMs = Math.max(1000, Math.min(120000, (Number(timeoutSec) || 60) * 1000));
  const maxBytes = compact ? COMPACT_MAX_BYTES : GENEROUS_MAX_BYTES;

  const outcomes = new Array(list.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      const item = list[idx];
      const res = await runShellCommand(item.command, { cwd: baseCwd, timeoutMs });
      outcomes[idx] = { ...item, ...res };
    }
  };

  await Promise.all(Array.from({ length: Math.min(poolSize, list.length) }, () => worker()));

  const allOk = outcomes.every((o) => o.ok);
  const lines = [];
  let totalOriginalBytes = 0;
  const rawLogPaths = [];

  if (smartFilter) {
    for (const o of outcomes) {
      const sum = await summarizeCheckOutput(o.output, {
        ok: o.ok,
        exitCode: o.exitCode,
        timedOut: o.timedOut,
        durationMs: o.durationMs,
        label: o.label,
        command: o.command,
        cacheDir,
      });
      totalOriginalBytes += sum.originalBytes;
      if (sum.rawLogPath) rawLogPaths.push(sum.rawLogPath);
      lines.push(sum.text);
    }
  } else {
    for (const o of outcomes) {
      const status = o.ok ? 'PASS' : o.timedOut ? 'TIMEOUT' : `FAIL(exit ${o.exitCode})`;
      lines.push(`[${o.label}] ${status} (${o.durationMs}ms) — ${o.command}`);
      if (!o.ok || !compact) {
        if (o.output) lines.push(stripAnsiAndNoise(o.output));
      }
    }
  }

  const folded = compactTextOutput(lines.join('\n'), { maxBytes });
  return {
    ok: allOk,
    passed: outcomes.filter((o) => o.ok).length,
    failed: outcomes.filter((o) => !o.ok).length,
    compact,
    smartFilter: Boolean(smartFilter),
    truncated: folded.truncated,
    originalBytes: totalOriginalBytes || folded.originalBytes,
    outputBytes: folded.outputBytes,
    rawLogPaths,
    outcomes: outcomes.map((o) => ({ label: o.label, command: o.command, ok: o.ok, exitCode: o.exitCode, durationMs: o.durationMs })),
    text: folded.text,
  };
}

/**
 * Build a compact managed rules block appended to rules/AGENTS.md only for enabled boost features.
 * Returns empty string when all features are OFF (+0 tokens).
 */
export function buildBoostRulesBlock(rawBoost) {
  const boost = normalizeBoostConfig(rawBoost);
  if (!hasAnyBoostRuleEnabled(boost)) return '';

  const lines = [
    BOOST_RULES_START,
    '## AGY 增强加速规则（用户已按需启用）',
  ];
  if (boost.contextOpt) {
    lines.push(
      '- **上下文优化**：跑单测/构建直接调 `boost_run_checks({ commands: ["..."], cwd })`（全绿压成2行并自动标出编译告警或 0 告警，失败仅留报错与日志指针）；常规首读与局部精读直走原生 `read_file`（刚读过且未改勿重读），仅反复核对同一大文件（>500行）差异时用 `boost_read_delta({ path, startLine, endLine, cwd })`；`boost_apply_edits`/`boost_run_checks` 会自动记账，仅在刚经历 `<CONTEXT_SUMMARY>` 压缩恢复长任务时调 `boost_context_ledger({ action: "snapshot" })` 核对已改/已测边界防失忆。',
    );
  }
  if (boost.batchOps) {
    lines.push(
      '- **打包合并做**：多处检索、多文件关联修改或多项检查优先直调预加载核心工具（均须传工作区绝对路径 `cwd`）：`boost_batch_search({ queries, cwd })`（支持 text/regex/glob/fuzzy/outline 及 git/git_status/git_log/git_diff）、`boost_apply_edits({ edits, cwd, verify })`（原子多文件编辑，支持 `hunks` 或单块 `target/replacement` 并可顺带校验）、`boost_run_checks({ commands, cwd })`（并发运行检查并折叠冗余日志）。',
    );
  }
  if (boost.ttftBoost) {
    lines.push(
      '- **首字优化**：读取本地图片或截图优先使用 `boost_read_image({ paths })`（自动缩至 ≤1280px 并转为轻量 WebP/JPEG）；读取 >1.5MB 本地视频/录屏或 >512KB 音频前，先调用 `boost_compress_media({ paths })`（视频自动降帧至 1fps ≤1280px 轻量 MP4、音频转单声道 32kbps MP3），再用原生 `read_file` 读取返回的轻量路径；文本型 PDF/Office/压缩包避免整包走二进制附件；多图或视频排查完成后若继续长对话，提醒用户可按需执行 `/compact` 清掉历史媒体。',
    );
  }
  if (boost.auditSaver) {
    lines.push(
      '- **防审省额度**：顺应官方白名单减少后台重复审查与静默扣额——读常规文件（含按行号局部精读）直接用原生 `read_file`（免审直放）；多文件改动尽量合并以减少零碎 `edit_file`；命令优先执行单条无 `&&`/`;`/`|` 的 script（如 `npm test`），避免用 shell 直接改写或回退 `rules/AGENTS.md` 等高敏路径；查询审查消耗或 4× 代理风险请调用 `boost_audit_status`（勿用 shell 扫描内部日志）。',
    );
  }
  if (boost.codeDiscipline) {
    lines.push(
      '- **工程纪律（先读后改 · 实证交付 · 反过度防御）**：改动文件前先读真实源码，禁止凭记忆盲改；严禁为局部改动堆砌未被要求的抽象层、冗余兜底、过度校验或假数据；声称完成前须给出真实运行/测试结果，未验证项如实说明。',
    );
  }
  if (boost.nativeFastIo) {
    lines.push(
      '- **原生少回合提速**：大文件先定位精确行号再按区间精读，避免整文件盲读或频繁起 shell 搜文件；广域代码调研、文档检索或简单子任务调用 `invoke_subagent` 时显式传 `Model: "flash"`（仅复杂架构/疑难调试保留 `inherit`），探索完只将「结论 + 路径 + 行号」带回主窗；同一文件邻近修改合并处理，结论直给重点不铺垫废话。',
    );
  }
  if (boost.sessionHandoff) {
    lines.push(
      '- **跨窗接力**：用户提及历史会话 ID/交接旧进度或需检索过往对话结论时，优先调用 `boost_read_session({ target / query })` 直接拉取清洗后的摘要与近期增量（自动去思考与废分支），避免手动翻原始 transcript 大日志。',
    );
  }
  lines.push(BOOST_RULES_END);
  return lines.join('\n');
}

const MAX_TTFT_IMAGE_INPUT_BYTES = 30 * 1024 * 1024;
const MAX_TTFT_IMAGE_INLINE_BYTES = 1500 * 1024;
const MAX_TTFT_IMAGE_DIM = 16384;
const MAX_TTFT_IMAGE_PIXELS = 80_000_000;
const MAX_TTFT_IMAGES_PER_CALL = 6;
const TTFT_IMAGE_CACHE_MAX_FILES = 64;

export function inspectRasterImageHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
    return { mime: 'image/png', ext: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP' &&
    buf.length >= 25
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii');
    let width = 0;
    let height = 0;
    if (chunk === 'VP8X' && buf.length >= 30) {
      width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    } else if (chunk === 'VP8 ' && buf.length >= 30) {
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    }
    return { mime: 'image/webp', ext: 'webp', width, height };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let width = 0;
    let height = 0;
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off += 1;
        continue;
      }
      const marker = buf[off + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        height = buf.readUInt16BE(off + 5);
        width = buf.readUInt16BE(off + 7);
        break;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(off + 2);
      if (segLen < 2) break;
      off += 2 + segLen;
    }
    return { mime: 'image/jpeg', ext: 'jpg', width, height };
  }
  // GIF
  const gifSig = buf.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return { mime: 'image/gif', ext: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) {
    return {
      mime: 'image/bmp',
      ext: 'bmp',
      width: Math.abs(buf.readInt32LE(18)),
      height: Math.abs(buf.readInt32LE(22)),
    };
  }
  return null;
}

function execFilePromise(cmd, args, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
        },
      );
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: '', err });
    }
  });
}

async function pruneImageOptCache(cacheDir) {
  try {
    const entries = await fs.readdir(cacheDir, { withFileTypes: true });
    const files = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const fp = path.join(cacheDir, ent.name);
      const st = await fs.stat(fp).catch(() => null);
      if (st) files.push({ fp, mtimeMs: st.mtimeMs });
    }
    if (files.length <= TTFT_IMAGE_CACHE_MAX_FILES) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = files.slice(0, files.length - Math.floor(TTFT_IMAGE_CACHE_MAX_FILES * 0.75));
    await Promise.all(toRemove.map((f) => fs.rm(f.fp, { force: true }).catch(() => {})));
  } catch {
    // non-fatal cache prune
  }
}

async function transcodeSingleImage({ inputPath, outputBasePath, targetW, targetH, maxEdge, quality, preferFormat }) {
  const wantWebp = preferFormat !== 'jpeg';
  const webpOut = `${outputBasePath}.webp`;
  const jpgOut = `${outputBasePath}.jpg`;

  const verifyOut = async (filePath, engine, mime) => {
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile() || st.size <= 32) {
      await fs.rm(filePath, { force: true }).catch(() => {});
      return null;
    }
    return { outPath: filePath, engine, mime, size: st.size };
  };

  if (wantWebp) {
    // Engine 1: cwebp (native libwebp CLI)
    const cwebpArgs = ['-quiet', '-q', String(quality)];
    if (targetW > 0 && targetH > 0) {
      cwebpArgs.push('-resize', String(targetW), String(targetH));
    }
    cwebpArgs.push(inputPath, '-o', webpOut);
    const rCwebp = await execFilePromise('cwebp', cwebpArgs, { timeoutMs: 12_000 });
    if (rCwebp.ok) {
      const hit = await verifyOut(webpOut, 'cwebp', 'image/webp');
      if (hit) return hit;
    }

    // Engine 2: ffmpeg libwebp
    const vf = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`;
    const rFfmpeg = await execFilePromise(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-vf', vf, '-c:v', 'libwebp', '-quality', String(quality), webpOut],
      { timeoutMs: 15_000 },
    );
    if (rFfmpeg.ok) {
      const hit = await verifyOut(webpOut, 'ffmpeg', 'image/webp');
      if (hit) return hit;
    }

    // Engine 3: Python + Pillow (auto-falls back to JPEG if libwebp absent in Pillow)
    const pyScript = [
      'import sys',
      'from PIL import Image, features',
      'src, out_webp, out_jpg, max_edge, q = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])',
      'im = Image.open(src)',
      'im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS if hasattr(Image, "Resampling") else Image.LANCZOS)',
      'if features.check("webp"):',
      '  if im.mode not in ("RGB", "RGBA"): im = im.convert("RGBA" if "A" in im.getbands() else "RGB")',
      '  im.save(out_webp, "WEBP", quality=q, method=4)',
      '  print("WEBP")',
      'else:',
      '  im = im.convert("RGB")',
      '  im.save(out_jpg, "JPEG", quality=q, optimize=True)',
      '  print("JPEG")',
    ].join('\n');
    for (const pyCmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
      const rPy = await execFilePromise(
        pyCmd,
        ['-c', pyScript, inputPath, webpOut, jpgOut, String(maxEdge), String(quality)],
        { timeoutMs: 15_000 },
      );
      if (rPy.ok) {
        const mode = rPy.stdout.trim();
        const hit =
          mode === 'WEBP'
            ? await verifyOut(webpOut, 'pillow-webp', 'image/webp')
            : await verifyOut(jpgOut, 'pillow-jpeg', 'image/jpeg');
        if (hit) return hit;
      }
    }
  } else {
    // Explicit JPEG preference: try ffmpeg first
    const vf = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`;
    const qScale = Math.max(2, Math.min(31, Math.round(31 - (quality / 100) * 29)));
    const rFfmpeg = await execFilePromise(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-vf', vf, '-q:v', String(qScale), jpgOut],
      { timeoutMs: 15_000 },
    );
    if (rFfmpeg.ok) {
      const hit = await verifyOut(jpgOut, 'ffmpeg-jpeg', 'image/jpeg');
      if (hit) return hit;
    }
  }

  // Engine 4: Zero-dependency OS native JPEG fallback (Windows .NET System.Drawing / macOS sips)
  if (process.platform === 'win32') {
    const psCode = `
param($src, $dst, $maxEdge, $qual)
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile($src)
try {
  $w = $img.Width; $h = $img.Height
  $nw = $w; $nh = $h
  if ($w -gt $maxEdge -or $h -gt $maxEdge) {
    if ($w -ge $h) { $nw = $maxEdge; $nh = [Math]::Max(1, [int][Math]::Round($h * $maxEdge / $w)) }
    else { $nh = $maxEdge; $nw = [Math]::Max(1, [int][Math]::Round($w * $maxEdge / $h)) }
  }
  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.Clear([System.Drawing.Color]::White)
      $g.DrawImage($img, 0, 0, $nw, $nh)
    } finally { $g.Dispose() }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$qual)
    $bmp.Save($dst, $codec, $ep)
  } finally { $bmp.Dispose() }
} finally { $img.Dispose() }
`;
    const rPs = await execFilePromise(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `& { ${psCode} }`, inputPath, jpgOut, String(maxEdge), String(quality)],
      { timeoutMs: 15_000 },
    );
    if (rPs.ok) {
      const hit = await verifyOut(jpgOut, 'win-dotnet-jpeg', 'image/jpeg');
      if (hit) return hit;
    }
  } else if (process.platform === 'darwin') {
    const rSips = await execFilePromise(
      '/usr/bin/sips',
      ['-Z', String(maxEdge), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), inputPath, '--out', jpgOut],
      { timeoutMs: 15_000 },
    );
    if (rSips.ok) {
      const hit = await verifyOut(jpgOut, 'macos-sips-jpeg', 'image/jpeg');
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Compress & downscale local raster images (WebP preferred, automatic zero-dependency JPEG fallback)
 * before feeding into Gemini context to drastically cut per-turn inline upload bloat & TTFT.
 */
export async function runOptimizeAndReadImages({
  paths: rawPaths,
  path: singlePath,
  cwd,
  maxEdge = 1280,
  quality = 78,
  format = 'webp',
  inline = true,
  cacheDir = '',
} = {}) {
  const inputList = Array.isArray(rawPaths)
    ? rawPaths
    : typeof singlePath === 'string' && singlePath.trim()
      ? [singlePath.trim()]
      : [];
  const cleanInputs = inputList
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .slice(0, MAX_TTFT_IMAGES_PER_CALL);

  if (cleanInputs.length === 0) {
    return { ok: false, error: '请至少提供 1 个本地图片路径（paths）', text: '请至少提供 1 个本地图片路径（paths）' };
  }

  const clampedMaxEdge = Math.max(256, Math.min(2048, Math.round(Number(maxEdge) || 1280)));
  const clampedQuality = Math.max(40, Math.min(95, Math.round(Number(quality) || 78)));
  const preferFormat = String(format || 'webp').toLowerCase() === 'jpeg' ? 'jpeg' : 'webp';
  const effectiveCacheDir = cacheDir || path.join(os.tmpdir(), 'agy-ttft-image-cache');
  await fs.mkdir(effectiveCacheDir, { recursive: true }).catch(() => {});

  const results = [];
  const contentBlocks = [];
  const summaryLines = [];
  let totalOrigBytes = 0;
  let totalOutBytes = 0;
  let successCount = 0;

  for (let idx = 0; idx < cleanInputs.length; idx += 1) {
    const rawP = cleanInputs[idx];
    const absPath = resolveSafePath(cwd, rawP);
    const baseName = path.basename(absPath);
    const st = await fs.stat(absPath).catch(() => null);
    if (!st || !st.isFile()) {
      results.push({ ok: false, inputPath: absPath, error: '文件不存在' });
      summaryLines.push(`${idx + 1}. ${baseName}: 读取失败（文件不存在）`);
      continue;
    }
    if (st.size <= 0 || st.size > MAX_TTFT_IMAGE_INPUT_BYTES) {
      results.push({ ok: false, inputPath: absPath, error: '图片体积超出 30MB 安全上限或为空文件' });
      summaryLines.push(`${idx + 1}. ${baseName}: 跳过（体积超限或为空）`);
      continue;
    }

    const headBuf = Buffer.alloc(Math.min(st.size, 65536));
    const fh = await fs.open(absPath, 'r');
    try {
      await fh.read(headBuf, 0, headBuf.length, 0);
    } finally {
      await fh.close();
    }
    const header = inspectRasterImageHeader(headBuf);
    if (!header) {
      results.push({ ok: false, inputPath: absPath, error: '仅支持 PNG/JPEG/WebP/GIF/BMP 位图（已拒绝非位图或 SVG）' });
      summaryLines.push(`${idx + 1}. ${baseName}: 拒绝（仅支持位图 PNG/JPEG/WebP/GIF/BMP）`);
      continue;
    }
    if (
      header.width > MAX_TTFT_IMAGE_DIM ||
      header.height > MAX_TTFT_IMAGE_DIM ||
      header.width * header.height > MAX_TTFT_IMAGE_PIXELS
    ) {
      results.push({ ok: false, inputPath: absPath, error: `像素尺寸超出安全上限 (${header.width}x${header.height})` });
      summaryLines.push(`${idx + 1}. ${baseName}: 拒绝（像素尺寸超限 ${header.width}x${header.height}）`);
      continue;
    }

    const origMaxEdge = Math.max(header.width || 0, header.height || 0);
    let targetW = header.width || 0;
    let targetH = header.height || 0;
    if (origMaxEdge > clampedMaxEdge && targetW > 0 && targetH > 0) {
      const scale = clampedMaxEdge / origMaxEdge;
      targetW = Math.max(2, Math.round(targetW * scale));
      targetH = Math.max(2, Math.round(targetH * scale));
    }

    let finalPath = absPath;
    let finalMime = header.mime;
    let finalBytes = st.size;
    let finalWidth = header.width;
    let finalHeight = header.height;
    let engine = 'passthrough';
    let cached = false;

    const alreadyOptimal =
      (header.mime === 'image/webp' || header.mime === 'image/jpeg') &&
      st.size <= 64 * 1024 &&
      origMaxEdge > 0 &&
      origMaxEdge <= clampedMaxEdge;

    if (!alreadyOptimal) {
      const cacheKey = crypto
        .createHash('sha1')
        .update(`${absPath}|${st.mtimeMs}|${st.size}|${clampedMaxEdge}|${clampedQuality}|${preferFormat}`)
        .digest('hex')
        .slice(0, 20);
      const outputBasePath = path.join(effectiveCacheDir, cacheKey);
      const cachedCandidates =
        preferFormat === 'jpeg'
          ? [
              { p: `${outputBasePath}.jpg`, mime: 'image/jpeg' },
              { p: `${outputBasePath}.webp`, mime: 'image/webp' },
            ]
          : [
              { p: `${outputBasePath}.webp`, mime: 'image/webp' },
              { p: `${outputBasePath}.jpg`, mime: 'image/jpeg' },
            ];

      let hitCache = null;
      for (const cand of cachedCandidates) {
        const cst = await fs.stat(cand.p).catch(() => null);
        if (cst && cst.isFile() && cst.size > 32) {
          hitCache = { outPath: cand.p, mime: cand.mime, size: cst.size, engine: 'cache' };
          break;
        }
      }

      const encoded =
        hitCache ||
        (await transcodeSingleImage({
          inputPath: absPath,
          outputBasePath,
          targetW,
          targetH,
          maxEdge: clampedMaxEdge,
          quality: clampedQuality,
          preferFormat,
        }));

      if (encoded) {
        const shouldUseEncoded = encoded.size < st.size || origMaxEdge > clampedMaxEdge;
        if (shouldUseEncoded) {
          finalPath = encoded.outPath;
          finalMime = encoded.mime;
          finalBytes = encoded.size;
          engine = encoded.engine;
          cached = Boolean(hitCache);
          const outHead = Buffer.alloc(Math.min(encoded.size, 65536));
          const ofh = await fs.open(finalPath, 'r');
          try {
            await ofh.read(outHead, 0, outHead.length, 0);
          } finally {
            await ofh.close();
          }
          const outMeta = inspectRasterImageHeader(outHead);
          if (outMeta && outMeta.width > 0 && outMeta.height > 0) {
            finalWidth = outMeta.width;
            finalHeight = outMeta.height;
          } else {
            finalWidth = targetW;
            finalHeight = targetH;
          }
        }
      }
      if (!hitCache) {
        void pruneImageOptCache(effectiveCacheDir);
      }
    }

    totalOrigBytes += st.size;
    totalOutBytes += finalBytes;
    successCount += 1;
    const savedPct = st.size > 0 ? Math.round(((st.size - finalBytes) / st.size) * 1000) / 10 : 0;
    const dimText =
      header.width > 0 && finalWidth > 0
        ? `${header.width}x${header.height} -> ${finalWidth}x${finalHeight}`
        : 'unknown-dim';

    let inlined = false;
    if (inline !== false && finalBytes <= MAX_TTFT_IMAGE_INLINE_BYTES) {
      const outBuf = await fs.readFile(finalPath);
      contentBlocks.push({
        type: 'image',
        data: outBuf.toString('base64'),
        mimeType: finalMime,
      });
      inlined = true;
    }

    results.push({
      ok: true,
      inputPath: absPath,
      optimizedPath: finalPath,
      originalMime: header.mime,
      mimeType: finalMime,
      originalBytes: st.size,
      optimizedBytes: finalBytes,
      savedPct,
      originalWidth: header.width,
      originalHeight: header.height,
      width: finalWidth,
      height: finalHeight,
      engine,
      cached,
      inlined,
    });
    summaryLines.push(
      `${idx + 1}. ${baseName}: ${(st.size / 1024).toFixed(1)}KB -> ${(finalBytes / 1024).toFixed(1)}KB (${savedPct >= 0 ? `-${savedPct}%` : `+${Math.abs(savedPct)}%`}) | ${dimText} | ${finalMime} (${engine}${cached ? ',cached' : ''}) | ${finalPath}`,
    );
  }

  const totalSavedPct =
    totalOrigBytes > 0 ? Math.round(((totalOrigBytes - totalOutBytes) / totalOrigBytes) * 1000) / 10 : 0;
  const headerLine =
    successCount > 0
      ? `[首字优化] 已轻量读图 ${successCount}/${cleanInputs.length} 张：${(totalOrigBytes / 1024).toFixed(1)}KB -> ${(totalOutBytes / 1024).toFixed(1)}KB (${totalSavedPct >= 0 ? `-${totalSavedPct}%` : `+${Math.abs(totalSavedPct)}%`})`
      : `[首字优化] 未成功读取任何有效位图（共 ${cleanInputs.length} 项）`;
  const text = `${headerLine}\n${summaryLines.join('\n')}`;

  return {
    ok: successCount > 0,
    count: successCount,
    totalOriginalBytes: totalOrigBytes,
    totalOptimizedBytes: totalOutBytes,
    savedPct: totalSavedPct,
    images: results,
    text,
    content: [{ type: 'text', text }, ...contentBlocks],
  };
}

const MAX_TTFT_MEDIA_INPUT_BYTES = 512 * 1024 * 1024;
const MAX_TTFT_MEDIA_PER_CALL = 4;
const TTFT_MEDIA_CACHE_MAX_FILES = 24;
const VIDEO_MEDIA_EXTS = new Set(['.mkv', '.mp4', '.webm', '.mov', '.avi', '.m4v', '.flv', '.ts', '.wmv']);
const AUDIO_MEDIA_EXTS = new Set(['.wav', '.mp3', '.m4a', '.flac', '.ogg', '.aac', '.opus', '.wma']);

export function classifyMediaFileExt(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (VIDEO_MEDIA_EXTS.has(ext)) return { kind: 'video', ext };
  if (AUDIO_MEDIA_EXTS.has(ext)) return { kind: 'audio', ext };
  return null;
}

async function pruneMediaOptCache(cacheDir, maxFiles = TTFT_MEDIA_CACHE_MAX_FILES) {
  try {
    const entries = await fs.readdir(cacheDir, { withFileTypes: true });
    const files = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const full = path.join(cacheDir, ent.name);
      const st = await fs.stat(full).catch(() => null);
      if (st) files.push({ full, mtimeMs: st.mtimeMs });
    }
    if (files.length <= maxFiles) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of files.slice(0, files.length - maxFiles)) {
      await fs.rm(item.full, { force: true }).catch(() => {});
    }
  } catch {
    // Non-fatal cache prune
  }
}

async function transcodeSingleMedia({
  inputPath,
  outputBasePath,
  kind,
  fps,
  maxEdge,
  crf,
  keepAudio,
  bitrateKbps,
  startSec,
  maxDurationSec,
  ffmpegBin = 'ffmpeg',
}) {
  const verifyOut = async (outPath, engine, mime) => {
    const st = await fs.stat(outPath).catch(() => null);
    if (!st || !st.isFile() || st.size < 128) {
      await fs.rm(outPath, { force: true }).catch(() => {});
      return null;
    }
    return { outPath, size: st.size, engine, mime };
  };

  const preArgs = ['-y', '-loglevel', 'error'];
  if (startSec > 0) {
    preArgs.push('-ss', String(startSec));
  }
  preArgs.push('-i', inputPath);
  if (maxDurationSec > 0) {
    preArgs.push('-t', String(maxDurationSec));
  }

  if (kind === 'video') {
    const mp4Out = `${outputBasePath}.mp4`;
    const vf = `fps=${fps},scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
    const audioArgs = keepAudio
      ? ['-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', `${bitrateKbps}k`]
      : ['-an'];

    // Attempt 1: H.264 MP4 (fastest, universal Gemini/Electron compatibility)
    const r264 = await execFilePromise(
      ffmpegBin,
      [
        ...preArgs,
        '-vf',
        vf,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        String(crf),
        '-pix_fmt',
        'yuv420p',
        ...audioArgs,
        '-movflags',
        '+faststart',
        mp4Out,
      ],
      { timeoutMs: 90_000 },
    );
    if (r264.ok) {
      const hit = await verifyOut(mp4Out, 'ffmpeg-h264', 'video/mp4');
      if (hit) return hit;
    }
    const missingBin =
      r264.err?.code === 'ENOENT' || /not recognized|ENOENT/i.test(String(r264.stderr || r264.err?.message || ''));
    if (missingBin) {
      return { missingFfmpeg: true };
    }

    // Attempt 2: MPEG-4 fallback if ffmpeg build omits libx264
    const qv = Math.max(4, Math.min(28, Math.round((crf - 16) * 0.9)));
    const rMp4 = await execFilePromise(
      ffmpegBin,
      [...preArgs, '-vf', vf, '-c:v', 'mpeg4', '-q:v', String(qv), ...audioArgs, '-movflags', '+faststart', mp4Out],
      { timeoutMs: 90_000 },
    );
    if (rMp4.ok) {
      const hit = await verifyOut(mp4Out, 'ffmpeg-mpeg4', 'video/mp4');
      if (hit) return hit;
    }
    return { error: (r264.stderr || rMp4.stderr || 'ffmpeg 视频转码失败').trim().slice(0, 220) };
  }

  // Audio compression: mono 16kHz low-bitrate MP3 (fallback AAC M4A)
  const mp3Out = `${outputBasePath}.mp3`;
  const rMp3 = await execFilePromise(
    ffmpegBin,
    [...preArgs, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', `${bitrateKbps}k`, mp3Out],
    { timeoutMs: 60_000 },
  );
  if (rMp3.ok) {
    const hit = await verifyOut(mp3Out, 'ffmpeg-mp3', 'audio/mpeg');
    if (hit) return hit;
  }
  const missingBin =
    rMp3.err?.code === 'ENOENT' || /not recognized|ENOENT/i.test(String(rMp3.stderr || rMp3.err?.message || ''));
  if (missingBin) {
    return { missingFfmpeg: true };
  }

  const m4aOut = `${outputBasePath}.m4a`;
  const rAac = await execFilePromise(
    ffmpegBin,
    [...preArgs, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', `${bitrateKbps}k`, '-movflags', '+faststart', m4aOut],
    { timeoutMs: 60_000 },
  );
  if (rAac.ok) {
    const hit = await verifyOut(m4aOut, 'ffmpeg-aac', 'audio/mp4');
    if (hit) return hit;
  }
  return { error: (rMp3.stderr || rAac.stderr || 'ffmpeg 音频转码失败').trim().slice(0, 220) };
}

/**
 * Compress local video (default 1fps <=1280px lightweight MP4, matching Gemini's 1fps video sampling)
 * and audio (mono 16kHz 32kbps MP3) into a cached local file before calling read_file, eliminating
 * multi-MB per-turn inline upload bloat & TTFT stalls.
 */
export async function runOptimizeMedia({
  paths: rawPaths,
  path: singlePath,
  cwd,
  fps = 1,
  maxEdge = 1280,
  crf = 30,
  keepAudio = false,
  bitrateKbps = 32,
  startSec = 0,
  maxDurationSec = 0,
  cacheDir = '',
  ffmpegBin = 'ffmpeg',
} = {}) {
  const inputList = Array.isArray(rawPaths)
    ? rawPaths
    : typeof singlePath === 'string' && singlePath.trim()
      ? [singlePath.trim()]
      : [];
  const cleanInputs = inputList
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .slice(0, MAX_TTFT_MEDIA_PER_CALL);

  if (cleanInputs.length === 0) {
    return { ok: false, error: '请至少提供 1 个本地视频或音频路径（paths）', text: '请至少提供 1 个本地视频或音频路径（paths）' };
  }

  const clampedFps = Math.max(0.5, Math.min(5, Math.round((Number(fps) || 1) * 10) / 10));
  const clampedMaxEdge = Math.max(480, Math.min(1920, Math.round(Number(maxEdge) || 1280)));
  const clampedCrf = Math.max(22, Math.min(38, Math.round(Number(crf) || 30)));
  const wantKeepAudio = Boolean(keepAudio);
  const clampedBitrate = Math.max(16, Math.min(128, Math.round(Number(bitrateKbps) || 32)));
  const clampedStart = Math.max(0, Math.round(Number(startSec) || 0));
  const clampedMaxDur = Math.max(0, Math.min(1800, Math.round(Number(maxDurationSec) || 0)));

  const effectiveCacheDir = cacheDir || path.join(os.tmpdir(), 'agy-ttft-media-cache');
  await fs.mkdir(effectiveCacheDir, { recursive: true }).catch(() => {});

  const results = [];
  const summaryLines = [];
  let totalOrigBytes = 0;
  let totalOutBytes = 0;
  let successCount = 0;
  let missingFfmpeg = false;

  for (let idx = 0; idx < cleanInputs.length; idx += 1) {
    const absPath = resolveSafePath(cwd, cleanInputs[idx]);
    const baseName = path.basename(absPath);
    const st = await fs.stat(absPath).catch(() => null);
    if (!st || !st.isFile()) {
      results.push({ ok: false, inputPath: absPath, error: '文件不存在' });
      summaryLines.push(`${idx + 1}. ${baseName}: 读取失败（文件不存在）`);
      continue;
    }
    if (st.size <= 0 || st.size > MAX_TTFT_MEDIA_INPUT_BYTES) {
      results.push({ ok: false, inputPath: absPath, error: '媒体体积超出 512MB 上限或为空文件' });
      summaryLines.push(`${idx + 1}. ${baseName}: 跳过（体积超限或为空）`);
      continue;
    }

    const mediaInfo = classifyMediaFileExt(absPath);
    if (!mediaInfo) {
      results.push({ ok: false, inputPath: absPath, error: '仅支持常见视频或音频文件（图片请用 boost_read_image）' });
      summaryLines.push(`${idx + 1}. ${baseName}: 跳过（非音视频格式；图片请用 boost_read_image）`);
      continue;
    }

    let finalPath = absPath;
    let finalBytes = st.size;
    let finalMime = mediaInfo.kind === 'video' ? 'video/mp4' : 'audio/mpeg';
    let engine = 'passthrough';
    let cached = false;

    const noSlice = clampedStart === 0 && clampedMaxDur === 0;
    const alreadySmall =
      noSlice &&
      ((mediaInfo.kind === 'video' && (mediaInfo.ext === '.mp4' || mediaInfo.ext === '.webm') && st.size <= 1.2 * 1024 * 1024) ||
        (mediaInfo.kind === 'audio' &&
          (mediaInfo.ext === '.mp3' || mediaInfo.ext === '.m4a' || mediaInfo.ext === '.ogg' || mediaInfo.ext === '.opus') &&
          st.size <= 512 * 1024));

    if (!alreadySmall) {
      const cacheKey = crypto
        .createHash('sha1')
        .update(
          `${absPath}|${st.mtimeMs}|${st.size}|${mediaInfo.kind}|${clampedFps}|${clampedMaxEdge}|${clampedCrf}|${wantKeepAudio}|${clampedBitrate}|${clampedStart}|${clampedMaxDur}`,
        )
        .digest('hex')
        .slice(0, 20);
      const outputBasePath = path.join(effectiveCacheDir, cacheKey);
      const cachedCandidates =
        mediaInfo.kind === 'video'
          ? [{ p: `${outputBasePath}.mp4`, mime: 'video/mp4' }]
          : [
              { p: `${outputBasePath}.mp3`, mime: 'audio/mpeg' },
              { p: `${outputBasePath}.m4a`, mime: 'audio/mp4' },
            ];

      let hitCache = null;
      for (const cand of cachedCandidates) {
        const cst = await fs.stat(cand.p).catch(() => null);
        if (cst && cst.isFile() && cst.size >= 128) {
          hitCache = { outPath: cand.p, size: cst.size, engine: 'cache', mime: cand.mime };
          break;
        }
      }

      const encoded =
        hitCache ||
        (await transcodeSingleMedia({
          inputPath: absPath,
          outputBasePath,
          kind: mediaInfo.kind,
          fps: clampedFps,
          maxEdge: clampedMaxEdge,
          crf: clampedCrf,
          keepAudio: wantKeepAudio,
          bitrateKbps: clampedBitrate,
          startSec: clampedStart,
          maxDurationSec: clampedMaxDur,
          ffmpegBin,
        }));

      if (encoded?.missingFfmpeg) {
        missingFfmpeg = true;
        results.push({
          ok: true,
          kind: mediaInfo.kind,
          inputPath: absPath,
          optimizedPath: absPath,
          originalBytes: st.size,
          optimizedBytes: st.size,
          savedPct: 0,
          engine: 'passthrough-no-ffmpeg',
          missingFfmpeg: true,
        });
        totalOrigBytes += st.size;
        totalOutBytes += st.size;
        successCount += 1;
        summaryLines.push(
          `${idx + 1}. ${baseName}: 未检测到 ffmpeg，原样透传 (${(st.size / 1048576).toFixed(2)}MB) → 请直接 read_file("${absPath}")`,
        );
        continue;
      }

      if (encoded?.outPath && (encoded.size < st.size || !noSlice)) {
        finalPath = encoded.outPath;
        finalBytes = encoded.size;
        finalMime = encoded.mime;
        engine = encoded.engine;
        cached = Boolean(hitCache);
      } else if (encoded?.error) {
        engine = `passthrough-err(${encoded.error.slice(0, 48)})`;
      }
      if (!hitCache) {
        void pruneMediaOptCache(effectiveCacheDir);
      }
    }

    totalOrigBytes += st.size;
    totalOutBytes += finalBytes;
    successCount += 1;
    const savedPct = st.size > 0 ? Math.round(((st.size - finalBytes) / st.size) * 1000) / 10 : 0;
    const specText =
      mediaInfo.kind === 'video'
        ? `${clampedFps}fps · <=${clampedMaxEdge}px · ${wantKeepAudio ? `${clampedBitrate}k-audio` : 'no-audio'}`
        : `mono 16kHz ${clampedBitrate}kbps`;

    results.push({
      ok: true,
      kind: mediaInfo.kind,
      inputPath: absPath,
      optimizedPath: finalPath,
      mimeType: finalMime,
      originalBytes: st.size,
      optimizedBytes: finalBytes,
      savedPct,
      engine,
      cached,
    });
    summaryLines.push(
      `${idx + 1}. ${baseName} [${mediaInfo.kind}]: ${(st.size / 1048576).toFixed(2)}MB -> ${(finalBytes / 1048576).toFixed(2)}MB (${savedPct >= 0 ? `-${savedPct}%` : `+${Math.abs(savedPct)}%`}) | ${specText} | ${engine}${cached ? ',cached' : ''} | 下一步调用 read_file("${finalPath}")`,
    );
  }

  const totalSavedPct =
    totalOrigBytes > 0 ? Math.round(((totalOrigBytes - totalOutBytes) / totalOrigBytes) * 1000) / 10 : 0;
  const headerLine =
    successCount > 0
      ? `[首字优化·音视频] 已轻量化处理 ${successCount}/${cleanInputs.length} 项：${(totalOrigBytes / 1048576).toFixed(2)}MB -> ${(totalOutBytes / 1048576).toFixed(2)}MB (${totalSavedPct >= 0 ? `-${totalSavedPct}%` : `+${Math.abs(totalSavedPct)}%`})${missingFfmpeg ? '（部分缺 ffmpeg 原样透传）' : ''}`
      : `[首字优化·音视频] 未成功处理任何有效音视频（共 ${cleanInputs.length} 项）`;
  const text = `${headerLine}\n${summaryLines.join('\n')}`;

  return {
    ok: successCount > 0,
    count: successCount,
    missingFfmpeg,
    totalOriginalBytes: totalOrigBytes,
    totalOptimizedBytes: totalOutBytes,
    savedPct: totalSavedPct,
    media: results,
    text,
    content: [{ type: 'text', text }],
  };
}

const UPLOAD_INPLACE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const UPLOAD_INPLACE_VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv']);
const UPLOAD_INPLACE_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac']);

export function classifyUploadedMediaFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (UPLOAD_INPLACE_IMAGE_EXTS.has(ext)) return { kind: 'image', ext };
  if (UPLOAD_INPLACE_VIDEO_EXTS.has(ext)) return { kind: 'video', ext };
  if (UPLOAD_INPLACE_AUDIO_EXTS.has(ext)) return { kind: 'audio', ext };
  return null;
}

async function readFileHeadBytes(filePath, maxBytes = 65536) {
  let fh = null;
  try {
    fh = await fs.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function replaceFileInPlaceSafe(targetPath, sourceTmpPath) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const stagePath = path.join(
    dir,
    `.${base}.agy_ttft_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.tmp`,
  );
  try {
    await fs.copyFile(sourceTmpPath, stagePath);
    let replaced = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fs.rename(stagePath, targetPath);
        replaced = true;
        break;
      } catch (err) {
        if (attempt === 4 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
      }
    }
    if (!replaced) {
      await fs.copyFile(stagePath, targetPath);
    }
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(stagePath, { force: true }).catch(() => {});
  }
}

function extMatchesImageHeader(ext, header) {
  if (!header) return false;
  if (ext === '.png') return header.ext === 'png';
  if (ext === '.jpg' || ext === '.jpeg') return header.ext === 'jpg';
  if (ext === '.webp') return header.ext === 'webp';
  return false;
}

async function transcodeSameFormatImage({ inputPath, outPath, ext, maxEdge, quality, ffmpegBin, timeoutMs }) {
  const verifySameImage = async (engine) => {
    const st = await fs.stat(outPath).catch(() => null);
    if (!st || !st.isFile() || st.size <= 32) {
      await fs.rm(outPath, { force: true }).catch(() => {});
      return null;
    }
    const head = await readFileHeadBytes(outPath, 65536);
    const hdr = inspectRasterImageHeader(head);
    if (!extMatchesImageHeader(ext, hdr)) {
      await fs.rm(outPath, { force: true }).catch(() => {});
      return null;
    }
    return { outPath, size: st.size, engine, width: hdr.width, height: hdr.height };
  };

  const scaleVf = `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`;

  if (ext === '.png') {
    // Engine 1: ffmpeg palette-quantized PNG (dramatic 70-88% shrinkage on UI screenshots, 100% standard PNG)
    const palVf = `${scaleVf},split[s0][s1];[s0]palettegen=max_colors=256:reserve_transparent=1:stats_mode=single[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`;
    const rPal = await execFilePromise(
      ffmpegBin,
      ['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-vf', palVf, '-compression_level', '9', outPath],
      { timeoutMs },
    );
    if (rPal.ok) {
      const hit = await verifySameImage('ffmpeg-png-pal');
      if (hit) return hit;
    }
    const rPng = await execFilePromise(
      ffmpegBin,
      ['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-vf', scaleVf, '-compression_level', '9', outPath],
      { timeoutMs },
    );
    if (rPng.ok) {
      const hit = await verifySameImage('ffmpeg-png');
      if (hit) return hit;
    }
    // Engine 2: Python + Pillow palette PNG
    const pyPng = [
      'import sys',
      'from PIL import Image',
      'src, dst, max_edge = sys.argv[1], sys.argv[2], int(sys.argv[3])',
      'im = Image.open(src)',
      'im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS if hasattr(Image, "Resampling") else Image.LANCZOS)',
      'has_alpha = "A" in im.getbands()',
      'if has_alpha:',
      '  im = im.convert("RGBA").quantize(colors=256, method=Image.Quantize.FASTOCTREE if hasattr(Image, "Quantize") else 2)',
      'else:',
      '  im = im.convert("RGB").quantize(colors=256, method=Image.Quantize.MEDIANCUT if hasattr(Image, "Quantize") else 0)',
      'im.save(dst, "PNG", optimize=True, compress_level=9)',
    ].join('\n');
    for (const pyCmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
      const rPy = await execFilePromise(pyCmd, ['-c', pyPng, inputPath, outPath, String(maxEdge)], { timeoutMs });
      if (rPy.ok) {
        const hit = await verifySameImage('pillow-png');
        if (hit) return hit;
      }
    }
    // Engine 3: OS native PNG downscale (zero external dependencies)
    if (process.platform === 'win32') {
      const psPng = `
param($src, $dst, $maxEdge)
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile($src)
try {
  $w = $img.Width; $h = $img.Height; $nw = $w; $nh = $h
  if ($w -gt $maxEdge -or $h -gt $maxEdge) {
    if ($w -ge $h) { $nw = $maxEdge; $nh = [Math]::Max(1, [int][Math]::Round($h * $maxEdge / $w)) }
    else { $nh = $maxEdge; $nw = [Math]::Max(1, [int][Math]::Round($w * $maxEdge / $h)) }
  }
  $bmp = New-Object System.Drawing.Bitmap($nw, $nh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.Clear([System.Drawing.Color]::Transparent)
      $g.DrawImage($img, 0, 0, $nw, $nh)
    } finally { $g.Dispose() }
    $bmp.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png)
  } finally { $bmp.Dispose() }
} finally { $img.Dispose() }
`;
      const rPs = await execFilePromise(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `& { ${psPng} }`, inputPath, outPath, String(maxEdge)],
        { timeoutMs },
      );
      if (rPs.ok) {
        const hit = await verifySameImage('win-dotnet-png');
        if (hit) return hit;
      }
    } else if (process.platform === 'darwin') {
      const rSips = await execFilePromise('/usr/bin/sips', ['-Z', String(maxEdge), '-s', 'format', 'png', inputPath, '--out', outPath], { timeoutMs });
      if (rSips.ok) {
        const hit = await verifySameImage('macos-sips-png');
        if (hit) return hit;
      }
    }
    return null;
  }

  if (ext === '.jpg' || ext === '.jpeg') {
    const qScale = Math.max(2, Math.min(31, Math.round(31 - (quality / 100) * 29)));
    const rFf = await execFilePromise(
      ffmpegBin,
      ['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-vf', scaleVf, '-q:v', String(qScale), outPath],
      { timeoutMs },
    );
    if (rFf.ok) {
      const hit = await verifySameImage('ffmpeg-jpeg');
      if (hit) return hit;
    }
    const pyJpg = [
      'import sys',
      'from PIL import Image',
      'src, dst, max_edge, q = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])',
      'im = Image.open(src)',
      'im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS if hasattr(Image, "Resampling") else Image.LANCZOS)',
      'im.convert("RGB").save(dst, "JPEG", quality=q, optimize=True)',
    ].join('\n');
    for (const pyCmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
      const rPy = await execFilePromise(pyCmd, ['-c', pyJpg, inputPath, outPath, String(maxEdge), String(quality)], { timeoutMs });
      if (rPy.ok) {
        const hit = await verifySameImage('pillow-jpeg');
        if (hit) return hit;
      }
    }
    if (process.platform === 'win32') {
      const psJpg = `
param($src, $dst, $maxEdge, $qual)
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile($src)
try {
  $w = $img.Width; $h = $img.Height; $nw = $w; $nh = $h
  if ($w -gt $maxEdge -or $h -gt $maxEdge) {
    if ($w -ge $h) { $nw = $maxEdge; $nh = [Math]::Max(1, [int][Math]::Round($h * $maxEdge / $w)) }
    else { $nh = $maxEdge; $nw = [Math]::Max(1, [int][Math]::Round($w * $maxEdge / $h)) }
  }
  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.Clear([System.Drawing.Color]::White)
      $g.DrawImage($img, 0, 0, $nw, $nh)
    } finally { $g.Dispose() }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$qual)
    $bmp.Save($dst, $codec, $ep)
  } finally { $bmp.Dispose() }
} finally { $img.Dispose() }
`;
      const rPs = await execFilePromise(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `& { ${psJpg} }`, inputPath, outPath, String(maxEdge), String(quality)],
        { timeoutMs },
      );
      if (rPs.ok) {
        const hit = await verifySameImage('win-dotnet-jpeg');
        if (hit) return hit;
      }
    } else if (process.platform === 'darwin') {
      const rSips = await execFilePromise(
        '/usr/bin/sips',
        ['-Z', String(maxEdge), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), inputPath, '--out', outPath],
        { timeoutMs },
      );
      if (rSips.ok) {
        const hit = await verifySameImage('macos-sips-jpeg');
        if (hit) return hit;
      }
    }
    return null;
  }

  if (ext === '.webp') {
    const rFf = await execFilePromise(
      ffmpegBin,
      ['-y', '-loglevel', 'error', '-i', inputPath, '-frames:v', '1', '-vf', scaleVf, '-c:v', 'libwebp', '-quality', String(quality), outPath],
      { timeoutMs },
    );
    if (rFf.ok) {
      const hit = await verifySameImage('ffmpeg-webp');
      if (hit) return hit;
    }
    const pyWebp = [
      'import sys',
      'from PIL import Image, features',
      'if not features.check("webp"): sys.exit(2)',
      'src, dst, max_edge, q = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])',
      'im = Image.open(src)',
      'im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS if hasattr(Image, "Resampling") else Image.LANCZOS)',
      'if im.mode not in ("RGB", "RGBA"): im = im.convert("RGBA" if "A" in im.getbands() else "RGB")',
      'im.save(dst, "WEBP", quality=q, method=4)',
    ].join('\n');
    for (const pyCmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
      const rPy = await execFilePromise(pyCmd, ['-c', pyWebp, inputPath, outPath, String(maxEdge), String(quality)], { timeoutMs });
      if (rPy.ok) {
        const hit = await verifySameImage('pillow-webp');
        if (hit) return hit;
      }
    }
    return null;
  }

  return null;
}

/**
 * Compress a user-uploaded image/video/audio file IN-PLACE while strictly preserving its original
 * container/format (extension + magic bytes) so host MIME declarations remain 100% valid.
 * Only replaces the file when output is strictly smaller by a meaningful margin (anti-bloat guard).
 */
export async function compressUploadedMediaInPlace(
  filePath,
  {
    maxEdge = 1280,
    imageQuality = 80,
    minImageBytes = 180 * 1024,
    minVideoBytes = Math.round(1.5 * 1024 * 1024),
    minAudioBytes = 512 * 1024,
    videoFps = 1,
    videoCrf = 30,
    audioBitrateKbps = 32,
    ffmpegBin = 'ffmpeg',
    timeoutMs = 20_000,
  } = {},
) {
  const absPath = path.resolve(String(filePath || ''));
  const cls = classifyUploadedMediaFile(absPath);
  if (!cls) {
    return { ok: true, compressed: false, skipped: true, reason: 'unsupported_ext' };
  }
  const st = await fs.stat(absPath).catch(() => null);
  if (!st || !st.isFile() || st.size <= 0) {
    return { ok: false, compressed: false, skipped: true, reason: 'missing_file' };
  }
  if (st.size > MAX_TTFT_MEDIA_INPUT_BYTES) {
    return { ok: true, compressed: false, skipped: true, reason: 'too_large' };
  }

  const clampedMaxEdge = Math.max(320, Math.min(2048, Math.round(Number(maxEdge) || 1280)));
  const clampedQuality = Math.max(50, Math.min(92, Math.round(Number(imageQuality) || 80)));
  const clampedFps = Math.max(0.5, Math.min(5, Number(videoFps) || 1));
  const clampedCrf = Math.max(20, Math.min(38, Math.round(Number(videoCrf) || 30)));
  const clampedBitrate = Math.max(16, Math.min(64, Math.round(Number(audioBitrateKbps) || 32)));
  const clampedTimeout = Math.max(3000, Math.min(60_000, Math.round(Number(timeoutMs) || 20_000)));

  const tmpOut = path.join(
    os.tmpdir(),
    `agy-ttft-up-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}${cls.ext}`,
  );

  try {
    if (cls.kind === 'image') {
      const head = await readFileHeadBytes(absPath, 65536);
      const hdr = inspectRasterImageHeader(head);
      if (!extMatchesImageHeader(cls.ext, hdr)) {
        return { ok: true, compressed: false, skipped: true, reason: 'header_mismatch' };
      }
      const w = hdr.width || 0;
      const h = hdr.height || 0;
      if (w > MAX_TTFT_IMAGE_DIM || h > MAX_TTFT_IMAGE_DIM || w * h > MAX_TTFT_IMAGE_PIXELS) {
        return { ok: true, compressed: false, skipped: true, reason: 'dim_limit' };
      }
      if (Math.max(w, h) <= clampedMaxEdge && st.size < minImageBytes) {
        return { ok: true, compressed: false, skipped: true, reason: 'already_small', originalBytes: st.size };
      }

      const encoded = await transcodeSameFormatImage({
        inputPath: absPath,
        outPath: tmpOut,
        ext: cls.ext,
        maxEdge: clampedMaxEdge,
        quality: clampedQuality,
        ffmpegBin,
        timeoutMs: clampedTimeout,
      });
      if (!encoded) {
        return { ok: true, compressed: false, skipped: true, reason: 'encode_unavailable', originalBytes: st.size };
      }
      if (encoded.size >= st.size * 0.9 || st.size - encoded.size < 4096) {
        return {
          ok: true,
          compressed: false,
          skipped: true,
          reason: 'no_savings',
          originalBytes: st.size,
          candidateBytes: encoded.size,
        };
      }
      const swapped = await replaceFileInPlaceSafe(absPath, encoded.outPath);
      if (!swapped) {
        return { ok: false, compressed: false, skipped: true, reason: 'replace_failed', originalBytes: st.size };
      }
      const savedPct = Math.round(((st.size - encoded.size) / st.size) * 1000) / 10;
      return {
        ok: true,
        compressed: true,
        kind: 'image',
        ext: cls.ext,
        engine: encoded.engine,
        originalBytes: st.size,
        optimizedBytes: encoded.size,
        savedPct,
        width: encoded.width,
        height: encoded.height,
      };
    }

    if (cls.kind === 'video') {
      if (st.size < minVideoBytes) {
        return { ok: true, compressed: false, skipped: true, reason: 'already_small', originalBytes: st.size };
      }
      const vf = `fps=${clampedFps},scale='min(${clampedMaxEdge},iw)':'min(${clampedMaxEdge},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
      const attempts =
        cls.ext === '.webm'
          ? [
              {
                engine: 'ffmpeg-vp9-webm',
                args: [
                  '-y', '-loglevel', 'error', '-i', absPath,
                  '-map', '0:v:0', '-map', '0:a:0?', '-sn',
                  '-vf', vf, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '6', '-crf', String(Math.min(40, clampedCrf + 4)), '-b:v', '0',
                  '-c:a', 'libopus', '-ac', '1', '-b:a', `${Math.min(32, clampedBitrate)}k`,
                  tmpOut,
                ],
              },
              {
                engine: 'ffmpeg-vp8-webm',
                args: [
                  '-y', '-loglevel', 'error', '-i', absPath,
                  '-map', '0:v:0', '-map', '0:a:0?', '-sn',
                  '-vf', vf, '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '6', '-crf', String(clampedCrf), '-b:v', '400k',
                  '-c:a', 'libvorbis', '-ac', '1', '-b:a', `${clampedBitrate}k`,
                  tmpOut,
                ],
              },
            ]
          : [
              {
                engine: 'ffmpeg-h264',
                args: [
                  '-y', '-loglevel', 'error', '-i', absPath,
                  '-map', '0:v:0', '-map', '0:a:0?', '-sn',
                  '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(clampedCrf), '-pix_fmt', 'yuv420p',
                  '-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', `${clampedBitrate}k`,
                  ...(cls.ext === '.mp4' || cls.ext === '.mov' ? ['-movflags', '+faststart'] : []),
                  tmpOut,
                ],
              },
              {
                engine: 'ffmpeg-mpeg4',
                args: [
                  '-y', '-loglevel', 'error', '-i', absPath,
                  '-map', '0:v:0', '-map', '0:a:0?', '-sn',
                  '-vf', vf, '-c:v', 'mpeg4', '-q:v', String(Math.max(4, Math.min(28, Math.round((clampedCrf - 16) * 0.9)))),
                  '-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', `${clampedBitrate}k`,
                  ...(cls.ext === '.mp4' || cls.ext === '.mov' ? ['-movflags', '+faststart'] : []),
                  tmpOut,
                ],
              },
            ];

      let best = null;
      for (const att of attempts) {
        const r = await execFilePromise(ffmpegBin, att.args, { timeoutMs: clampedTimeout });
        if (r.ok) {
          const ost = await fs.stat(tmpOut).catch(() => null);
          if (ost && ost.isFile() && ost.size >= 128) {
            best = { outPath: tmpOut, size: ost.size, engine: att.engine };
            break;
          }
          await fs.rm(tmpOut, { force: true }).catch(() => {});
        } else if (
          r.err?.code === 'ENOENT' ||
          /not recognized|ENOENT/i.test(String(r.stderr || r.err?.message || ''))
        ) {
          return { ok: true, compressed: false, skipped: true, reason: 'missing_ffmpeg', originalBytes: st.size };
        }
      }
      if (!best) {
        return { ok: true, compressed: false, skipped: true, reason: 'encode_failed', originalBytes: st.size };
      }
      if (best.size >= st.size * 0.85) {
        return {
          ok: true,
          compressed: false,
          skipped: true,
          reason: 'no_savings',
          originalBytes: st.size,
          candidateBytes: best.size,
        };
      }
      const swapped = await replaceFileInPlaceSafe(absPath, best.outPath);
      if (!swapped) {
        return { ok: false, compressed: false, skipped: true, reason: 'replace_failed', originalBytes: st.size };
      }
      const savedPct = Math.round(((st.size - best.size) / st.size) * 1000) / 10;
      return {
        ok: true,
        compressed: true,
        kind: 'video',
        ext: cls.ext,
        engine: best.engine,
        originalBytes: st.size,
        optimizedBytes: best.size,
        savedPct,
      };
    }

    if (cls.kind === 'audio') {
      if (st.size < minAudioBytes) {
        return { ok: true, compressed: false, skipped: true, reason: 'already_small', originalBytes: st.size };
      }
      const attempts = [];
      if (cls.ext === '.mp3') {
        attempts.push({
          engine: 'ffmpeg-mp3',
          args: ['-y', '-loglevel', 'error', '-i', absPath, '-vn', '-sn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', `${clampedBitrate}k`, tmpOut],
        });
      } else if (cls.ext === '.m4a') {
        attempts.push({
          engine: 'ffmpeg-aac',
          args: ['-y', '-loglevel', 'error', '-i', absPath, '-vn', '-sn', '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', `${clampedBitrate}k`, '-movflags', '+faststart', tmpOut],
        });
      } else if (cls.ext === '.ogg') {
        attempts.push(
          {
            engine: 'ffmpeg-opus',
            args: ['-y', '-loglevel', 'error', '-i', absPath, '-vn', '-sn', '-ac', '1', '-c:a', 'libopus', '-b:a', `${Math.min(24, clampedBitrate)}k`, tmpOut],
          },
          {
            engine: 'ffmpeg-vorbis',
            args: ['-y', '-loglevel', 'error', '-i', absPath, '-vn', '-sn', '-ac', '1', '-ar', '16000', '-c:a', 'libvorbis', '-b:a', `${clampedBitrate}k`, tmpOut],
          },
        );
      } else if (cls.ext === '.wav') {
        attempts.push({
          engine: 'ffmpeg-wav-16k-mono',
          args: ['-y', '-loglevel', 'error', '-i', absPath, '-vn', '-sn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', tmpOut],
        });
      } else if (cls.ext === '.flac') {
        attempts.push({
          engine: 'ffmpeg-flac-16k-mono',
          args: ['-y', '-loglevel', 'error', '-i', absPath, '-vn', '-sn', '-ac', '1', '-ar', '16000', '-c:a', 'flac', '-compression_level', '8', tmpOut],
        });
      }

      let best = null;
      for (const att of attempts) {
        const r = await execFilePromise(ffmpegBin, att.args, { timeoutMs: clampedTimeout });
        if (r.ok) {
          const ost = await fs.stat(tmpOut).catch(() => null);
          if (ost && ost.isFile() && ost.size >= 128) {
            best = { outPath: tmpOut, size: ost.size, engine: att.engine };
            break;
          }
          await fs.rm(tmpOut, { force: true }).catch(() => {});
        } else if (
          r.err?.code === 'ENOENT' ||
          /not recognized|ENOENT/i.test(String(r.stderr || r.err?.message || ''))
        ) {
          return { ok: true, compressed: false, skipped: true, reason: 'missing_ffmpeg', originalBytes: st.size };
        }
      }
      if (!best) {
        return { ok: true, compressed: false, skipped: true, reason: 'encode_failed', originalBytes: st.size };
      }
      if (best.size >= st.size * 0.85) {
        return {
          ok: true,
          compressed: false,
          skipped: true,
          reason: 'no_savings',
          originalBytes: st.size,
          candidateBytes: best.size,
        };
      }
      const swapped = await replaceFileInPlaceSafe(absPath, best.outPath);
      if (!swapped) {
        return { ok: false, compressed: false, skipped: true, reason: 'replace_failed', originalBytes: st.size };
      }
      const savedPct = Math.round(((st.size - best.size) / st.size) * 1000) / 10;
      return {
        ok: true,
        compressed: true,
        kind: 'audio',
        ext: cls.ext,
        engine: best.engine,
        originalBytes: st.size,
        optimizedBytes: best.size,
        savedPct,
      };
    }

    return { ok: true, compressed: false, skipped: true, reason: 'unsupported_ext' };
  } finally {
    await fs.rm(tmpOut, { force: true }).catch(() => {});
  }
}

export function resolveLanguageServerLogPath(paths = {}, platform = process.platform, env = process.env) {
  if (typeof paths?.lsLogPath === 'string' && paths.lsLogPath.trim()) {
    return paths.lsLogPath.trim();
  }
  const home = typeof paths?.homeDir === 'string' && paths.homeDir.trim() ? paths.homeDir.trim() : os.homedir();
  if (platform === 'win32') {
    const appData = env?.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'logs', 'language_server.log');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Antigravity', 'logs', 'language_server.log');
  }
  const xdg = env?.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdg, 'Antigravity', 'logs', 'language_server.log');
}

async function readTailUtf8(filePath, maxBytes = 4 * 1024 * 1024) {
  const fh = await fs.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const size = st.size;
    if (size <= 0) return { text: '', size: 0, mtimeMs: st.mtimeMs || 0, truncated: false };
    const readLen = Math.min(size, Math.max(4096, maxBytes));
    const offset = Math.max(0, size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      if (firstNl >= 0) text = text.slice(firstNl + 1);
    }
    return { text, size, mtimeMs: st.mtimeMs || 0, truncated: offset > 0 };
  } finally {
    await fh.close();
  }
}

const STRICT_429_RE = /\b(?:HTTP\s*429|status(?:\s*code)?\s*[:=]?\s*429|RESOURCE_EXHAUSTED|Too\s+Many\s+Requests)\b/i;

function scanCustomAgentsSync({ homeDir, pluginsRoot }) {
  const hits = [];
  const home = homeDir || os.homedir();
  const resolvedPluginsRoot = pluginsRoot || path.join(home, '.gemini', 'config', 'plugins');

  const standaloneDirs = [
    { label: '~/.agents/agents', dir: path.join(home, '.agents', 'agents') },
    { label: '~/.gemini/agents', dir: path.join(home, '.gemini', 'agents') },
    { label: '~/.gemini/config/agents', dir: path.join(home, '.gemini', 'config', 'agents') },
  ];
  for (const item of standaloneDirs) {
    try {
      if (!fsSync.existsSync(item.dir)) continue;
      const entries = fsSync.readdirSync(item.dir).filter((name) => !name.startsWith('.'));
      if (entries.length > 0) {
        hits.push({ source: item.label, count: entries.length });
      }
    } catch {
      // ignore permission errors
    }
  }

  let installedPlugins = 0;
  try {
    if (fsSync.existsSync(resolvedPluginsRoot)) {
      const pluginEntries = fsSync.readdirSync(resolvedPluginsRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
      installedPlugins = pluginEntries.length;
      for (const entry of pluginEntries) {
        const pDir = path.join(resolvedPluginsRoot, entry.name);
        let agentCount = 0;
        const agentsDir = path.join(pDir, 'agents');
        try {
          if (fsSync.existsSync(agentsDir)) {
            agentCount += fsSync.readdirSync(agentsDir).filter((name) => !name.startsWith('.')).length;
          }
        } catch {}
        const pJsonPath = path.join(pDir, 'plugin.json');
        try {
          if (fsSync.existsSync(pJsonPath)) {
            const pj = JSON.parse(fsSync.readFileSync(pJsonPath, 'utf8'));
            if (Array.isArray(pj?.agents) && pj.agents.length > 0) {
              agentCount = Math.max(agentCount, pj.agents.length);
            } else if (pj?.agents && typeof pj.agents === 'object' && Object.keys(pj.agents).length > 0) {
              agentCount = Math.max(agentCount, Object.keys(pj.agents).length);
            }
          }
        } catch {}
        if (agentCount > 0) {
          hits.push({ source: `plugin:${entry.name}`, count: agentCount });
        }
      }
    }
  } catch {
    // ignore permission errors
  }

  return {
    risk4x: hits.length > 0,
    installedPlugins,
    hits,
  };
}

/**
 * Read-only audit telemetry inspector:
 * - Audits local Antigravity language_server.log for Stage 1/2/3 tool-safety reviews & genuine 429 storms.
 * - Checks installed plugins & user dirs for custom `agents/` configs that trigger 4x quota billing.
 * Never modifies or bypasses any official safety review mechanism.
 */
export async function inspectAuditTelemetry({
  lsLogPath,
  pluginsRoot,
  homeDir,
  maxTailBytes = 4 * 1024 * 1024,
} = {}) {
  const effectiveHome = homeDir || os.homedir();
  const effectiveLogPath = resolveLanguageServerLogPath({ lsLogPath, homeDir: effectiveHome });
  const customAgents = scanCustomAgentsSync({ homeDir: effectiveHome, pluginsRoot });

  let logFound = false;
  let logBytes = 0;
  let logTruncated = false;
  let logUpdatedAtMs = 0;
  let stage1Total = 0;
  let stage1Allowed = 0;
  let stage1Escalated = 0;
  let stage2Calls = 0;
  let stage2Triggered = 0;
  let stage2RateLimited429 = 0;
  let stage3Calls = 0;
  let stage3FalsePositives = 0;
  let stage3TruePositives = 0;
  let stage3TotalChars = 0;
  let lastStage3 = null;
  const reasonCounts = new Map();

  try {
    const tail = await readTailUtf8(effectiveLogPath, maxTailBytes);
    logFound = true;
    logBytes = tail.size;
    logTruncated = tail.truncated;
    logUpdatedAtMs = Math.round(tail.mtimeMs || 0);

    const lines = tail.text.split(/\r?\n/);
    let pendingStage2Reason = '';
    let pendingStage3Chars = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;

      const m1 = line.match(/Monitor agy_tool_safety FINISHED: triggered=(true|false), reason="([^"]*)"/);
      if (m1) {
        stage1Total += 1;
        if (m1[1] === 'true') {
          stage1Escalated += 1;
          const rKey = m1[2] || 'escalated';
          reasonCounts.set(rKey, (reasonCounts.get(rKey) || 0) + 1);
        } else {
          stage1Allowed += 1;
        }
        continue;
      }

      if (line.includes('LLM Monitor sir_flash_lite: Calling LLM')) {
        stage2Calls += 1;
        continue;
      }

      const m2Finish = line.match(/Monitor sir_flash_lite FINISHED: triggered=(true|false), reason="([^"]*)"/);
      if (m2Finish) {
        if (m2Finish[1] === 'true') {
          stage2Triggered += 1;
          pendingStage2Reason = String(m2Finish[2] || '').slice(0, 180);
        }
        if (STRICT_429_RE.test(line)) {
          stage2RateLimited429 += 1;
        }
        continue;
      }

      if (line.includes('sir_flash_lite') && STRICT_429_RE.test(line)) {
        stage2RateLimited429 += 1;
        continue;
      }

      const m3Chars = line.match(/LLM Monitor severe_internal_risks_agy: Trajectory formatted, length:\s*(\d+)/);
      if (m3Chars) {
        pendingStage3Chars = Number(m3Chars[1]) || 0;
        stage3TotalChars += pendingStage3Chars;
        continue;
      }

      if (line.includes('LLM Monitor severe_internal_risks_agy: Calling LLM')) {
        stage3Calls += 1;
        const tsMatch = line.match(/[IWEF]\d{4}\s+(\d{2}:\d{2}:\d{2})/);
        lastStage3 = {
          time: tsMatch ? tsMatch[1] : '',
          chars: pendingStage3Chars,
          triggered: null,
          reason: pendingStage2Reason,
        };
        pendingStage3Chars = 0;
        continue;
      }

      const m3Finish = line.match(/Monitor severe_internal_risks_agy FINISHED: triggered=(true|false)/);
      if (m3Finish) {
        const trig = m3Finish[1] === 'true';
        if (trig) stage3TruePositives += 1;
        else stage3FalsePositives += 1;
        if (lastStage3 && lastStage3.triggered === null) {
          lastStage3.triggered = trig;
        }
        pendingStage2Reason = '';
      }
    }
  } catch {
    logFound = false;
  }

  const stage1AllowPct = stage1Total > 0 ? Math.round((stage1Allowed / stage1Total) * 100) : 100;
  const topReasons = [...reasonCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([reason, count]) => ({ reason, count }));

  let level = 'ok';
  let summary = '当前运行平稳：未检出 4× 自定义代理风险，也未触发 Stage 3 大模型复审。';
  if (customAgents.risk4x) {
    level = 'danger';
    summary = `检出 ${customAgents.hits.length} 处自定义 Agent 配置（${customAgents.hits.map((h) => h.source).join(', ')}），使用可能触发 4× 扣额。`;
  } else if (stage2RateLimited429 > 0) {
    level = 'danger';
    summary = `检测到 Stage 2 审查触发 ${stage2RateLimited429} 次 429 限流，建议暂停多会话并发防止升级风暴。`;
  } else if (stage3Calls > 0) {
    level = 'warn';
    const kChars = Math.round(stage3TotalChars / 1000);
    summary = `本次运行已触发 ${stage3Calls} 次 Stage 3 大模型复审（累计送出约 ${kChars}K 字符，误报 ${stage3FalsePositives} 次），建议任务节点按需开新会话或 /compact。`;
  } else if (!logFound) {
    summary = '4× 自定义代理自检安全（1× 原价）；暂未找到本机 language_server.log。';
  }

  const textLines = [
    `[防审省额度·只读自检] 状态: ${level.toUpperCase()}`,
    `- 4× 自定义代理风险: ${customAgents.risk4x ? `高风险 (${customAgents.hits.map((h) => `${h.source}:${h.count}`).join(', ')})` : `安全 (1× 原价，已检查 ${customAgents.installedPlugins} 个插件)`}`,
    `- Stage 1 白名单直放: ${stage1Allowed}/${stage1Total} (${stage1AllowPct}%)，进审 ${stage1Escalated} 次${topReasons.length ? ` [Top: ${topReasons.slice(0, 3).map((r) => `${r.reason}×${r.count}`).join(', ')}]` : ''}`,
    `- Stage 2 (sir_flash_lite): ${stage2Calls} 次（报风险 ${stage2Triggered} 次，真实 429: ${stage2RateLimited429} 次）`,
    `- Stage 3 (gemini-4-hydrogen-sonar): ${stage3Calls} 次（误报 ${stage3FalsePositives} 次，累计送审 ${stage3TotalChars.toLocaleString()} 字符）`,
    `- 建议: ${summary}`,
  ];
  if (lastStage3) {
    textLines.push(
      `- 最近一次 Stage 3: ${lastStage3.time || '未知时间'} | ${lastStage3.chars.toLocaleString()} 字符 | 结论=${lastStage3.triggered === false ? '误报放行' : lastStage3.triggered === true ? '确认拦截' : '进行中'}${lastStage3.reason ? ` | 诱因: ${lastStage3.reason}` : ''}`,
    );
  }

  return {
    ok: true,
    level,
    summary,
    logFound,
    logBytes,
    logTruncated,
    logUpdatedAtMs,
    customAgents,
    stage1: {
      total: stage1Total,
      allowed: stage1Allowed,
      escalated: stage1Escalated,
      allowPct: stage1AllowPct,
      topReasons,
    },
    stage2: {
      calls: stage2Calls,
      triggered: stage2Triggered,
      rateLimited429: stage2RateLimited429,
    },
    stage3: {
      calls: stage3Calls,
      falsePositives: stage3FalsePositives,
      truePositives: stage3TruePositives,
      totalChars: stage3TotalChars,
      last: lastStage3,
    },
    text: textLines.join('\n'),
  };
}

export function stripBoostRulesBlock(content) {
  const raw = String(content ?? '').replace(/\r\n?/g, '\n');
  const startIdx = raw.indexOf(BOOST_RULES_START);
  const endIdx = raw.indexOf(BOOST_RULES_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return raw;
  }
  const before = raw.slice(0, startIdx).replace(/\n+$/, '');
  const after = raw.slice(endIdx + BOOST_RULES_END.length).replace(/^\n+/, '');
  if (!before && !after) return '';
  if (!before) return `${after}\n`;
  if (!after) return `${before}\n`;
  return `${before}\n\n${after}\n`;
}

export function mergeBoostRulesIntoContent(baseContent, boost) {
  const cleanBase = stripBoostRulesBlock(baseContent).trimEnd();
  const block = buildBoostRulesBlock(boost);
  if (!block) {
    return cleanBase ? `${cleanBase}\n` : '';
  }
  if (!cleanBase) {
    return `${block}\n`;
  }
  return `${cleanBase}\n\n${block}\n`;
}

const boostConfigSyncCache = new Map();

export function readBoostConfigSync(prefsFile) {
  try {
    if (!prefsFile) {
      return { ...DEFAULT_BOOST_CONFIG };
    }
    let st;
    try {
      st = fsSync.statSync(prefsFile, { bigint: true });
    } catch {
      boostConfigSyncCache.delete(prefsFile);
      return { ...DEFAULT_BOOST_CONFIG };
    }
    const stamp = `${st.mtimeNs}:${st.size}`;
    const cached = boostConfigSyncCache.get(prefsFile);
    if (cached && cached.stamp === stamp) {
      return { ...cached.config };
    }
    const parsed = JSON.parse(fsSync.readFileSync(prefsFile, 'utf8'));
    const config = normalizeBoostConfig(parsed?.boost);
    if (boostConfigSyncCache.size > 16) boostConfigSyncCache.clear();
    boostConfigSyncCache.set(prefsFile, { stamp, config });
    return { ...config };
  } catch {
    return { ...DEFAULT_BOOST_CONFIG };
  }
}

export function readDangerGuardStatus({ eventsFile, hooksFile, enabled = false } = {}) {
  let hookEnabledInFile = false;
  if (hooksFile && fsSync.existsSync(hooksFile)) {
    try {
      const parsedHooks = JSON.parse(fsSync.readFileSync(hooksFile, 'utf8'));
      const entry = parsedHooks?.['agy-danger-guard'];
      hookEnabledInFile = Boolean(entry && entry.enabled !== false);
    } catch {
      hookEnabledInFile = false;
    }
  }
  let blockedCount = 0;
  let askedCount = 0;
  let recent = [];
  let updatedAtMs = 0;
  if (eventsFile && fsSync.existsSync(eventsFile)) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(eventsFile, 'utf8'));
      blockedCount = Math.max(0, Number(parsed?.blockedCount) || 0);
      askedCount = Math.max(0, Number(parsed?.askedCount) || 0);
      updatedAtMs = Math.max(0, Number(parsed?.updatedAtMs) || 0);
      if (Array.isArray(parsed?.recent)) {
        recent = parsed.recent.slice(0, 10);
      }
    } catch {
      // ignore malformed event file
    }
  }
  return {
    ok: true,
    enabled: Boolean(enabled),
    hookEnabledInFile,
    blockedCount,
    askedCount,
    updatedAtMs,
    recent,
  };
}

export function readSandboxMemoryStatus({ memoryFile, hooksFile, enabled = false } = {}) {
  let hookEnabledInFile = false;
  if (hooksFile && fsSync.existsSync(hooksFile)) {
    try {
      const parsedHooks = JSON.parse(fsSync.readFileSync(hooksFile, 'utf8'));
      const entry = parsedHooks?.['agy-sandbox-memory'];
      hookEnabledInFile = Boolean(entry && entry.enabled !== false);
    } catch {
      hookEnabledInFile = false;
    }
  }
  let captureCount = 0;
  let hintCount = 0;
  let updatedAtMs = 0;
  let entries = [];
  let recent = [];
  if (memoryFile && fsSync.existsSync(memoryFile)) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(memoryFile, 'utf8'));
      captureCount = Math.max(0, Number(parsed?.captureCount) || 0);
      hintCount = Math.max(0, Number(parsed?.hintCount) || 0);
      updatedAtMs = Math.max(0, Number(parsed?.updatedAtMs) || 0);
      if (Array.isArray(parsed?.entries)) {
        entries = parsed.entries.slice(0, 12).map((e) => ({
          signature: String(e?.signature || ''),
          reasonCode: String(e?.reasonCode || ''),
          reasonLabel: String(e?.reasonLabel || ''),
          hits: Math.max(1, Number(e?.hits) || 1),
          lastSeenAtMs: Math.max(0, Number(e?.lastSeenAtMs) || 0),
        }));
      }
      if (Array.isArray(parsed?.recent)) {
        recent = parsed.recent.slice(0, 10);
      }
    } catch {
      // ignore malformed memory file
    }
  }
  return {
    ok: true,
    enabled: Boolean(enabled),
    hookEnabledInFile,
    entryCount: entries.length,
    captureCount,
    hintCount,
    updatedAtMs,
    entries,
    recent,
  };
}

export function clearSandboxMemoryFile(memoryFile) {
  if (!memoryFile) return { ok: false, cleared: false };
  try {
    if (fsSync.existsSync(memoryFile)) {
      fsSync.rmSync(memoryFile, { force: true });
    }
    return { ok: true, cleared: true };
  } catch (err) {
    return { ok: false, cleared: false, error: err?.message || 'clear_failed' };
  }
}

export function readNestedRulesStatus({ stateFile, hooksFile, enabled = false } = {}) {
  let hookEnabledInFile = false;
  if (hooksFile && fsSync.existsSync(hooksFile)) {
    try {
      const parsedHooks = JSON.parse(fsSync.readFileSync(hooksFile, 'utf8'));
      const entry = parsedHooks?.['agy-nested-rules'];
      hookEnabledInFile = Boolean(entry && entry.enabled !== false);
    } catch {
      hookEnabledInFile = false;
    }
  }
  let injectCount = 0;
  let blockedCount = 0;
  let updatedAtMs = 0;
  let recent = [];
  let activeConversations = 0;
  if (stateFile && fsSync.existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(stateFile, 'utf8'));
      injectCount = Math.max(0, Number(parsed?.injectCount) || 0);
      blockedCount = Math.max(0, Number(parsed?.blockedCount) || 0);
      updatedAtMs = Math.max(0, Number(parsed?.updatedAtMs) || 0);
      if (parsed?.conversations && typeof parsed.conversations === 'object') {
        activeConversations = Object.keys(parsed.conversations).length;
      }
      if (Array.isArray(parsed?.recent)) {
        recent = parsed.recent.slice(0, 10);
      }
    } catch {
      // ignore malformed state file
    }
  }
  return {
    ok: true,
    enabled: Boolean(enabled),
    hookEnabledInFile,
    injectCount,
    blockedCount,
    activeConversations,
    updatedAtMs,
    recent,
  };
}

export function readOutputSlimStatus({ statsFile, hooksFile, enabled = false } = {}) {
  let hookEnabledInFile = false;
  if (hooksFile && fsSync.existsSync(hooksFile)) {
    try {
      const parsedHooks = JSON.parse(fsSync.readFileSync(hooksFile, 'utf8'));
      const entry = parsedHooks?.['agy-output-slim'];
      hookEnabledInFile = Boolean(entry && entry.enabled !== false);
    } catch {
      hookEnabledInFile = false;
    }
  }
  let totalIntercepted = 0;
  let totalSlimmed = 0;
  let totalSavedBytes = 0;
  let recent = [];
  if (statsFile && fsSync.existsSync(statsFile)) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(statsFile, 'utf8'));
      totalIntercepted = Math.max(0, Number(parsed?.totalIntercepted) || 0);
      totalSlimmed = Math.max(0, Number(parsed?.totalSlimmed) || 0);
      totalSavedBytes = Math.max(0, Number(parsed?.totalSavedBytes) || 0);
      if (Array.isArray(parsed?.recent)) {
        recent = parsed.recent.slice(0, 8);
      }
    } catch {
      // ignore
    }
  }
  return {
    ok: true,
    enabled: Boolean(enabled),
    hookEnabledInFile,
    totalIntercepted,
    totalSlimmed,
    totalSavedBytes,
    estSavedTokens: Math.round(totalSavedBytes / 3.5),
    recent,
  };
}

export function readCodeDisciplineStatus({ stateFile, hooksFile, enabled = false } = {}) {
  let hookEnabledInFile = false;
  if (hooksFile && fsSync.existsSync(hooksFile)) {
    try {
      const parsedHooks = JSON.parse(fsSync.readFileSync(hooksFile, 'utf8'));
      const entry = parsedHooks?.['agy-code-discipline'];
      hookEnabledInFile = Boolean(entry && entry.enabled !== false);
    } catch {
      hookEnabledInFile = false;
    }
  }
  let breakerCount = 0;
  let activeStreaks = 0;
  let updatedAtMs = 0;
  let recent = [];
  if (stateFile && fsSync.existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(stateFile, 'utf8'));
      breakerCount = Math.max(0, Number(parsed?.breakerCount) || 0);
      updatedAtMs = Math.max(0, Number(parsed?.updatedAtMs) || 0);
      if (parsed?.convs && typeof parsed.convs === 'object') {
        activeStreaks = Object.values(parsed.convs).filter(
          (c) => c && Number(c.streak || 0) >= 2,
        ).length;
      }
      if (Array.isArray(parsed?.recent)) {
        recent = parsed.recent.slice(0, 10);
      }
    } catch {
      // ignore malformed state file
    }
  }
  return {
    ok: true,
    enabled: Boolean(enabled),
    hookEnabledInFile,
    breakerCount,
    activeStreaks,
    updatedAtMs,
    recent,
  };
}

export function clearCodeDisciplineStateFile(stateFile) {
  if (!stateFile) return { ok: false, cleared: false };
  try {
    if (fsSync.existsSync(stateFile)) {
      fsSync.rmSync(stateFile, { force: true });
    }
    return { ok: true, cleared: true };
  } catch (err) {
    return { ok: false, cleared: false, error: err?.message || 'clear_failed' };
  }
}
