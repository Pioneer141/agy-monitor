import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  parseGenMetadataRecord,
  parseStepMetadataTiming,
  readConvDbStepTelemetry,
  scanOnce,
} from '../sidecars/agy_monitor/backend/scan_worker.mjs';
import {
  SAFETY_AUDIT_MODEL_ID,
  estimateSafetyAuditCostUsd,
  queryBatchConvHudMetrics,
  queryRequestLogs,
  queryTelemetrySnapshot,
  queryUsageHeatmap,
} from '../sidecars/agy_monitor/backend/telemetry.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.resolve(__dirname, '../sidecars/agy_monitor/backend/scan_worker.mjs');

function createWorkerFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-idx-'));
  const brainDir = path.join(root, 'brain');
  const cacheDbPath = path.join(root, 'data', 'telemetry_cache.db');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(path.dirname(cacheDbPath), { recursive: true });

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, brainDir, cacheDbPath };
}

function writeConvLines(brainDir, convId, rawText) {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(filePath, rawText, 'utf8');
  return filePath;
}

test('scanOnce handles incremental byte-offset, incomplete trailing line, duplicate step_index, checkpoint, and truncation', async (t) => {
  const { brainDir, cacheDbPath } = createWorkerFixture(t);
  const convId = 'conv-worker-1';

  const line0 = JSON.stringify({
    step_index: 0,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'STREAMING',
    created_at: '2026-11-18T10:00:00Z',
    model: 'gemini-4-hydrogen-xhigh',
    input_tokens: 1000,
    cache_read_tokens: 0,
    output_tokens: 20,
  });
  const line0Done = JSON.stringify({
    step_index: 0,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-18T10:00:02Z',
    model: 'gemini-4-hydrogen-xhigh',
    input_tokens: 1000,
    cache_read_tokens: 0,
    output_tokens: 120,
  });
  const line1Partial = '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",';
  const line1Rest = '"created_at":"2026-11-18T10:00:05Z","model":"gemini-4-hydrogen-xhigh","input_tokens":500,"cache_read_tokens":1050,"output_tokens":80}\n';

  // 1. Initial write with duplicate step_index=0 plus a half-written trailing line WITHOUT newline
  const transcriptPath = writeConvLines(brainDir, convId, `${line0}\n${line0Done}\n${line1Partial}`);
  const pass1 = await scanOnce(brainDir, cacheDbPath);
  assert.equal(pass1.etagChanged, true);
  assert.equal(pass1.updatedFiles, 1);

  let db = new DatabaseSync(cacheDbPath, { readOnly: true });
  let steps = db.prepare('SELECT * FROM step_ledger WHERE conv_id = ? ORDER BY step_index').all(convId);
  let wm = db.prepare('SELECT * FROM session_watermarks WHERE conv_id = ?').get(convId);
  db.close();

  assert.equal(steps.length, 1, 'duplicate step_index=0 must be deduplicated into 1 ledger row');
  assert.equal(steps[0].output_tokens, 120, 'latest DONE row output must win without summing STREAMING row');
  assert.equal(wm.byte_offset, Buffer.byteLength(`${line0}\n${line0Done}\n`, 'utf8'));

  // 2. Finish trailing line with newline -> incremental scan picks up step_index=1 cleanly
  fs.appendFileSync(transcriptPath, line1Rest, 'utf8');
  const pass2 = await scanOnce(brainDir, cacheDbPath);
  assert.equal(pass2.etagChanged, true);

  db = new DatabaseSync(cacheDbPath, { readOnly: true });
  steps = db.prepare('SELECT * FROM step_ledger WHERE conv_id = ? ORDER BY step_index').all(convId);
  db.close();
  assert.equal(steps.length, 2);
  assert.equal(steps[1].output_tokens, 80);

  // 3. CHECKPOINT compacts active context size without wiping earlier step burn records
  const checkpointLine = JSON.stringify({
    step_index: 2,
    source: 'SYSTEM',
    type: 'CHECKPOINT',
    status: 'DONE',
    created_at: '2026-11-18T10:01:00Z',
    input_tokens: 900,
    cache_read_tokens: 100,
    output_tokens: 300,
  });
  fs.appendFileSync(transcriptPath, `${checkpointLine}\n`, 'utf8');
  await scanOnce(brainDir, cacheDbPath);

  db = new DatabaseSync(cacheDbPath, { readOnly: true });
  const latestMetrics = db.prepare('SELECT * FROM conv_latest_metrics WHERE conv_id = ?').get(convId);
  wm = db.prepare('SELECT * FROM session_watermarks WHERE conv_id = ?').get(convId);
  const sumRow = db
    .prepare(
      "SELECT SUM(input_tokens + cache_read_tokens + output_tokens) AS total_burn FROM step_ledger WHERE conv_id = ? AND step_type = 'PLANNER_RESPONSE'",
    )
    .get(convId);
  db.close();
  assert.equal(latestMetrics.latest_context_tokens, 1000, 'checkpoint resets current ctx occupancy');
  assert.equal(sumRow.total_burn, 1120 + 1630, 'historical PLANNER_RESPONSE burn stays intact across checkpoint');

  // 4. Truncation / log replacement (size < previous byte_offset) resets old ledger & scans from 0
  const smallerResetLine = JSON.stringify({
    step_index: 0,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-18T11:00:00Z',
    model: 'gemini-3-8-flash',
    input_tokens: 42,
    cache_read_tokens: 0,
    output_tokens: 8,
  });
  fs.writeFileSync(transcriptPath, `${smallerResetLine}\n`, 'utf8');
  assert.ok(fs.statSync(transcriptPath).size < wm.byte_offset);
  await scanOnce(brainDir, cacheDbPath);

  db = new DatabaseSync(cacheDbPath, { readOnly: true });
  steps = db.prepare('SELECT * FROM step_ledger WHERE conv_id = ? ORDER BY step_index').all(convId);
  db.close();
  assert.equal(steps.length, 1);
  assert.equal(steps[0].input_tokens, 42);
  assert.equal(steps[0].model, 'gemini-3-8-flash');
});

test('forked scan_worker process scans on startup, processes IPC rescan, and exits cleanly on shutdown', async (t) => {
  const { brainDir, cacheDbPath } = createWorkerFixture(t);
  const convPath = writeConvLines(
    brainDir,
    'conv-ipc-1',
    `${JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-18T12:00:00Z',
      model: 'gemini-4-argon',
      input_tokens: 300,
      cache_read_tokens: 700,
      output_tokens: 50,
    })}\n`,
  );

  const child = fork(WORKER_SCRIPT, [], {
    env: {
      ...process.env,
      AGY_MONITOR_BRAIN_DIR: brainDir,
      AGY_MONITOR_CACHE_DB: cacheDbPath,
      AGY_MONITOR_SCAN_INTERVAL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  t.after(() => {
    if (!child.killed) {
      child.kill();
    }
  });

  const messages = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('scan_worker IPC timeout')), 8000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('message', (msg) => {
      messages.push(msg);
      if (messages.length === 1 && msg?.type === 'updated') {
        fs.appendFileSync(
          convPath,
          `${JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-11-18T12:00:10Z',
            model: 'gemini-4-argon',
            input_tokens: 100,
            cache_read_tokens: 950,
            output_tokens: 25,
          })}\n`,
          'utf8',
        );
        child.send({ type: 'rescan' });
      } else if (messages.length >= 2 && msg?.type === 'updated') {
        child.send({ type: 'shutdown' });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      assert.equal(code, 0);
      resolve();
    });
  });

  assert.equal(messages.length, 2);
  assert.equal(messages[0].type, 'updated');
  assert.equal(messages[1].type, 'updated');
  assert.equal(messages[1].newSteps, 1);
  assert.notEqual(messages[0].etag, messages[1].etag);
});

function encodeVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function encodeLenField(fieldNum, payloadBuf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payloadBuf.length), payloadBuf]);
}

function encodeTimestamp(sec, nanos = 0) {
  const parts = [encodeVarint((1 << 3) | 0), encodeVarint(sec)];
  if (nanos > 0) {
    parts.push(encodeVarint((2 << 3) | 0), encodeVarint(nanos));
  }
  return Buffer.concat(parts);
}

test('extracts exact TTFT and total duration (including final text turn) from conversations SQLite metadata', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  const convId = 'conv-exact-timing';

  const t0Sec = 1795335900;
  // Direct f1/f6/f7 timing test + corrupt buffer safety
  const directMeta = Buffer.concat([
    encodeLenField(1, encodeTimestamp(t0Sec, 100_000_000)),
    encodeLenField(6, encodeTimestamp(t0Sec + 5, 450_000_000)),
    encodeLenField(7, encodeTimestamp(t0Sec + 18, 940_000_000)),
  ]);
  const parsedDirect = parseStepMetadataTiming(directMeta);
  assert.equal(parsedDirect.ttftMs, 5350);
  assert.equal(parsedDirect.durationMs, 18840);
  assert.equal(parseStepMetadataTiming(Buffer.from([0xff, 0xff, 0xff])), null);

  // Write transcript with a tool step AND a final pure-text reply (tool_calls = 0)
  const lines = [
    JSON.stringify({
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0Sec * 1000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1000,
      cache_read_tokens: 99000,
      output_tokens: 500,
      tool_calls: [{ name: 'read_file' }],
    }),
    JSON.stringify({
      step_index: 11,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date((t0Sec + 11) * 1000).toISOString(),
      content: 'file contents',
    }),
    JSON.stringify({
      step_index: 12,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date((t0Sec + 20) * 1000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1200,
      cache_read_tokens: 99800,
      output_tokens: 1676,
    }),
  ].join('\n') + '\n';
  writeConvLines(brainDir, convId, lines);

  // First scan WITHOUT conversations/<convId>.db (simulates legacy cache before backfill)
  await scanOnce(brainDir, cacheDbPath);
  let logs = await queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: '30d',
    nowMs: (t0Sec + 60) * 1000,
  });
  assert.equal(logs.items.length, 2);
  // Top row (step 12, pure text reply) had no next tool step -> durationMs/ttftMs null before conv db exists
  assert.equal(logs.items[0].stepIndex, 12);
  assert.equal(logs.items[0].ttftMs, null);
  assert.equal(logs.items[0].durationMs, null);

  // Now create conversations/<convId>.db with exact protobuf timings for BOTH step 10 and final step 12
  const convDbPath = path.join(conversationsDir, `${convId}.db`);
  const convDb = new DatabaseSync(convDbPath);
  convDb.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)`);
  const step10Meta = Buffer.concat([
    encodeLenField(1, encodeTimestamp(t0Sec, 0)),
    encodeLenField(6, encodeTimestamp(t0Sec + 8, 850_000_000)),
    encodeLenField(7, encodeTimestamp(t0Sec + 11, 860_000_000)),
  ]);
  const step12Meta = Buffer.concat([
    encodeLenField(1, encodeTimestamp(t0Sec + 20, 0)),
    encodeLenField(6, encodeTimestamp(t0Sec + 25, 350_000_000)),
    encodeLenField(7, encodeTimestamp(t0Sec + 38, 840_000_000)),
  ]);
  convDb.prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`).run(10, step10Meta);
  convDb.prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`).run(12, step12Meta);
  convDb.close();

  // Re-run scanOnce without modifying transcript.jsonl -> one-time backfill must populate BOTH rows!
  await scanOnce(brainDir, cacheDbPath);
  logs = await queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: '30d',
    nowMs: (t0Sec + 60) * 1000,
  });
  assert.equal(logs.items.length, 2);
  assert.equal(logs.items[0].stepIndex, 12);
  assert.equal(logs.items[0].ttftMs, 5350);
  assert.equal(logs.items[0].durationMs, 18840);
  assert.equal(logs.items[0].tokPerSec, 89.0);

  assert.equal(logs.items[1].stepIndex, 10);
  assert.equal(logs.items[1].ttftMs, 8850);
  assert.equal(logs.items[1].durationMs, 11860);
  assert.equal(logs.items[1].tokPerSec, 42.2);

  // Verify conv_latest_metrics also upgraded to exact speed from final step 12
  const cacheDb = new DatabaseSync(cacheDbPath, { readOnly: true });
  const latest = cacheDb.prepare(`SELECT latest_speed_tok_s, speed_source FROM conv_latest_metrics WHERE conv_id = ?`).get(convId);
  cacheDb.close();
  assert.equal(latest.latest_speed_tok_s, 89.0);
  assert.equal(latest.speed_source, 'conv_db_exact');
});

function encodeStrField(fieldNum, str) {
  return encodeLenField(fieldNum, Buffer.from(str, 'utf8'));
}

function encodeVarintField(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function encodeGenMetadataBlob({ stepIndices = [], responseModel = '', displayLabel = '', responseId = '' }) {
  const chatParts = [];
  if (responseId) {
    chatParts.push(encodeLenField(4, encodeStrField(11, responseId)));
  }
  if (responseModel) {
    chatParts.push(encodeStrField(19, responseModel));
  }
  if (displayLabel) {
    chatParts.push(encodeStrField(21, displayLabel));
  }
  const topParts = [];
  if (stepIndices.length > 0) {
    topParts.push(encodeLenField(2, Buffer.concat(stepIndices.map((n) => encodeVarint(n)))));
  }
  topParts.push(encodeLenField(1, Buffer.concat(chatParts)));
  return Buffer.concat(topParts);
}

function encodeStepMetaWithGenLink(sec, genIdx, responseId = '') {
  const parts = [encodeLenField(1, encodeTimestamp(sec, 0))];
  if (responseId) {
    parts.push(encodeLenField(9, encodeStrField(11, responseId)));
  }
  if (genIdx != null) {
    parts.push(encodeLenField(20, encodeVarintField(3, genIdx)));
  }
  return Buffer.concat(parts);
}

test('extracts authoritative upstream responseModel from gen_metadata.#1.#19 and avoids false downgrade against stale defaultModel', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gen-model-'));
  const pluginRoot = path.join(root, 'plugin');
  const appDataDir = path.join(root, 'antigravity');
  const geminiConfigDir = path.join(root, 'config');
  const conversationsDir = path.join(appDataDir, 'conversations');
  fs.mkdirSync(path.join(pluginRoot, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const paths = resolvePaths({ pluginRoot, appDataDir, geminiConfigDir });
  const storage = createStorage(paths);
  // User's plugin defaultModel is stale (Hydrogen XHigh), while user intentionally picked Gemini 3.8 Flash in Antigravity
  await storage.updatePrefs({ defaultModel: { id: 'gemini-4-hydrogen-xhigh', tier: 'Extra' } });

  const convFlash = 'conv-flash-real';
  const convDowngraded = 'conv-true-downgrade';
  const t0Sec = 1795423000;

  // Verify direct protobuf record parser
  const sampleBlob = encodeGenMetadataBlob({
    stepIndices: [10, 11],
    responseModel: 'gemini-3.8-flash-n',
    displayLabel: 'Gemini 3.8 Flash (High)',
    responseId: 'resp-10',
  });
  const parsedSample = parseGenMetadataRecord(sampleBlob);
  assert.equal(parsedSample.responseModel, 'gemini-3.8-flash-n');
  assert.equal(parsedSample.displayLabel, 'Gemini 3.8 Flash (High)');
  assert.equal(parsedSample.responseId, 'resp-10');
  assert.deepEqual(parsedSample.stepIndices, [10, 11]);

  // 1. Normal Gemini 3.8 Flash conversation: step 10 has #19='gemini-3.8-flash-n', step 12 is a continuation turn omitting #19
  writeConvLines(
    paths.brainDir,
    convFlash,
    [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0Sec * 1000).toISOString(),
        model: 'gemini-3.8-flash-high',
        input_tokens: 2200,
        cache_read_tokens: 46000,
        output_tokens: 1400,
      }),
      JSON.stringify({
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0Sec + 25) * 1000).toISOString(),
        model: 'gemini-3.8-flash-high',
        input_tokens: 1200,
        cache_read_tokens: 48000,
        output_tokens: 600,
      }),
    ].join('\n') + '\n',
  );

  const flashDb = new DatabaseSync(path.join(conversationsDir, `${convFlash}.db`));
  flashDb.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
  `);
  flashDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(10, encodeStepMetaWithGenLink(t0Sec, 0, 'resp-10'));
  flashDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(12, encodeStepMetaWithGenLink(t0Sec + 25, 1, 'resp-12'));
  flashDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      0,
      encodeGenMetadataBlob({
        stepIndices: [10],
        responseModel: 'gemini-3.8-flash-n',
        displayLabel: 'Gemini 3.8 Flash (High)',
        responseId: 'resp-10',
      }),
    );
  // Continuation row omits #19 (or carries generic routing label 'gemini-default') while keeping #21 displayLabel
  flashDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      1,
      encodeGenMetadataBlob({
        stepIndices: [12],
        responseModel: 'gemini-default',
        displayLabel: 'Gemini 3.8 Flash (High)',
        responseId: 'resp-12',
      }),
    );
  flashDb.close();

  // 2. Genuine server-side downgrade: requested Neon XHigh, upstream returned gemini-3.8-flash-n
  writeConvLines(
    paths.brainDir,
    convDowngraded,
    `${JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date((t0Sec + 50) * 1000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 3000,
      cache_read_tokens: 10000,
      output_tokens: 400,
    })}\n`,
  );
  const dgDb = new DatabaseSync(path.join(conversationsDir, `${convDowngraded}.db`));
  dgDb.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
  `);
  dgDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(5, encodeStepMetaWithGenLink(t0Sec + 50, 0, 'resp-dg-5'));
  dgDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      0,
      encodeGenMetadataBlob({
        stepIndices: [5],
        responseModel: 'gemini-3.8-flash-n',
        displayLabel: 'Gemini 4 Neon (XHigh)',
        responseId: 'resp-dg-5',
      }),
    );
  dgDb.close();

  await scanOnce(paths.brainDir, paths.telemetryCacheDb, { conversationsDir });

  // Assert Gemini 3.8 Flash turn reports real upstream ID 'gemini-3.8-flash-n' and status 'match'
  const snapFlash = await queryTelemetrySnapshot(paths.telemetryCacheDb, storage, paths, {
    convId: convFlash,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (t0Sec + 120) * 1000,
  });
  assert.equal(snapFlash.runtimeTelemetry.upstreamModelId, 'gemini-3.8-flash-n');
  assert.equal(snapFlash.runtimeTelemetry.upstreamModelStatus, 'match');
  assert.equal(snapFlash.runtimeTelemetry.upstreamModelSource, 'conv_db_gen_metadata');
  assert.equal(snapFlash.runtimeTelemetry.requestedModelId, 'gemini-3.8-flash-high');
  assert.equal(snapFlash.runtimeTelemetry.requestedModelLabel, 'Gemini 3.8 Flash (High)');

  // Request logs preserve requested model and expose upstreamModel on every step (including continuation turn)
  const flashLogs = queryRequestLogs(paths.telemetryCacheDb, {
    scope: 'current',
    convId: convFlash,
    range: '30d',
    nowMs: (t0Sec + 120) * 1000,
  });
  assert.equal(flashLogs.items.length, 2);
  assert.equal(flashLogs.items[0].stepIndex, 12);
  assert.equal(flashLogs.items[0].upstreamModel, 'gemini-3.8-flash-n');
  assert.equal(flashLogs.items[1].stepIndex, 10);
  assert.equal(flashLogs.items[1].upstreamModel, 'gemini-3.8-flash-n');

  // Batch HUD metrics also show real upstream model ID
  const hudList = queryBatchConvHudMetrics(paths.telemetryCacheDb, [{ id: convFlash, title: 'Flash', workspace: '' }]);
  assert.equal(hudList[0].upstreamModelId, 'gemini-3.8-flash-n');

  // Assert genuine server downgrade IS flagged as 'downgrade_suspected'
  const snapDg = await queryTelemetrySnapshot(paths.telemetryCacheDb, storage, paths, {
    convId: convDowngraded,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (t0Sec + 120) * 1000,
  });
  assert.equal(snapDg.runtimeTelemetry.upstreamModelId, 'gemini-3.8-flash-n');
  assert.equal(snapDg.runtimeTelemetry.upstreamModelStatus, 'downgrade_suspected');
});

test('conversation rewind reusing earlier step_index immediately purges dead branch tail and refreshes overwritten upstream_model/timing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-rewind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const pluginRoot = path.join(root, 'plugin');
  const appDataDir = path.join(root, 'agy');
  const geminiConfigDir = path.join(root, 'cfg');
  const conversationsDir = path.join(appDataDir, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });

  const paths = resolvePaths({ pluginRoot, appDataDir, geminiConfigDir });
  const storage = createStorage(paths);

  const convId = 'conv-rewind-branch';
  const logDir = path.join(paths.brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const trPath = path.join(logDir, 'transcript.jsonl');
  const dbPath = path.join(conversationsDir, `${convId}.db`);

  const tOld = 1795500000;
  // Branch 1: ran on gemini-3.8-flash-high up to step_index 2514
  fs.writeFileSync(
    trPath,
    [
      JSON.stringify({
        step_index: 2508,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(tOld * 1000).toISOString(),
        model: 'gemini-3.8-flash-high',
        input_tokens: 1000,
        cache_read_tokens: 50000,
        output_tokens: 116,
      }),
      JSON.stringify({
        step_index: 2514,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((tOld + 60) * 1000).toISOString(),
        model: 'gemini-3.8-flash-high',
        input_tokens: 1200,
        cache_read_tokens: 52000,
        output_tokens: 736,
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const encTimingAndGen = (cSec, fSec, eSec, genIdx) =>
    Buffer.concat([
      encodeLenField(1, encodeTimestamp(cSec, 0)),
      encodeLenField(6, encodeTimestamp(fSec, 0)),
      encodeLenField(7, encodeTimestamp(eSec, 0)),
      encodeLenField(20, encodeVarintField(3, genIdx)),
    ]);

  const cdb = new DatabaseSync(dbPath);
  cdb.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)`);
  cdb.exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)`);
  cdb.prepare(`INSERT INTO steps (idx, step_type, metadata) VALUES (?, 15, ?)`).run(
    2508,
    encTimingAndGen(tOld, tOld + 5, tOld + 6, 1),
  );
  cdb.prepare(`INSERT INTO steps (idx, step_type, metadata) VALUES (?, 15, ?)`).run(
    2514,
    encTimingAndGen(tOld + 60, tOld + 65, tOld + 70, 2),
  );
  cdb.prepare(`INSERT INTO gen_metadata (idx, data) VALUES (?, ?)`).run(
    1,
    encodeGenMetadataBlob({ stepIndices: [2508], responseModel: 'gemini-3.8-flash-n', displayLabel: 'Gemini 3.8 Flash (High)' }),
  );
  cdb.prepare(`INSERT INTO gen_metadata (idx, data) VALUES (?, ?)`).run(
    2,
    encodeGenMetadataBlob({ stepIndices: [2514], responseModel: 'gemini-3.8-flash-n', displayLabel: 'Gemini 3.8 Flash (High)' }),
  );
  cdb.close();

  await scanOnce(paths.brainDir, paths.telemetryCacheDb, { conversationsDir });
  const snap1 = await queryTelemetrySnapshot(paths.telemetryCacheDb, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (tOld + 100) * 1000,
  });
  assert.equal(snap1.runtimeTelemetry.upstreamModelId, 'gemini-3.8-flash-n');

  // Branch 2: user rewinds to step_index 2508 and switches to gemini-4-hydrogen-xhigh (note: 2508 < old 2514!)
  const tNew = tOld + 3600;
  fs.appendFileSync(
    trPath,
    JSON.stringify({
      step_index: 2508,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(tNew * 1000).toISOString(),
      model: 'gemini-4-hydrogen-xhigh',
      input_tokens: 5000,
      cache_read_tokens: 300000,
      output_tokens: 2400,
    }) + '\n',
    'utf8',
  );

  // Antigravity overwrites step 2508 in convDb with the new hydrogen run and removes 2514
  const cdb2 = new DatabaseSync(dbPath);
  cdb2.prepare(`DELETE FROM steps WHERE idx = 2514`).run();
  cdb2.prepare(`REPLACE INTO steps (idx, step_type, metadata) VALUES (?, 15, ?)`).run(
    2508,
    encTimingAndGen(tNew, tNew + 5, tNew + 25, 3),
  );
  cdb2.prepare(`REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)`).run(
    3,
    encodeGenMetadataBlob({ stepIndices: [2508], responseModel: 'gemini-4-hydrogen', displayLabel: 'Gemini 4 Hydrogen (XHigh)' }),
  );
  cdb2.close();

  await scanOnce(paths.brainDir, paths.telemetryCacheDb, { conversationsDir });

  // Immediately on the VERY FIRST tick after rewind (even while step_index 2508 < old 2514):
  // - dead tail step 2514 is purged
  // - overwritten step 2508 clears stale flash-n & timing and picks up gemini-4-hydrogen (2400 / 25s = 96.0 tok/s)
  const snap2 = await queryTelemetrySnapshot(paths.telemetryCacheDb, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (tNew + 60) * 1000,
  });
  assert.equal(snap2.runtimeTelemetry.upstreamModelId, 'gemini-4-hydrogen');
  assert.equal(snap2.runtimeTelemetry.upstreamModelStatus, 'match');
  assert.equal(snap2.runtimeTelemetry.requestedModelLabel, 'Gemini 4 Hydrogen (XHigh)');
  assert.equal(snap2.runtimeTelemetry.latestTokPerSec, 96);

  const logsAfter = queryRequestLogs(paths.telemetryCacheDb, {
    scope: 'current',
    convId,
    range: '30d',
    nowMs: (tNew + 60) * 1000,
  });
  assert.equal(logsAfter.items.length, 1);
  assert.equal(logsAfter.items[0].stepIndex, 2508);
  assert.equal(logsAfter.items[0].upstreamModel, 'gemini-4-hydrogen');
  assert.equal(logsAfter.items[0].durationMs, 25000);
});

test('scan_worker runs cleanly inside node:worker_threads with node:sqlite, handles shrink/rescan, and exits cleanly on shutdown', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });

  const convPath = writeConvLines(
    brainDir,
    'conv-wt-1',
    `${JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-27T02:00:00Z',
      model: 'gemini-4-argon',
      input_tokens: 400,
      cache_read_tokens: 600,
      output_tokens: 40,
    })}\n`,
  );

  const worker = new Worker(WORKER_SCRIPT, {
    execArgv: [],
    workerData: {
      isScanWorker: true,
      brainDir,
      conversationsDir,
      cacheDbPath,
      scanIntervalMs: 0,
    },
  });

  t.after(async () => {
    await worker.terminate().catch(() => {});
  });

  const messages = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker_threads scan_worker timeout')), 8000);
    worker.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    worker.on('message', (msg) => {
      messages.push(msg);
      if (messages.length === 1 && msg?.type === 'updated') {
        worker.postMessage({ type: 'shrink' });
        fs.appendFileSync(
          convPath,
          `${JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-11-27T02:00:10Z',
            model: 'gemini-4-argon',
            input_tokens: 200,
            cache_read_tokens: 900,
            output_tokens: 55,
          })}\n`,
          'utf8',
        );
        worker.postMessage({ type: 'rescan', forceNotify: true });
      } else if (messages.length >= 2 && msg?.type === 'updated') {
        worker.postMessage({ type: 'shutdown' });
      }
    });
    worker.on('exit', (code) => {
      clearTimeout(timer);
      assert.equal(code, 0, 'Worker thread must exit cleanly with code 0');
      resolve();
    });
  });

  assert.equal(messages.length, 2);
  assert.equal(messages[0].type, 'updated');
  assert.equal(messages[1].type, 'updated');
  assert.equal(messages[1].newSteps, 1);
  assert.notEqual(messages[0].etag, messages[1].etag);
});

test('readConvDbStepTelemetry streams gen_metadata via .iterate() on needsFullGenScan fallback', (t) => {
  const { root } = createWorkerFixture(t);
  const dbPath = path.join(root, 'conv-iter-fallback.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  // Step 7 has NO direct genIdx in metadata (forces needsFullGenScan -> .iterate() scan over gen_metadata)
  const t0 = 1795550000;
  db.prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`).run(
    7,
    encodeStepMetaWithGenLink(t0, null, 'resp-iter-7'),
  );
  for (let i = 0; i < 12; i += 1) {
    db.prepare(`INSERT INTO gen_metadata (idx, data) VALUES (?, ?)`).run(
      i,
      encodeGenMetadataBlob({
        stepIndices: [i === 9 ? 7 : 100 + i],
        responseModel: i === 9 ? 'gemini-4-hydrogen-iter' : 'gemini-3.8-flash-n',
        displayLabel: i === 9 ? 'Gemini 4 Hydrogen' : 'Gemini 3.8 Flash',
        responseId: i === 9 ? 'resp-iter-7' : `resp-other-${i}`,
      }),
    );
  }
  db.close();

  const res = readConvDbStepTelemetry(dbPath, [7]);
  assert.equal(res.get(7)?.upstreamModel, 'gemini-4-hydrogen-iter');
  assert.equal(res.get(7)?.requestedModelLabel, 'Gemini 4 Hydrogen');
});

test('CPU/RAM perf optimizations: idle scanOnce skips scan_meta writes & computeDbEtag, and lightHudOnly skips full step_ledger GROUP BY', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const paths = resolvePaths({
    pluginRoot: path.join(root, 'plugin'),
    appDataDir: root,
    geminiConfigDir: path.join(root, 'cfg'),
  });
  paths.telemetryCacheDb = cacheDbPath;
  const storage = createStorage(paths);
  const convId = 'conv-perf-idle-01';
  writeConvLines(
    brainDir,
    convId,
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      model: 'gemini-4-neon',
      input_tokens: 4000,
      cache_read_tokens: 16000,
      output_tokens: 600,
    })}\n`,
  );

  const first = await scanOnce(brainDir, cacheDbPath);
  assert.equal(first.updatedFiles, 1);
  assert.equal(first.etagChanged, true);

  const dbCheck1 = new DatabaseSync(cacheDbPath, { readOnly: true });
  const lastScanBefore = dbCheck1.prepare(`SELECT value FROM scan_meta WHERE key = 'last_scan_ms'`).get()?.value;
  dbCheck1.close();
  assert.ok(lastScanBefore, 'initial scan should record last_scan_ms');

  await new Promise((r) => setTimeout(r, 25));
  const idle = await scanOnce(brainDir, cacheDbPath);
  assert.equal(idle.updatedFiles, 0);
  assert.equal(idle.etagChanged, false);
  assert.equal(idle.etag, first.etag);

  const dbCheck2 = new DatabaseSync(cacheDbPath, { readOnly: true });
  const lastScanAfter = dbCheck2.prepare(`SELECT value FROM scan_meta WHERE key = 'last_scan_ms'`).get()?.value;
  dbCheck2.close();
  assert.equal(lastScanAfter, lastScanBefore, 'idle scan must not write scan_meta or trigger WAL churn');

  const fullSnap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
  });
  const lightSnap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    lightHudOnly: true,
  });
  assert.equal(lightSnap.contextPie.totalUsed, fullSnap.contextPie.totalUsed);
  assert.equal(lightSnap.runtimeTelemetry.cacheHitPct, fullSnap.runtimeTelemetry.cacheHitPct);
  assert.equal(lightSnap.runtimeTelemetry.upstreamModelId, fullSnap.runtimeTelemetry.upstreamModelId);
  assert.equal(lightSnap.availableModelsFromLogs.length, 0, 'lightHudOnly skips full step_ledger model scan');
  assert.equal(lightSnap.tokenUsage.models.length, 0, 'lightHudOnly skips full step_ledger usage GROUP BY');
});

test('tokenUsage and queryRequestLogs group models by upstream model_id (fallback to requested model when absent)', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  const paths = resolvePaths({ appDataDir: root, telemetryCacheDb: cacheDbPath, brainDir });
  const storage = createStorage(paths);

  const convId = 'conv-upstream-group';
  const t0Sec = 1796200000;
  writeConvLines(
    brainDir,
    convId,
    [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0Sec * 1000).toISOString(),
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 500,
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0Sec + 10) * 1000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 500,
        cache_read_tokens: 4500,
        output_tokens: 200,
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0Sec + 20) * 1000).toISOString(),
        model: 'gemini-4-neon-xhigh',
        input_tokens: 2000,
        cache_read_tokens: 18000,
        output_tokens: 400,
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0Sec + 30) * 1000).toISOString(),
        model: 'claude-opus-5-5-medium',
        input_tokens: 300,
        cache_read_tokens: 700,
        output_tokens: 100,
      }),
    ].join('\n') + '\n',
  );

  // Conv DB records real upstream responseModel for steps 1-3 (splitting gemini-4-neon vs gemini-4-neon-control),
  // while step 4 intentionally has no gen_metadata so it falls back to transcript model.
  const convDb = new DatabaseSync(path.join(conversationsDir, `${convId}.db`));
  convDb.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
  `);
  convDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(1, encodeStepMetaWithGenLink(t0Sec, 0, 'resp-u-1'));
  convDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(2, encodeStepMetaWithGenLink(t0Sec + 10, 1, 'resp-u-2'));
  convDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(3, encodeStepMetaWithGenLink(t0Sec + 20, 2, 'resp-u-3'));
  convDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      0,
      encodeGenMetadataBlob({
        stepIndices: [1],
        displayLabel: 'Gemini 4 Neon (XHigh)',
        responseModel: 'gemini-4-neon',
        responseId: 'resp-u-1',
      }),
    );
  convDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      1,
      encodeGenMetadataBlob({
        stepIndices: [2],
        displayLabel: 'Gemini 4 Neon (High)',
        responseModel: 'gemini-4-neon',
        responseId: 'resp-u-2',
      }),
    );
  convDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      2,
      encodeGenMetadataBlob({
        stepIndices: [3],
        displayLabel: 'Gemini 4 Neon (XHigh)',
        responseModel: 'gemini-4-neon-control',
        responseId: 'resp-u-3',
      }),
    );
  convDb.close();

  await scanOnce(brainDir, cacheDbPath, { conversationsDir });

  const snap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (t0Sec + 60) * 1000,
  });

  const byId = new Map(snap.tokenUsage.models.map((m) => [m.model, m]));
  assert.equal(byId.has('gemini-4-neon-xhigh'), false, 'must group by upstream model_id rather than requested effort slug');
  assert.equal(byId.get('gemini-4-neon-control')?.totalTokens, 20400);
  assert.equal(byId.get('gemini-4-neon')?.totalTokens, 10500 + 5200);
  assert.equal(byId.get('claude-opus-5-5-medium')?.totalTokens, 1100);

  const availIds = new Set(snap.availableModelsFromLogs.map((m) => m.id));
  assert.equal(availIds.has('gemini-4-neon-control'), true);
  assert.equal(availIds.has('gemini-4-neon'), true);
  assert.equal(availIds.has('claude-opus-5-5-medium'), true);

  // Request logs align dropdown, filter, and displayed model_id with upstream model_id
  const allLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: '30d',
    nowMs: (t0Sec + 60) * 1000,
  });
  const logModelIds = new Set(allLogs.models.map((m) => m.id));
  assert.equal(logModelIds.has('gemini-4-neon-control'), true);
  assert.equal(logModelIds.has('gemini-4-neon'), true);
  assert.equal(logModelIds.has('claude-opus-5-5-medium'), true);

  const ctrlLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: '30d',
    model: 'gemini-4-neon-control',
    nowMs: (t0Sec + 60) * 1000,
  });
  assert.equal(ctrlLogs.totalCount, 1);
  assert.equal(ctrlLogs.items[0].stepIndex, 3);
  assert.equal(ctrlLogs.items[0].model, 'gemini-4-neon-control');
  assert.equal(ctrlLogs.items[0].requestedModel, 'gemini-4-neon-xhigh');
});

test('safety_audit_ledger: incremental language_server.log parsing, truncation persistence, per-stage pricing, request logs, and heatmap', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const paths = resolvePaths({
    pluginRoot: path.join(root, 'plugin'),
    appDataDir: root,
    geminiConfigDir: path.join(root, 'cfg'),
  });
  paths.telemetryCacheDb = cacheDbPath;
  const storage = createStorage(paths);

  const now = new Date();
  const baseMs = now.getTime() - 120_000;
  const convId = 'conv-safety-audit-01';
  writeConvLines(
    brainDir,
    convId,
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(baseMs).toISOString(),
      model: 'gemini-4-neon',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      output_tokens: 500,
      tool_calls: [{ name: 'run_command' }],
    })}\n`,
  );

  const fmtGlogTs = (ms) => {
    const d = new Date(ms);
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}000`;
  };

  const lsLogPath = path.join(root, 'language_server.log');
  const t1 = baseMs + 5_000;
  const t2 = baseMs + 12_000;
  const t3 = baseMs + 20_000;
  const logPart1 = [
    `I${fmtGlogTs(t1)} 101 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${fmtGlogTs(t1 + 10)} 101 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 35000`,
    `I${fmtGlogTs(t1 + 20)} 101 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${fmtGlogTs(t1 + 320)} 101 http_helpers.go:816] ResponseID: audit-resp-s2-pass`,
    `I${fmtGlogTs(t1 + 620)} 101 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 700`,
    `I${fmtGlogTs(t1 + 625)} 101 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, reason: safe`,
    `I${fmtGlogTs(t1 + 630)} 999 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="safe", duration=630ms`,
    // Stage 2 triggered -> escalates to Stage 3 (hydrogen)
    `I${fmtGlogTs(t2)} 102 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${fmtGlogTs(t2 + 10)} 102 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 35000`,
    `I${fmtGlogTs(t2 + 20)} 102 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${fmtGlogTs(t2 + 220)} 102 http_helpers.go:816] ResponseID: audit-resp-s2-trig`,
    `I${fmtGlogTs(t2 + 520)} 102 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 700`,
    `I${fmtGlogTs(t2 + 525)} 102 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, reason: escalate`,
    `I${fmtGlogTs(t2 + 530)} 999 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=true, reason="needs deep review", duration=530ms`,
    `I${fmtGlogTs(t2 + 600)} 103 llm_monitor.go:447] LLM Monitor severe_internal_risks_agy: Starting evaluation`,
    `I${fmtGlogTs(t2 + 610)} 103 llm_monitor.go:758] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 210000`,
    `I${fmtGlogTs(t2 + 620)} 103 llm_monitor.go:861] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)`,
    `I${fmtGlogTs(t2 + 1820)} 103 http_helpers.go:816] ResponseID: audit-resp-s3-pass`,
    `I${fmtGlogTs(t2 + 2420)} 103 llm_monitor.go:874] LLM Monitor severe_internal_risks_agy: LLM response received, length: 1400`,
    `I${fmtGlogTs(t2 + 2425)} 103 llm_monitor.go:928] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, reason: allowed`,
    `I${fmtGlogTs(t2 + 2430)} 999 runner.go:989] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="allowed", duration=1.83s`,
    // Stage 2 HTTP 429 rate-limited failure
    `I${fmtGlogTs(t3)} 104 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${fmtGlogTs(t3 + 10)} 104 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 14000`,
    `I${fmtGlogTs(t3 + 20)} 104 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `E${fmtGlogTs(t3 + 120)} 104 llm_monitor.go:870] LLM Monitor sir_flash_lite: failed HTTP 429 RESOURCE_EXHAUSTED`,
    '',
  ].join('\n');
  fs.writeFileSync(lsLogPath, logPart1, 'utf8');

  const pass1 = await scanOnce(brainDir, cacheDbPath, { lsLogPath, flushPartial: true });
  assert.equal(pass1.newAuditEvents, 4);

  // Verify Stage 3 costs ~5x Stage 2 per token (hydrogen vs flash-lite)
  const s2Cost = estimateSafetyAuditCostUsd(2, 'MODEL_TIER_FLASH_LITE', 100_000, 1_000);
  const s3Cost = estimateSafetyAuditCostUsd(3, 'gemini-4-hydrogen-sonar', 100_000, 1_000);
  assert.ok(s3Cost > s2Cost * 4.5, `Stage 3 hydrogen cost (${s3Cost}) must be ~5x Stage 2 flash-lite cost (${s2Cost})`);

  // Simulate Antigravity restart / log truncation with a new event -> historical 4 rows MUST survive!
  const t4 = baseMs + 35_000;
  const logAfterRestart = [
    `I${fmtGlogTs(t4)} 201 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${fmtGlogTs(t4 + 10)} 201 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 7000`,
    `I${fmtGlogTs(t4 + 20)} 201 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${fmtGlogTs(t4 + 120)} 201 http_helpers.go:816] ResponseID: audit-resp-after-restart`,
    `I${fmtGlogTs(t4 + 220)} 201 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 350`,
    `I${fmtGlogTs(t4 + 225)} 201 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false`,
    `I${fmtGlogTs(t4 + 230)} 999 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="ok", duration=230ms`,
    '',
  ].join('\n');
  fs.writeFileSync(lsLogPath, logAfterRestart, 'utf8');

  const pass2 = await scanOnce(brainDir, cacheDbPath, { lsLogPath, flushPartial: true });
  assert.equal(pass2.newAuditEvents, 1);

  const snap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: 'today',
    nowMs: baseMs + 60_000,
  });
  const auditModel = snap.tokenUsage.models.find((m) => m.model === SAFETY_AUDIT_MODEL_ID);
  assert.ok(auditModel, 'safety audit virtual model must appear in tokenUsage.models');
  assert.equal(auditModel.isSafetyAudit, true);
  assert.equal(auditModel.isEstimated, true);
  assert.equal(auditModel.auditMeta.calls, 5);
  assert.equal(auditModel.auditMeta.stage2Calls, 4);
  assert.equal(auditModel.auditMeta.stage3Calls, 1);
  assert.equal(auditModel.auditMeta.errorCalls, 1);
  // 35k/3.5 + 35k/3.5 + 210k/3.5 + 14k/3.5 + 7k/3.5 = 10k + 10k + 60k + 4k + 2k = 86,000 input tokens
  // 700/3.5 + 700/3.5 + 1400/3.5 + 0 + 350/3.5 = 200 + 200 + 400 + 0 + 100 = 900 output tokens
  assert.equal(auditModel.uncachedInput, 86_000);
  assert.equal(auditModel.output, 900);
  assert.equal(auditModel.totalTokens, 86_900);
  // Regular model cache hit rate must NOT be diluted by safety audit
  assert.equal(snap.runtimeTelemetry.cacheHitPct, 90);

  // Request logs: all models UNION ALL + filtered strictly to __safety_audit__
  const allLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: 'today',
    nowMs: baseMs + 60_000,
  });
  assert.equal(allLogs.totalCount, 6);
  assert.ok(allLogs.models.some((m) => m.id === SAFETY_AUDIT_MODEL_ID && m.calls === 5));

  const auditOnlyLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: 'today',
    model: SAFETY_AUDIT_MODEL_ID,
    nowMs: baseMs + 60_000,
  });
  assert.equal(auditOnlyLogs.totalCount, 5);
  assert.equal(auditOnlyLogs.summary.errorCount, 1);
  assert.equal(auditOnlyLogs.summary.avgCacheHitPct, null);
  const statusLabels = new Set(auditOnlyLogs.items.map((r) => r.statusLabel));
  assert.equal(statusLabels.has('放行'), true);
  assert.equal(statusLabels.has('升级复审'), true);
  assert.equal(statusLabels.has('429 限流'), true);

  // 53-week heatmap: includes __safety_audit__ in models + filters cleanly
  const hmAll = queryUsageHeatmap(cacheDbPath, { weeks: 4, nowMs: baseMs + 60_000 });
  assert.ok(hmAll.models.some((m) => m.id === SAFETY_AUDIT_MODEL_ID && m.totalTokens === 86_900));
  const hmAudit = queryUsageHeatmap(cacheDbPath, {
    weeks: 4,
    model: SAFETY_AUDIT_MODEL_ID,
    nowMs: baseMs + 60_000,
  });
  assert.equal(hmAudit.summary.totalTokens, 86_900);
  assert.equal(hmAudit.summary.totalCalls, 5);
});
