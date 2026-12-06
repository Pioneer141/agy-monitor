import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import {
  getDevToolsActivePortCandidates,
  getPlatformCapabilities,
  isHeadlessLinux,
  resolvePosixShell,
} from '../sidecars/agy_monitor/backend/platform_caps.mjs';
import { sendDesktopNotification } from '../sidecars/agy_monitor/backend/alert_notifier.mjs';
import {
  buildZeroInvasiveGoEnvScript,
  capturePosixMemorySnapshot,
  parseLinuxMeminfo,
  parseMacVmStatAvailableMb,
} from '../sidecars/agy_monitor/backend/memory_manager.mjs';
import {
  detectLinuxDesktopProxySync,
  parseKdeKioslavercProxy,
} from '../sidecars/agy_monitor/backend/proxy_manager.mjs';
import {
  buildMihomoSplitOverride,
  detectLocalTunInterfaces,
} from '../sidecars/agy_monitor/backend/gemini_net_optimizer.mjs';
import { createPosixAccountDriver } from '../sidecars/agy_monitor/backend/account_driver_posix.mjs';
import { ensureCdpLauncher } from '../sidecars/agy_monitor/backend/cdp_theme_bridge.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';
import { installOfficialStatusLineHook } from '../sidecars/agy_monitor/backend/quota.mjs';
import { runCli, startStandaloneWebServer } from '../cli/agy_monitor_cli.mjs';
import { installPlugin } from '../scripts/install.mjs';
import { runSwitchTransaction } from '../sidecars/agy_monitor/accounts/switch_worker.mjs';
import { processOutputSlimHook } from '../hooks/output_slim_hook.mjs';

function makeTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBufStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk || '');
    },
    read() {
      return out;
    },
  };
}

test('cross-platform capabilities, shell resolution, and DevToolsActivePort discovery across Win/macOS/Linux/Headless', () => {
  const macCaps = getPlatformCapabilities({ platform: 'darwin', arch: 'arm64', isWsl: false, hasWindowsHost: false });
  assert.equal(macCaps.osFamily, 'macos');
  assert.equal(macCaps.supportsAsarPatch, false, 'macOS must disable app.asar patching to protect Apple code signature');
  assert.equal(macCaps.supportsCdp, true);
  assert.equal(macCaps.supportsDesktopPet, true);
  assert.equal(macCaps.supportsBackdrop, false);
  assert.equal(macCaps.recommendedHudMode, 'cdp');

  const linuxX11 = getPlatformCapabilities({ platform: 'linux', arch: 'x64', env: { DISPLAY: ':0' }, isWsl: false, hasWindowsHost: false });
  assert.equal(linuxX11.isHeadless, false);
  assert.equal(linuxX11.displayServer, 'x11');
  assert.equal(linuxX11.supportsCdp, true);
  assert.equal(linuxX11.supportsDesktopNotify, true);
  assert.equal(linuxX11.supportsDesktopPet, false);

  const linuxHeadless = getPlatformCapabilities({ platform: 'linux', arch: 'x64', env: {}, isWsl: false, hasWindowsHost: false });
  assert.equal(linuxHeadless.isHeadless, true);
  assert.equal(isHeadlessLinux({ platform: 'linux', env: {}, isWsl: false }), true);
  assert.equal(linuxHeadless.supportsCdp, false);
  assert.equal(linuxHeadless.supportsDesktopNotify, false);
  assert.equal(linuxHeadless.recommendedHudMode, 'sidecar');

  // Shell resolver prefers bash/zsh over dash and skips fish
  const existing = new Set(['/bin/zsh', '/bin/bash', '/usr/bin/fish', '/bin/sh']);
  assert.equal(resolvePosixShell({ env: { SHELL: '/bin/zsh' }, existsSync: (p) => existing.has(p) }), '/bin/zsh');
  assert.equal(resolvePosixShell({ env: { SHELL: '/usr/bin/fish' }, existsSync: (p) => existing.has(p) }), '/bin/bash');

  const macDt = getDevToolsActivePortCandidates({ platform: 'darwin', homeDir: '/Users/alice' });
  assert.ok(macDt[0].includes('Library') && macDt[0].endsWith('DevToolsActivePort'));
  const linDt = getDevToolsActivePortCandidates({ platform: 'linux', homeDir: '/home/bob', env: {} });
  assert.ok(linDt.some((p) => p.includes('.config') && p.endsWith('DevToolsActivePort')));
});

test('macOS & Linux OS services: desktop notifications, vm_stat/proc memory scan, GNOME/KDE proxy, utun filter, and Mihomo rules', async () => {
  // 1. Desktop notifications
  const notifyCalls = [];
  const mockExec = (bin, args, _opts, cb) => {
    notifyCalls.push({ bin, args });
    cb?.(null);
  };
  assert.equal(sendDesktopNotification('AGY', 'mac hello', { force: true, platform: 'darwin', env: {}, execFileFn: mockExec }), true);
  assert.equal(notifyCalls[0].bin, '/usr/bin/osascript');
  assert.equal(sendDesktopNotification('AGY', 'linux hello', { force: true, platform: 'linux', env: { DISPLAY: ':0' }, execFileFn: mockExec }), true);
  assert.equal(notifyCalls[1].bin, 'notify-send');
  assert.equal(sendDesktopNotification('AGY', 'headless skip', { force: true, platform: 'linux', env: {}, execFileFn: mockExec }), false);

  // 2. Memory manager POSIX snapshots + macOS launchctl Go env commands
  const goEnv = buildZeroInvasiveGoEnvScript({ goMemLimitMb: 512, goGcPercent: 50 });
  assert.match(goEnv.macEnableCmd, /launchctl setenv GOMEMLIMIT 512MiB/);
  assert.match(goEnv.macDisableCmd, /launchctl unsetenv GOMEMLIMIT/);
  assert.match(goEnv.posixDisableCmd, /unset GOMEMLIMIT/);

  const macVmOut = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               10000.',
    'Pages active:                            200000.',
    'Pages inactive:                           90000.',
    'Pages speculative:                         5000.',
    'Pages purgeable:                          20000.',
  ].join('\n');
  const macAvailMb = parseMacVmStatAvailableMb(macVmOut, 16384);
  assert.ok(macAvailMb > 1800 && macAvailMb < 2100);

  const linuxMem = parseLinuxMeminfo('MemTotal:       16384000 kB\nMemFree:         1024000 kB\nMemAvailable:    8192000 kB\n');
  assert.equal(linuxMem.totalMb, 16000);
  assert.equal(linuxMem.availableMb, 8000);
  assert.equal(linuxMem.loadPct, 50);

  const macSnap = await capturePosixMemorySnapshot([], {
    platform: 'darwin',
    totalmemFn: () => 16 * 1024 * 1024 * 1024,
    freememFn: () => 512 * 1024 * 1024,
    execFileFn: async (bin) => {
      if (bin === '/usr/bin/vm_stat') return { stdout: macVmOut, stderr: '' };
      return {
        stdout: [
          '  101     1 512000 /Applications/Antigravity.app/Contents/MacOS/Antigravity /Applications/Antigravity.app/Contents/MacOS/Antigravity',
          '  102   101 256000 language_server_macos_arm64 /Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm64',
        ].join('\n'),
        stderr: '',
      };
    },
  });
  assert.equal(macSnap.supportedScope, 'full-macos');
  assert.equal(macSnap.processCount, 2);
  assert.equal(macSnap.totalPrivateWsMb, 750);

  // 3. Linux GNOME & KDE proxy detection
  const gnomeProxy = detectLinuxDesktopProxySync({
    env: { DISPLAY: ':0' },
    execFileSyncFn: (_bin, args) => {
      if (args[2] === 'mode') return "'manual'\n";
      if (args[1].endsWith('.https') && args[2] === 'host') return "'127.0.0.1'\n";
      if (args[1].endsWith('.https') && args[2] === 'port') return '7897\n';
      return "''\n";
    },
    readFileSyncFn: () => '',
  });
  assert.equal(gnomeProxy, 'http://127.0.0.1:7897');
  assert.equal(parseKdeKioslavercProxy('[Proxy Settings]\nProxyType=1\nhttpsProxy=127.0.0.1 7890\n'), 'http://127.0.0.1:7890');

  // 4. macOS utun false-positive filter & cross-platform Mihomo rules
  const fakeIfaces = {
    utun0: [{ address: 'fe80::1', family: 'IPv6', internal: false }],
    utun3: [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
  };
  assert.deepEqual(detectLocalTunInterfaces(fakeIfaces, { platform: 'darwin' }), ['utun3']);
  const macMihomo = buildMihomoSplitOverride({ groupName: 'AGY-Gemini', platform: 'darwin' });
  assert.match(macMihomo.jsOverride, /PROCESS-NAME,Antigravity,/);
  assert.match(macMihomo.jsOverride, /language_server_macos_arm64/);
  const linuxMihomo = buildMihomoSplitOverride({ groupName: 'AGY-Gemini', platform: 'linux' });
  assert.match(linuxMihomo.jsOverride, /PROCESS-NAME,antigravity,/);
  assert.match(linuxMihomo.jsOverride, /language_server_linux_x64/);
});

test('headless Linux encrypted file account vault & macOS/Linux CDP launcher generation', async (t) => {
  const tmpDir = makeTmp(t, 'agy-xplat-posix-');
  const paths = resolvePaths({
    appDataDir: path.join(tmpDir, 'appdata'),
    geminiConfigDir: path.join(tmpDir, 'config'),
    pluginDataDir: path.join(tmpDir, 'plugin_data'),
  });

  // 1. Headless Linux without secret-tool automatically enables AES-256-GCM file vault
  const headlessDriver = createPosixAccountDriver(paths, null, {
    platform: 'linux',
    home: tmpDir,
    env: {},
    runSpawn: () => ({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: 1 }),
  });
  assert.equal(headlessDriver.backend, 'linux-encrypted-file');
  assert.equal(headlessDriver.isSupported(), true);
  const sealed = await headlessDriver.protectSecret('secret-token-xyz');
  assert.equal(await headlessDriver.unprotectSecret(sealed), 'secret-token-xyz');
  const sampleCred = JSON.stringify({ token: { refresh_token: '1//headless-rt' }, id_token_email: 'ssh@example.com' });
  await headlessDriver.writeLiveCredential(sampleCred);
  const live = await headlessDriver.readLiveCredential();
  assert.equal(live.found, true);
  assert.equal(live.credJson, sampleCred);
  assert.equal(fs.existsSync(path.join(tmpDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), true);

  // 2. macOS .command & Linux .desktop CDP launcher generation (never touches app.asar)
  const macLauncher = await ensureCdpLauncher(paths, 9333, { platform: 'darwin', homeDir: tmpDir, env: {} });
  assert.match(macLauncher.launchCommand, /open -na ".*Antigravity\.app" --args --remote-debugging-port=9333/);
  assert.ok(macLauncher.launcherCmdPath.endsWith('.command'));
  assert.equal(fs.existsSync(macLauncher.launcherCmdPath), true);

  const linuxLauncher = await ensureCdpLauncher(paths, 9444, {
    platform: 'linux',
    homeDir: tmpDir,
    env: { DISPLAY: ':0' },
  });
  assert.match(linuxLauncher.launchCommand, /--remote-debugging-port=9444/);
  assert.ok(linuxLauncher.shortcutLnkPath.endsWith('.desktop'));
  assert.equal(fs.existsSync(linuxLauncher.shortcutLnkPath), true);
  assert.match(fs.readFileSync(linuxLauncher.shortcutLnkPath, 'utf8'), /\[Desktop Entry\]/);
});

test('GET /api/platform, upgraded /statusline HUD, agym CLI commands, and POSIX CLI shim install', async (t) => {
  const tmpDir = makeTmp(t, 'agy-xplat-cli-');
  const paths = resolvePaths({
    pluginRoot: path.join(tmpDir, 'plugin'),
    appDataDir: path.join(tmpDir, 'appdata'),
    geminiConfigDir: path.join(tmpDir, 'config'),
    pluginDataDir: path.join(tmpDir, 'plugin_data'),
    sidecarDataDir: path.join(tmpDir, 'sidecar_data'),
  });
  fs.mkdirSync(path.dirname(paths.rulesFile), { recursive: true });
  fs.mkdirSync(path.dirname(paths.cacheDbPath), { recursive: true });
  fs.writeFileSync(paths.hooksFile, JSON.stringify({ 'agy-danger-guard': { enabled: false, PreToolUse: [] } }), 'utf8');

  // Seed minimal telemetry_cache.db with a cache drop so `agym usage --drops` & `agym status` work end-to-end
  const db = new DatabaseSync(paths.cacheDbPath);
  const nowMs = Date.now();
  db.exec(`
    CREATE TABLE scan_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE step_ledger (
      conv_id TEXT, step_index INTEGER, step_type TEXT, created_at_ms INTEGER,
      model TEXT, upstream_model TEXT, requested_model_label TEXT,
      input_tokens INTEGER, cache_read_tokens INTEGER, output_tokens INTEGER,
      tool_calls_count INTEGER, content_chars INTEGER, thinking_chars INTEGER,
      duration_ms INTEGER, status TEXT, error_text TEXT, ttft_ms INTEGER, thinking_tokens INTEGER,
      PRIMARY KEY (conv_id, step_index)
    );
    CREATE TABLE conv_latest_metrics (
      conv_id TEXT PRIMARY KEY,
      latest_model TEXT,
      latest_upstream_model TEXT,
      latest_requested_model TEXT,
      latest_requested_label TEXT,
      latest_model_at_ms INTEGER NOT NULL DEFAULT 0,
      latest_context_tokens INTEGER NOT NULL DEFAULT 0,
      latest_uncached_input INTEGER NOT NULL DEFAULT 0,
      latest_cache_read INTEGER NOT NULL DEFAULT 0,
      latest_output_tokens INTEGER NOT NULL DEFAULT 0,
      user_chars_total INTEGER NOT NULL DEFAULT 0,
      tool_chars_total INTEGER NOT NULL DEFAULT 0,
      latest_speed_tok_s REAL,
      avg_speed_tok_s REAL,
      speed_source TEXT,
      speed_at_ms INTEGER NOT NULL DEFAULT 0,
      last_step_at_ms INTEGER NOT NULL DEFAULT 0
    );
  `);
  const ins = db.prepare(`INSERT INTO step_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run('c1', 1, 'PLANNER_RESPONSE', nowMs - 60_000, 'gemini-4-neon-xhigh', 'gemini-4-neon', 'Gemini 4 Neon (XHigh)', 3000, 97000, 500, 1, 200, 100, 1500, 'DONE', '', 300, 100);
  ins.run('c1', 2, 'PLANNER_RESPONSE', nowMs - 30_000, 'gemini-4-neon-high', 'gemini-4-neon', 'Gemini 4 Neon (High)', 101000, 0, 500, 1, 200, 100, 1500, 'DONE', '', 500, 100);
  db.prepare(`INSERT INTO conv_latest_metrics VALUES ('c1','gemini-4-neon-high','gemini-4-neon','gemini-4-neon-high','Gemini 4 Neon (High)',?,101500,101000,0,500,100,100,80,80,'step',?,?)`).run(nowMs - 30_000, nowMs - 30_000, nowMs - 30_000);
  db.close();

  // 1. /api/platform route
  const storage = createStorage(paths);
  const routes = createMonitorHandlers({ paths, storage });
  const plat = await routes.get('GET /api/platform')({});
  assert.equal(plat.ok, true);
  assert.equal(typeof plat.osFamily, 'string');
  assert.equal(typeof plat.supportsCdp, 'boolean');

  // 2. Upgraded /statusline bridge outputs model + Ctx% + Cache% + 5h/7d quota
  await installOfficialStatusLineHook(paths);
  const slOut = execFileSync(process.execPath, [paths.officialStatusLineScriptFile], {
    input: JSON.stringify({
      model: { id: 'gemini-4-neon-control' },
      context_window: {
        total_input_tokens: 120000,
        total_output_tokens: 4500,
        context_window_size: 200000,
        current_usage: { input_tokens: 10000, cache_read_input_tokens: 90000 },
      },
      quota: {
        'gemini-5h': { remaining_fraction: 0.84, reset_in_seconds: 7200 },
        'gemini-weekly': { remaining_fraction: 0.62, reset_in_seconds: 400000 },
      },
    }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.match(slOut, /g4-neon/);
  assert.match(slOut, /Ctx: 50%/);
  assert.match(slOut, /Cache: 90%/);
  assert.match(slOut, /5h: 84\.0%/);

  // 3. `agym` CLI commands
  const overrides = {
    pluginRoot: paths.pluginRoot,
    appDataDir: paths.appDataDir,
    geminiConfigDir: paths.geminiConfigDir,
    pluginDataDir: paths.pluginDataDir,
    sidecarDataDir: paths.sidecarDataDir,
    cacheDbPath: paths.cacheDbPath,
    rulesFile: paths.rulesFile,
    hooksFile: paths.hooksFile,
  };

  const outStatus = makeBufStream();
  assert.equal(await runCli(['status', '--json'], { pathsOverrides: overrides, stdout: outStatus, isTTY: false }), 0);
  const statusJson = JSON.parse(outStatus.read());
  assert.equal(statusJson.today.calls, 2);

  const outDrops = makeBufStream();
  assert.equal(await runCli(['usage', '--range', '7d', '--drops'], { pathsOverrides: overrides, stdout: outDrops, isTTY: false }), 0);
  assert.match(outDrops.read(), /切换档位/);

  const outBoostOn = makeBufStream();
  assert.equal(await runCli(['boost', 'on', 'dangerGuard', '--json'], { pathsOverrides: overrides, stdout: outBoostOn, isTTY: false }), 0);
  assert.equal(JSON.parse(outBoostOn.read()).enabled, true);

  const outWatch = makeBufStream();
  assert.equal(await runCli(['watch', '--once'], { pathsOverrides: overrides, stdout: outWatch, isTTY: false }), 0);
  assert.match(outWatch.read(), /AGY 控制台/);

  const outCdpMac = makeBufStream();
  assert.equal(await runCli(['cdp', '--port', '9333'], { pathsOverrides: overrides, platform: 'darwin', env: {}, stdout: outCdpMac, isTTY: false }), 0);
  assert.match(outCdpMac.read(), /--remote-debugging-port=9333/);

  const outAccounts = makeBufStream();
  assert.equal(await runCli(['accounts', 'list', '--json'], { pathsOverrides: overrides, stdout: outAccounts, isTTY: false }), 0);
  const accJson = JSON.parse(outAccounts.read());
  assert.equal(accJson.ok, true);
  assert.equal(typeof accJson.driverBackend, 'string');

  // 3b. Standalone `agym web` HTTP server works without sidecar_sdk or host env vars
  const webPaths = resolvePaths({
    appDataDir: paths.appDataDir,
    geminiConfigDir: paths.geminiConfigDir,
    pluginDataDir: paths.pluginDataDir,
    sidecarDataDir: paths.sidecarDataDir,
  });
  const webSrv = await startStandaloneWebServer({ paths: webPaths, storage, port: 0, host: '127.0.0.1' });
  t.after(() => webSrv.close());
  const homeRes = await fetch(webSrv.url);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.match(homeHtml, /<!doctype html>/i);
  const bundleRes = await fetch(`${webSrv.url}bundle.js`);
  assert.equal(bundleRes.status, 200);
  const platRes = await fetch(`${webSrv.url}api/platform`);
  assert.equal(platRes.status, 200);
  const platBody = await platRes.json();
  assert.equal(platBody.ok, true);

  // 3c. Windows PowerShell 5.1 regression guard for output_slim_hook (must never emit quoted "node")
  const prevPluginDirEnv = process.env.AGY_MONITOR_PLUGIN_DATA_DIR;
  process.env.AGY_MONITOR_PLUGIN_DATA_DIR = paths.pluginDataDir;
  let slimRes;
  try {
    slimRes = processOutputSlimHook(
      {
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
        conversationId: 'conv-test',
      },
      { forceEnabled: true },
    );
  } finally {
    if (prevPluginDirEnv === undefined) delete process.env.AGY_MONITOR_PLUGIN_DATA_DIR;
    else process.env.AGY_MONITOR_PLUGIN_DATA_DIR = prevPluginDirEnv;
  }
  assert.equal(slimRes.decision, 'allow');
  if (process.platform === 'win32') {
    assert.ok(slimRes.overwrite?.CommandLine?.startsWith('node "'), 'Win32 must emit unquoted node for PS 5.1');
  }

  // 3d. Headless Linux encrypted-file switch transaction via switch_worker.mjs (skipRelaunch: true)
  const hlTmp = makeTmp(t, 'agy-hl-worker-');
  const hlPaths = resolvePaths({
    appDataDir: path.join(hlTmp, 'appdata'),
    geminiConfigDir: path.join(hlTmp, 'config'),
    pluginDataDir: path.join(hlTmp, 'plugin_data'),
  });
  const hlDriver = createPosixAccountDriver(hlPaths, null, {
    platform: 'linux',
    home: hlTmp,
    env: {},
    runSpawn: () => ({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: 1 }),
  });
  const hlTargetCred = JSON.stringify({
    token: { refresh_token: '1//switched-rt', access_token: 'ya29.test' },
    id_token_email: 'target@example.com',
  });
  const sealedHlPayload = await hlDriver.protectSecret(JSON.stringify({ credJson: hlTargetCred }));
  const hlPayloadFile = path.join(hlPaths.accountsDir, 'hl_payload.dat');
  fs.mkdirSync(path.dirname(hlPayloadFile), { recursive: true });
  fs.writeFileSync(hlPayloadFile, sealedHlPayload, 'utf8');
  const hlTxFile = path.join(hlPaths.accountsDir, 'hl_tx.json');
  fs.writeFileSync(
    hlTxFile,
    JSON.stringify({
      id: 'tx_hl_1',
      mode: 'switch',
      driverBackend: 'linux-encrypted-file',
      headlessKeyPath: hlDriver.getHeadlessKeyPath(),
      skipRelaunch: true,
      targetEmail: 'target@example.com',
      geminiDir: path.join(hlTmp, '.gemini'),
      payloadFile: hlPayloadFile,
      antigravityExe: '',
    }),
    'utf8',
  );
  const hlTxRes = await runSwitchTransaction(hlTxFile, {
    platform: 'linux',
    home: hlTmp,
    env: {},
    settleMs: 0,
    runSpawn: () => ({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: 1 }),
  });
  assert.equal(hlTxRes.ok, true);
  assert.equal(hlTxRes.skippedRelaunch, true);
  assert.equal(hlTxRes.tx.stage, 'done');
  assert.equal(
    fs.readFileSync(path.join(hlTmp, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8').trim(),
    hlTargetCred,
  );

  // 4. Installer CLI shim creation in isolated cliBinDir
  const installTarget = path.join(tmpDir, 'installed-plugin');
  const binDir = path.join(tmpDir, 'local-bin');
  const instRes = await installPlugin({
    targetDir: installTarget,
    skipBackdropCompile: true,
    cliBinDir: binDir,
    pathsOverrides: {
      appDataDir: path.join(tmpDir, 'inst-app'),
      geminiConfigDir: path.join(tmpDir, 'inst-cfg'),
      pluginDataDir: path.join(tmpDir, 'inst-pdata'),
    },
    silent: true,
  });
  assert.equal(instRes.ok, true);
  assert.equal(fs.existsSync(path.join(binDir, 'agym')), true);
  assert.equal(fs.existsSync(path.join(binDir, 'agy-monitor')), true);
});
