import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const SHELL_SNAPSHOTS_FILENAME = 'shell_snapshots.json';
export const MAX_SHELL_SNAPSHOTS = 60;
export const SHELL_SNAPSHOT_TTL_MS = 14 * 24 * 3600 * 1000;

export function resolveShellSnapshotsFile(paths) {
  if (typeof paths === 'string') return paths;
  if (paths?.shellSnapshotsFile) return paths.shellSnapshotsFile;
  if (paths?.pluginDataDir) return path.join(paths.pluginDataDir, SHELL_SNAPSHOTS_FILENAME);
  return '';
}

export function readShellSnapshotsStore(filePath, nowMs = Date.now()) {
  const empty = { version: 1, entries: [], updatedAtMs: 0 };
  if (!filePath) return empty;
  try {
    if (!fs.existsSync(filePath)) return empty;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list = Array.isArray(raw?.entries) ? raw.entries : [];
    const fresh = list.filter((item) => {
      if (!item || typeof item !== 'object' || !item.id || !item.repoRoot || !item.snapshotSha) {
        return false;
      }
      const age = nowMs - Number(item.createdAtMs || 0);
      return age <= SHELL_SNAPSHOT_TTL_MS;
    });
    return {
      version: 1,
      entries: fresh.slice(-MAX_SHELL_SNAPSHOTS),
      updatedAtMs: Number(raw?.updatedAtMs || 0),
    };
  } catch {
    return empty;
  }
}

export function writeShellSnapshotsStore(filePath, store) {
  if (!filePath) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    return false;
  }
}

function runGit(repoRoot, args, { timeoutMs = 4000, maxBuffer = 2 * 1024 * 1024 } = {}) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function normalizeCmdSnippet(cmd) {
  return String(cmd || '').replace(/\s+/g, ' ').trim();
}

export function listShellSnapshots(paths, { convId = '', limit = 40, nowMs = Date.now() } = {}) {
  const filePath = resolveShellSnapshotsFile(paths);
  const store = readShellSnapshotsStore(filePath, nowMs);
  let items = [...store.entries].reverse();
  if (convId) {
    items = items.filter((e) => e.convId === convId);
  }
  return items.slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
}

/**
 * Match a command step in Mastery timeline against recorded shell snapshots.
 */
export function matchShellSnapshotForCommand(snapshots, { convId = '', stepIdx = null, command = '', timestampMs = 0 } = {}) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return null;
  const scoped = convId ? snapshots.filter((s) => s.convId === convId) : snapshots;
  if (scoped.length === 0) return null;

  if (Number.isFinite(Number(stepIdx)) && Number(stepIdx) > 0) {
    const exactStep = scoped.find((s) => Number(s.stepIdx) === Number(stepIdx));
    if (exactStep) return exactStep;
  }

  const normCmd = normalizeCmdSnippet(command).slice(0, 120);
  if (normCmd) {
    const candidates = scoped.filter((s) => {
      const sCmd = normalizeCmdSnippet(s.command);
      return sCmd === normCmd || sCmd.startsWith(normCmd) || normCmd.startsWith(sCmd.slice(0, 80));
    });
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1 && timestampMs > 0) {
      candidates.sort(
        (a, b) =>
          Math.abs(Number(a.createdAtMs || 0) - timestampMs) -
          Math.abs(Number(b.createdAtMs || 0) - timestampMs),
      );
      if (Math.abs(Number(candidates[0].createdAtMs || 0) - timestampMs) <= 120_000) {
        return candidates[0];
      }
    } else if (candidates.length > 0) {
      return candidates[0];
    }
  }
  return null;
}

export function readShellSnapshotStatus(paths, { enabled = false, hookEnabledInFile = false, nowMs = Date.now() } = {}) {
  const filePath = resolveShellSnapshotsFile(paths);
  const store = readShellSnapshotsStore(filePath, nowMs);
  const recent = [...store.entries]
    .reverse()
    .slice(0, 12)
    .map((e) => ({
      id: e.id,
      convId: e.convId || '',
      stepIdx: e.stepIdx ?? null,
      repoRoot: e.repoRoot,
      command: normalizeCmdSnippet(e.command).slice(0, 120),
      snapshotSha: String(e.snapshotSha || '').slice(0, 10),
      createdAtMs: Number(e.createdAtMs || 0),
      rolledBackAtMs: Number(e.rolledBackAtMs || 0) || null,
    }));

  return {
    ok: true,
    enabled: Boolean(enabled),
    hookEnabledInFile: Boolean(hookEnabledInFile),
    count: store.entries.length,
    maxEntries: MAX_SHELL_SNAPSHOTS,
    ttlDays: Math.round(SHELL_SNAPSHOT_TTL_MS / (24 * 3600 * 1000)),
    recent,
  };
}

export function clearShellSnapshots(paths) {
  const filePath = resolveShellSnapshotsFile(paths);
  if (!filePath) return { ok: true, cleared: 0 };
  const prev = readShellSnapshotsStore(filePath);
  const cleared = prev.entries.length;
  writeShellSnapshotsStore(filePath, { version: 1, entries: [], updatedAtMs: Date.now() });
  return { ok: true, cleared };
}

/**
 * Compute file summary and unified diff between the pre-command snapshot and current working tree.
 */
export function diffShellSnapshot(paths, snapshotId) {
  const filePath = resolveShellSnapshotsFile(paths);
  const store = readShellSnapshotsStore(filePath);
  const entry = store.entries.find((e) => e.id === String(snapshotId || '').trim());
  if (!entry) {
    return { ok: false, error: '未找到对应的命令快照（可能已过期或被清空）' };
  }
  if (!fs.existsSync(entry.repoRoot)) {
    return { ok: false, error: `仓库路径不存在：${entry.repoRoot}` };
  }

  try {
    // Verify commit/tree object still exists in Git object store
    runGit(entry.repoRoot, ['rev-parse', '--verify', `${entry.snapshotSha}^{tree}`]);
  } catch {
    return { ok: false, error: '该快照对应的 Git 对象已被垃圾回收或不可用' };
  }

  try {
    const numstatRaw = runGit(entry.repoRoot, ['diff', '--numstat', entry.snapshotSha]).trim();
    const files = [];
    if (numstatRaw) {
      for (const line of numstatRaw.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length < 3) continue;
        const add = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
        const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
        const relPath = parts.slice(2).join('\t');
        files.push({ path: relPath, add, del, binary: parts[0] === '-' });
      }
    }

    const untrackedNow = runGit(entry.repoRoot, ['ls-files', '--others', '--exclude-standard'])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const prevUntrackedSet = new Set(Array.isArray(entry.untrackedFiles) ? entry.untrackedFiles : []);
    const newUntrackedFiles = untrackedNow.filter((f) => !prevUntrackedSet.has(f));

    let diffText = runGit(entry.repoRoot, ['diff', '--no-color', entry.snapshotSha]);
    const MAX_DIFF_CHARS = 100_000;
    let truncated = false;
    if (diffText.length > MAX_DIFF_CHARS) {
      diffText = `${diffText.slice(0, MAX_DIFF_CHARS)}\n\n... (Diff 过长已截断，仅展示前 ${MAX_DIFF_CHARS} 字符)`;
      truncated = true;
    }

    return {
      ok: true,
      snapshot: {
        id: entry.id,
        command: entry.command,
        repoRoot: entry.repoRoot,
        snapshotSha: String(entry.snapshotSha).slice(0, 12),
        createdAtMs: entry.createdAtMs,
        rolledBackAtMs: entry.rolledBackAtMs || null,
      },
      hasChanges: files.length > 0 || newUntrackedFiles.length > 0,
      files,
      newUntrackedFiles,
      diff: diffText,
      truncated,
    };
  } catch (err) {
    return { ok: false, error: `读取快照差异失败：${err?.message || err}` };
  }
}

/**
 * Safely roll back tracked files changed since snapshotSha (creating a safety backup SHA first).
 */
export function rollbackShellSnapshot(paths, snapshotId) {
  const filePath = resolveShellSnapshotsFile(paths);
  const store = readShellSnapshotsStore(filePath);
  const idx = store.entries.findIndex((e) => e.id === String(snapshotId || '').trim());
  if (idx < 0) {
    return { ok: false, error: '未找到对应的命令快照' };
  }
  const entry = store.entries[idx];
  if (!fs.existsSync(entry.repoRoot)) {
    return { ok: false, error: `仓库路径不存在：${entry.repoRoot}` };
  }

  try {
    runGit(entry.repoRoot, ['rev-parse', '--verify', `${entry.snapshotSha}^{tree}`]);
  } catch {
    return { ok: false, error: '该快照对应的 Git 对象已失效，无法回滚' };
  }

  try {
    // 1. Capture a non-destructive safety backup SHA before restoring
    let safetyBackupSha = '';
    try {
      safetyBackupSha = runGit(entry.repoRoot, ['stash', 'create', 'agy-pre-rollback-backup']).trim();
    } catch {
      safetyBackupSha = '';
    }

    // 2. Find exact modified/deleted tracked files relative to snapshotSha
    const nameOnlyRaw = runGit(entry.repoRoot, ['diff', '--name-only', entry.snapshotSha]).trim();
    const changedFiles = nameOnlyRaw
      ? nameOnlyRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : [];

    if (changedFiles.length === 0) {
      return {
        ok: true,
        restoredFiles: [],
        safetyBackupSha: safetyBackupSha ? safetyBackupSha.slice(0, 12) : '',
        message: '工作区已跟踪文件与快照前一致，无需回滚',
      };
    }

    // 3. Restore changed paths directly from snapshotSha tree (leaves untracked files intact for safety)
    runGit(entry.repoRoot, ['checkout', entry.snapshotSha, '--', ...changedFiles]);

    // 4. Mark snapshot as rolled back
    const nowMs = Date.now();
    store.entries[idx] = {
      ...entry,
      rolledBackAtMs: nowMs,
      lastSafetyBackupSha: safetyBackupSha ? safetyBackupSha.slice(0, 12) : '',
    };
    store.updatedAtMs = nowMs;
    writeShellSnapshotsStore(filePath, store);

    return {
      ok: true,
      restoredFiles: changedFiles,
      restoredCount: changedFiles.length,
      safetyBackupSha: safetyBackupSha ? safetyBackupSha.slice(0, 12) : '',
      message: `已安全撤回 ${changedFiles.length} 个文件的修改`,
    };
  } catch (err) {
    return { ok: false, error: `回滚失败：${err?.message || err}` };
  }
}
