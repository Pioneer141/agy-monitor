/**
 * Gemini Network Optimizer & Diagnostics for AGY Console (`agy-monitor`).
 *
 * Designed specifically for China / proxy network environments while strictly
 * respecting fixed-IP / account-warming users and zero-MITM safety:
 *
 *  1. Node policy is strictly opt-in:
 *     - `follow` (DEFAULT): NEVER switches proxy nodes (protects fixed IP / account warming).
 *     - `auto`: ONLY manages an isolated AI/Gemini Clash/Mihomo policy group (never touches
 *       foreground primary/global groups) with >=30min pin cooldown to prevent frequent IP hops.
 *  2. Zero-MITM, zero-credential H2/TLS Tunnel Warm Keep-Alive (`warmKeepAlive`):
 *     - Keeps the upstream proxy DNS cache, encrypted proxy tunnel & TCP cwnd warm via
 *       lightweight 8-byte HTTP/2 PING frames every 25s (below typical 30-60s NAT timeouts),
 *       without ever changing exit IP, decrypting traffic, or attaching user credentials.
 *  3. 3-Round Outlier-Trimmed Network Checkup (`runGeminiNetworkCheckup`):
 *     - Measures 3 rounds of HTTP/2 cold, HTTP/1.1 cold, and warm keep-alive TTFB to
 *       `daily-cloudcode-pa.googleapis.com:443`, drops clear outliers, computes trimmed mean,
 *       detects TUN + system proxy double-wrapping, compares H1 vs H2 jitter, and breaks down
 *       historical real request TTFT from `telemetry_cache.db`.
 *  4. One-click Mihomo / Clash Verge Rev split-routing override generator so Antigravity &
 *     Gemini traffic can use a dedicated node without affecting any foreground apps.
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteJson } from './paths.mjs';
import {
  DEFAULT_PROBE_HOST,
  DEFAULT_PROBE_PORT,
  normalizeProxyUrl,
  resolveEffectiveProxySpec,
} from './proxy_manager.mjs';

export const GEMINI_NET_NODE_MODES = Object.freeze(['follow', 'auto']);

export const DEFAULT_GEMINI_NET_CONFIG = Object.freeze({
  nodeMode: 'follow',
  disableQuic: true,
  warmKeepAlive: true,
  warmIntervalSec: 25,
  clashControllerUrl: '',
  clashSecret: '',
  clashGroupName: '',
  pinCooldownMin: 30,
});

const CLASH_SCAN_PORTS = Object.freeze([9090, 9097, 9091, 9999]);
const AI_GROUP_ALLOW_RE = /(?:^|[^a-z])(ai|gemini|google|openai|chatgpt|claude|bard|aigc|agy[-_]?gemini)(?:$|[^a-z])/i;
const FOREGROUND_GROUP_DENY_RE = /^(?:global|proxy|direct|reject|select|auto|fallback|url-test|节点选择|自动选择|故障转移|负载均衡|漏网之鱼|全球直连|全球拦截|流媒体|油管|奈飞|游戏|youtube|netflix|spotify|telegram|steam)$/i;
const TUN_IFACE_RE = /(?:mihomo|clash|sing[-_]?box|wintun|utun|meta|verge|nekobox|v2ray|tun\d)/i;

export const SECONDARY_GEMINI_HOST = 'generativelanguage.googleapis.com';
const POLLUTED_GEO_CODES = new Set(['CN', 'HK', 'MO']);
const RESTRICTED_GEO_CODES = new Set(['RU', 'BY', 'KP', 'IR', 'CU', 'SY']);
const CLEAN_GEO_CODES = new Set([
  'US', 'JP', 'SG', 'TW', 'KR', 'GB', 'DE', 'NL', 'FR', 'CA', 'AU', 'CH', 'IE', 'SE', 'FI', 'NO', 'DK', 'NZ',
]);
const POLLUTED_NODE_NAME_RE =
  /(?:^|[\s\-_|[\]()【】])(?:hk|cn|mo|ru|hong\s*kong|macau|macao|china|russia)(?:$|[\s\-_|[\]()【】0-9])|香港|澳门|中国|回国|大陆|俄罗斯|🇭🇰|🇨🇳|🇲🇴|🇷🇺/i;

export function classifyExitGeo(rawLoc) {
  const loc = String(rawLoc || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(loc)) {
    return { loc: '', risk: 'unknown', label: '未识别', severity: 'muted' };
  }
  if (POLLUTED_GEO_CODES.has(loc)) {
    return { loc, risk: 'polluted', label: `${loc} · 疑似送中/不支持`, severity: 'warn' };
  }
  if (RESTRICTED_GEO_CODES.has(loc)) {
    return { loc, risk: 'restricted', label: `${loc} · 受限地区`, severity: 'warn' };
  }
  if (CLEAN_GEO_CODES.has(loc)) {
    return { loc, risk: 'clean', label: `${loc} · 洁净可用`, severity: 'good' };
  }
  return { loc, risk: 'other', label: `${loc} · 非主力区`, severity: 'tip' };
}

export function isPollutedGeoNodeName(nodeName) {
  return POLLUTED_NODE_NAME_RE.test(String(nodeName || ''));
}

/**
 * Zero-credential, zero-MITM exit region probe through the active proxy using Cloudflare's
 * lightweight `/cdn-cgi/trace` endpoint. Returns ONLY country code (`loc`) and edge PoP (`colo`),
 * never persisting or returning raw user IP addresses.
 */
export async function probeExitGeo({
  proxyUrl = '',
  timeoutMs = 4500,
  openTunnel = openTunneledSocket,
  traceHost = 'www.cloudflare.com',
} = {}) {
  const tStart = performance.now();
  let rawSock = null;
  let tlsSock = null;
  try {
    const tunnel = await openTunnel(proxyUrl, traceHost, 443, { timeoutMs });
    rawSock = tunnel.socket;
    tlsSock = await new Promise((resolve, reject) => {
      let done = false;
      const fail = (err) => {
        if (done) return;
        done = true;
        reject(err);
      };
      const s = tls.connect({
        socket: rawSock,
        servername: traceHost,
        ALPNProtocols: ['http/1.1'],
        rejectUnauthorized: true,
      });
      s.setTimeout(timeoutMs, () => {
        s.destroy();
        fail(new Error('geo_tls_timeout'));
      });
      s.on('error', fail);
      s.on('secureConnect', () => {
        if (done) return;
        done = true;
        s.setTimeout(0);
        resolve(s);
      });
    });

    const body = await new Promise((resolve, reject) => {
      let done = false;
      let raw = '';
      const tid = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error('geo_http_timeout'));
      }, timeoutMs);
      tid.unref?.();
      tlsSock.on('data', (chunk) => {
        if (raw.length < 16384) raw += chunk.toString('utf8');
      });
      tlsSock.once('error', (err) => {
        if (done) return;
        done = true;
        clearTimeout(tid);
        reject(err);
      });
      tlsSock.once('end', () => {
        if (done) return;
        done = true;
        clearTimeout(tid);
        const splitIdx = raw.indexOf('\r\n\r\n');
        resolve(splitIdx !== -1 ? raw.slice(splitIdx + 4) : raw);
      });
      tlsSock.write(
        `GET /cdn-cgi/trace HTTP/1.1\r\nHost: ${traceHost}\r\nUser-Agent: agy-monitor/net-check\r\nAccept: text/plain\r\nConnection: close\r\n\r\n`,
      );
    });

    const fields = {};
    for (const line of String(body || '').split(/\r?\n/)) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim().toLowerCase();
      const v = line.slice(eq + 1).trim();
      if (k === 'loc' || k === 'colo' || k === 'warp') {
        fields[k] = v;
      }
    }
    const geo = classifyExitGeo(fields.loc);
    return {
      ok: Boolean(geo.loc),
      loc: geo.loc,
      colo: fields.colo || '',
      warp: fields.warp || '',
      risk: geo.risk,
      label: geo.label,
      severity: geo.severity,
      latencyMs: Number((performance.now() - tStart).toFixed(1)),
    };
  } catch (err) {
    return {
      ok: false,
      loc: '',
      colo: '',
      warp: '',
      risk: 'unknown',
      label: '检测失败',
      severity: 'muted',
      error: err?.message || 'geo_probe_failed',
      latencyMs: Number((performance.now() - tStart).toFixed(1)),
    };
  } finally {
    try { tlsSock?.destroy(); } catch {}
    try { rawSock?.destroy(); } catch {}
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeControllerUrl(raw) {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) return '';
  if (input.length > 240 || /[\r\n\t\0\s]/.test(input)) return '';
  const candidate = /^https?:\/\//i.test(input) ? input : `http://${input}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase();
    // Strictly restrict controller API access to loopback to prevent SSRF
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

export function normalizeGeminiNetConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const nodeMode = src.nodeMode === 'auto' ? 'auto' : 'follow';
  const disableQuic = typeof src.disableQuic === 'boolean' ? src.disableQuic : DEFAULT_GEMINI_NET_CONFIG.disableQuic;
  const warmKeepAlive =
    typeof src.warmKeepAlive === 'boolean' ? src.warmKeepAlive : DEFAULT_GEMINI_NET_CONFIG.warmKeepAlive;
  const warmIntervalSec = clampInt(src.warmIntervalSec, 15, 60, DEFAULT_GEMINI_NET_CONFIG.warmIntervalSec);
  const clashControllerUrl = sanitizeControllerUrl(src.clashControllerUrl);
  const clashSecret =
    typeof src.clashSecret === 'string' ? src.clashSecret.trim().slice(0, 256) : '';
  const clashGroupName =
    typeof src.clashGroupName === 'string' ? src.clashGroupName.trim().slice(0, 128) : '';
  const pinCooldownMin = clampInt(src.pinCooldownMin, 10, 240, DEFAULT_GEMINI_NET_CONFIG.pinCooldownMin);

  return {
    nodeMode,
    disableQuic,
    warmKeepAlive,
    warmIntervalSec,
    clashControllerUrl,
    clashSecret,
    clashGroupName,
    pinCooldownMin,
  };
}

export function sanitizePublicGeminiNetConfig(raw) {
  const norm = normalizeGeminiNetConfig(raw);
  return {
    nodeMode: norm.nodeMode,
    disableQuic: norm.disableQuic,
    warmKeepAlive: norm.warmKeepAlive,
    warmIntervalSec: norm.warmIntervalSec,
    clashControllerUrl: norm.clashControllerUrl,
    hasClashSecret: Boolean(norm.clashSecret),
    clashGroupName: norm.clashGroupName,
    pinCooldownMin: norm.pinCooldownMin,
  };
}

/**
 * Computes outlier-trimmed mean from N numeric latency samples (designed for 3-round benchmarks).
 * - For 3 samples: drops any sample > 1.65× median or < 0.45× median (clear spike/glitch),
 *   then averages the remaining samples.
 * - For >=5 samples: trims both min & max (Olympic mean) plus clear spikes.
 */
export function computeTrimmedMean(samples) {
  const valid = (Array.isArray(samples) ? samples : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .map((v) => Number(v.toFixed(1)))
    .sort((a, b) => a - b);

  if (valid.length === 0) {
    return { mean: null, median: null, min: null, max: null, jitterMs: null, kept: [], dropped: [] };
  }
  const min = valid[0];
  const max = valid[valid.length - 1];
  const median =
    valid.length % 2 === 1
      ? valid[(valid.length - 1) / 2]
      : Number(((valid[valid.length / 2 - 1] + valid[valid.length / 2]) / 2).toFixed(1));

  if (valid.length <= 2) {
    const mean = Number((valid.reduce((s, v) => s + v, 0) / valid.length).toFixed(1));
    return {
      mean,
      median,
      min,
      max,
      jitterMs: Number((max - min).toFixed(1)),
      kept: valid,
      dropped: [],
    };
  }

  const kept = [];
  const dropped = [];
  if (valid.length >= 5) {
    dropped.push(valid[0], valid[valid.length - 1]);
    for (let i = 1; i < valid.length - 1; i += 1) {
      kept.push(valid[i]);
    }
  } else {
    for (const v of valid) {
      if (median > 0 && (v > median * 1.65 || v < median * 0.45)) {
        dropped.push(v);
      } else {
        kept.push(v);
      }
    }
  }

  const finalArr = kept.length > 0 ? kept : valid;
  const mean = Number((finalArr.reduce((s, v) => s + v, 0) / finalArr.length).toFixed(1));
  const jitterMs = Number((finalArr[finalArr.length - 1] - finalArr[0]).toFixed(1));

  return {
    mean,
    median,
    min,
    max,
    jitterMs,
    kept: finalArr,
    dropped,
  };
}

/**
 * Detects whether a local virtual TUN interface (Mihomo/Clash/Wintun/sing-box) is active.
 */
export function detectLocalTunInterfaces(interfacesMap = null, { platform = process.platform } = {}) {
  const ifaces = interfacesMap || os.networkInterfaces();
  const names = [];
  for (const [name, addrs] of Object.entries(ifaces || {})) {
    if (!name || !Array.isArray(addrs) || addrs.length === 0) continue;
    const nonInternal = addrs.filter((a) => a && !a.internal);
    if (nonInternal.length === 0 || !TUN_IFACE_RE.test(name)) continue;
    if (platform === 'darwin' && /^utun\d+$/i.test(name)) {
      const hasRoutableAddr = nonInternal.some((a) => {
        const addr = String(a.address || '').toLowerCase();
        if (!addr) return false;
        if (a.family === 'IPv4' || a.family === 4) return !addr.startsWith('169.254.');
        return !addr.startsWith('fe80:');
      });
      if (!hasRoutableAddr) continue;
    }
    names.push(name);
  }
  return names;
}

/**
 * Opens a raw TCP socket tunneled to `targetHost:targetPort` through either:
 * - Direct TCP (when `proxyUrl` is empty)
 * - HTTP CONNECT proxy (`http://` / `https://`)
 * - SOCKS5 proxy (`socks5://` / `socks5h://`, RFC 1928/1929)
 */
export function openTunneledSocket(
  proxyUrl,
  targetHost = DEFAULT_PROBE_HOST,
  targetPort = DEFAULT_PROBE_PORT,
  { timeoutMs = 6000 } = {},
) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    let settled = false;
    const fail = (err, sock) => {
      if (settled) return;
      settled = true;
      try { sock?.destroy(); } catch {}
      reject(err instanceof Error ? err : new Error(String(err || 'tunnel_error')));
    };

    if (!proxyUrl) {
      const sock = net.connect({ host: targetHost, port: targetPort });
      sock.setNoDelay(true);
      sock.setTimeout(timeoutMs, () => fail(new Error('direct_tcp_timeout'), sock));
      sock.on('error', (err) => fail(err, sock));
      sock.on('connect', () => {
        if (settled) return;
        settled = true;
        sock.setTimeout(0);
        const tConnect = performance.now();
        resolve({
          socket: sock,
          localTcpMs: Number((tConnect - t0).toFixed(1)),
          connectMs: 0,
        });
      });
      return;
    }

    const parsed = normalizeProxyUrl(proxyUrl);
    if (!parsed.ok || !parsed.hostname || !parsed.port) {
      reject(new Error(parsed.error || 'invalid_proxy_url'));
      return;
    }

    const sock =
      parsed.protocol === 'https:'
        ? tls.connect({ host: parsed.hostname, port: parsed.port, servername: parsed.hostname, rejectUnauthorized: false })
        : net.connect({ host: parsed.hostname, port: parsed.port });
    sock.setNoDelay?.(true);
    sock.setTimeout(timeoutMs, () => fail(new Error('proxy_connect_timeout'), sock));
    sock.on('error', (err) => fail(err, sock));

    const connectEvt = parsed.protocol === 'https:' ? 'secureConnect' : 'connect';
    sock.on(connectEvt, () => {
      const tTcp = performance.now();
      if (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:') {
        const hasAuth = Boolean(parsed.username || parsed.password);
        let stage = 'greeting';
        let buf = Buffer.alloc(0);

        const onSocksData = (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (stage === 'greeting' && buf.length >= 2) {
            const ver = buf[0];
            const method = buf[1];
            buf = buf.subarray(2);
            if (ver !== 0x05 || method === 0xff) {
              fail(new Error('socks5_greeting_rejected'), sock);
              return;
            }
            if (method === 0x02) {
              stage = 'auth';
              const u = Buffer.from(parsed.username || '', 'utf8');
              const p = Buffer.from(parsed.password || '', 'utf8');
              sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
            } else {
              stage = 'connect';
              const hBuf = Buffer.from(targetHost, 'utf8');
              const portBuf = Buffer.alloc(2);
              portBuf.writeUInt16BE(targetPort, 0);
              sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hBuf.length]), hBuf, portBuf]));
            }
          }
          if (stage === 'auth' && buf.length >= 2) {
            const status = buf[1];
            buf = buf.subarray(2);
            if (status !== 0x00) {
              fail(new Error('socks5_auth_failed'), sock);
              return;
            }
            stage = 'connect';
            const hBuf = Buffer.from(targetHost, 'utf8');
            const portBuf = Buffer.alloc(2);
            portBuf.writeUInt16BE(targetPort, 0);
            sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hBuf.length]), hBuf, portBuf]));
          }
          if (stage === 'connect' && buf.length >= 7) {
            if (buf[0] !== 0x05 || buf[1] !== 0x00) {
              fail(new Error(`socks5_connect_reply_${buf[1]}`), sock);
              return;
            }
            const atyp = buf[3];
            let needLen = 10;
            if (atyp === 0x01) needLen = 10;
            else if (atyp === 0x03) needLen = 4 + 1 + buf[4] + 2;
            else if (atyp === 0x04) needLen = 22;
            if (buf.length < needLen) return;
            sock.off('data', onSocksData);
            if (settled) return;
            settled = true;
            sock.setTimeout(0);
            const tConn = performance.now();
            resolve({
              socket: sock,
              localTcpMs: Number((tTcp - t0).toFixed(1)),
              connectMs: Number((tConn - tTcp).toFixed(1)),
            });
          }
        };
        sock.on('data', onSocksData);
        sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
        return;
      }

      // HTTP CONNECT
      const headers = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (parsed.hasAuth) {
        const token = Buffer.from(`${parsed.username}:${parsed.password}`, 'utf8').toString('base64');
        headers.push(`Proxy-Authorization: Basic ${token}`);
      }
      let headBuf = Buffer.alloc(0);
      const onHttpData = (chunk) => {
        headBuf = Buffer.concat([headBuf, chunk]);
        const idx = headBuf.indexOf('\r\n\r\n');
        if (idx === -1) {
          if (headBuf.length > 8192) fail(new Error('proxy_header_too_large'), sock);
          return;
        }
        sock.off('data', onHttpData);
        const statusLine = headBuf.subarray(0, idx).toString('utf8').split('\r\n')[0] || '';
        if (!/\s200\b/.test(statusLine)) {
          fail(new Error(`proxy_connect_rejected:${statusLine.slice(0, 80)}`), sock);
          return;
        }
        if (settled) return;
        settled = true;
        sock.setTimeout(0);
        const tConn = performance.now();
        resolve({
          socket: sock,
          localTcpMs: Number((tTcp - t0).toFixed(1)),
          connectMs: Number((tConn - tTcp).toFixed(1)),
        });
      };
      sock.on('data', onHttpData);
      sock.write(`${headers.join('\r\n')}\r\n\r\n`);
    });
  });
}

/**
 * Single end-to-end probe against `targetHost:targetPort` measuring:
 *   localTcpMs, connectMs, tlsMs, coldTtfbMs, appRttMs, and warmTtfbMs (reused connection).
 */
export async function probeGeminiEndpointOnce({
  proxyUrl = '',
  targetHost = DEFAULT_PROBE_HOST,
  targetPort = DEFAULT_PROBE_PORT,
  alpn = ['h2', 'http/1.1'],
  timeoutMs = 7000,
} = {}) {
  const tStart = performance.now();
  let rawSock = null;
  let tlsSock = null;
  let h2Client = null;
  try {
    const tunnel = await openTunneledSocket(proxyUrl, targetHost, targetPort, { timeoutMs });
    rawSock = tunnel.socket;
    const tBeforeTls = performance.now();

    const tlsRes = await new Promise((resolve, reject) => {
      let done = false;
      const fail = (e) => {
        if (done) return;
        done = true;
        reject(e);
      };
      tlsSock = tls.connect({
        socket: rawSock,
        servername: targetHost,
        ALPNProtocols: alpn,
        rejectUnauthorized: true,
      });
      tlsSock.setTimeout(timeoutMs, () => {
        tlsSock.destroy();
        fail(new Error('tls_handshake_timeout'));
      });
      tlsSock.on('error', fail);
      tlsSock.on('secureConnect', () => {
        if (done) return;
        done = true;
        tlsSock.setTimeout(0);
        resolve({
          tlsMs: Number((performance.now() - tBeforeTls).toFixed(1)),
          proto: tlsSock.alpnProtocol || 'http/1.1',
        });
      });
    });

    if (tlsRes.proto === 'h2') {
      const h2Metrics = await new Promise((resolve, reject) => {
        let done = false;
        const finish = (err, val) => {
          if (done) return;
          done = true;
          try { h2Client?.close(); } catch {}
          if (err) reject(err);
          else resolve(val);
        };
        const timer = setTimeout(() => finish(new Error('h2_probe_timeout')), timeoutMs);
        timer.unref?.();

        h2Client = http2.connect(`https://${targetHost}:${targetPort}`, {
          createConnection: () => tlsSock,
        });
        h2Client.on('error', (err) => {
          clearTimeout(timer);
          finish(err);
        });
        const tReq1 = performance.now();
        const req1 = h2Client.request({ ':method': 'HEAD', ':path': '/' });
        req1.on('error', (err) => {
          clearTimeout(timer);
          finish(err);
        });
        req1.on('response', (headers) => {
          const tResp1 = performance.now();
          const status = Number(headers[':status'] || 0);
          const tReq2 = performance.now();
          const req2 = h2Client.request({ ':method': 'HEAD', ':path': '/' });
          req2.on('error', () => {
            clearTimeout(timer);
            finish(null, {
              status,
              appRttMs: Number((tResp1 - tReq1).toFixed(1)),
              coldTtfbMs: Number((tResp1 - tStart).toFixed(1)),
              warmTtfbMs: null,
            });
          });
          req2.on('response', () => {
            const tResp2 = performance.now();
            clearTimeout(timer);
            finish(null, {
              status,
              appRttMs: Number((tResp1 - tReq1).toFixed(1)),
              coldTtfbMs: Number((tResp1 - tStart).toFixed(1)),
              warmTtfbMs: Number((tResp2 - tReq2).toFixed(1)),
            });
          });
          req2.end();
        });
        req1.end();
      });

      return {
        ok: true,
        proto: 'h2',
        status: h2Metrics.status,
        localTcpMs: tunnel.localTcpMs,
        connectMs: tunnel.connectMs,
        tlsMs: tlsRes.tlsMs,
        appRttMs: h2Metrics.appRttMs,
        coldTtfbMs: h2Metrics.coldTtfbMs,
        warmTtfbMs: h2Metrics.warmTtfbMs,
      };
    }

    // HTTP/1.1 Keep-Alive probe (cold first HEAD + warm second HEAD on same socket)
    const sendH1Head = () =>
      new Promise((resolve, reject) => {
        let done = false;
        let resp = '';
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          tlsSock.off('data', onData);
          reject(new Error('h1_probe_timeout'));
        }, timeoutMs);
        timer.unref?.();
        const onErr = (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          tlsSock.off('data', onData);
          reject(err);
        };
        const onData = (chunk) => {
          resp += chunk.toString('utf8');
          const endIdx = resp.indexOf('\r\n\r\n');
          if (endIdx !== -1) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            tlsSock.off('data', onData);
            tlsSock.off('error', onErr);
            const line1 = resp.slice(0, endIdx).split('\r\n')[0] || '';
            const status = Number((line1.match(/\s(\d{3})\b/) || [])[1] || 0);
            resolve({ status, atMs: performance.now() });
          }
        };
        tlsSock.on('data', onData);
        tlsSock.once('error', onErr);
        tlsSock.write(`HEAD / HTTP/1.1\r\nHost: ${targetHost}\r\nConnection: keep-alive\r\n\r\n`);
      });

    const tReq1 = performance.now();
    const r1 = await sendH1Head();
    const tReq2 = performance.now();
    let warmTtfbMs = null;
    try {
      const r2 = await sendH1Head();
      warmTtfbMs = Number((r2.atMs - tReq2).toFixed(1));
    } catch {
      warmTtfbMs = null;
    }
    try { tlsSock.destroy(); } catch {}
    try { rawSock.destroy(); } catch {}

    return {
      ok: true,
      proto: 'http/1.1',
      status: r1.status,
      localTcpMs: tunnel.localTcpMs,
      connectMs: tunnel.connectMs,
      tlsMs: tlsRes.tlsMs,
      appRttMs: Number((r1.atMs - tReq1).toFixed(1)),
      coldTtfbMs: Number((r1.atMs - tStart).toFixed(1)),
      warmTtfbMs,
    };
  } catch (err) {
    return {
      ok: false,
      proto: alpn.includes('h2') ? 'h2' : 'http/1.1',
      error: err?.message || 'probe_failed',
    };
  } finally {
    try { h2Client?.destroy(); } catch {}
    try { tlsSock?.destroy(); } catch {}
    try { rawSock?.destroy(); } catch {}
  }
}

/**
 * Zero-MITM, zero-credential persistent HTTP/2 Keep-Alive Tunnel Warmer.
 * Maintains a single lightweight HTTP/2 session to `daily-cloudcode-pa.googleapis.com:443`
 * through the user's own proxy and sends 8-byte H2 PING frames every `intervalSec` to keep
 * upstream proxy DNS cache, mux tunnel, and TCP congestion window hot without ever
 * touching user IP, TLS certs, or Google API credentials.
 */
export function createGeminiWarmKeeper({
  resolveProxyUrl,
  targetHost = DEFAULT_PROBE_HOST,
  targetPort = DEFAULT_PROBE_PORT,
  openTunnel = openTunneledSocket,
} = {}) {
  let active = false;
  let intervalSec = DEFAULT_GEMINI_NET_CONFIG.warmIntervalSec;
  let timer = null;
  let h2Client = null;
  let activeTlsSock = null;
  let activeRawSock = null;
  let activeProxyUrl = '';
  let connectPromise = null;
  let stats = {
    active: false,
    connected: false,
    proxyUrl: '',
    connectedAtMs: 0,
    lastPingAtMs: 0,
    lastPingMs: null,
    pingCount: 0,
    reconnectCount: 0,
    lastError: '',
  };

  const closeClient = () => {
    const c = h2Client;
    const t = activeTlsSock;
    const r = activeRawSock;
    h2Client = null;
    activeTlsSock = null;
    activeRawSock = null;
    stats.connected = false;
    if (c) {
      try { c.close(); } catch {}
      try { c.destroy(); } catch {}
    }
    if (t) {
      try { t.destroy(); } catch {}
    }
    if (r) {
      try { r.destroy(); } catch {}
    }
  };

  const ensureConnected = async () => {
    if (!active) return false;
    if (connectPromise) return connectPromise;
    const nextProxyUrl = typeof resolveProxyUrl === 'function' ? String((await resolveProxyUrl()) || '') : '';
    if (h2Client && !h2Client.destroyed && !h2Client.closed && nextProxyUrl === activeProxyUrl) {
      return true;
    }
    if (h2Client && nextProxyUrl !== activeProxyUrl) {
      closeClient();
    }
    connectPromise = (async () => {
      try {
        const tunnel = await openTunnel(nextProxyUrl, targetHost, targetPort, { timeoutMs: 6500 });
        const tlsSock = await new Promise((resolve, reject) => {
          const s = tls.connect({
            socket: tunnel.socket,
            servername: targetHost,
            ALPNProtocols: ['h2'],
            rejectUnauthorized: true,
          });
          s.setTimeout(6500, () => {
            s.destroy();
            reject(new Error('warm_tls_timeout'));
          });
          s.on('error', reject);
          s.on('secureConnect', () => {
            s.setTimeout(0);
            resolve(s);
          });
        });

        if (!active) {
          try { tlsSock.destroy(); } catch {}
          try { tunnel.socket.destroy(); } catch {}
          return false;
        }

        const client = http2.connect(`https://${targetHost}:${targetPort}`, {
          createConnection: () => tlsSock,
        });
        client.on('error', (err) => {
          if (h2Client === client) {
            stats.lastError = err?.message || 'h2_error';
            closeClient();
          }
        });
        client.on('close', () => {
          if (h2Client === client) {
            h2Client = null;
            stats.connected = false;
          }
        });
        client.on('goaway', () => {
          if (h2Client === client) {
            closeClient();
          }
        });

        h2Client = client;
        activeTlsSock = tlsSock;
        activeRawSock = tunnel.socket;
        activeProxyUrl = nextProxyUrl;
        stats.proxyUrl = nextProxyUrl;
        stats.connected = true;
        stats.connectedAtMs = Date.now();
        stats.reconnectCount += 1;
        stats.lastError = '';
        return true;
      } catch (err) {
        stats.lastError = err?.message || 'warm_connect_failed';
        closeClient();
        return false;
      } finally {
        connectPromise = null;
      }
    })();
    return connectPromise;
  };

  const pingOnce = async () => {
    if (!active) return null;
    const ok = await ensureConnected();
    if (!ok || !h2Client || h2Client.destroyed || h2Client.closed) return null;
    return await new Promise((resolve) => {
      let done = false;
      const timerId = setTimeout(() => {
        if (done) return;
        done = true;
        stats.lastError = 'h2_ping_timeout';
        closeClient();
        resolve(null);
      }, 4500);
      timerId.unref?.();
      try {
        h2Client.ping((err, duration) => {
          if (done) return;
          done = true;
          clearTimeout(timerId);
          if (err) {
            stats.lastError = err.message || 'h2_ping_error';
            closeClient();
            resolve(null);
            return;
          }
          const ms = Number(Number(duration || 0).toFixed(1));
          stats.lastPingAtMs = Date.now();
          stats.lastPingMs = ms;
          stats.pingCount += 1;
          stats.lastError = '';
          resolve(ms);
        });
      } catch (err) {
        clearTimeout(timerId);
        stats.lastError = err?.message || 'h2_ping_throw';
        closeClient();
        resolve(null);
      }
    });
  };

  const probeWarmHead = async (timeoutMs = 5000) => {
    const ok = await ensureConnected();
    if (!ok || !h2Client || h2Client.destroyed || h2Client.closed) return null;
    const t0 = performance.now();
    return await new Promise((resolve) => {
      let done = false;
      const tid = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(null);
      }, timeoutMs);
      tid.unref?.();
      try {
        const req = h2Client.request({ ':method': 'HEAD', ':path': '/' });
        req.on('response', () => {
          if (done) return;
          done = true;
          clearTimeout(tid);
          try { req.close(); } catch {}
          resolve(Number((performance.now() - t0).toFixed(1)));
        });
        req.on('error', () => {
          if (done) return;
          done = true;
          clearTimeout(tid);
          try { req.close(); } catch {}
          resolve(null);
        });
        req.end();
      } catch {
        clearTimeout(tid);
        resolve(null);
      }
    });
  };

  const start = ({ intervalSec: nextSec = DEFAULT_GEMINI_NET_CONFIG.warmIntervalSec } = {}) => {
    const clamped = clampInt(nextSec, 15, 60, DEFAULT_GEMINI_NET_CONFIG.warmIntervalSec);
    if (active && timer && clamped === intervalSec) return;
    intervalSec = clamped;
    active = true;
    stats.active = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    void pingOnce();
    timer = setInterval(() => {
      void pingOnce();
    }, intervalSec * 1000);
    timer.unref?.();
  };

  const stop = () => {
    active = false;
    stats.active = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    closeClient();
  };

  const getStatus = () => ({
    ...stats,
    connected: Boolean(stats.connected && h2Client && !h2Client.destroyed && !h2Client.closed),
    intervalSec,
  });

  return {
    start,
    stop,
    pingOnce,
    probeWarmHead,
    getStatus,
  };
}

/**
 * Low-level loopback HTTP request helper for Clash / Mihomo External Controller.
 */
function clashApiRequest(controllerUrl, reqPath, { method = 'GET', secret = '', body = null, timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    const cleanBase = sanitizeControllerUrl(controllerUrl);
    if (!cleanBase) {
      resolve({ ok: false, status: 0, error: 'invalid_controller_url', data: null });
      return;
    }
    let parsed;
    try {
      parsed = new URL(reqPath, cleanBase);
    } catch {
      resolve({ ok: false, status: 0, error: 'invalid_path', data: null });
      return;
    }
    const payloadStr = body !== null && body !== undefined ? JSON.stringify(body) : '';
    const headers = { Accept: 'application/json' };
    if (secret) headers.Authorization = `Bearer ${secret}`;
    if (payloadStr) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payloadStr);
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          if (raw.length < 512 * 1024) raw += chunk.toString('utf8');
        });
        res.on('end', () => {
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch {
            data = raw;
          }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: Number(res.statusCode || 0),
            data,
            error: res.statusCode >= 200 && res.statusCode < 300 ? '' : `http_${res.statusCode}`,
          });
        });
      },
    );
    req.on('error', (err) => resolve({ ok: false, status: 0, error: err?.code || err?.message || 'net_err', data: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, error: 'timeout', data: null });
    });
    if (payloadStr) req.write(payloadStr);
    req.end();
  });
}

export async function discoverClashController({ preferredUrl = '', secret = '', requestFn = clashApiRequest } = {}) {
  const candidates = [];
  const cleanPref = sanitizeControllerUrl(preferredUrl);
  if (cleanPref) candidates.push(cleanPref);
  for (const p of CLASH_SCAN_PORTS) {
    const u = `http://127.0.0.1:${p}`;
    if (!candidates.includes(u)) candidates.push(u);
  }
  for (const url of candidates) {
    const res = await requestFn(url, '/version', { secret, timeoutMs: 650 });
    if (res.ok && res.data && typeof res.data === 'object') {
      return {
        detected: true,
        authorized: true,
        url,
        version: String(res.data.version || ''),
        meta: Boolean(res.data.meta),
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        detected: true,
        authorized: false,
        url,
        version: '',
        meta: false,
        needsSecret: true,
      };
    }
  }
  return { detected: false, authorized: false, url: cleanPref || '', version: '', meta: false };
}

export function isIsolatedAiGroupName(groupName) {
  const name = String(groupName || '').trim();
  if (!name) return false;
  if (FOREGROUND_GROUP_DENY_RE.test(name)) return false;
  return AI_GROUP_ALLOW_RE.test(name);
}

/**
 * Inspects Clash/Mihomo controller for isolated AI/Gemini policy groups so foreground
 * primary/global groups are NEVER mutated.
 */
export async function inspectClashAiGroups({
  controllerUrl = '',
  secret = '',
  preferredGroup = '',
  requestFn = clashApiRequest,
} = {}) {
  const ctrl = await discoverClashController({ preferredUrl: controllerUrl, secret, requestFn });
  if (!ctrl.detected) {
    return { ...ctrl, mode: '', isolatedGroups: [], selectedGroup: null };
  }
  if (!ctrl.authorized) {
    return { ...ctrl, mode: '', isolatedGroups: [], selectedGroup: null };
  }

  const [cfgRes, proxiesRes] = await Promise.all([
    requestFn(ctrl.url, '/configs', { secret, timeoutMs: 1500 }),
    requestFn(ctrl.url, '/proxies', { secret, timeoutMs: 2000 }),
  ]);
  const mode = String(cfgRes?.data?.mode || '').toLowerCase();
  const proxiesMap = proxiesRes?.data?.proxies && typeof proxiesRes.data.proxies === 'object' ? proxiesRes.data.proxies : {};

  const isolatedGroups = [];
  for (const [name, info] of Object.entries(proxiesMap)) {
    if (!info || info.type !== 'Selector' || !Array.isArray(info.all) || info.all.length === 0) continue;
    if (!isIsolatedAiGroupName(name)) continue;
    const selectableNodes = info.all.filter((n) => {
      const sub = proxiesMap[n];
      if (!sub) return false;
      const t = String(sub.type || '');
      return t !== 'Direct' && t !== 'Reject' && t !== 'RejectDrop' && t !== 'Compatible';
    });
    if (selectableNodes.length === 0) continue;
    isolatedGroups.push({
      name,
      now: String(info.now || ''),
      nodeCount: selectableNodes.length,
      nodes: selectableNodes.slice(0, 40),
    });
  }

  isolatedGroups.sort((a, b) => {
    const score = (n) => (/agy[-_]?gemini/i.test(n) ? 3 : /gemini/i.test(n) ? 2 : /ai/i.test(n) ? 1 : 0);
    return score(b.name) - score(a.name);
  });

  const pref = String(preferredGroup || '').trim();
  const selectedGroup =
    (pref && isolatedGroups.find((g) => g.name === pref)) ||
    isolatedGroups[0] ||
    null;

  return {
    ...ctrl,
    mode,
    isGlobalMode: mode === 'global',
    isolatedGroups,
    selectedGroup,
  };
}

/**
 * Benchmarks nodes inside an isolated Clash/Mihomo AI group against Gemini's real endpoint
 * using 3 rounds per node (outlier-trimmed mean), and optionally switches ONLY when
 * `nodeMode === 'auto'`, `applyBest === true`, not in global mode, and pin cooldown permits.
 */
export async function benchmarkClashAiGroup({
  controllerUrl,
  secret = '',
  groupName,
  nodes = [],
  rounds = 3,
  maxNodes = 10,
  testUrl = `https://${DEFAULT_PROBE_HOST}/generate_204`,
  timeoutMs = 3500,
  requestFn = clashApiRequest,
} = {}) {
  const targetNodes = (Array.isArray(nodes) ? nodes : []).slice(0, Math.max(1, maxNodes));
  const results = [];
  const batchSize = 4;

  for (let i = 0; i < targetNodes.length; i += batchSize) {
    const batch = targetNodes.slice(i, i + batchSize);
    const batchRes = await Promise.all(
      batch.map(async (nodeName) => {
        const samples = [];
        for (let r = 0; r < rounds; r += 1) {
          const encoded = encodeURIComponent(nodeName);
          const q = `/proxies/${encoded}/delay?url=${encodeURIComponent(testUrl)}&timeout=${timeoutMs}`;
          const resp = await requestFn(controllerUrl, q, { secret, timeoutMs: timeoutMs + 800 });
          const delay = Number(resp?.data?.delay);
          if (resp.ok && Number.isFinite(delay) && delay > 0) {
            samples.push(delay);
          }
        }
        const stat = computeTrimmedMean(samples);
        const geoWarning = isPollutedGeoNodeName(nodeName);
        return {
          name: nodeName,
          ok: samples.length > 0,
          successRate: Number(((samples.length / rounds) * 100).toFixed(0)),
          samples,
          meanMs: stat.mean,
          jitterMs: stat.jitterMs,
          dropped: stat.dropped,
          geoWarning,
        };
      }),
    );
    results.push(...batchRes);
  }

  results.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    if (Boolean(a.geoWarning) !== Boolean(b.geoWarning)) return a.geoWarning ? 1 : -1;
    if (a.successRate !== b.successRate) return b.successRate - a.successRate;
    return (a.meanMs ?? 99999) - (b.meanMs ?? 99999);
  });

  const bestClean = results.find((r) => r.ok && !r.geoWarning && r.successRate >= 67);
  const bestCleanAny = results.find((r) => r.ok && !r.geoWarning);
  return {
    ok: true,
    groupName,
    testedCount: results.length,
    results,
    bestNode:
      bestClean ||
      bestCleanAny ||
      results.find((r) => r.ok && r.successRate >= 67) ||
      results.find((r) => r.ok) ||
      null,
  };
}

export async function switchClashGroupNode({
  controllerUrl,
  secret = '',
  groupName,
  nodeName,
  requestFn = clashApiRequest,
} = {}) {
  if (!isIsolatedAiGroupName(groupName)) {
    return { ok: false, error: '安全拦截：仅允许切换独立 AI/Gemini 分流组，禁止修改前台主节点组' };
  }
  const resp = await requestFn(controllerUrl, `/proxies/${encodeURIComponent(groupName)}`, {
    method: 'PUT',
    secret,
    body: { name: nodeName },
    timeoutMs: 2500,
  });
  return {
    ok: resp.ok,
    status: resp.status,
    error: resp.ok ? '' : resp.error || 'switch_failed',
  };
}

/**
 * Generates clean, copy-ready Mihomo / Clash Verge Rev split-routing override snippets
 * that isolate Antigravity & Gemini into `AGY-Gemini` while leaving all foreground traffic untouched.
 */
export function buildMihomoSplitOverride({ groupName = 'AGY-Gemini', platform = process.platform } = {}) {
  const safeGroup = String(groupName || 'AGY-Gemini').replace(/[^a-zA-Z0-9_-]/g, '') || 'AGY-Gemini';
  const procNames =
    platform === 'darwin'
      ? ['Antigravity', 'language_server_macos_arm64', 'language_server_macos_x64']
      : platform === 'linux'
        ? ['antigravity', 'language_server_linux_x64', 'language_server_linux_arm64']
        : ['Antigravity.exe', 'language_server_windows_x64.exe'];
  const procJsLines = procNames.map((p) => `    "PROCESS-NAME,${p},${safeGroup}",`);
  const procYamlLines = procNames.map((p) => `  - PROCESS-NAME,${p},${safeGroup}`);

  const jsOverride = [
    '// Clash Verge Rev / Mihomo Party 全局扩展脚本：仅分流 Antigravity 与 Gemini，完全不影响前台节点',
    'function main(config) {',
    '  const allNodes = (config.proxies || []).map((p) => p.name).filter(Boolean);',
    '  if (!allNodes.length) return config;',
    '  config["proxy-groups"] = config["proxy-groups"] || [];',
    `  if (!config["proxy-groups"].some((g) => g && g.name === "${safeGroup}")) {`,
    '    config["proxy-groups"].unshift({',
    `      name: "${safeGroup}",`,
    '      type: "select",',
    '      proxies: allNodes,',
    '    });',
    '  }',
    '  const extraRules = [',
    `    "DOMAIN-SUFFIX,cloudcode-pa.googleapis.com,${safeGroup}",`,
    `    "DOMAIN-SUFFIX,daily-cloudcode-pa.googleapis.com,${safeGroup}",`,
    `    "DOMAIN-SUFFIX,generativelanguage.googleapis.com,${safeGroup}",`,
    ...procJsLines,
    '  ];',
    '  config.rules = [...extraRules, ...(config.rules || [])];',
    '  return config;',
    '}',
  ].join('\n');

  const yamlRules = [
    `# 在 Clash/Mihomo 规则顶部加入以下分流规则（配合独立策略组 ${safeGroup}）`,
    `  - DOMAIN-SUFFIX,cloudcode-pa.googleapis.com,${safeGroup}`,
    `  - DOMAIN-SUFFIX,daily-cloudcode-pa.googleapis.com,${safeGroup}`,
    `  - DOMAIN-SUFFIX,generativelanguage.googleapis.com,${safeGroup}`,
    ...procYamlLines,
  ].join('\n');

  return { groupName: safeGroup, jsOverride, yamlRules };
}

/**
 * Reads recent real historical TTFT samples from `telemetry_cache.db` so checkup can
 * honestly decompose total wait time into network setup vs Google server prefill.
 */
export function readHistoricalTtftBreakdown(cacheDbPath, { limit = 20 } = {}) {
  if (!cacheDbPath) return { sampleCount: 0, trimmedMeanMs: null, medianMs: null };
  let db = null;
  try {
    db = new DatabaseSync(cacheDbPath, { readOnly: true, timeout: 1000 });
    const rows = db
      .prepare(
        `SELECT ttft_ms FROM step_ledger
         WHERE step_type = 'PLANNER_RESPONSE' AND ttft_ms IS NOT NULL AND ttft_ms > 0 AND ttft_ms < 120000
         ORDER BY created_at_ms DESC
         LIMIT ?`,
      )
      .all(Math.max(3, Math.min(50, limit)));
    const vals = rows.map((r) => Number(r.ttft_ms)).filter((n) => Number.isFinite(n) && n > 0);
    const stat = computeTrimmedMean(vals);
    return {
      sampleCount: vals.length,
      trimmedMeanMs: stat.mean,
      medianMs: stat.median,
      minMs: stat.min,
      maxMs: stat.max,
    };
  } catch {
    return { sampleCount: 0, trimmedMeanMs: null, medianMs: null };
  } finally {
    try { db?.close(); } catch {}
  }
}

/**
 * Runs a full 3-round outlier-trimmed Gemini network checkup.
 */
export async function runGeminiNetworkCheckup({
  proxyConfig = null,
  geminiNetConfig = null,
  cacheDbPath = '',
  warmKeeper = null,
  rounds = 3,
  probeFn = probeGeminiEndpointOnce,
  probeGeoFn = probeExitGeo,
  inspectClashFn = inspectClashAiGroups,
  detectTunFn = detectLocalTunInterfaces,
  targetHost = DEFAULT_PROBE_HOST,
  targetPort = DEFAULT_PROBE_PORT,
  secondaryHost = SECONDARY_GEMINI_HOST,
} = {}) {
  const netCfg = normalizeGeminiNetConfig(geminiNetConfig);
  const effProxy = resolveEffectiveProxySpec(proxyConfig || { enabled: true, mode: 'auto', url: '' }, { fresh: true });
  const proxyUrl = effProxy.enabled ? effProxy.url : '';
  const tunIfaces = detectTunFn();
  const doubleProxyRisk = Boolean(tunIfaces.length > 0 && effProxy.source === 'system' && effProxy.url);

  const runRounds = async (alpn) => {
    const items = [];
    for (let i = 0; i < rounds; i += 1) {
      const r = await probeFn({ proxyUrl, targetHost, targetPort, alpn, timeoutMs: 7000 });
      items.push(r);
      if (i < rounds - 1) await new Promise((res) => setTimeout(res, 180));
    }
    const okItems = items.filter((r) => r && r.ok);
    return {
      rounds: items,
      okCount: okItems.length,
      totalCount: items.length,
      successRate: Math.round((okItems.length / Math.max(1, items.length)) * 100),
      coldTtfb: computeTrimmedMean(okItems.map((r) => r.coldTtfbMs)),
      tlsHandshake: computeTrimmedMean(okItems.map((r) => r.tlsMs)),
      appRtt: computeTrimmedMean(okItems.map((r) => r.appRttMs)),
      warmTtfb: computeTrimmedMean(okItems.map((r) => r.warmTtfbMs)),
    };
  };

  const [h2, h1, secondaryRaw, exitGeoRaw] = await Promise.all([
    runRounds(['h2', 'http/1.1']),
    runRounds(['http/1.1']),
    secondaryHost && secondaryHost !== targetHost
      ? probeFn({
          proxyUrl,
          targetHost: secondaryHost,
          targetPort: 443,
          alpn: ['h2', 'http/1.1'],
          timeoutMs: 6000,
        }).catch((err) => ({ ok: false, error: err?.message || 'secondary_probe_failed' }))
      : Promise.resolve(null),
    typeof probeGeoFn === 'function'
      ? probeGeoFn({ proxyUrl, timeoutMs: 4500 }).catch((err) => ({
          ok: false,
          loc: '',
          risk: 'unknown',
          label: '检测失败',
          severity: 'muted',
          error: err?.message || 'geo_probe_failed',
        }))
      : Promise.resolve({ ok: false, loc: '', risk: 'unknown', label: '未检测', severity: 'muted' }),
  ]);

  const secondaryEndpoint = secondaryRaw
    ? {
        host: secondaryHost,
        ok: Boolean(secondaryRaw.ok),
        proto: secondaryRaw.proto || '',
        status: Number(secondaryRaw.status || 0),
        coldTtfbMs:
          typeof secondaryRaw.coldTtfbMs === 'number' && Number.isFinite(secondaryRaw.coldTtfbMs)
            ? secondaryRaw.coldTtfbMs
            : null,
        error: secondaryRaw.ok ? '' : String(secondaryRaw.error || 'probe_failed'),
      }
    : null;
  const exitGeo = exitGeoRaw && typeof exitGeoRaw === 'object' ? exitGeoRaw : { ok: false, loc: '', risk: 'unknown', label: '未检测', severity: 'muted' };

  let warmPoolSamples = [];
  if (warmKeeper && typeof warmKeeper.probeWarmHead === 'function' && warmKeeper.getStatus?.().active) {
    for (let i = 0; i < rounds; i += 1) {
      const ms = await warmKeeper.probeWarmHead(4500);
      if (typeof ms === 'number' && Number.isFinite(ms)) warmPoolSamples.push(ms);
    }
  }
  const warmPool = computeTrimmedMean(warmPoolSamples);

  const clash = await inspectClashFn({
    controllerUrl: netCfg.clashControllerUrl,
    secret: netCfg.clashSecret,
    preferredGroup: netCfg.clashGroupName,
  }).catch(() => ({ detected: false, authorized: false, isolatedGroups: [], selectedGroup: null }));

  const historicalTtft = readHistoricalTtftBreakdown(cacheDbPath);

  // Build actionable, honest diagnostics (geo/pollution warnings placed first!)
  const recommendations = [];
  if (exitGeo.risk === 'polluted') {
    recommendations.push({
      level: 'warn',
      code: 'geo_polluted',
      text: `检测到出口地区为 ${exitGeo.loc}（疑似送中/非支持区），即使延迟低也易触发 403、降级或限流，建议改用 US/JP/SG/TW 洁净节点。`,
    });
  } else if (exitGeo.risk === 'restricted') {
    recommendations.push({
      level: 'warn',
      code: 'geo_restricted',
      text: `检测到出口地区为 ${exitGeo.loc}（Google AI 受限地区），建议切换至 US/JP/SG 等支持地区节点。`,
    });
  }
  if (secondaryEndpoint && !secondaryEndpoint.ok) {
    recommendations.push({
      level: 'warn',
      code: 'secondary_endpoint_unreachable',
      text: `双端点校验异常：${secondaryEndpoint.host} 不可达（${secondaryEndpoint.error || '超时'}），疑似分流遗漏或线路污染，可复制下方专属分流覆写。`,
    });
  }
  if (doubleProxyRisk) {
    recommendations.push({
      level: 'warn',
      code: 'double_proxy_tun',
      text: `检测到虚拟网卡（${tunIfaces[0]}）与系统代理同时开启，建议关闭其一避免双重套娃降速。`,
    });
  }
  if (!netCfg.disableQuic) {
    recommendations.push({
      level: 'tip',
      code: 'enable_disable_quic',
      text: '建议开启「禁用 QUIC」，避免国内运营商 UDP QoS 导致 1–3s 黑洞回退。',
    });
  }
  if (
    h1.okCount >= 2 &&
    ((h2.okCount < h1.okCount) ||
      (h2.okCount >= 2 &&
        h1.coldTtfb.mean !== null &&
        h2.coldTtfb.mean !== null &&
        h1.coldTtfb.mean + 20 < h2.coldTtfb.mean))
  ) {
    recommendations.push({
      level: 'tip',
      code: 'prefer_http1',
      text: `实测 HTTP/1.1（${h1.coldTtfb.mean}ms）比 HTTP/2（${h2.coldTtfb.mean ?? '失败'}ms）更稳更快，可考虑开启「强制 HTTP/1.1」。`,
    });
  }
  if (h2.coldTtfb.mean !== null && h2.warmTtfb.mean !== null && h2.coldTtfb.mean > h2.warmTtfb.mean * 1.8) {
    const saved = Math.round(h2.coldTtfb.mean - h2.warmTtfb.mean);
    const pct = Math.round((saved / h2.coldTtfb.mean) * 100);
    recommendations.push({
      level: 'ok',
      code: 'warm_keepalive_gain',
      text: `热连接复用（${h2.warmTtfb.mean}ms）比冷建连（${h2.coldTtfb.mean}ms）快 ${saved}ms（-${pct}%），保持隧道预热可显著减少首包毛刺。`,
    });
  }
  if (clash.detected && !clash.authorized) {
    recommendations.push({
      level: 'tip',
      code: 'clash_needs_secret',
      text: `已发现本机 Clash/Mihomo（${clash.url}），如需独立 AI 组测速，请填入控制密钥 Secret（当前「跟随设置」无需密钥）。`,
    });
  } else if (clash.detected && clash.authorized && clash.isolatedGroups.length === 0) {
    recommendations.push({
      level: 'tip',
      code: 'no_isolated_ai_group',
      text: '未检测到独立 AI/Gemini 策略组；为保护前台节点，可点击下方复制 Mihomo 专属分流覆写。',
    });
  }

  return {
    ok: h2.okCount > 0 || h1.okCount > 0,
    checkedAtMs: Date.now(),
    targetHost,
    proxy: {
      mode: effProxy.enabled ? (effProxy.url ? effProxy.source : 'direct') : 'direct',
      displayUrl: effProxy.displayUrl || '',
      tunInterfaces: tunIfaces,
      doubleProxyRisk,
    },
    h2,
    h1,
    secondaryEndpoint,
    exitGeo,
    warmPool: {
      samples: warmPoolSamples,
      ...warmPool,
    },
    clash: {
      detected: Boolean(clash.detected),
      authorized: Boolean(clash.authorized),
      needsSecret: Boolean(clash.needsSecret),
      url: clash.url || '',
      mode: clash.mode || '',
      isGlobalMode: Boolean(clash.isGlobalMode),
      isolatedGroups: Array.isArray(clash.isolatedGroups) ? clash.isolatedGroups : [],
      selectedGroup: clash.selectedGroup || null,
    },
    historicalTtft,
    recommendations,
  };
}

export function compareCheckupWithBaseline(current, baseline) {
  if (!current || !baseline) return null;
  const calc = (curVal, baseVal) => {
    if (typeof curVal !== 'number' || typeof baseVal !== 'number' || baseVal <= 0) return null;
    const deltaMs = Number((curVal - baseVal).toFixed(1));
    const deltaPct = Number(((deltaMs / baseVal) * 100).toFixed(1));
    return { baselineMs: baseVal, currentMs: curVal, deltaMs, deltaPct };
  };
  return {
    baselineAtMs: baseline.checkedAtMs || 0,
    h2Cold: calc(current.h2?.coldTtfb?.mean, baseline.h2?.coldTtfb?.mean),
    h1Cold: calc(current.h1?.coldTtfb?.mean, baseline.h1?.coldTtfb?.mean),
    warmReuse: calc(
      current.warmPool?.mean ?? current.h2?.warmTtfb?.mean,
      baseline.h2?.coldTtfb?.mean,
    ),
  };
}

export async function readSavedBaseline(filePath) {
  if (!filePath) return null;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeSavedBaseline(filePath, checkup) {
  if (!filePath || !checkup) return false;
  try {
    await atomicWriteJson(filePath, checkup);
    return true;
  } catch {
    return false;
  }
}
