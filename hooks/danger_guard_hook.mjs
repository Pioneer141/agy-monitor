/**
 * Official Antigravity PreToolUse lifecycle hook for AGY Console "增强 -> 防误删护栏" (dangerGuard).
 *
 * Antigravity's PreToolUse contract requires an explicit `decision` string (`allow` | `deny` | `ask` | `force_ask`);
 * omitting `decision` (`{}`) is treated by the host runner as a fail-closed deny.
 *
 * - Default OFF: `hooks.json` ships with `"enabled": false` so the hook is never spawned until enabled.
 *   If disabled mid-session before host reload, returns `{ decision: 'allow' }` immediately (<5ms).
 * - When enabled, inspects shell commands (`run_command`) deterministically on-device:
 *   - `deny`: hard-blocks catastrophic irreversible actions (root/drive/home wipe, disk format,
 *     fork bomb, remote pipe-to-shell, secret exfiltration).
 *   - `force_ask`: forces explicit user confirmation (ignoring "Always Allow" cache) for risky
 *     operations (git reset --hard, git clean -f, git push --force, recursive deletion of project
 *     directories, DROP/TRUNCATE SQL, staging/reading private keys).
 *   - Safe commands return `{ decision: 'allow' }`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanGitCommitOrPushSecrets } from './git_secret_scanner.mjs';

const __filename = fileURLToPath(import.meta.url);

const MAX_RECENT_EVENTS = 20;

const SAFE_DISPOSABLE_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.cache',
  '.vite',
  '.turbo',
  '.parcel-cache',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '__pycache__',
  'coverage',
  'tmp',
  'temp',
  '.tmp',
  '.temp',
  'artifacts',
  'logs',
]);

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
      // Candidate does not exist or unreadable; keep probing
    }
  }
  return { prefs: bestPrefs, activeDataDir: bestDir };
}

function stripQuotes(token) {
  const s = String(token || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function isCatastrophicDeleteTarget(rawTarget) {
  const t = stripQuotes(rawTarget).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const rawTrim = stripQuotes(rawTarget).trim();
  if (!rawTrim) return false;
  if (rawTrim === '/' || rawTrim === '/*' || rawTrim === '\\' || rawTrim === '\\*') return true;
  if (t === '/' || t === '*' || t === '.' || t === '..' || /^\.\.(?:\/\.\.)*$/.test(t)) return true;
  if (/^[a-zA-Z]:\/?\*?$/.test(t)) return true;
  if (/^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%|C:\/Users\/[^/]+|\/home\/[^/]+|\/Users\/[^/]+|\/etc|\/usr|\/bin|\/sbin|\/var|\/boot|\/System|C:\/Windows|C:\/Program Files(?:\s*\(x86\))?)$/i.test(t)) {
    return true;
  }
  return false;
}

function isSafeDisposableDeleteTarget(rawTarget) {
  const cleaned = stripQuotes(rawTarget).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.startsWith('~') || cleaned.startsWith('$') || cleaned.startsWith('%')) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(cleaned) || cleaned.startsWith('/')) {
    // Absolute path: only treat as disposable if it clearly lives inside os temp or ends with a disposable cache dir
    const lower = cleaned.toLowerCase();
    const base = path.posix.basename(lower);
    if (lower.startsWith('/tmp/') || lower.includes('/temp/') || lower.includes('/appdata/local/temp/')) {
      return true;
    }
    return SAFE_DISPOSABLE_DIR_NAMES.has(base);
  }
  const segments = cleaned.replace(/^\.\//, '').split('/').filter(Boolean);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1].toLowerCase();
  if (SAFE_DISPOSABLE_DIR_NAMES.has(last)) return true;
  if (segments.length >= 2 && segments[0].toLowerCase() === 'target' && (last === 'debug' || last === 'release')) {
    return true;
  }
  return false;
}

function extractCommandLine(payload) {
  const args = payload?.toolCall?.args;
  if (!args || typeof args !== 'object') return '';
  for (const key of ['CommandLine', 'commandLine', 'command', 'cmd']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].trim();
    }
  }
  return '';
}

function splitShellSegments(cmd) {
  return String(cmd || '')
    .split(/(?:&&|\|\||;|\r?\n)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function tokenizeSimple(seg) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(seg)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

function isSecretFileToken(raw) {
  const clean = stripQuotes(raw).replace(/\\/g, '/').toLowerCase();
  if (!clean) return false;
  if (/\.(?:example|sample|template|dist|schema|md|txt)$/i.test(clean)) return false;
  const base = path.posix.basename(clean);
  if (base === '.env' || /^\.env\.(?!example$|sample$|template$)[a-z0-9._-]+$/i.test(base)) return true;
  if (base === 'id_rsa' || base === 'id_ed25519' || base === 'id_ecdsa' || base === 'id_dsa') return true;
  if (base === 'accounts.vault.dat' || base === '.npmrc' || base === '.pypirc' || base === '.netrc') return true;
  if (clean.endsWith('/.aws/credentials') || base === 'credentials.json' || base === 'service-account.json') return true;
  if (/\.(?:pem|p12|pfx|key|jks|keystore)$/i.test(base) && !base.includes('pub')) return true;
  return false;
}

/**
 * Pure deterministic safety evaluator for a shell command string.
 * Returns null when safe (abstain), or `{ decision: 'deny' | 'force_ask', ruleId, summary, reason }`.
 */
export function evaluateDangerCommand(commandLine) {
  const raw = String(commandLine || '').trim();
  if (!raw) return null;

  // Tier A1: Fork bomb / disk wipe / raw device overwrite / root chmod
  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(raw)) {
    return {
      decision: 'deny',
      ruleId: 'FORK_BOMB',
      summary: '拦截 Fork 炸弹命令',
      reason: '【AGY防误删护栏】检测到 Fork 炸弹死循环命令，已直接拦截。',
    };
  }

  if (/\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|diskpart)\b/i.test(raw) || /\bformat\s+[a-zA-Z]:/i.test(raw)) {
    return {
      decision: 'deny',
      ruleId: 'DISK_FORMAT',
      summary: '拦截磁盘格式化/分区操作',
      reason: '【AGY防误删护栏】检测到磁盘格式化或底层分区破坏命令，已直接拦截。',
    };
  }

  if (/\bdd\b[^;&|\n]*\bof=\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|disk\d+)/i.test(raw)) {
    return {
      decision: 'deny',
      ruleId: 'RAW_DEVICE_DD',
      summary: '拦截覆写裸块设备命令',
      reason: '【AGY防误删护栏】检测到直接向裸块设备 (/dev/...) 写入的 dd 命令，已直接拦截。',
    };
  }

  if (/\b(?:chmod|chown)\b[^\n;&|]*(?:-R|--recursive)\b[^\n;&|]*\s+\/(?:\s|$)/i.test(raw)) {
    return {
      decision: 'deny',
      ruleId: 'ROOT_PERM_WIPE',
      summary: '拦截根目录递归改权',
      reason: '【AGY防误删护栏】检测到对系统根目录递归修改权限/属主的危险命令，已直接拦截。',
    };
  }

  // Tier A2: Remote script piped directly into shell execution
  if (
    /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|fish|pwsh|powershell(?:\.exe)?)\b/i.test(raw) ||
    /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[^\n]*\|\s*(?:iex|Invoke-Expression)\b/i.test(raw)
  ) {
    return {
      decision: 'deny',
      ruleId: 'REMOTE_PIPE_EXEC',
      summary: '拦截远程脚本直通管道执行',
      reason: '【AGY防误删护栏】检测到将远程下载内容直接管道交给 shell/iex 执行，请先下载审查脚本后再运行。',
    };
  }

  // Tier A3: Exfiltrating local secret files over HTTP
  if (/\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i.test(raw) && /https?:\/\//i.test(raw)) {
    const tokens = tokenizeSimple(raw);
    const hasUploadFlag = tokens.some((t) =>
      /^(?:-d|--data|--data-binary|--data-raw|-F|--form|-T|--upload-file|-Body|-InFile)$/i.test(t) ||
      /^--(?:data|form|upload-file)=/i.test(t),
    );
    const leakedSecret = tokens.find((t) => {
      const cleaned = t.replace(/^[@<]/, '').replace(/^[^=]+=@?/, '');
      return isSecretFileToken(cleaned);
    });
    if (leakedSecret && (hasUploadFlag || /@(?:["']?\.env|["']?.*(?:id_rsa|id_ed25519|vault\.dat|credentials|\.pem))/i.test(raw))) {
      return {
        decision: 'deny',
        ruleId: 'SECRET_EXFIL',
        summary: '拦截外传本地密钥/环境变量',
        reason: `【AGY防误删护栏】检测到网络请求携带本地敏感凭证文件 (${path.basename(leakedSecret)})，已直接拦截。`,
      };
    }
  }

  let bestAsk = null;
  const recordAsk = (ruleId, summary, reason) => {
    if (!bestAsk) {
      bestAsk = { decision: 'force_ask', ruleId, summary, reason };
    }
  };

  for (const seg of splitShellSegments(raw)) {
    const tokens = tokenizeSimple(seg);
    if (tokens.length === 0) continue;

    // Skip leading sudo / env prefixes
    let idx = 0;
    while (idx < tokens.length && /^(?:sudo|env|command|nohup)$/i.test(tokens[idx])) idx += 1;
    if (idx >= tokens.length) continue;

    const head = tokens[idx].toLowerCase();
    const rest = tokens.slice(idx + 1);

    // 1. Unix `rm` with recursive + force
    if (head === 'rm' || head === '/bin/rm') {
      let hasR = false;
      let hasF = false;
      const targets = [];
      let stopFlags = false;
      for (const tok of rest) {
        if (!stopFlags && tok === '--') {
          stopFlags = true;
          continue;
        }
        if (!stopFlags && tok.startsWith('--')) {
          if (tok === '--recursive') hasR = true;
          if (tok === '--force') hasF = true;
        } else if (!stopFlags && tok.startsWith('-') && tok.length > 1) {
          if (/[rR]/.test(tok)) hasR = true;
          if (/f/.test(tok)) hasF = true;
        } else {
          targets.push(tok);
        }
      }
      if (hasR) {
        const badRoot = targets.find((t) => isCatastrophicDeleteTarget(t));
        if (badRoot) {
          return {
            decision: 'deny',
            ruleId: 'ROOT_OR_HOME_RM',
            summary: `拦截毁灭性删除 rm (${badRoot})`,
            reason: `【AGY防误删护栏】检测到对根目录/家目录/上级目录执行递归删除 (${badRoot})，已直接拦截。`,
          };
        }
        if (hasF) {
          const riskyTarget = targets.find((t) => !isSafeDisposableDeleteTarget(t));
          if (riskyTarget) {
            recordAsk(
              'RECURSIVE_DELETE',
              `高危递归强删 (${riskyTarget})`,
              `【AGY防误删护栏】检测到 rm 递归强制删除目录「${riskyTarget}」，不可恢复，请人工二次确认。`,
            );
          }
        }
      }
    }

    // 2. PowerShell Remove-Item / ri / del / erase with -Recurse
    if (head === 'remove-item' || head === 'ri') {
      const hasRecurse = rest.some((t) => /^-r(?:ecurse)?$/i.test(t));
      const targets = [];
      for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i];
        if (/^-(?:path|literalpath)$/i.test(tok) && rest[i + 1]) {
          targets.push(rest[i + 1]);
          i += 1;
        } else if (!tok.startsWith('-')) {
          targets.push(tok);
        }
      }
      if (hasRecurse) {
        const badRoot = targets.find((t) => isCatastrophicDeleteTarget(t));
        if (badRoot) {
          return {
            decision: 'deny',
            ruleId: 'PS_ROOT_REMOVE_ITEM',
            summary: `拦截 PowerShell 毁灭性删盘 (${badRoot})`,
            reason: `【AGY防误删护栏】检测到 Remove-Item -Recurse 指向关键根目录/家目录 (${badRoot})，已直接拦截。`,
          };
        }
        const riskyTarget = targets.find((t) => !isSafeDisposableDeleteTarget(t));
        if (riskyTarget) {
          recordAsk(
            'PS_RECURSIVE_DELETE',
            `PowerShell 递归删除 (${riskyTarget})`,
            `【AGY防误删护栏】检测到 Remove-Item -Recurse 删除「${riskyTarget}」，请人工二次确认。`,
          );
        }
      }
    }

    // 3. Windows cmd `rd /s`, `rmdir /s`, `del /s /f`
    if (head === 'rd' || head === 'rmdir' || head === 'del' || head === 'erase') {
      const hasRecursiveFlag = rest.some((t) => /^\/s$/i.test(t) || /^-r(?:ecurse)?$/i.test(t));
      const targets = rest.filter((t) => !t.startsWith('/') && !t.startsWith('-'));
      if (hasRecursiveFlag) {
        const badRoot = targets.find((t) => isCatastrophicDeleteTarget(t));
        if (badRoot) {
          return {
            decision: 'deny',
            ruleId: 'WIN_ROOT_DELETE',
            summary: `拦截 Windows 毁灭性递归删除 (${badRoot})`,
            reason: `【AGY防误删护栏】检测到 ${head} 递归删除关键根目录/家目录 (${badRoot})，已直接拦截。`,
          };
        }
        const riskyTarget = targets.find((t) => !isSafeDisposableDeleteTarget(t));
        if (riskyTarget) {
          recordAsk(
            'WIN_RECURSIVE_DELETE',
            `递归删除目录 (${riskyTarget})`,
            `【AGY防误删护栏】检测到 ${head} 递归删除「${riskyTarget}」，请人工二次确认。`,
          );
        }
      }
    }

    // 4. Git destructive operations & accidental secret staging
    if (head === 'git' && rest.length > 0) {
      // Skip git global options like `-C <dir>` or `-c k=v`
      let gi = 0;
      while (gi < rest.length && rest[gi].startsWith('-')) {
        if (rest[gi] === '-C' || rest[gi] === '-c' || rest[gi] === '--git-dir' || rest[gi] === '--work-tree') {
          gi += 2;
        } else {
          gi += 1;
        }
      }
      const sub = (rest[gi] || '').toLowerCase();
      const subArgs = rest.slice(gi + 1);

      if (sub === 'reset' && subArgs.some((a) => a === '--hard')) {
        recordAsk(
          'GIT_RESET_HARD',
          'git reset --hard 丢弃未提交改动',
          '【AGY防误删护栏】检测到 git reset --hard，将永久清空未提交的工作区与暂存区代码，请人工确认。',
        );
      } else if (sub === 'clean' && subArgs.some((a) => /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || a === '--force')) {
        recordAsk(
          'GIT_CLEAN_FORCE',
          'git clean -f 删除未跟踪文件',
          '【AGY防误删护栏】检测到 git clean 强制清理未跟踪文件，删后无法通过 Git 找回，请人工确认。',
        );
      } else if (
        (sub === 'checkout' && (subArgs.includes('.') || (subArgs.includes('--') && subArgs[subArgs.indexOf('--') + 1] === '.'))) ||
        (sub === 'restore' && subArgs.includes('.'))
      ) {
        recordAsk(
          'GIT_DISCARD_ALL',
          '批量回退整个工作区修改',
          '【AGY防误删护栏】检测到批量丢弃当前目录全部未提交改动，请人工二次确认。',
        );
      } else if (
        sub === 'push' &&
        subArgs.some((a) => a === '-f' || a === '--force' || a === '--force-with-lease' || a.startsWith('--force-with-lease='))
      ) {
        const targetsMain = subArgs.some((a) => /^(?:main|master|origin\/main|origin\/master)$/i.test(a));
        recordAsk(
          'GIT_FORCE_PUSH',
          targetsMain ? '强推覆盖 main/master 分支' : 'git push --force 强推远端',
          targetsMain
            ? '【AGY防误删护栏】检测到强推覆盖 main/master 主分支，可能抹掉远端提交历史，请务必人工确认。'
            : '【AGY防误删护栏】检测到 git push 强制推送，可能覆盖远端分支历史，请人工确认。',
        );
      } else if (sub === 'add') {
        const secretArg = subArgs.find((a) => !a.startsWith('-') && isSecretFileToken(a));
        if (secretArg) {
          recordAsk(
            'GIT_STAGE_SECRET',
            `暂存敏感密钥文件 (${path.basename(secretArg)})`,
            `【AGY防误删护栏】检测到 git add 试图暂存敏感文件「${secretArg}」，可能导致密钥泄露，请人工确认。`,
          );
        }
      }
    }

    // 5. Reading sensitive private keys or local account vault directly in shell
    if (/^(?:cat|type|get-content|gc|more|less|head|tail)$/i.test(head)) {
      const secretArg = rest.find((a) => !a.startsWith('-') && isSecretFileToken(a));
      if (secretArg && /(?:id_rsa|id_ed25519|id_ecdsa|accounts\.vault\.dat|\.aws\/credentials|\.pem$|\.key$)/i.test(secretArg)) {
        recordAsk(
          'SENSITIVE_KEY_READ',
          `读取敏感私钥/凭证 (${path.basename(secretArg)})`,
          `【AGY防误删护栏】检测到终端命令试图读取敏感私钥或凭证文件「${secretArg}」，请人工确认。`,
        );
      }
    }
  }

  // 6. Destructive SQL statements anywhere in command line
  if (!bestAsk && /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i.test(raw)) {
    recordAsk(
      'SQL_DESTRUCTIVE',
      '执行 DROP/TRUNCATE 删库删表',
      '【AGY防误删护栏】检测到 DROP DATABASE/TABLE 或 TRUNCATE TABLE 破坏性数据库操作，请人工确认。',
    );
  }

  return bestAsk;
}

function recordDangerGuardEvent(activeDataDir, { decision, ruleId, summary, commandLine, nowMs }) {
  if (!activeDataDir) return;
  const eventsFile = path.join(activeDataDir, 'danger_guard_events.json');
  const prev = readJsonSafe(eventsFile);
  const blockedCount = Number(prev?.blockedCount || 0) + (decision === 'deny' ? 1 : 0);
  const askedCount = Number(prev?.askedCount || 0) + (decision === 'force_ask' ? 1 : 0);
  const prevRecent = Array.isArray(prev?.recent) ? prev.recent : [];
  const nextEntry = {
    ts: nowMs,
    decision,
    ruleId,
    summary,
    commandPreview: String(commandLine || '').replace(/\s+/g, ' ').trim().slice(0, 140),
  };
  const recent = [nextEntry, ...prevRecent].slice(0, MAX_RECENT_EVENTS);
  writeJsonAtomicSync(eventsFile, {
    version: 1,
    updatedAtMs: nowMs,
    blockedCount,
    askedCount,
    recent,
  });
}

export function evaluateDangerGuardHook(payload, { pluginDataDir, nowMs = Date.now(), execGit } = {}) {
  const candidateDirs = resolvePluginDataDirs(pluginDataDir);
  const { prefs, activeDataDir } = readLatestUserPrefs(candidateDirs);

  if (prefs?.boost?.dangerGuard !== true) {
    return { decision: 'allow' };
  }

  const commandLine = extractCommandLine(payload);
  if (!commandLine) {
    return { decision: 'allow' };
  }

  let verdict = evaluateDangerCommand(commandLine);
  if (!verdict || verdict.decision !== 'deny') {
    const secretVerdict = scanGitCommitOrPushSecrets(commandLine, {
      payload,
      isSecretFileToken,
      ...(typeof execGit === 'function' ? { execGit } : {}),
    });
    if (secretVerdict) {
      if (verdict && verdict.decision === 'force_ask') {
        verdict = {
          decision: 'force_ask',
          ruleId: `${verdict.ruleId}+${secretVerdict.ruleId}`,
          summary: `${verdict.summary} + ${secretVerdict.summary}`,
          reason: `${verdict.reason}\n${secretVerdict.reason}`,
        };
      } else {
        verdict = secretVerdict;
      }
    }
  }
  if (!verdict) {
    return { decision: 'allow' };
  }

  recordDangerGuardEvent(activeDataDir, {
    decision: verdict.decision,
    ruleId: verdict.ruleId,
    summary: verdict.summary,
    commandLine,
    nowMs,
  });

  return {
    decision: verdict.decision,
    reason: verdict.reason,
  };
}

function main() {
  try {
    const raw = readStdinUtf8();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    const out = evaluateDangerGuardHook(payload);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

function isSameEntrypoint(argvPath, modulePath) {
  if (typeof argvPath !== 'string' || !argvPath) return false;
  try {
    const a = fs.realpathSync(path.resolve(argvPath));
    const b = fs.realpathSync(modulePath);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = path.resolve(argvPath);
    return process.platform === 'win32' ? a.toLowerCase() === modulePath.toLowerCase() : a === modulePath;
  }
}

if (isSameEntrypoint(process.argv[1], __filename)) {
  main();
}
