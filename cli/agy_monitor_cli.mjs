#!/usr/bin/env node
/**
 * AGY Console CLI (`agym` / `agy-monitor`) — Zero-dependency companion for
 * Antigravity CLI (`agy`), Linux Headless/SSH, macOS Terminal, and Windows Terminal.
 *
 * Commands:
 *   agym [status] [--json]                        One-screen status overview (context, cache, quota, boost, accounts)
 *   agym usage [--range today|7d|30d] [--drops]   Model token usage & 8-way cache drop diagnostics
 *   agym watch [--interval 2]                     Lightweight live dashboard (ideal for tmux side pane)
 *   agym boost [list | on <key> | off <key>]      Inspect or toggle Boost switches (auto-syncs rules & hooks)
 *   agym accounts [list | switch <query>]         List or switch accounts (supports headless Linux encrypted vault)
 *   agym statusline [status | install | uninstall] Manage official `agy` CLI `/statusline` live HUD bridge
 *   agym cdp [--port 9229]                        Generate OS-native CDP launcher (zero app.asar edits)
 *   agym web [--port 18990] [--no-open]           Launch full AGY Console Web UI (prints ssh -L hint on headless)
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import { getPlatformCapabilities } from '../sidecars/agy_monitor/backend/platform_caps.mjs';
import {
  BOOST_KEYS,
  normalizeBoostConfig,
} from '../sidecars/agy_monitor/backend/boost_tools.mjs';
import { syncBoostHooks, syncBoostRules } from '../sidecars/agy_monitor/backend/config_sync.mjs';
import {
  inspectOfficialStatusLine,
  installOfficialStatusLineHook,
  readStatusLineQuotaFile,
  uninstallOfficialStatusLineHook,
} from '../sidecars/agy_monitor/backend/quota.mjs';
import {
  queryRequestLogs,
  queryTelemetrySnapshot,
} from '../sidecars/agy_monitor/backend/telemetry.mjs';
import { ensureCdpLauncher } from '../sidecars/agy_monitor/backend/cdp_theme_bridge.mjs';
import { createAccountManager } from '../sidecars/agy_monitor/backend/accounts.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const DROP_LABELS = {
  model_switch: '切换模型',
  tier_switch: '切换档位',
  compact_reset: '对话压缩',
  idle_ttl: '空闲超时',
  error_retry: '异常重试',
  host_restart: '宿主重建',
  prefix_break: '部分失效',
  cache_evict: '节点穿透',
};

const BOOST_LABELS = {
  contextOpt: '上下文优化',
  sessionHandoff: '跨窗接力',
  ttftBoost: '首字优化',
  batchOps: '打包合并做',
  nativeFastIo: '原生少回合',
  codeDiscipline: '工程纪律',
  dangerGuard: '防误删护栏',
  auditSaver: '防审省额度',
  quotaAutoResume: '额度重置续跑',
  sandboxMemory: '沙盒防撞墙',
  nestedRules: '子目录规则',
  shellSnapshot: '命令快照回滚',
  chatUxBoost: '对话快捷交互',
};

function makeColorizer(enableColor) {
  const wrap = (code) => (s) => (enableColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    cyan: wrap('36'),
    green: wrap('32'),
    yellow: wrap('33'),
    red: wrap('31'),
    magenta: wrap('35'),
    blue: wrap('34'),
  };
}

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtUsd(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '--';
  const v = Number(n);
  return `$${v >= 1 ? v.toFixed(2) : v.toFixed(4)}`;
}

function fmtTimeShort(ms) {
  if (!ms) return '--';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '--';
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '');
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !String(next).startsWith('-') && ['range', 'limit', 'port', 'interval', 'app-data', 'config-dir'].includes(key)) {
          flags[key] = String(next);
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (a === '-h') {
      flags.help = true;
    } else if (a === '-v') {
      flags.version = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '1.5.6');
  } catch {
    return '1.5.6';
  }
}

function printHelp(c) {
  return [
    `${c.bold('AGY 控制台 CLI')} (${c.cyan('agym')} / ${c.cyan('agy-monitor')}) v${readPackageVersion()}`,
    '',
    '用法:',
    '  agym [status] [--json]                     一屏状态总览（上下文 / 缓存 / 配额 / 增强 / 账号）',
    '  agym usage [--range today|7d|30d] [--drops] 模型用量与 8 类缓存掉底明细',
    '  agym watch [--interval 2]                  轻量实时刷屏看板（适合 tmux 分屏盯盘）',
    '  agym boost [list | on <key> | off <key>]   查看或切换增强开关（自动同步规则与钩子）',
    '  agym accounts [list | switch <邮箱/备注>]  查看或安全切换账号（支持无桌面 Linux）',
    '  agym statusline [status|install|uninstall] 管理官方 `agy` CLI 底部 /statusline HUD',
    '  agym cdp [--port 9229]                     生成本机 CDP 启动器（零修改 app.asar）',
    '  agym web [--port 18990] [--no-open]        启动完整 Web 控制台（SSH 无桌面自动提示转发命令）',
    '',
  ].join('\n');
}

function summarizeTokenUsage(tu) {
  const models = Array.isArray(tu?.models) ? tu.models : [];
  const regular = models.filter((m) => !m?.isSafetyAudit);
  let calls = 0;
  let uncachedInput = 0;
  let cacheRead = 0;
  let output = 0;
  for (const m of regular) {
    calls += Number(m.calls || 0);
    uncachedInput += Number(m.uncachedInput || 0);
    cacheRead += Number(m.cacheRead || 0);
    output += Number(m.output || 0);
  }
  const totalInput = uncachedInput + cacheRead;
  const cacheHitPct = totalInput > 0 ? Math.round((cacheRead / totalInput) * 100) : null;
  const estimatedCostUsd =
    typeof tu?.estimatedApiRefCostUsd === 'number'
      ? tu.estimatedApiRefCostUsd
      : typeof tu?.estimatedCostUsd === 'number'
        ? tu.estimatedCostUsd
        : null;
  return { calls, totalInput, uncachedInput, cacheRead, output, cacheHitPct, estimatedCostUsd, models };
}

async function buildStatusData(paths, storage, caps) {
  const [prefs, snapToday, slInspect] = await Promise.all([
    storage.getPrefs(),
    Promise.resolve(
      queryTelemetrySnapshot(paths.cacheDbPath, storage, paths, { scope: 'global', range: 'today' }),
    ).catch(() => null),
    Promise.resolve(inspectOfficialStatusLine(paths)),
  ]);
  const slQuota = readStatusLineQuotaFile(paths.officialStatusLineQuotaFile, { maxAgeMs: 24 * 3600_000 });
  const boost = normalizeBoostConfig(prefs?.boost);
  const enabledBoosts = BOOST_KEYS.filter((k) => boost[k] === true);
  const todayAgg = summarizeTokenUsage(snapToday?.tokenUsage);
  const ctxPie = snapToday?.contextPie || {};
  const rt = snapToday?.runtimeTelemetry || {};

  let accountCount = 0;
  let activeEmail = '';
  try {
    if (fs.existsSync(paths.accountsIndexFile)) {
      const idx = JSON.parse(fs.readFileSync(paths.accountsIndexFile, 'utf8'));
      const list = Array.isArray(idx?.accounts) ? idx.accounts : [];
      accountCount = list.length;
      const active = list.find((a) => a && a.id === idx.activeAccountId) || list[0];
      activeEmail = active?.email || active?.remark || '';
    }
  } catch {
    // ignore
  }

  return {
    version: readPackageVersion(),
    platform: caps,
    context: {
      used: Number(ctxPie.totalUsed || 0),
      cap: Number(prefs?.windowCap || 512000),
      pct: prefs?.windowCap ? Math.min(100, Math.round((Number(ctxPie.totalUsed || 0) / Number(prefs.windowCap)) * 100)) : 0,
      model: rt.upstreamModelId || rt.modelId || '',
      cacheHitPct: rt.cacheHitPct ?? null,
      tokPerSec: rt.latestTokPerSec ?? rt.avgTokPerSec ?? null,
    },
    today: {
      calls: todayAgg.calls,
      totalInput: todayAgg.totalInput,
      uncachedInput: todayAgg.uncachedInput,
      cacheRead: todayAgg.cacheRead,
      output: todayAgg.output,
      cacheHitPct: todayAgg.cacheHitPct,
      estimatedCostUsd: todayAgg.estimatedCostUsd,
    },
    quota: slQuota?.ok ? slQuota : null,
    statusLine: slInspect,
    boost: {
      enabledCount: enabledBoosts.length,
      totalCount: BOOST_KEYS.length,
      enabledKeys: enabledBoosts,
    },
    accounts: {
      count: accountCount,
      activeEmail,
    },
  };
}

function renderStatusText(data, c) {
  const lines = [];
  lines.push(`${c.bold('AGY 控制台')} ${c.dim(`v${data.version} · ${data.platform.osLabel}`)}`);
  lines.push(c.dim('─'.repeat(58)));

  const ctxBarPct = data.context.pct;
  const ctxColor = ctxBarPct >= 80 ? c.red : ctxBarPct >= 55 ? c.yellow : c.green;
  const modelPart = data.context.model ? `  ${c.cyan(data.context.model)}` : '';
  const hitPart = data.context.cacheHitPct !== null ? `  缓存 ${c.green(`${data.context.cacheHitPct}%`)}` : '';
  const spdPart = data.context.tokPerSec ? `  ${c.dim(`${data.context.tokPerSec} t/s`)}` : '';
  lines.push(
    `当前上下文: ${ctxColor(`${fmtTok(data.context.used)} / ${fmtTok(data.context.cap)} (${ctxBarPct}%)`)}${modelPart}${hitPart}${spdPart}`,
  );

  const t = data.today;
  const tHit = t.cacheHitPct !== null ? `${t.cacheHitPct}%` : '--';
  lines.push(
    `今日用量  : ${t.calls} 次 · 输入 ${fmtTok(t.totalInput)}（命中 ${c.green(tHit)} · 未命中 ${fmtTok(t.uncachedInput)}）· 输出 ${fmtTok(t.output)} · 约 ${fmtUsd(t.estimatedCostUsd)}`,
  );

  if (data.quota?.groups?.length) {
    const qParts = data.quota.groups.map((g) => {
      const p5 = g.fiveHour?.remainingPct !== null && g.fiveHour?.remainingPct !== undefined ? `5h ${g.fiveHour.remainingPct}%` : '';
      const pw = g.weekly?.remainingPct !== null && g.weekly?.remainingPct !== undefined ? `周 ${g.weekly.remainingPct}%` : '';
      return `${g.label || g.key}: ${[p5, pw].filter(Boolean).join(' / ')}`;
    });
    lines.push(`官方配额  : ${qParts.join('  |  ')}`);
  } else {
    const slHint = data.statusLine?.configured ? '已配置 /statusline，等待 agy CLI 推送' : '未配置（运行 agym statusline install 启用）';
    lines.push(`官方配额  : ${c.dim(slHint)}`);
  }

  lines.push(
    `增强开关  : ${c.cyan(`${data.boost.enabledCount}/${data.boost.totalCount}`)} 已启 ${c.dim(`(${data.boost.enabledKeys.slice(0, 5).join(', ')}${data.boost.enabledKeys.length > 5 ? '…' : ''})`)}`,
  );
  lines.push(
    `账号状态  : ${data.accounts.count} 个账号${data.accounts.activeEmail ? ` · 当前 ${c.cyan(data.accounts.activeEmail)}` : ''}`,
  );
  return lines.join('\n');
}

function openUrlInBrowser(url, platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    }
    if (platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, windowsHide: true, stdio: 'ignore' });
      child.unref();
      return true;
    }
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    pathsOverrides = {},
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    isTTY = Boolean(process.stdout?.isTTY),
  } = {},
) {
  const { positional, flags } = parseArgv(argv);
  const useColor = Boolean(isTTY && !flags.json && !env?.NO_COLOR);
  const c = makeColorizer(useColor);
  const writeOut = (text) => stdout.write(`${text}\n`);
  const writeErr = (text) => stderr.write(`${text}\n`);

  if (flags.version) {
    writeOut(flags.json ? JSON.stringify({ version: readPackageVersion() }) : `agy-monitor v${readPackageVersion()}`);
    return 0;
  }

  const cmd = String(positional[0] || 'status').toLowerCase();
  if (flags.help || cmd === 'help') {
    writeOut(printHelp(c));
    return 0;
  }

  const resolvedOverrides = { ...pathsOverrides };
  if (typeof flags['app-data'] === 'string') resolvedOverrides.appDataDir = flags['app-data'];
  if (typeof flags['config-dir'] === 'string') resolvedOverrides.geminiConfigDir = flags['config-dir'];
  if (!resolvedOverrides.pluginRoot) resolvedOverrides.pluginRoot = PLUGIN_ROOT;

  const paths = resolvePaths(resolvedOverrides);
  const storage = createStorage(paths);
  const caps = getPlatformCapabilities({ platform, arch, env });

  if (cmd === 'status') {
    const data = await buildStatusData(paths, storage, caps);
    writeOut(flags.json ? JSON.stringify(data, null, 2) : renderStatusText(data, c));
    return 0;
  }

  if (cmd === 'usage') {
    const range = ['today', '7d', '30d'].includes(String(flags.range || '')) ? String(flags.range) : 'today';
    const limit = Math.max(1, Math.min(100, Number(flags.limit) || 15));
    if (flags.drops) {
      const drops = queryRequestLogs(paths.cacheDbPath, {
        scope: 'global',
        range,
        status: 'cache_drop',
        limit,
        offset: 0,
      });
      if (flags.json) {
        writeOut(JSON.stringify(drops, null, 2));
        return 0;
      }
      const lines = [
        `${c.bold(`缓存掉底诊断 (${range})`)} — 共 ${drops.totalCount} 条`,
        c.dim('─'.repeat(72)),
      ];
      if (!drops.items.length) {
        lines.push(c.green('当前时间范围内无异常缓存掉底记录。'));
      } else {
        for (const it of drops.items) {
          const reasonZh = DROP_LABELS[it.cacheDropReason] || it.cacheDropReason || '未知';
          lines.push(
            `${c.dim(fmtTimeShort(it.createdAtMs))}  ${c.yellow(reasonZh.padEnd(6))}  ${c.cyan(String(it.upstreamModel || it.model || '').slice(0, 24).padEnd(24))}  命中 ${String(it.cacheHitPct ?? 0).padStart(2)}%  未命中 ${fmtTok(it.uncachedInput).padStart(6)}  ${c.dim(it.cacheDropDetail || '')}`,
          );
        }
      }
      writeOut(lines.join('\n'));
      return 0;
    }

    const snap = await queryTelemetrySnapshot(paths.cacheDbPath, storage, paths, { scope: 'global', range });
    const agg = summarizeTokenUsage(snap?.tokenUsage);
    if (flags.json) {
      writeOut(JSON.stringify({ range, ...agg, raw: snap?.tokenUsage || {} }, null, 2));
      return 0;
    }
    const models = agg.models.slice(0, limit);
    const lines = [
      `${c.bold(`Token 用量汇总 (${range})`)} — 请求 ${agg.calls} 次 · 总输入 ${fmtTok(agg.totalInput)} · 命中 ${agg.cacheHitPct ?? '--'}% · 约 ${fmtUsd(agg.estimatedCostUsd)}`,
      c.dim('─'.repeat(72)),
    ];
    if (!models.length) {
      lines.push(c.dim('暂无用量记录。'));
    } else {
      for (const m of models) {
        const hit = m.cacheHitPct !== null && m.cacheHitPct !== undefined ? `${m.cacheHitPct}%` : '--';
        const callCount = Number(m.calls || m.auditMeta?.calls || 0);
        const totalIn = Number(m.uncachedInput || 0) + Number(m.cacheRead || 0);
        lines.push(
          `${c.cyan(String(m.model || m.id || 'unknown').slice(0, 28).padEnd(28))}  ${String(callCount).padStart(4)}次  输入 ${fmtTok(totalIn).padStart(7)}  命中 ${hit.padStart(4)}  输出 ${fmtTok(m.output).padStart(6)}  ${fmtUsd(m.estimatedCostUsd)}`,
        );
      }
    }
    writeOut(lines.join('\n'));
    return 0;
  }

  if (cmd === 'boost') {
    const action = String(positional[1] || 'list').toLowerCase();
    const prefs = await storage.getPrefs();
    const current = normalizeBoostConfig(prefs?.boost);

    if (action === 'list') {
      const items = BOOST_KEYS.map((key) => ({ key, label: BOOST_LABELS[key] || key, enabled: Boolean(current[key]) }));
      if (flags.json) {
        writeOut(JSON.stringify({ boost: current, items }, null, 2));
        return 0;
      }
      const lines = [c.bold('AGY 增强开关状态'), c.dim('─'.repeat(48))];
      for (const it of items) {
        const badge = it.enabled ? c.green('[ON ]') : c.dim('[OFF]');
        lines.push(`${badge} ${it.key.padEnd(18)} ${it.label}`);
      }
      lines.push(c.dim('\n用法: agym boost on <key> | agym boost off <key>'));
      writeOut(lines.join('\n'));
      return 0;
    }

    if (action === 'on' || action === 'off') {
      const targetKey = String(positional[2] || '').trim();
      if (!BOOST_KEYS.includes(targetKey)) {
        writeErr(`未知增强项: "${targetKey}"。可选: ${BOOST_KEYS.join(', ')}`);
        return 1;
      }
      const nextBoost = { ...current, [targetKey]: action === 'on' };
      await storage.updatePrefs({ boost: nextBoost });
      const [rulesRes, hooksRes] = await Promise.all([
        syncBoostRules(paths, nextBoost).catch(() => null),
        syncBoostHooks(paths, nextBoost).catch(() => null),
      ]);
      const payload = {
        ok: true,
        key: targetKey,
        enabled: action === 'on',
        boost: nextBoost,
        rulesSynced: Boolean(rulesRes?.ok),
        hooksSynced: Boolean(hooksRes?.ok),
      };
      writeOut(
        flags.json
          ? JSON.stringify(payload, null, 2)
          : `${action === 'on' ? c.green('✓ 已开启') : c.yellow('✓ 已关闭')} ${targetKey} (${BOOST_LABELS[targetKey] || targetKey})，已同步规则与钩子。`,
      );
      return 0;
    }

    writeErr(`未知子命令: boost ${action}（支持 list / on / off）`);
    return 1;
  }

  if (cmd === 'statusline') {
    const action = String(positional[1] || 'status').toLowerCase();
    if (action === 'install') {
      const res = await installOfficialStatusLineHook(paths);
      writeOut(
        flags.json
          ? JSON.stringify(res, null, 2)
          : `${c.green('✓ 已安装官方 CLI /statusline 状态栏桥接')}\n  配置: ${paths.antigravityCliSettingsFile}\n  脚本: ${paths.officialStatusLineScriptFile}`,
      );
      return 0;
    }
    if (action === 'uninstall') {
      const res = await uninstallOfficialStatusLineHook(paths);
      writeOut(flags.json ? JSON.stringify(res, null, 2) : `${c.yellow('✓ 已移除官方 CLI /statusline 配置')}`);
      return 0;
    }
    const status = inspectOfficialStatusLine(paths);
    writeOut(
      flags.json
        ? JSON.stringify(status, null, 2)
        : `statusLine 配置: ${status.configured ? c.green('已启用') : c.dim('未启用')} | 快照新鲜: ${status.fresh ? c.green('是') : c.dim('否')}\n配置路径: ${status.settingsFile || paths.antigravityCliSettingsFile}`,
    );
    return 0;
  }

  if (cmd === 'cdp') {
    const port = Math.max(1024, Math.min(65535, Number(flags.port) || 9229));
    const info = await ensureCdpLauncher(paths, port, { platform, env });
    if (flags.json) {
      writeOut(JSON.stringify({ ok: true, platform: caps.osFamily, ...info }, null, 2));
      return 0;
    }
    const lines = [
      `${c.bold('CDP 零改包启动信息')} (${caps.osLabel}, 端口 ${info.port})`,
      `启动命令: ${c.cyan(info.launchCommand || '(未检测到桌面版 Antigravity)')}`,
    ];
    if (info.launcherCmdPath) lines.push(`启动脚本: ${info.launcherCmdPath}`);
    if (info.shortcutLnkPath && info.shortcutLnkPath !== info.launcherCmdPath) {
      lines.push(`快捷方式: ${info.shortcutLnkPath}`);
    }
    writeOut(lines.join('\n'));
    return 0;
  }

  if (cmd === 'accounts') {
    const action = String(positional[1] || 'list').toLowerCase();
    const mgr = createAccountManager({ paths, storage });
    if (action === 'list' || action === 'status') {
      const state = await mgr.listAccounts();
      if (flags.json) {
        writeOut(JSON.stringify(state, null, 2));
        return 0;
      }
      const lines = [
        `${c.bold('多账号状态')} — 后端: ${c.cyan(state.driverBackend || 'unknown')} (${state.supported ? c.green('可用') : c.red('不可用')})`,
        c.dim('─'.repeat(64)),
      ];
      if (!state.accounts?.length) {
        lines.push(c.dim('尚未保存任何账号。'));
      } else {
        for (const acc of state.accounts) {
          const mark = acc.isCurrent ? c.green('●') : c.dim('○');
          const label = acc.email || acc.remark || acc.id;
          const remark = acc.remark && acc.remark !== label ? ` (${acc.remark})` : '';
          lines.push(`${mark} ${label}${remark}  ${c.dim(acc.id.slice(0, 8))}  [${acc.group || '默认'}]`);
        }
      }
      writeOut(lines.join('\n'));
      return 0;
    }
    if (action === 'switch') {
      const query = String(positional.slice(2).join(' ') || '').trim().toLowerCase();
      if (!query) {
        writeErr('请提供目标账号 ID、邮箱或备注关键词：agym accounts switch <关键词>');
        return 1;
      }
      const state = await mgr.listAccounts();
      const target = (state.accounts || []).find(
        (a) =>
          a.id.toLowerCase() === query ||
          a.id.toLowerCase().startsWith(query) ||
          String(a.email || '').toLowerCase().includes(query) ||
          String(a.remark || '').toLowerCase().includes(query),
      );
      if (!target) {
        writeErr(`未找到匹配 "${query}" 的账号。`);
        return 1;
      }
      const res = await mgr.switchAccount({
        accountId: target.id,
        skipRelaunch: Boolean(caps.isHeadless),
      });
      writeOut(
        flags.json
          ? JSON.stringify(res, null, 2)
          : res?.ok
            ? `${c.green('✓ 已触发切号')}: ${target.email || target.remark || target.id}`
            : `${c.red('✗ 切号失败')}: ${res?.error || '未知错误'}`,
      );
      return res?.ok ? 0 : 1;
    }
    writeErr(`未知子命令: accounts ${action}（支持 list / switch）`);
    return 1;
  }

  if (cmd === 'watch') {
    const intervalSec = Math.max(1, Math.min(60, Number(flags.interval) || 2));
    const renderOnce = async () => {
      const data = await buildStatusData(paths, storage, caps);
      const header = `${c.dim(`刷新间隔 ${intervalSec}s · 按 Ctrl+C 退出 · ${new Date().toLocaleTimeString()}`)}\n`;
      if (isTTY) stdout.write('\x1b[H\x1b[2J');
      stdout.write(`${header}${renderStatusText(data, c)}\n`);
    };
    await renderOnce();
    if (flags.once) return 0;
    return await new Promise((resolve) => {
      const timer = setInterval(() => {
        void renderOnce().catch(() => {});
      }, intervalSec * 1000);
      const stop = () => {
        clearInterval(timer);
        resolve(0);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  }

  if (cmd === 'web') {
    const port = flags.port === '0' ? 0 : Math.max(1024, Math.min(65535, Number(flags.port) || 18990));
    const started = await startStandaloneWebServer({ paths, storage, port, host: '127.0.0.1' });
    const boundPort = started.port;
    const url = started.url;
    const isSsh = Boolean(env?.SSH_CONNECTION || env?.SSH_TTY || caps.isHeadless);
    writeOut(`${c.green('✓ AGY 控制台独立 Web 服务已启动')}: ${c.cyan(url)}`);
    if (isSsh) {
      const user = os.userInfo?.()?.username || 'user';
      const host = os.hostname?.() || 'your-server';
      writeOut(`SSH 端口转发: ${c.yellow(`ssh -L ${boundPort}:127.0.0.1:${boundPort} ${user}@${host}`)}`);
    } else if (!flags['no-open']) {
      openUrlInBrowser(url, platform);
    }
    writeOut(c.dim('按 Ctrl+C 停止服务'));
    return await new Promise((resolve) => {
      const stop = () => {
        void started.close().finally(() => resolve(0));
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  }

  writeErr(`未知命令: "${cmd}"。运行 agym --help 查看可用命令。`);
  return 1;
}

/**
 * Start a zero-dependency standalone HTTP server wired directly to `createMonitorHandlers`.
 * Never requires `sidecar_sdk` or desktop host environment variables, and never conflicts with
 * an already-running desktop sidecar leader lease.
 */
export async function startStandaloneWebServer({
  paths,
  storage,
  port = 18990,
  host = '127.0.0.1',
} = {}) {
  const resolvedPaths = paths || resolvePaths({ pluginRoot: PLUGIN_ROOT });
  const store = storage || createStorage(resolvedPaths);
  const { createMonitorHandlers } = await import('../sidecars/agy_monitor/main.mjs');
  const routes = createMonitorHandlers({
    paths: resolvedPaths,
    storage: store,
    ResponseCtor: Response,
  });

  const MAX_BODY_BYTES = 16 * 1024 * 1024;
  const server = http.createServer(async (req, res) => {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }

      const parsedUrl = new URL(req.url || '/', `http://${host}`);
      const pathname = parsedUrl.pathname || '/';
      const handler = routes.get(`${method} ${pathname}`);
      if (!handler) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: `Not found: ${method} ${pathname}` }));
        return;
      }

      const data = {};
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        data[k] = v;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > MAX_BODY_BYTES) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
            return;
          }
          chunks.push(chunk);
        }
        const rawBody = Buffer.concat(chunks).toString('utf8').trim();
        if (rawBody) {
          try {
            const bodyObj = JSON.parse(rawBody);
            if (bodyObj && typeof bodyObj === 'object' && !Array.isArray(bodyObj)) {
              Object.assign(data, bodyObj);
            }
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
            return;
          }
        }
      }

      const out = await handler(data);
      if (out instanceof Response) {
        const headersObj = {};
        out.headers.forEach((v, k) => {
          headersObj[k] = v;
        });
        const buf = Buffer.from(await out.arrayBuffer());
        res.writeHead(out.status || 200, headersObj);
        res.end(buf);
        return;
      }

      const status = typeof out?.status === 'number' && out.status >= 100 && out.status < 600 ? out.status : 200;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out ?? { ok: true }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal server error' }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    port: boundPort,
    url: `http://${host}:${boundPort}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function isMainEntry(argv1) {
  if (!argv1) return false;
  try {
    const a = fs.realpathSync(path.resolve(argv1));
    const b = fs.realpathSync(__filename);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return path.resolve(argv1) === path.resolve(__filename);
  }
}

if (isMainEntry(process.argv[1])) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code && code !== 0) process.exit(code);
    })
    .catch((err) => {
      process.stderr.write(`agym error: ${err?.message || err}\n`);
      process.exit(1);
    });
}
