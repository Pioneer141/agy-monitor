/**
 * Read-only Git commit/push secret scanner used by `hooks/danger_guard_hook.mjs`.
 *
 * Design principles:
 * - Zero interference with normal file reads (e.g., reading `.env` for debugging).
 * - Runs ONLY when `dangerGuard` is enabled AND a shell command invokes `git commit` or `git push`.
 * - Scans only staged / unpushed added lines (`+`) and staged/unpushed sensitive filenames.
 * - Always masks matched secret values before returning reasons or logging events.
 * - Never blocks on git errors or timeouts (fails open to avoid workflow disruption).
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const GIT_TIMEOUT_MS = 1500;
const GIT_MAX_BUFFER = 512 * 1024;
const MAX_SCAN_DIFF_CHARS = 380 * 1024;

const IGNORED_DIFF_FILE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|composer\.lock|poetry\.lock|Gemfile\.lock)$|\.min\.(?:js|css)$/i;

const SECRET_PATTERNS = [
  {
    id: 'PRIVATE_KEY_PEM',
    label: '私钥 PEM 块',
    re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g,
  },
  {
    id: 'OPENAI_ANTHROPIC_KEY',
    label: 'OpenAI/Anthropic API Key',
    re: /\bsk-(?:proj-|ant-api\d+-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: 'STRIPE_LIVE_KEY',
    label: 'Stripe Live Key',
    re: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g,
  },
  {
    id: 'GOOGLE_API_KEY',
    label: 'Google API Key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: 'GITHUB_TOKEN',
    label: 'GitHub Token',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  },
  {
    id: 'GITLAB_PAT',
    label: 'GitLab Token',
    re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    id: 'AWS_ACCESS_KEY',
    label: 'AWS Access Key',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: 'SLACK_TOKEN',
    label: 'Slack Token',
    re: /\bxox[baprs]-[0-9A-Za-z-]{18,}\b/g,
  },
];

const PLACEHOLDER_RE = /(?:example|sample|placeholder|dummy|fake|mock|your[_-]|test[_-]?key|redacted|changeme|replace[_-]?me|xxxxx|000000|1234567890)/i;

function stripQuotes(token) {
  return String(token || '').trim().replace(/^["']+|["']+$/g, '');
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

export function maskSecretValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return '***';
  if (s.startsWith('-----BEGIN ')) return 'PRIVATE_KEY_PEM';
  if (s.length <= 12) return `${s.slice(0, 3)}***`;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function isRepeatedCharNoise(token) {
  const body = token.replace(/^(?:sk-proj-|sk-ant-|sk-|rk_live_|sk_live_|AIza|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|AKIA|ASIA|xox[baprs]-)/, '');
  if (body.length < 8) return true;
  const uniqueChars = new Set(body.toLowerCase().split(''));
  return uniqueChars.size <= 3;
}

function isLikelyPlaceholder(token) {
  if (!token) return true;
  if (token.startsWith('-----BEGIN ')) return false;
  if (PLACEHOLDER_RE.test(token)) return true;
  if (isRepeatedCharNoise(token)) return true;
  return false;
}

/**
 * Detect whether a shell command invokes `git commit` or `git push` (excluding dry-run/help/delete).
 */
export function detectGitCommitOrPushIntent(commandLine) {
  const segments = splitShellSegments(commandLine);
  let cdDirHint = '';
  let found = null;

  for (const seg of segments) {
    const tokens = tokenizeSimple(seg);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length && /^(?:sudo|env|command|nohup|&)$/i.test(tokens[idx])) {
      idx += 1;
    }
    if (idx >= tokens.length) continue;

    const head = tokens[idx].toLowerCase();
    const rest = tokens.slice(idx + 1);

    if (head === 'cd' || head === 'chdir' || head === 'set-location' || head === 'sl' || head === 'push-location' || head === 'pushd') {
      const target = rest.find((t) => t && !t.startsWith('-'));
      if (target) {
        cdDirHint = stripQuotes(target);
      }
      continue;
    }

    const baseHead = path.basename(head.replace(/\\/g, '/'));
    if (baseHead !== 'git' && baseHead !== 'git.exe') continue;

    let gitCwdHint = '';
    let subIdx = 0;
    while (subIdx < rest.length) {
      const tok = rest[subIdx];
      if (!tok.startsWith('-')) break;
      if (tok === '-C' && subIdx + 1 < rest.length) {
        gitCwdHint = stripQuotes(rest[subIdx + 1]);
        subIdx += 2;
        continue;
      }
      if (tok.startsWith('-C') && tok.length > 2) {
        gitCwdHint = stripQuotes(tok.slice(2));
        subIdx += 1;
        continue;
      }
      if (
        (tok === '-c' || tok === '--git-dir' || tok === '--work-tree' || tok === '--namespace') &&
        subIdx + 1 < rest.length
      ) {
        subIdx += 2;
        continue;
      }
      subIdx += 1;
    }

    const sub = (rest[subIdx] || '').toLowerCase();
    const subArgs = rest.slice(subIdx + 1);

    if (sub === 'commit') {
      if (subArgs.some((a) => a === '--dry-run' || a === '--help' || a === '-h')) continue;
      const includeTrackedUnstaged = subArgs.some(
        (a) => a === '-a' || a === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a),
      );
      found = {
        action: 'commit',
        cwdHint: gitCwdHint || cdDirHint,
        includeTrackedUnstaged,
      };
      break;
    }

    if (sub === 'push') {
      if (subArgs.some((a) => a === '--dry-run' || a === '-n' || a === '--delete' || a === '-d' || a === '--help' || a === '-h')) {
        continue;
      }
      found = {
        action: 'push',
        cwdHint: gitCwdHint || cdDirHint,
        includeTrackedUnstaged: false,
      };
      // Keep scanning in case an earlier/later segment has commit, but push alone is enough
    }
  }

  return found;
}

/**
 * Pure scanner over unified git diff output (`git diff -U0`).
 * Inspects only added (`+`) lines, skips lockfiles and minified bundles, and returns masked matches.
 */
export function scanDiffTextForSecrets(diffText, { maxFindings = 3 } = {}) {
  const raw = String(diffText || '');
  if (!raw) return [];
  const bounded = raw.length > MAX_SCAN_DIFF_CHARS ? raw.slice(0, MAX_SCAN_DIFF_CHARS) : raw;
  const lines = bounded.split(/\r?\n/);

  let currentFile = '';
  let skipFile = false;
  const findings = [];
  const seenKeys = new Set();

  for (const line of lines) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = '';
        skipFile = true;
      } else {
        currentFile = target.replace(/^b\//, '');
        skipFile = IGNORED_DIFF_FILE_RE.test(currentFile);
      }
      continue;
    }
    if (skipFile || !line.startsWith('+') || line.startsWith('+++')) continue;

    const content = line.slice(1);
    if (content.length < 16) continue;

    for (const pat of SECRET_PATTERNS) {
      pat.re.lastIndex = 0;
      let match;
      while ((match = pat.re.exec(content)) !== null) {
        const token = match[0];
        if (isLikelyPlaceholder(token)) continue;
        const masked = maskSecretValue(token);
        const dedupKey = `${currentFile}:${pat.id}:${masked}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        findings.push({
          file: currentFile || '(diff)',
          type: pat.id,
          label: pat.label,
          masked,
        });
        if (findings.length >= maxFindings) {
          return findings;
        }
      }
    }
  }

  return findings;
}

function defaultExecGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveCandidateCwd(cwdHint, payload) {
  const baseCandidates = [];
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    baseCandidates.push(payload.cwd.trim());
  }
  if (Array.isArray(payload?.workspacePaths)) {
    for (const ws of payload.workspacePaths) {
      if (typeof ws === 'string' && ws.trim()) baseCandidates.push(ws.trim());
    }
  }
  baseCandidates.push(process.cwd());

  const resolvedList = [];
  if (cwdHint) {
    if (path.isAbsolute(cwdHint)) {
      resolvedList.push(path.resolve(cwdHint));
    } else {
      for (const base of baseCandidates) {
        resolvedList.push(path.resolve(base, cwdHint));
      }
    }
  }
  for (const base of baseCandidates) {
    resolvedList.push(path.resolve(base));
  }

  for (const dir of resolvedList) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // try next candidate
    }
  }
  return '';
}

function runGitSafe(cwd, args, execGit) {
  try {
    return String(execGit(cwd, args) || '');
  } catch {
    return '';
  }
}

/**
 * Scan staged (for `git commit`) or unpushed (for `git push`) files & diffs for leaked secrets.
 * Returns null when clean or non-git, or a `{ decision: 'force_ask', ruleId, summary, reason }` verdict.
 */
export function scanGitCommitOrPushSecrets(
  commandLine,
  { payload = {}, isSecretFileToken = null, execGit = defaultExecGit } = {},
) {
  const intent = detectGitCommitOrPushIntent(commandLine);
  if (!intent) return null;

  const cwd = resolveCandidateCwd(intent.cwdHint, payload);
  if (!cwd) return null;

  const repoRoot = runGitSafe(cwd, ['rev-parse', '--show-toplevel'], execGit).trim();
  if (!repoRoot) return null;

  const fileSet = new Set();
  let diffChunks = [];

  if (intent.action === 'commit') {
    const stagedNames = runGitSafe(repoRoot, ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], execGit);
    for (const line of stagedNames.split(/\r?\n/)) {
      const f = line.trim();
      if (f) fileSet.add(f);
    }
    const stagedDiff = runGitSafe(repoRoot, ['diff', '--cached', '-U0', '--no-color'], execGit);
    if (stagedDiff) diffChunks.push(stagedDiff);

    if (intent.includeTrackedUnstaged) {
      const unstagedNames = runGitSafe(repoRoot, ['diff', '--name-only', '--diff-filter=ACMR'], execGit);
      for (const line of unstagedNames.split(/\r?\n/)) {
        const f = line.trim();
        if (f) fileSet.add(f);
      }
      const unstagedDiff = runGitSafe(repoRoot, ['diff', '-U0', '--no-color'], execGit);
      if (unstagedDiff) diffChunks.push(unstagedDiff);
    }
  } else if (intent.action === 'push') {
    const upstream = runGitSafe(
      repoRoot,
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      execGit,
    ).trim();
    if (upstream) {
      const range = `${upstream}..HEAD`;
      const pushNames = runGitSafe(repoRoot, ['diff', '--name-only', '--diff-filter=ACMR', range], execGit);
      for (const line of pushNames.split(/\r?\n/)) {
        const f = line.trim();
        if (f) fileSet.add(f);
      }
      const pushDiff = runGitSafe(repoRoot, ['diff', '-U0', '--no-color', range], execGit);
      if (pushDiff) diffChunks.push(pushDiff);
    } else {
      const headNames = runGitSafe(
        repoRoot,
        ['diff-tree', '--no-commit-id', '--name-only', '-r', '--diff-filter=ACMR', 'HEAD'],
        execGit,
      );
      for (const line of headNames.split(/\r?\n/)) {
        const f = line.trim();
        if (f) fileSet.add(f);
      }
      const headDiff = runGitSafe(repoRoot, ['show', '--format=', '-U0', '--no-color', 'HEAD'], execGit);
      if (headDiff) diffChunks.push(headDiff);
    }
  }

  const secretFiles = [];
  if (typeof isSecretFileToken === 'function') {
    for (const f of fileSet) {
      if (isSecretFileToken(f)) {
        secretFiles.push(f);
      }
    }
  }

  const secretMatches = scanDiffTextForSecrets(diffChunks.join('\n'), { maxFindings: 3 });

  if (secretFiles.length === 0 && secretMatches.length === 0) {
    return null;
  }

  const actionLabel = intent.action === 'push' ? 'git push 推送' : 'git commit 提交';
  const detailParts = [];
  if (secretFiles.length > 0) {
    const preview = secretFiles.slice(0, 3).map((f) => path.basename(f)).join('、');
    detailParts.push(`敏感文件：${preview}${secretFiles.length > 3 ? ` 等 ${secretFiles.length} 个` : ''}`);
  }
  if (secretMatches.length > 0) {
    const preview = secretMatches
      .map((m) => `${path.basename(m.file)} 中的 ${m.label} (${m.masked})`)
      .join('；');
    detailParts.push(`疑似明文密钥：${preview}`);
  }

  const shortTag =
    secretFiles.length > 0
      ? path.basename(secretFiles[0])
      : `${secretMatches[0].label}`;

  return {
    decision: 'force_ask',
    ruleId: 'GIT_SECRET_LEAK',
    summary: `${intent.action === 'push' ? '推送' : '提交'}前拦截疑似密钥 (${shortTag})`,
    reason: `【AGY防误删护栏】检测到本次 ${actionLabel} 包含敏感内容（${detailParts.join(' | ')}），为防密钥误传仓库已触发二次确认；如确认安全可手动放行。`,
  };
}
