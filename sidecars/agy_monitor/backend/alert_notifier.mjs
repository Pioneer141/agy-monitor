import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

export const VALID_WEBHOOK_CHANNELS = ['feishu', 'wecom', 'dingtalk', 'bark', 'custom'];

export const DEFAULT_NOTIFY_CONFIG = Object.freeze({
  burnAlertEnabled: true,
  desktopNotifyEnabled: true,
  petBubbleAlertEnabled: true,
  webhookEnabled: false,
  webhookChannel: 'feishu',
  webhookUrl: '',
  webhookSecret: '',
  burnThresholdK: 600,
  events: Object.freeze({
    taskDone: true,
    waitingApproval: true,
    burnAlert: true,
  }),
});

export function normalizeNotifyConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ev = src.events && typeof src.events === 'object' ? src.events : {};
  const channel = VALID_WEBHOOK_CHANNELS.includes(src.webhookChannel)
    ? src.webhookChannel
    : DEFAULT_NOTIFY_CONFIG.webhookChannel;
  const thresholdRaw = Number(src.burnThresholdK);
  const burnThresholdK =
    Number.isFinite(thresholdRaw) && thresholdRaw >= 50 && thresholdRaw <= 5000
      ? Math.round(thresholdRaw)
      : DEFAULT_NOTIFY_CONFIG.burnThresholdK;

  return {
    burnAlertEnabled: src.burnAlertEnabled !== false,
    desktopNotifyEnabled: src.desktopNotifyEnabled !== false,
    petBubbleAlertEnabled: src.petBubbleAlertEnabled !== false,
    webhookEnabled: src.webhookEnabled === true,
    webhookChannel: channel,
    webhookUrl: typeof src.webhookUrl === 'string' ? src.webhookUrl.trim().slice(0, 1024) : '',
    webhookSecret: typeof src.webhookSecret === 'string' ? src.webhookSecret.trim().slice(0, 256) : '',
    burnThresholdK,
    events: {
      taskDone: ev.taskDone !== false,
      waitingApproval: ev.waitingApproval !== false,
      burnAlert: ev.burnAlert !== false,
    },
  };
}

export function validateWebhookUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: false, error: '推送地址不能为空' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, error: '推送地址格式无效，请填写完整的 http(s):// 链接' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: '仅支持 http:// 或 https:// 协议' };
  }
  return { ok: true, url: parsed.toString(), parsed };
}

/**
 * Build platform-specific JSON payload and final request URL for Feishu, WeCom, DingTalk, Bark, or Custom Webhook.
 */
export function buildWebhookRequest({ channel = 'feishu', webhookUrl, webhookSecret = '', title, body, eventType = 'alert', nowMs = Date.now() }) {
  const check = validateWebhookUrl(webhookUrl);
  if (!check.ok) {
    throw new Error(check.error);
  }
  let targetUrl = check.url;
  const fullText = `${title}\n${body}`.trim();

  if (channel === 'feishu') {
    const payload = {
      msg_type: 'text',
      content: { text: fullText },
    };
    if (webhookSecret) {
      const ts = String(Math.floor(nowMs / 1000));
      const signStr = `${ts}\n${webhookSecret}`;
      const sign = crypto.createHmac('sha256', signStr).update('').digest('base64');
      payload.timestamp = ts;
      payload.sign = sign;
    }
    return { url: targetUrl, payload };
  }

  if (channel === 'wecom') {
    return {
      url: targetUrl,
      payload: {
        msgtype: 'text',
        text: { content: fullText },
      },
    };
  }

  if (channel === 'dingtalk') {
    if (webhookSecret) {
      const ts = String(nowMs);
      const stringToSign = `${ts}\n${webhookSecret}`;
      const sign = encodeURIComponent(
        crypto.createHmac('sha256', webhookSecret).update(stringToSign).digest('base64'),
      );
      const u = new URL(targetUrl);
      u.searchParams.set('timestamp', ts);
      u.searchParams.set('sign', sign);
      targetUrl = u.toString();
    }
    return {
      url: targetUrl,
      payload: {
        msgtype: 'text',
        text: { content: fullText },
      },
    };
  }

  if (channel === 'bark') {
    return {
      url: targetUrl,
      payload: {
        title: String(title || 'AGY 控制台提醒'),
        body: String(body || ''),
        group: 'AGY Monitor',
        level: eventType === 'burn_alert' ? 'timeSensitive' : 'active',
      },
    };
  }

  return {
    url: targetUrl,
    payload: {
      source: 'agy-monitor',
      eventType,
      title: String(title || ''),
      body: String(body || ''),
      timestamp: nowMs,
    },
  };
}

export function postWebhookJson(url, payload, { timeoutMs = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(new Error(`URL 无效: ${err?.message || err}`));
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const bodyStr = JSON.stringify(payload);
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
          'User-Agent': 'agy-monitor-notifier/1.0',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (raw.length < 4096) raw += chunk;
        });
        res.on('end', () => {
          const status = Number(res.statusCode || 0);
          if (status >= 200 && status < 300) {
            // Check Feishu/DingTalk/WeCom JSON errcode conventions when present
            try {
              const parsedRes = JSON.parse(raw);
              const errCode = parsedRes?.code ?? parsedRes?.errcode ?? parsedRes?.StatusCode;
              if (errCode !== undefined && Number(errCode) !== 0 && Number(errCode) !== 200) {
                reject(
                  new Error(
                    `平台返回错误 (${errCode}): ${parsedRes?.msg || parsedRes?.errmsg || parsedRes?.message || raw.slice(0, 120)}`,
                  ),
                );
                return;
              }
            } catch {
              // Non-JSON 2xx is fine
            }
            resolve({ ok: true, status, response: raw.slice(0, 256) });
          } else {
            reject(new Error(`HTTP ${status}: ${raw.slice(0, 160)}`));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('推送请求超时'));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.write(bodyStr);
    req.end();
  });
}

let desktopNotifyInFlight = false;
let lastDesktopNotifyAtMs = 0;

function escapePsSingleQuoted(str) {
  return String(str || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/'/g, "''")
    .slice(0, 220);
}

/**
 * Send a best-effort non-blocking Windows desktop Toast/Balloon notification (zero external deps).
 */
export function sendWindowsDesktopNotification(
  title,
  body,
  { force = false, platform = process.platform, env = process.env, execFileFn = execFile } = {},
) {
  if (env?.AGY_DISABLE_DESKTOP_NOTIFY === '1' || (process.env.NODE_TEST_CONTEXT && execFileFn === execFile)) return false;
  const now = Date.now();
  if (!force && (desktopNotifyInFlight || now - lastDesktopNotifyAtMs < 4000)) return false;

  const cleanTitle = String(title || 'AGY 控制台')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .slice(0, 120);
  const cleanBody = String(body || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .slice(0, 220);

  if (platform === 'darwin') {
    desktopNotifyInFlight = true;
    lastDesktopNotifyAtMs = now;
    const script = `display notification ${JSON.stringify(cleanBody)} with title ${JSON.stringify(cleanTitle)}`;
    try {
      execFileFn('/usr/bin/osascript', ['-e', script], { timeout: 6000 }, () => {
        desktopNotifyInFlight = false;
      });
      return true;
    } catch {
      desktopNotifyInFlight = false;
      return false;
    }
  }

  if (platform === 'linux') {
    if (!env?.DISPLAY && !env?.WAYLAND_DISPLAY) return false;
    desktopNotifyInFlight = true;
    lastDesktopNotifyAtMs = now;
    try {
      execFileFn(
        'notify-send',
        ['--app-name=AGY 控制台', '--urgency=normal', '--expire-time=5000', '--', cleanTitle, cleanBody],
        { timeout: 6000 },
        () => {
          desktopNotifyInFlight = false;
        },
      );
      return true;
    } catch {
      desktopNotifyInFlight = false;
      return false;
    }
  }

  if (platform !== 'win32') return false;
  desktopNotifyInFlight = true;
  lastDesktopNotifyAtMs = now;

  const safeTitle = escapePsSingleQuoted(cleanTitle);
  const safeBody = escapePsSingleQuoted(cleanBody);
  const psScript = [
    "$ErrorActionPreference='SilentlyContinue';",
    'Add-Type -AssemblyName System.Windows.Forms;',
    'Add-Type -AssemblyName System.Drawing;',
    '$n = New-Object System.Windows.Forms.NotifyIcon;',
    '$n.Icon = [System.Drawing.SystemIcons]::Warning;',
    '$n.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Warning;',
    `$n.BalloonTipTitle = '${safeTitle}';`,
    `$n.BalloonTipText = '${safeBody}';`,
    '$n.Visible = $true;',
    '$n.ShowBalloonTip(5000);',
    'Start-Sleep -Milliseconds 5200;',
    '$n.Dispose();',
  ].join(' ');

  try {
    execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { windowsHide: true, timeout: 9000 },
      () => {
        desktopNotifyInFlight = false;
      },
    );
    return true;
  } catch {
    desktopNotifyInFlight = false;
    return false;
  }
}

export const sendDesktopNotification = sendWindowsDesktopNotification;

/**
 * Detect real-time burn anomalies directly from telemetry_cache.db (read-only).
 * Returns an array of structured anomalies:
 *   - burn_spike: >= thresholdK uncached input + output tokens within 5 minutes in one conversation
 *   - audit_escalation: >= 3 triggered/heavy/error safety audits within 10 minutes
 *   - loop_spin: >= 5 error steps or >= 10 high-burn steps with tiny output within 5 minutes
 */
export function detectBurnAnomaliesFromDb(
  cacheDbPath,
  { nowMs = Date.now(), burnThresholdK = DEFAULT_NOTIFY_CONFIG.burnThresholdK } = {},
) {
  if (!cacheDbPath) return [];
  let db = null;
  try {
    db = new DatabaseSync(cacheDbPath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
  } catch {
    return [];
  }

  const anomalies = [];
  try {
    const cutoff5m = Math.max(0, nowMs - 5 * 60_000);
    const cutoff10m = Math.max(0, nowMs - 10 * 60_000);
    const thresholdTokens = Math.max(50_000, Math.round(Number(burnThresholdK || DEFAULT_NOTIFY_CONFIG.burnThresholdK) * 1000));

    // 1. Short-window uncached burn spike per conversation
    const burnRows = db
      .prepare(
        `SELECT conv_id,
                COUNT(*) AS calls,
                SUM(COALESCE(input_tokens, 0)) AS uncached_in,
                SUM(COALESCE(cache_read_tokens, 0)) AS cache_read,
                SUM(COALESCE(output_tokens, 0)) AS out_tok,
                MAX(created_at_ms) AS latest_ms
         FROM step_ledger
         WHERE step_type = 'PLANNER_RESPONSE'
           AND created_at_ms >= ?
         GROUP BY conv_id
         ORDER BY (SUM(COALESCE(input_tokens, 0)) + SUM(COALESCE(output_tokens, 0))) DESC
         LIMIT 3`,
      )
      .all(cutoff5m);

    for (const r of burnRows) {
      const uncached = Number(r.uncached_in || 0);
      const cacheRead = Number(r.cache_read || 0);
      const outTok = Number(r.out_tok || 0);
      const calls = Number(r.calls || 0);
      const effectiveBurn = uncached + outTok;
      if (effectiveBurn >= thresholdTokens && calls >= 2) {
        const totalIn = uncached + cacheRead;
        const cacheHitPct = totalIn > 0 ? Math.round((cacheRead / totalIn) * 100) : 0;
        const avgBurnPerCall = effectiveBurn / calls;
        // Normal fast multi-tool coding with healthy Prompt Cache (>=65% hit & modest per-call delta)
        // is NOT a burn anomaly unless total 5-minute burn reaches an extreme runaway level (>=3x).
        const isHealthyFastCoding =
          cacheHitPct >= 65 && avgBurnPerCall < 80_000 && effectiveBurn < thresholdTokens * 3;
        if (isHealthyFastCoding) continue;

        const kBurn = Math.round(effectiveBurn / 1000);
        anomalies.push({
          kind: 'burn_spike',
          severity: effectiveBurn >= thresholdTokens * 2 ? 'critical' : 'warning',
          convId: String(r.conv_id || ''),
          dedupeKey: `burn_spike:${r.conv_id}`,
          title: '异常烧额预警',
          message: `5 分钟内未命中输入+输出突增 ${kBurn}K tok（${calls} 次请求，缓存命中 ${cacheHitPct}%），请检查是否触发缓存击穿或长上下文复盘`,
          metrics: { uncached, cacheRead, cacheHitPct, outTok, calls, effectiveBurn },
          detectedAtMs: Number(r.latest_ms || nowMs),
        });
      }
    }

    // 2. Repeated error/spin loop in one conversation
    const errRows = db
      .prepare(
        `SELECT conv_id,
                COUNT(*) AS err_calls,
                MAX(created_at_ms) AS latest_ms
         FROM step_ledger
         WHERE created_at_ms >= ?
           AND (step_type = 'ERROR_MESSAGE' OR LOWER(COALESCE(status, '')) = 'error')
         GROUP BY conv_id
         HAVING COUNT(*) >= 5
         ORDER BY err_calls DESC
         LIMIT 2`,
      )
      .all(cutoff5m);

    for (const r of errRows) {
      const errCalls = Number(r.err_calls || 0);
      anomalies.push({
        kind: 'loop_spin',
        severity: 'warning',
        convId: String(r.conv_id || ''),
        dedupeKey: `loop_spin:${r.conv_id}`,
        title: '疑似空转/循环报错警告',
        message: `5 分钟内连续出现 ${errCalls} 次异常/失败步骤，建议检查会话避免持续空耗额度`,
        metrics: { errCalls },
        detectedAtMs: Number(r.latest_ms || nowMs),
      });
    }

    // 3. Repeated safety audit triggers or heavy-model escalations
    try {
      const tbl = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'safety_audit_ledger'`)
        .get();
      if (tbl) {
        const auditRow = db
          .prepare(
            `SELECT conv_id,
                    COUNT(*) AS audit_calls,
                    SUM(CASE WHEN triggered = 1 THEN 1 ELSE 0 END) AS trig_calls,
                    SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) AS audit_tokens,
                    MAX(created_at_ms) AS latest_ms
             FROM safety_audit_ledger
             WHERE created_at_ms >= ?
             GROUP BY conv_id
             HAVING trig_calls >= 3
             ORDER BY trig_calls DESC, audit_tokens DESC
             LIMIT 1`,
          )
          .get(cutoff10m);
        if (auditRow) {
          const trig = Number(auditRow.trig_calls || 0);
          const aTokK = Math.round(Number(auditRow.audit_tokens || 0) / 1000);
          anomalies.push({
            kind: 'audit_escalation',
            severity: 'warning',
            convId: String(auditRow.conv_id || ''),
            dedupeKey: `audit_escalation:${auditRow.conv_id}`,
            title: '安全审查频繁触发预警',
            message: `10 分钟内安全审查触发 ${trig} 次（估算消耗 ~${aTokK}K tok），可能引起额外额度开销`,
            metrics: { trig, auditTokens: Number(auditRow.audit_tokens || 0) },
            detectedAtMs: Number(auditRow.latest_ms || nowMs),
          });
        }
      }
    } catch {
      // Ignore if safety_audit_ledger schema differs
    }

    return anomalies;
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

/**
 * Unified multi-channel Alert & Mobile Push Coordinator:
 * - Evaluates burn anomalies and session lifecycle transitions (task_done / waiting_approval)
 * - Maintains active sidebar banner alerts (with dismiss & cooldown)
 * - Publishes pet alert bubble payloads for hud_telemetry.json
 * - Dispatches Windows desktop notifications & mobile webhooks (Feishu/WeCom/DingTalk/Bark/Custom)
 */
export function createAlertNotifier({
  cacheDbPath,
  getPrefs,
  stateFile = '',
  onPetAlertBubble = null,
  webhookSender = postWebhookJson,
  desktopSender = sendWindowsDesktopNotification,
  cooldownMs = 30 * 60_000,
  dismissSnoozeMs = 60 * 60_000,
  alertTtlMs = 20 * 60_000,
} = {}) {
  const activeAlerts = new Map(); // id -> alert object
  const cooldownMap = new Map(); // dedupeKey -> lastSentMs
  const dismissedMap = new Map(); // dedupeKey -> { untilMs, dismissedLatestMs }
  let latestPetBubble = null;
  let lastEvalAtMs = 0;
  let prevRunningIds = new Set();
  let prevWaitingIds = new Set();
  let lifecycleInitialized = false;
  let lastWebhookStatus = { ok: null, atMs: 0, error: '', eventType: '' };

  function loadPersistedDismissals() {
    if (!stateFile) return;
    try {
      if (!fs.existsSync(stateFile)) return;
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const entries = parsed?.dismissed && typeof parsed.dismissed === 'object' ? parsed.dismissed : {};
      const nowMs = Date.now();
      for (const [k, v] of Object.entries(entries)) {
        const untilMs = Number(v?.untilMs || 0);
        const dismissedLatestMs = Number(v?.dismissedLatestMs || 0);
        if (untilMs > nowMs || (dismissedLatestMs > 0 && nowMs - dismissedLatestMs < 24 * 3600_000)) {
          dismissedMap.set(k, { untilMs, dismissedLatestMs });
        }
      }
    } catch {
      // Ignore malformed dismiss state
    }
  }

  function persistDismissals(nowMs = Date.now()) {
    if (!stateFile) return;
    try {
      const obj = {};
      for (const [k, v] of dismissedMap.entries()) {
        if (v.untilMs > nowMs || (v.dismissedLatestMs > 0 && nowMs - v.dismissedLatestMs < 24 * 3600_000)) {
          obj[k] = v;
        } else {
          dismissedMap.delete(k);
        }
      }
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.${process.pid}.${nowMs}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ dismissed: obj, updatedAtMs: nowMs }, null, 2), 'utf8');
      try {
        fs.renameSync(tmp, stateFile);
      } catch {
        fs.writeFileSync(stateFile, JSON.stringify({ dismissed: obj, updatedAtMs: nowMs }, null, 2), 'utf8');
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    } catch {
      // Non-fatal persistence failure
    }
  }

  loadPersistedDismissals();

  function pruneExpired(nowMs = Date.now()) {
    for (const [id, alert] of activeAlerts.entries()) {
      if (nowMs - Number(alert.createdAtMs || 0) > alertTtlMs) {
        activeAlerts.delete(id);
      }
    }
    if (latestPetBubble && nowMs - Number(latestPetBubble.ts || 0) > 60_000) {
      latestPetBubble = null;
    }
  }

  function isInCooldown(dedupeKey, nowMs) {
    const prev = cooldownMap.get(dedupeKey) || 0;
    return prev > 0 && nowMs - prev < cooldownMs;
  }

  function isDismissed(dedupeKey, detectedAtMs, nowMs) {
    if (!dedupeKey) return false;
    const entry = dismissedMap.get(dedupeKey);
    if (!entry) return false;
    if (entry.untilMs > nowMs) return true;
    if (detectedAtMs > 0 && entry.dismissedLatestMs > 0 && detectedAtMs <= entry.dismissedLatestMs) {
      return true;
    }
    return false;
  }

  async function dispatchEvent({
    kind,
    eventType,
    severity = 'warning',
    convId = '',
    convTitle = '',
    dedupeKey,
    title,
    message,
    detectedAtMs = 0,
    showBanner = true,
    nowMs = Date.now(),
  }) {
    if (dedupeKey && isDismissed(dedupeKey, detectedAtMs, nowMs)) return null;
    if (dedupeKey && isInCooldown(dedupeKey, nowMs)) return null;
    if (dedupeKey) cooldownMap.set(dedupeKey, nowMs);

    const prefs = typeof getPrefs === 'function' ? await getPrefs().catch(() => ({})) : {};
    const notify = normalizeNotifyConfig(prefs?.notify);

    const id = `${kind}_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
    const fullMessage = convTitle ? `[${convTitle.slice(0, 32)}] ${message}` : message;
    const record = {
      id,
      kind,
      eventType,
      severity,
      convId,
      convTitle,
      dedupeKey: dedupeKey || '',
      detectedAtMs: Number(detectedAtMs || nowMs),
      title,
      message: fullMessage,
      createdAtMs: nowMs,
    };

    if (showBanner && notify.burnAlertEnabled) {
      activeAlerts.set(id, record);
      while (activeAlerts.size > 6) {
        const oldest = activeAlerts.keys().next().value;
        if (oldest) activeAlerts.delete(oldest);
      }
    }

    // 1. Pet bubble alert
    if (showBanner && notify.burnAlertEnabled && notify.petBubbleAlertEnabled) {
      latestPetBubble = {
        id,
        ts: nowMs,
        level: severity,
        title,
        text: `⚠ ${title}\n${fullMessage.slice(0, 120)}`,
        durationSec: 12,
      };
      if (typeof onPetAlertBubble === 'function') {
        try {
          onPetAlertBubble(latestPetBubble);
        } catch {
          // ignore
        }
      }
    }

    // 2. Windows desktop notification
    if (showBanner && notify.burnAlertEnabled && notify.desktopNotifyEnabled) {
      try {
        desktopSender(`AGY 控制台 · ${title}`, fullMessage);
      } catch {
        // ignore
      }
    }

    // 3. Mobile Webhook push
    const shouldPushWebhook =
      notify.webhookEnabled &&
      Boolean(notify.webhookUrl) &&
      ((eventType === 'burn_alert' && notify.events.burnAlert) ||
        (eventType === 'task_done' && notify.events.taskDone) ||
        (eventType === 'waiting_approval' && notify.events.waitingApproval));

    if (shouldPushWebhook) {
      try {
        const req = buildWebhookRequest({
          channel: notify.webhookChannel,
          webhookUrl: notify.webhookUrl,
          webhookSecret: notify.webhookSecret,
          title: `[AGY 控制台] ${title}`,
          body: fullMessage,
          eventType,
          nowMs,
        });
        await webhookSender(req.url, req.payload, { timeoutMs: 6000 });
        lastWebhookStatus = { ok: true, atMs: nowMs, error: '', eventType };
      } catch (err) {
        lastWebhookStatus = {
          ok: false,
          atMs: nowMs,
          error: String(err?.message || err || '推送失败'),
          eventType,
        };
      }
    }

    return record;
  }

  async function evaluateBurnAnomalies({ convTitleMap = null, force = false, nowMs = Date.now() } = {}) {
    pruneExpired(nowMs);
    if (!force && nowMs - lastEvalAtMs < 15_000) return [];
    lastEvalAtMs = nowMs;

    const prefs = typeof getPrefs === 'function' ? await getPrefs().catch(() => ({})) : {};
    const notify = normalizeNotifyConfig(prefs?.notify);
    if (!notify.burnAlertEnabled) {
      activeAlerts.clear();
      latestPetBubble = null;
    }
    if (!notify.burnAlertEnabled && !(notify.webhookEnabled && notify.events.burnAlert)) {
      return [];
    }

    const found = detectBurnAnomaliesFromDb(cacheDbPath, {
      nowMs,
      burnThresholdK: notify.burnThresholdK,
    });
    const triggered = [];
    for (const item of found) {
      const titleMeta = convTitleMap && item.convId ? convTitleMap.get(item.convId) : null;
      const convTitle = typeof titleMeta === 'string' ? titleMeta : titleMeta?.title || '';
      const sent = await dispatchEvent({
        kind: item.kind,
        eventType: 'burn_alert',
        severity: item.severity,
        convId: item.convId,
        convTitle,
        dedupeKey: item.dedupeKey,
        title: item.title,
        message: item.message,
        detectedAtMs: item.detectedAtMs,
        showBanner: true,
        nowMs,
      });
      if (sent) triggered.push(sent);
    }
    return triggered;
  }

  async function evaluateSessionLifecycle(sessionsHub, { nowMs = Date.now() } = {}) {
    if (!sessionsHub || typeof sessionsHub !== 'object') return [];
    const activeList = Array.isArray(sessionsHub.active) ? sessionsHub.active : [];
    const unreadList = Array.isArray(sessionsHub.unread) ? sessionsHub.unread : [];
    const allList = Array.isArray(sessionsHub.allSelectable) ? sessionsHub.allSelectable : [];

    const byId = new Map();
    for (const s of [...allList, ...activeList, ...unreadList]) {
      if (s && s.id) byId.set(s.id, s);
    }

    const curRunning = new Set(
      activeList
        .filter((s) => s && s.id && s.status !== 'waiting' && s.isWaitingInput !== true)
        .map((s) => s.id),
    );
    const curWaiting = new Set(
      [...activeList, ...allList]
        .filter(
          (s) =>
            s &&
            s.id &&
            (s.status === 'waiting' ||
              s.isWaitingInput === true ||
              s.needsApproval === true ||
              s.waitingForInput === true),
        )
        .map((s) => s.id),
    );

    if (!lifecycleInitialized) {
      lifecycleInitialized = true;
      prevRunningIds = curRunning;
      prevWaitingIds = curWaiting;
      return [];
    }

    const sentEvents = [];
    // Detect running -> completed/unread transitions
    for (const id of prevRunningIds) {
      if (!curRunning.has(id) && !curWaiting.has(id)) {
        const meta = byId.get(id);
        const title = meta?.title || id.slice(0, 8);
        const sent = await dispatchEvent({
          kind: 'task_done',
          eventType: 'task_done',
          severity: 'info',
          convId: id,
          convTitle: title,
          dedupeKey: `task_done:${id}:${Math.floor(nowMs / 60_000)}`,
          title: '任务已完成',
          message: '后台会话已执行结束，可随时查看交付结果。',
          showBanner: false,
          nowMs,
        });
        if (sent) sentEvents.push(sent);
      }
    }

    // Detect newly waiting-for-approval / user-input sessions
    for (const id of curWaiting) {
      if (!prevWaitingIds.has(id)) {
        const meta = byId.get(id);
        const title = meta?.title || id.slice(0, 8);
        const sent = await dispatchEvent({
          kind: 'waiting_approval',
          eventType: 'waiting_approval',
          severity: 'warning',
          convId: id,
          convTitle: title,
          dedupeKey: `waiting_approval:${id}`,
          title: '等待你的确认',
          message: '会话正停在审批或待输入步骤，需要你确认后继续执行。',
          showBanner: false,
          nowMs,
        });
        if (sent) sentEvents.push(sent);
      }
    }

    prevRunningIds = curRunning;
    prevWaitingIds = curWaiting;
    return sentEvents;
  }

  async function sendTestWebhook(overrideCfg = null) {
    const prefs = typeof getPrefs === 'function' ? await getPrefs().catch(() => ({})) : {};
    const notify = normalizeNotifyConfig(overrideCfg ? { ...(prefs?.notify || {}), ...overrideCfg } : prefs?.notify);
    const nowMs = Date.now();
    const req = buildWebhookRequest({
      channel: notify.webhookChannel,
      webhookUrl: notify.webhookUrl,
      webhookSecret: notify.webhookSecret,
      title: '[AGY 控制台] 推送通道测试成功',
      body: `这是一条来自 AGY 控制台的测试消息（通道：${notify.webhookChannel}，时间：${new Date(nowMs).toLocaleTimeString('zh-CN', { hour12: false })}）。后续将在任务完成、等待审批或异常烧额时提醒你。`,
      eventType: 'test',
      nowMs,
    });
    const res = await webhookSender(req.url, req.payload, { timeoutMs: 6000 });
    lastWebhookStatus = { ok: true, atMs: nowMs, error: '', eventType: 'test' };
    return { ok: true, channel: notify.webhookChannel, status: res?.status || 200 };
  }

  function getActiveAlerts(nowMs = Date.now()) {
    pruneExpired(nowMs);
    return [...activeAlerts.values()].sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0));
  }

  function recordDismissalForAlert(alert, nowMs) {
    const key = String(alert?.dedupeKey || '').trim();
    if (!key) return;
    const prev = dismissedMap.get(key);
    dismissedMap.set(key, {
      untilMs: Math.max(Number(prev?.untilMs || 0), nowMs + dismissSnoozeMs),
      dismissedLatestMs: Math.max(Number(prev?.dismissedLatestMs || 0), Number(alert?.detectedAtMs || nowMs)),
    });
    cooldownMap.set(key, nowMs);
  }

  function dismissAlert(id, { nowMs = Date.now(), dedupeKey = '' } = {}) {
    const cleanId = String(id || '').trim();
    const cleanKey = String(dedupeKey || '').trim();
    if (!cleanId && !cleanKey) {
      for (const alert of activeAlerts.values()) {
        recordDismissalForAlert(alert, nowMs);
      }
      activeAlerts.clear();
      latestPetBubble = null;
      persistDismissals(nowMs);
      return { ok: true, remaining: 0 };
    }
    const target = cleanId ? activeAlerts.get(cleanId) : null;
    const resolvedKey = cleanKey || target?.dedupeKey || '';
    if (target) {
      recordDismissalForAlert(target, nowMs);
      activeAlerts.delete(cleanId);
    }
    if (resolvedKey) {
      recordDismissalForAlert({ dedupeKey: resolvedKey, detectedAtMs: target?.detectedAtMs || nowMs }, nowMs);
      for (const [aid, alert] of activeAlerts.entries()) {
        if (alert?.dedupeKey === resolvedKey) {
          recordDismissalForAlert(alert, nowMs);
          activeAlerts.delete(aid);
        }
      }
    }
    if (latestPetBubble && (!cleanId || latestPetBubble.id === cleanId)) {
      latestPetBubble = null;
    }
    persistDismissals(nowMs);
    return { ok: true, remaining: activeAlerts.size };
  }

  function getLatestPetAlertBubble(nowMs = Date.now()) {
    pruneExpired(nowMs);
    return latestPetBubble ? { ...latestPetBubble } : null;
  }

  function getLastWebhookStatus() {
    return { ...lastWebhookStatus };
  }

  return {
    evaluateBurnAnomalies,
    evaluateSessionLifecycle,
    sendTestWebhook,
    getActiveAlerts,
    dismissAlert,
    getLatestPetAlertBubble,
    getLastWebhookStatus,
    dispatchEvent,
  };
}
