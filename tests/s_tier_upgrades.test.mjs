import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  detectGitCommitOrPushIntent,
  maskSecretValue,
  scanDiffTextForSecrets,
  scanGitCommitOrPushSecrets,
} from '../hooks/git_secret_scanner.mjs';
import { evaluateDangerGuardHook } from '../hooks/danger_guard_hook.mjs';
import {
  classifyToolOutcome,
  evaluateCodeDisciplineHook,
  extractCheckCommandSignature,
} from '../hooks/code_discipline_hook.mjs';
import {
  buildMasterySnapshot,
  classifyToolCall,
} from '../sidecars/agy_monitor/backend/mastery.mjs';
import { auditInstalledPlugins } from '../sidecars/agy_monitor/backend/plugin_auditor.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(prefix = 'agy-secret-repo-') {
  const repoDir = makeTempDir(prefix);
  runGit(repoDir, ['init']);
  runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  runGit(repoDir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(repoDir, 'index.js'), 'export const ok = true;\n', 'utf8');
  runGit(repoDir, ['add', 'index.js']);
  runGit(repoDir, ['commit', '-m', 'initial']);
  return repoDir;
}

test('git_secret_scanner detects commit/push intent, ignores dry-run, and masks secrets', () => {
  assert.equal(detectGitCommitOrPushIntent('git status'), null);
  assert.equal(detectGitCommitOrPushIntent('git commit --dry-run -m test'), null);
  assert.equal(detectGitCommitOrPushIntent('git push --dry-run origin main'), null);
  assert.equal(detectGitCommitOrPushIntent('git push --delete origin old-branch'), null);

  const commitIntent = detectGitCommitOrPushIntent('cd sub && git commit -am "feat"');
  assert.equal(commitIntent?.action, 'commit');
  assert.equal(commitIntent?.cwdHint, 'sub');
  assert.equal(commitIntent?.includeTrackedUnstaged, true);

  const pushIntent = detectGitCommitOrPushIntent('git -C /tmp/repo push origin main');
  assert.equal(pushIntent?.action, 'push');
  assert.equal(pushIntent?.cwdHint, '/tmp/repo');

  const fakeRealKey = ['sk-proj-', 'AbCdEf9zX4mQ8wK2GhIjKlMnOpQrStUv'].join('');
  const masked = maskSecretValue(fakeRealKey);
  assert.ok(!masked.includes('GhIjKlMnOp'));
  assert.ok(masked.startsWith('sk-pro'));
  assert.ok(masked.endsWith('StUv'));

  // Placeholder values should be ignored while realistic keys are flagged
  const cleanDiff = [
    '+++ b/config.js',
    `+const k1 = "${['sk-', 'example_placeholder_1234567890abcd'].join('')}";`,
    `+const k2 = "${['sk-', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa'].join('')}";`,
  ].join('\n');
  assert.equal(scanDiffTextForSecrets(cleanDiff).length, 0);

  const leakyDiff = [
    '+++ b/src/client.js',
    `+const apiKey = "${fakeRealKey}";`,
    `+const gKey = "${['AIza', 'SyD9xK2mPqR7tVwXyZ1aBcDeFgHiJkLmNoP'].join('')}";`,
  ].join('\n');
  const findings = scanDiffTextForSecrets(leakyDiff);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].file, 'src/client.js');
  assert.ok(!findings[0].masked.includes('9zX4mQ8wK2'));
});

test('danger_guard_hook catches staged secret & .env on git commit/push while allowing normal .env reads', () => {
  const dataDir = makeTempDir('agy-dg-secret-data-');
  const repoDir = initTempGitRepo('agy-dg-secret-repo-');
  const remoteDir = makeTempDir('agy-dg-secret-remote-');
  try {
    fs.writeFileSync(
      path.join(dataDir, 'user_prefs.json'),
      JSON.stringify({ boost: { dangerGuard: true } }),
      'utf8',
    );

    // 1. Reading `.env` is explicitly allowed (no annoying block on personal debugging)
    const readEnvRes = evaluateDangerGuardHook(
      {
        cwd: repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'cat .env' } },
      },
      { pluginDataDir: dataDir, nowMs: 1000 },
    );
    assert.equal(readEnvRes.decision, 'allow');

    // 2. Staging `.env.example` with placeholder is allowed on commit
    fs.writeFileSync(
      path.join(repoDir, '.env.example'),
      `OPENAI_API_KEY=${['sk-', 'your_example_placeholder_key_1234567890'].join('')}\n`,
      'utf8',
    );
    runGit(repoDir, ['add', '.env.example']);
    const cleanCommitRes = evaluateDangerGuardHook(
      {
        cwd: repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "docs: add example env"' } },
      },
      { pluginDataDir: dataDir, nowMs: 2000 },
    );
    assert.equal(cleanCommitRes.decision, 'allow');

    // 3. Staging a realistic hardcoded API key triggers `force_ask` and masks the secret
    const secretVal = ['ghp_', '9xK2mPqR7tVwXyZ1aBcDeFgHiJkLmNoPqRsT'].join('');
    fs.writeFileSync(path.join(repoDir, 'leak.js'), `export const token = "${secretVal}";\n`, 'utf8');
    runGit(repoDir, ['add', 'leak.js']);
    const leakCommitRes = evaluateDangerGuardHook(
      {
        cwd: repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: client"' } },
      },
      { pluginDataDir: dataDir, nowMs: 3000 },
    );
    assert.equal(leakCommitRes.decision, 'force_ask');
    assert.ok(leakCommitRes.reason.includes('GitHub Token'));
    assert.ok(!leakCommitRes.reason.includes(secretVal), 'must never echo raw secret in reason');

    // Verify logged event also masks raw secret
    const eventsDoc = JSON.parse(fs.readFileSync(path.join(dataDir, 'danger_guard_events.json'), 'utf8'));
    assert.equal(eventsDoc.askedCount, 1);
    assert.equal(eventsDoc.recent[0].ruleId, 'GIT_SECRET_LEAK');
    assert.ok(!JSON.stringify(eventsDoc).includes(secretVal));

    // 4. Commit it and verify `git push` catches the unpushed secret commit
    runGit(remoteDir, ['init', '--bare']);
    runGit(repoDir, ['remote', 'add', 'origin', remoteDir]);
    runGit(repoDir, ['commit', '-m', 'temp commit with secret']);
    const leakPushRes = evaluateDangerGuardHook(
      {
        cwd: repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'git push origin HEAD' } },
      },
      { pluginDataDir: dataDir, nowMs: 4000 },
    );
    assert.equal(leakPushRes.decision, 'force_ask');
    assert.ok(leakPushRes.reason.includes('git push'));

    // 5. Staging `.env` directly triggers `force_ask` on commit
    fs.writeFileSync(path.join(repoDir, '.env'), 'FOO=bar\n', 'utf8');
    runGit(repoDir, ['add', '-f', '.env']);
    const envCommitRes = evaluateDangerGuardHook(
      {
        cwd: repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "oops env"' } },
      },
      { pluginDataDir: dataDir, nowMs: 5000 },
    );
    assert.equal(envCommitRes.decision, 'force_ask');
    assert.ok(envCommitRes.reason.includes('.env'));

    // 6. When dangerGuard is OFF, returns allow immediately
    fs.writeFileSync(
      path.join(dataDir, 'user_prefs.json'),
      JSON.stringify({ boost: { dangerGuard: false } }),
      'utf8',
    );
    const offRes = evaluateDangerGuardHook(
      {
        cwd: repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "off"' } },
      },
      { pluginDataDir: dataDir, nowMs: 6000 },
    );
    assert.equal(offRes.decision, 'allow');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

test('code_discipline_hook triggers circuit breaker on >=2 consecutive failures, resets on pass, and handles deferred transcript', () => {
  const dataDir = makeTempDir('agy-disc-data-');
  const brainDir = makeTempDir('agy-disc-brain-');
  const transcriptPath = path.join(brainDir, 'conv-1', '.system_generated', 'logs', 'transcript.jsonl');
  try {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'user_prefs.json'),
      JSON.stringify({ boost: { codeDiscipline: true } }),
      'utf8',
    );

    assert.equal(extractCheckCommandSignature('npm test').signature, 'npm test');
    assert.equal(extractCheckCommandSignature('git status').ignored, true);
    assert.equal(classifyToolOutcome({ toolName: 'run_command', outputText: 'Command exited with code 0' }), 'pass');
    assert.equal(classifyToolOutcome({ toolName: 'run_command', outputText: 'Command exited with code 1\nAssertionError' }), 'fail');
    assert.equal(classifyToolOutcome({ toolName: 'mcp_agy-monitor_boost_mcp_boost_run_checks', outputText: '[FAIL] npm test (exit 1)' }), 'fail');
    assert.equal(classifyToolOutcome({ toolName: 'mcp_agy-monitor_boost_mcp_boost_run_checks', outputText: '[PASS] npm test (210 pass / 0 fail)' }), 'pass');

    // Fail #1 (deferred via transcript)
    evaluateCodeDisciplineHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        stepIdx: 10,
        transcriptPath,
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      { pluginDataDir: dataDir, nowMs: 10_000 },
    );
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'TOOL_RESULT', step_index: 10, content: 'Command exited with code 1\nAssertionError' })}\n`,
      'utf8',
    );
    const pre1 = evaluateCodeDisciplineHook(
      { hookEventName: 'PreInvocation', conversationId: 'conv-1', transcriptPath },
      { pluginDataDir: dataDir, nowMs: 11_000 },
    );
    assert.deepEqual(pre1, {}, 'single failure must not trigger circuit breaker');

    // Fail #2 (boost_run_checks same signature `npm test`)
    evaluateCodeDisciplineHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        stepIdx: 12,
        transcriptPath,
        toolCall: {
          name: 'mcp_agy-monitor_boost_mcp_boost_run_checks',
          args: { commands: ['npm test'] },
        },
      },
      { pluginDataDir: dataDir, nowMs: 20_000 },
    );
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'TOOL_RESULT', step_index: 12, content: '[FAIL] npm test (1 fail)' })}\n`,
      'utf8',
    );
    const pre2 = evaluateCodeDisciplineHook(
      { hookEventName: 'PreInvocation', conversationId: 'conv-1', transcriptPath },
      { pluginDataDir: dataDir, nowMs: 21_000 },
    );
    const msg2 = pre2?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(msg2.includes('连错熔断'));
    assert.ok(msg2.includes('npm test'));
    assert.ok(msg2.includes('2 次'));

    // Fail #3 -> rate-limited, no spam
    evaluateCodeDisciplineHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        error: 'Command exited with code 1',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      { pluginDataDir: dataDir, nowMs: 30_000 },
    );
    const pre3 = evaluateCodeDisciplineHook(
      { hookEventName: 'PreInvocation', conversationId: 'conv-1', transcriptPath },
      { pluginDataDir: dataDir, nowMs: 31_000 },
    );
    assert.deepEqual(pre3, {}, '3rd consecutive failure should wait until 4th to avoid spam');

    // Pass -> resets streak cleanly
    evaluateCodeDisciplineHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        output: 'Command exited with code 0',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      { pluginDataDir: dataDir, nowMs: 40_000 },
    );
    // Next single failure after reset should NOT trigger
    evaluateCodeDisciplineHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        error: 'Command exited with code 1',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      },
      { pluginDataDir: dataDir, nowMs: 50_000 },
    );
    const preAfterReset = evaluateCodeDisciplineHook(
      { hookEventName: 'PreInvocation', conversationId: 'conv-1', transcriptPath },
      { pluginDataDir: dataDir, nowMs: 51_000 },
    );
    assert.deepEqual(preAfterReset, {});
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('mastery tracks unverifiedEdits accurately across edit_file, boost_apply_edits, read-only cmds, docs, and boost_run_checks', async () => {
  const appDataDir = makeTempDir('agy-mastery-unverified-');
  const brainDir = path.join(appDataDir, 'brain');
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'agy-monitor');

  const writeConvTranscript = (convId, entries) => {
    const p = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  };

  try {
    // classifyToolCall recognizes boost_apply_edits & boost_run_checks
    const cEdit = classifyToolCall({
      name: 'mcp_agy-monitor_boost_mcp_boost_apply_edits',
      args: { edits: [{ path: 'src/app.js' }, { path: 'src/util.js' }], verify: 'npm test' },
    });
    assert.equal(cEdit.category, 'edit');
    assert.deepEqual(cEdit.editedPaths, ['src/app.js', 'src/util.js']);
    assert.equal(cEdit.hasInlineVerify, true);

    const cCheck = classifyToolCall({
      name: 'mcp_agy-monitor_boost_mcp_boost_run_checks',
      args: { commands: ['npm test'] },
    });
    assert.equal(cCheck.category, 'cmd');

    // Conv A: edited code + only ran `git status` -> unverifiedEdits === true
    writeConvTranscript('conv-unverified', [
      { type: 'USER_INPUT', step_index: 1, content: 'Fix auth bug', created_at: '2026-12-06T04:00:00Z' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-06T04:00:10Z',
        tool_calls: [
          { name: 'edit_file', args: { Path: '/repo/src/auth.js', Target: 'a', Replacement: 'b' } },
          { name: 'run_command', args: { CommandLine: 'git status' } },
        ],
      },
      { type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-12-06T04:00:20Z', content: 'Done.' },
    ]);

    // Conv B: edited code then ran boost_run_checks -> unverifiedEdits === false
    writeConvTranscript('conv-verified', [
      { type: 'USER_INPUT', step_index: 1, content: 'Fix parser', created_at: '2026-12-06T04:00:00Z' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-06T04:00:10Z',
        tool_calls: [
          { name: 'mcp_agy-monitor_boost_mcp_boost_apply_edits', args: { edits: [{ path: '/repo/src/parser.mjs' }] } },
          { name: 'mcp_agy-monitor_boost_mcp_boost_run_checks', args: { commands: ['npm test'] } },
        ],
      },
    ]);

    // Conv C: edited only README.md -> unverifiedEdits === false
    writeConvTranscript('conv-docs-only', [
      { type: 'USER_INPUT', step_index: 1, content: 'Update docs', created_at: '2026-12-06T04:00:00Z' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-06T04:00:10Z',
        tool_calls: [
          { name: 'edit_file', args: { Path: '/repo/README.md', Target: 'x', Replacement: 'y' } },
        ],
      },
    ]);

    const paths = resolvePaths({ appDataDir, pluginDataDir });
    const sessionsHub = {
      active: [],
      waiting: [],
      unread: [
        { id: 'conv-unverified', title: 'Fix auth bug', workspace: 'demo', modifiedMs: 3000 },
        { id: 'conv-verified', title: 'Fix parser', workspace: 'demo', modifiedMs: 2000 },
        { id: 'conv-docs-only', title: 'Update docs', workspace: 'demo', modifiedMs: 1000 },
      ],
      recent: [],
    };

    const snap = await buildMasterySnapshot(paths, sessionsHub, {
      selectedSessionId: 'conv-unverified',
      nowMs: 10_000,
    });

    const rowUnverified = snap.sessions.find((s) => s.id === 'conv-unverified');
    const rowVerified = snap.sessions.find((s) => s.id === 'conv-verified');
    const rowDocs = snap.sessions.find((s) => s.id === 'conv-docs-only');

    assert.equal(rowUnverified?.unverifiedEdits, true);
    assert.equal(rowUnverified?.unverifiedFileCount, 1);
    assert.deepEqual(rowUnverified?.unverifiedFiles, ['src/auth.js']);
    assert.equal(snap.detailSession?.unverifiedEdits, true);

    assert.equal(rowVerified?.unverifiedEdits, false);
    assert.equal(rowDocs?.unverifiedEdits, false);
  } finally {
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});

test('code-discipline HTTP status/clear endpoints, fresh-diff-review skill, and zero plugin_auditor false positive', async () => {
  const appDataDir = makeTempDir('agy-api-disc-');
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'agy-monitor');
  try {
    const paths = resolvePaths({ appDataDir, pluginDataDir, createDirs: true });
    const storage = createStorage(paths);
    const routes = createMonitorHandlers({ paths, storage });

    fs.mkdirSync(pluginDataDir, { recursive: true });
    fs.writeFileSync(
      paths.codeDisciplineStateFile,
      JSON.stringify({
        version: 1,
        updatedAtMs: 5000,
        breakerCount: 3,
        convs: { c1: { streak: 2, lastSig: 'npm test', updatedAtMs: 5000 } },
        recent: [{ ts: 5000, convId: 'c1', signature: 'npm test', streak: 2 }],
      }),
      'utf8',
    );

    const statusJson = await routes.get('GET /api/boost/code-discipline-status')();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.breakerCount, 3);
    assert.equal(statusJson.activeStreaks, 1);

    const clearJson = await routes.get('POST /api/boost/code-discipline-clear')();
    assert.equal(clearJson.ok, true);
    assert.equal(clearJson.cleared, true);

    // Skill file exists with valid frontmatter
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const skillText = fs.readFileSync(path.join(repoRoot, 'skills', 'fresh-diff-review', 'SKILL.md'), 'utf8');
    assert.match(skillText, /^---\r?\nname:\s*fresh-diff-review\b/);
    assert.ok(skillText.includes('invoke_subagent'));
    assert.ok(skillText.includes('金鱼复审'));

    // Self-audit agy-monitor repo copy produces zero destructive_shell false positives
    const pluginsRoot = makeTempDir('agy-self-audit-');
    try {
      const target = path.join(pluginsRoot, 'agy-monitor');
      fs.mkdirSync(path.join(target, 'hooks'), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, 'plugin.json'), path.join(target, 'plugin.json'));
      fs.copyFileSync(path.join(repoRoot, 'hooks.json'), path.join(target, 'hooks.json'));
      for (const f of ['danger_guard_hook.mjs', 'git_secret_scanner.mjs', 'code_discipline_hook.mjs']) {
        fs.copyFileSync(path.join(repoRoot, 'hooks', f), path.join(target, 'hooks', f));
      }
      const audit = auditInstalledPlugins({ pluginsDir: pluginsRoot, appDataDir });
      const selfPlugin = audit.plugins.find((p) => p.id === 'agy-monitor');
      assert.ok(selfPlugin);
      const hasDestructive = selfPlugin.findings.some((f) => f.code === 'destructive_shell');
      assert.equal(hasDestructive, false, 'agy-monitor hooks must not trigger destructive_shell false positive');
    } finally {
      fs.rmSync(pluginsRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(appDataDir, { recursive: true, force: true });
  }
});
