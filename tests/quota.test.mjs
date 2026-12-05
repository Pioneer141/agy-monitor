import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import {
  callRetrieveUserQuotaSummary,
  createQuotaClient,
  extractTierFromUserStatus,
  inspectOfficialStatusLine,
  installOfficialStatusLineHook,
  normalizeQuotaSummary,
  normalizeStatusLineQuota,
  parseLsAddress,
  readStatusLineQuotaFile,
  uninstallOfficialStatusLineHook,
} from '../sidecars/agy_monitor/backend/quota.mjs';

const OFFICIAL_SAMPLE_PAYLOAD = {
  response: {
    groups: [
      {
        displayName: 'Gemini 4 Argon',
        description: 'For paid Pro plans, Argon quota is separate.',
        buckets: [
          {
            bucketId: 'gemini-argon-wtu-weekly',
            displayName: 'Gemini 4 Argon Weekly Limit',
            description: 'You have used some of your weekly limit, it will fully refresh in 6 days, 11 hours.',
            window: 'weekly',
            remainingFraction: 0.99977106,
            resetTime: '2026-11-28T12:23:36Z',
          },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B',
        buckets: [
          {
            bucketId: '3p-weekly',
            displayName: 'Weekly Limit Remaining',
            description: 'You have used some of your weekly limit, it will fully refresh in 3 days, 2 hours.',
            window: 'weekly',
            remainingFraction: 0.2681544,
            resetTime: '2026-11-25T02:43:23Z',
          },
          {
            bucketId: '3p-5h',
            displayName: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 1,
            resetTime: '2026-11-22T05:38:07Z',
          },
        ],
      },
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Gemini 3.8 Flash',
        buckets: [
          {
            bucketId: 'gemini-weekly',
            displayName: 'Weekly Limit Remaining',
            description: 'You have used some of your weekly limit, it will fully refresh in 6 days, 8 hours.',
            window: 'weekly',
            remainingFraction: 0.6098353,
            resetTime: '2026-11-28T08:51:12Z',
          },
          {
            bucketId: 'gemini-5h',
            displayName: 'Five Hour Limit Remaining',
            description: 'You have used some of your 5-hour limit, it will fully refresh in 4 hours, 51 minutes.',
            window: '5h',
            remainingFraction: 0.91942465,
            resetTime: '2026-11-22T05:29:46Z',
          },
        ],
      },
    ],
    description: 'Within each group, models share a weekly limit and a 5-hour limit.',
  },
};

test('parseLsAddress accepts loopback forms and rejects non-loopback hosts', () => {
  assert.deepEqual(parseLsAddress('localhost:61464'), {
    protocol: 'http',
    hostname: 'localhost',
    port: 61464,
  });
  assert.deepEqual(parseLsAddress('https://127.0.0.1:61463'), {
    protocol: 'https',
    hostname: '127.0.0.1',
    port: 61463,
  });
  assert.deepEqual(parseLsAddress('http://[::1]:55123'), {
    protocol: 'http',
    hostname: '::1',
    port: 55123,
  });

  // SSRF / non-loopback rejection
  assert.equal(parseLsAddress('https://evil.example.com:443'), null);
  assert.equal(parseLsAddress('192.168.1.10:61464'), null);
  assert.equal(parseLsAddress('ftp://127.0.0.1:61464'), null);
  assert.equal(parseLsAddress(''), null);
});

test('normalizeQuotaSummary orders Gemini -> GPT&Claude, drops legacy Argon pool, and preserves bucket semantics', () => {
  const nowMs = Date.parse('2026-11-22T00:38:31Z');
  const res = normalizeQuotaSummary(OFFICIAL_SAMPLE_PAYLOAD, nowMs);

  assert.equal(res.ok, true);
  assert.equal(res.available, true);
  assert.deepEqual(
    res.groups.map((g) => g.label),
    ['Gemini', 'GPT&Claude'],
  );

  const [gemini, gptClaude] = res.groups;
  assert.equal(gemini.fiveHour.remainingPct, 92);
  assert.equal(gemini.fiveHour.isFull, false);
  assert.equal(gemini.weekly.remainingPct, 61);
  assert.equal(gemini.weekly.isFull, false);

  assert.equal(gptClaude.fiveHour.remainingPct, 100);
  assert.equal(gptClaude.fiveHour.isFull, true);
  assert.equal(gptClaude.weekly.remainingPct, 27);
  assert.equal(gptClaude.weekly.isFull, false);
});

test('callRetrieveUserQuotaSummary and createQuotaClient handle live HTTP, caching, and stale fallback', async (t) => {
  let reqCount = 0;
  let shouldFail = false;
  let lastHeaderToken = '';
  let lastPath = '';

  const server = http.createServer((req, res) => {
    reqCount += 1;
    lastHeaderToken = String(req.headers['x-codeium-csrf-token'] || '');
    lastPath = String(req.url || '');
    if (shouldFail) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unavailable', message: 'backend unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(OFFICIAL_SAMPLE_PAYLOAD));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  let fakeNow = Date.parse('2026-11-22T00:38:31Z');
  const client = createQuotaClient({
    env: {
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-test',
    },
    ttlMs: 30_000,
    minForceIntervalMs: 2_500,
    fetcher: callRetrieveUserQuotaSummary,
    userStatusFetcher: null,
    now: () => fakeNow,
  });

  const first = await client.getQuotaSummary();
  assert.equal(first.ok, true);
  assert.equal(first.stale, false);
  assert.equal(reqCount, 1);
  assert.equal(lastHeaderToken, 'csrf-secret-test');
  assert.equal(lastPath, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary');

  // Within TTL -> returns cache without hitting server
  fakeNow += 10_000;
  const second = await client.getQuotaSummary();
  assert.equal(reqCount, 1);
  assert.equal(second.groups.length, 2);

  // Force refresh after minForceIntervalMs hits server and handles failure via stale cache
  shouldFail = true;
  fakeNow += 5_000;
  const staleRes = await client.getQuotaSummary({ force: true });
  assert.equal(reqCount, 2);
  assert.equal(staleRes.ok, true);
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.groups.length, 2);

  // Missing env degrades cleanly without throwing
  const emptyClient = createQuotaClient({ env: {} });
  const unavail = await emptyClient.getQuotaSummary();
  assert.equal(unavail.ok, false);
  assert.equal(unavail.available, false);
  assert.equal(unavail.code, 'env_unavailable');
});

test('official CLI statusLine bridge, priority over local LS RPC, and hard-stop when disabled', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-sl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const paths = resolvePaths({
    pluginRoot: path.join(root, 'plugin'),
    appDataDir: path.join(root, 'agy'),
    geminiConfigDir: path.join(root, 'cfg'),
  });

  // 1. Install official CLI statusLine bridge into isolated settings.json
  const before = inspectOfficialStatusLine(paths);
  assert.equal(before.configured, false);

  const installed = await installOfficialStatusLineHook(paths);
  assert.equal(installed.ok, true);
  assert.equal(installed.statusLine.configured, true);
  assert.equal(fs.existsSync(paths.officialStatusLineScriptFile), true);
  assert.equal(fs.existsSync(paths.antigravityCliSettingsFile), true);
  const cliSettings = JSON.parse(fs.readFileSync(paths.antigravityCliSettingsFile, 'utf8'));
  assert.equal(cliSettings.statusLine.type, 'command');
  assert.ok(cliSettings.statusLine.command.includes('agy_statusline_bridge.mjs'));

  // 2. Execute the real bridge script with official Antigravity CLI statusLine stdin JSON
  const sampleStatusLineInput = {
    email: 'official-cli@gmail.com',
    plan_tier: 'Pro',
    quota: {
      'gemini-5h': {
        remaining_fraction: 0.84,
        reset_time: '2026-11-26T20:00:00Z',
        reset_in_seconds: 7200,
        disabled: false,
      },
      'gemini-weekly': {
        remaining_fraction: 0.62,
        reset_time: '2026-12-01T12:00:00Z',
        reset_in_seconds: 400000,
        disabled: false,
      },
      '3p-5h': {
        remaining_fraction: 1.0,
        reset_time: '2026-11-26T21:00:00Z',
        reset_in_seconds: 10800,
        disabled: false,
      },
      '3p-weekly': {
        remaining_fraction: 0.45,
        reset_time: '2026-11-30T08:00:00Z',
        reset_in_seconds: 300000,
        disabled: false,
      },
    },
  };
  const stdout = execFileSync(process.execPath, [paths.officialStatusLineScriptFile], {
    input: JSON.stringify(sampleStatusLineInput),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ok(stdout.includes('5h: 84.0%'));
  assert.ok(stdout.includes('7d: 62.0%'));
  assert.equal(fs.existsSync(paths.officialStatusLineQuotaFile), true);

  const normalized = normalizeStatusLineQuota(sampleStatusLineInput, Date.now());
  assert.equal(normalized.ok, true);
  assert.equal(normalized.source, 'official_statusline');
  assert.equal(normalized.groups[0].key, 'gemini');
  assert.equal(normalized.groups[0].fiveHour.remainingPct, 84);
  assert.equal(normalized.groups[1].key, 'gpt_claude');
  assert.equal(normalized.groups[1].weekly.remainingPct, 45);

  const snapshot = readStatusLineQuotaFile(paths.officialStatusLineQuotaFile);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.source, 'official_statusline');

  // 3. When fresh statusLine snapshot exists, createQuotaClient uses it with ZERO RPC calls
  let rpcCalls = 0;
  let quotaEnabled = true;
  const client = createQuotaClient({
    paths,
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19998',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-unused',
    },
    isEnabled: () => quotaEnabled,
    fetcher: async () => {
      rpcCalls += 1;
      return OFFICIAL_SAMPLE_PAYLOAD;
    },
  });

  const fromSl = await client.getQuotaSummary({ force: true });
  assert.equal(fromSl.ok, true);
  assert.equal(fromSl.source, 'official_statusline');
  assert.equal(rpcCalls, 0, 'Fresh official statusLine snapshot must avoid extra RPC calls');
  const compOn = client.getComplianceStatus();
  assert.equal(compOn.directCloudCodeBlocked, true);
  assert.equal(compOn.activeSource, 'official_statusline');
  assert.equal(compOn.statusLine.fresh, true);

  // 4. Hard-stop when disabled: zero RPC calls, zero statusLine reads, disabled=true
  quotaEnabled = false;
  const disabledRes = await client.getQuotaSummary({ force: true });
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.disabled, true);
  assert.equal(disabledRes.code, 'quota_disabled');
  assert.equal(rpcCalls, 0);
  assert.equal(client.getComplianceStatus().activeSource, 'disabled');

  // 5. Uninstall cleans settings.json cleanly
  const removed = await uninstallOfficialStatusLineHook(paths);
  assert.equal(removed.ok, true);
  assert.equal(removed.statusLine.configured, false);
  const afterSettings = JSON.parse(fs.readFileSync(paths.antigravityCliSettingsFile, 'utf8'));
  assert.equal(afterSettings.statusLine, undefined);
});

test('extractTierFromUserStatus prefers userTier over generic planInfo.planName and createQuotaClient attaches tier safely', async () => {
  const tier = extractTierFromUserStatus({
    userStatus: {
      email: 'ProUser@Gmail.com',
      planStatus: { planInfo: { teamsTier: 'TEAMS_TIER_PRO', planName: 'Pro' } },
      userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra', description: 'Google AI Ultra' },
    },
  });
  assert.equal(tier?.planTier, 'Google AI Ultra');
  assert.equal(tier?.rawTierId, 'g1-ultra-tier');
  assert.equal(tier?.userEmail, 'prouser@gmail.com');

  const client = createQuotaClient({
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-tier',
    },
    fetcher: async () => OFFICIAL_SAMPLE_PAYLOAD,
    userStatusFetcher: async () => ({
      userStatus: {
        email: 'Ultra@Gmail.com',
        userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra 20x' },
      },
    }),
  });
  const res = await client.getQuotaSummary({ force: true });
  assert.equal(res.ok, true);
  assert.equal(res.planTier, 'Google AI Ultra 20x');
  assert.equal(res.userEmail, 'ultra@gmail.com');
  assert.equal(client.getCachedUserEmail(), 'ultra@gmail.com');

  // Optional userStatusFetcher errors must never break quota retrieval
  const resilientClient = createQuotaClient({
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-tier',
    },
    fetcher: async () => OFFICIAL_SAMPLE_PAYLOAD,
    userStatusFetcher: async () => {
      throw new Error('GetUserStatus unavailable');
    },
  });
  const okRes = await resilientClient.getQuotaSummary({ force: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.groups.length, 2);
});

test('createQuotaClient caches GetUserStatus, backs off during idle without self-lock, and applies error backoff', async () => {
  const startNow = Date.parse('2026-11-29T10:00:00Z');
  let fakeNow = startNow;
  let quotaCalls = 0;
  let statusCalls = 0;
  let shouldFailQuota = false;
  const freshQuotaPayload = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          {
            bucketId: 'gemini-5h',
            remainingFraction: 0.85,
            resetTime: new Date(startNow + 2 * 3600_000).toISOString(),
          },
        ],
      },
    ],
  };

  const client = createQuotaClient({
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:20001',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-throttle-test',
    },
    ttlMs: 120_000,
    idleAfterMs: 5 * 60_000,
    idleTtlMs: 10 * 60_000,
    userStatusTtlMs: 30 * 60_000,
    userStatusRetryMs: 5 * 60_000,
    errorBackoffBaseMs: 30_000,
    errorBackoffMaxMs: 5 * 60_000,
    minForceIntervalMs: 5_000,
    now: () => fakeNow,
    fetcher: async () => {
      quotaCalls += 1;
      if (shouldFailQuota) {
        throw new Error('LS temporarily unreachable');
      }
      return freshQuotaPayload;
    },
    userStatusFetcher: async () => {
      statusCalls += 1;
      return {
        userStatus: {
          userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        },
      };
    },
  });

  // 1. Initial call fetches both RetrieveUserQuotaSummary and GetUserStatus once
  const r1 = await client.getQuotaSummary({ force: false });
  assert.equal(r1.ok, true);
  assert.equal(r1.planTier, 'Google AI Pro');
  assert.equal(quotaCalls, 1);
  assert.equal(statusCalls, 1);

  // 2. Subsequent active refresh (2.5m later) AND forced token-activity refresh reuse cached GetUserStatus
  fakeNow += 150_000;
  const r2 = await client.getQuotaSummary({ force: false });
  assert.equal(r2.planTier, 'Google AI Pro');
  assert.equal(quotaCalls, 2);
  assert.equal(statusCalls, 1, 'GetUserStatus must be cached across normal quota polls');

  fakeNow += 10_000;
  const r3 = await client.getQuotaSummary({ force: true });
  assert.equal(r3.planTier, 'Google AI Pro');
  assert.equal(quotaCalls, 3);
  assert.equal(statusCalls, 1, 'Routine force refresh (e.g. token activity) must reuse cached tier');

  // Explicit refreshTier: true re-fetches GetUserStatus (e.g. manual click or account capture)
  fakeNow += 10_000;
  await client.getQuotaSummary({ force: true, refreshTier: true });
  assert.equal(quotaCalls, 4);
  assert.equal(statusCalls, 2);

  // 3. Idle backoff without anti-idle self-lock:
  // Advance 6 min (> 5m idleAfterMs) -> enters idle mode (10m idleTtlMs).
  // Repeated passive polls at +6m and +8m MUST NOT fetch and MUST NOT reset idle timer.
  fakeNow += 6 * 60_000;
  assert.equal(client.getThrottleState().isIdle, true);
  assert.equal(client.getThrottleState().effectiveTtlMs, 10 * 60_000);
  await client.getQuotaSummary({ force: false });
  assert.equal(quotaCalls, 4, 'Passive poll at 6m idle must hit 10m idle TTL cache');

  fakeNow += 2 * 60_000; // total 8m since last fetch, still < 10m idleTtlMs
  assert.equal(client.getThrottleState().isIdle, true);
  await client.getQuotaSummary({ force: false });
  assert.equal(quotaCalls, 4, 'Repeated passive polls must NOT self-lock out of idle backoff');

  // Genuine activity notification immediately restores active 2m TTL
  client.notifyActivity(fakeNow);
  assert.equal(client.getThrottleState().isIdle, false);
  assert.equal(client.getThrottleState().effectiveTtlMs, 120_000);
  await client.getQuotaSummary({ force: false });
  assert.equal(quotaCalls, 5, 'Genuine activity immediately restores active TTL refresh');
  assert.equal(statusCalls, 2, 'GetUserStatus still cached within 30m TTL');

  // 4. Error exponential backoff prevents hammering dead LS on passive polls
  client.clearCache();
  shouldFailQuota = true;
  fakeNow += 10_000;
  const err1 = await client.getQuotaSummary({ force: false });
  assert.equal(err1.ok, false);
  assert.equal(quotaCalls, 6);

  // 10s later (< 30s backoff) passive poll returns cached error with 0 RPC
  fakeNow += 10_000;
  const errBackoff = await client.getQuotaSummary({ force: false });
  assert.equal(errBackoff.ok, false);
  assert.equal(quotaCalls, 6, 'Passive poll within error backoff must not hit LS');

  // Manual force: true bypasses error backoff after minForceIntervalMs and recovers when LS is back
  shouldFailQuota = false;
  const recovered = await client.getQuotaSummary({ force: true });
  assert.equal(recovered.ok, true);
  assert.equal(quotaCalls, 7);
  assert.equal(statusCalls, 3, 'clearCache invalidated tier cache so recovery fetches tier once');
  assert.equal(client.getThrottleState().consecutiveErrors, 0);
});
