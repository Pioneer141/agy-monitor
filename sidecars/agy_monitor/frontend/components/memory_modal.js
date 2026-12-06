/**
 * AGY Memory Management Modal (`#memoryModal`) and topbar RAM status pill (`#memoryStatusBtn`).
 *
 * - Renders live per-group Antigravity & plugin memory usage, smart diagnostics,
 *   one-click safe working-set trim, companion restart, Zero-UIA toggle, and auto-trim guard.
 * - Strictly pure DOM construction (zero innerHTML interpolation, zero raw fetch calls).
 */

const MEMORY_POLL_MS = 30_000;
const THRESHOLD_PRESETS = Object.freeze([1500, 1800, 2500, 3500]);
const GO_MEM_PRESETS = Object.freeze([384, 512, 768, 0]);
const GPU_MEM_PRESETS = Object.freeze([256, 384, 512, 0]);
const V8_MEM_PRESETS = Object.freeze([768, 1024, 1536, 0]);

async function copyTextCompat(text) {
  const value = String(text || "");
  if (!value) return;
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fallback below
    }
  }
  if (typeof document !== "undefined") {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

function formatMemCompact(mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n <= 0) return "--";
  if (n >= 1024) {
    return `${(n / 1024).toFixed(n >= 10240 ? 1 : 2)}G`;
  }
  return `${Math.round(n)}M`;
}

function formatMemDetail(mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n <= 0) return "0 MB";
  if (n >= 1024) {
    return `${(n / 1024).toFixed(2)} GB`;
  }
  return `${Math.round(n)} MB`;
}

function formatUptimeShort(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

async function requestMemoryJson(apiFetch, url, options = {}) {
  const fetcher =
    typeof apiFetch === "function"
      ? apiFetch
      : typeof window !== "undefined" && typeof window.sidecar?.fetch === "function"
        ? window.sidecar.fetch
        : null;
  if (!fetcher) {
    throw new Error("请求通道暂不可用");
  }
  const res = await fetcher(url, options);
  if (res && typeof res.json === "function") {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    return data;
  }
  return res ?? {};
}

export function createMemoryModal({ apiFetch, t, onToast } = {}) {
  const triggerBtn = document.getElementById("memoryStatusBtn");
  const triggerLabel = document.getElementById("memoryStatusLabel");
  const modal = document.getElementById("memoryModal");
  const healthBadge = document.getElementById("memoryHealthBadge");
  const refreshBtn = document.getElementById("memoryRefreshBtn");
  const kpiPrivateWsEl = document.getElementById("memKpiPrivateWs");
  const kpiCommitEl = document.getElementById("memKpiCommit");
  const kpiSystemEl = document.getElementById("memKpiSystem");
  const kpiFreedEl = document.getElementById("memKpiFreed");
  const optimizeBtn = document.getElementById("memOptimizeBtn");
  const restartBtn = document.getElementById("memRestartCompanionsBtn");
  const diagnosticsList = document.getElementById("memDiagnosticsList");
  const groupsList = document.getElementById("memGroupsList");
  const topProcsList = document.getElementById("memTopProcsList");
  const zeroUiaToggle = document.getElementById("memZeroUiaToggle");
  const autoTrimToggle = document.getElementById("memAutoTrimToggle");
  const thresholdRow = document.getElementById("memThresholdRow");
  const hostSlimBadge = document.getElementById("memHostSlimBadge");
  const hostSlimDesc = document.getElementById("memHostSlimDesc");
  const hostSlimToggle = document.getElementById("memHostSlimToggle");
  const hostGoChips = document.getElementById("memHostGoChips");
  const hostGpuChips = document.getElementById("memHostGpuChips");
  const hostV8Chips = document.getElementById("memHostV8Chips");
  const clearHostCacheToggle = document.getElementById("memClearHostCacheToggle");
  const copyGoEnvBtn = document.getElementById("memCopyGoEnvBtn");
  const copyGoEnvResetBtn = document.getElementById("memCopyGoEnvResetBtn");
  const footerMetaEl = document.getElementById("memoryFooterMeta");

  let translator = typeof t === "function" ? t : (k) => k;
  let lastStatus = null;
  let isOpen = false;
  let loading = false;
  let optimizing = false;
  let restarting = false;
  let savingSettings = false;
  let pollTimer = null;
  let destroyed = false;
  const cleanups = [];

  const tr = (key, fallback, vars) => {
    let raw = typeof translator === "function" ? translator(key, vars) : "";
    if (!raw || raw === key) raw = fallback;
    if (!vars) return raw;
    return String(raw).replace(/\{\{?(\w+)\}?\}/g, (_, name) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ""
    );
  };

  function isVisible() {
    if (typeof document === "undefined") return true;
    return document.visibilityState !== "hidden";
  }

  function renderPill() {
    if (!triggerBtn || !triggerLabel) return;
    triggerBtn.classList.remove("is-healthy", "is-elevated", "is-high");
    if (!lastStatus || !lastStatus.summary) {
      triggerLabel.textContent = tr("nav.memoryLoading", "RAM --");
      return;
    }
    const totalMb = lastStatus.summary.totalPrivateWsMb || 0;
    const level = lastStatus.level || "healthy";
    triggerBtn.classList.add(`is-${level}`);
    triggerLabel.textContent = formatMemCompact(totalMb);
    const sys = lastStatus.system || {};
    const sysHint =
      sys.totalMb > 0
        ? ` · ${tr("memory.pillSystem", "系统占用 {pct}%", { pct: sys.loadPct || 0 })}`
        : "";
    triggerBtn.title = `${tr("memory.pillTooltip", "AGY 专用物理内存：{mem}（{count} 个进程）", {
      mem: formatMemDetail(totalMb),
      count: lastStatus.summary.processCount || 0,
    })}${sysHint}`;
  }

  function renderDiagnostics(diags) {
    if (!diagnosticsList) return;
    diagnosticsList.textContent = "";
    const levelOrder = { danger: 0, warn: 1, info: 2 };
    const items = (Array.isArray(diags) ? [...diags] : []).sort(
      (a, b) => (levelOrder[a?.level] ?? 2) - (levelOrder[b?.level] ?? 2)
    );
    if (items.length === 0) {
      diagnosticsList.hidden = true;
      return;
    }
    diagnosticsList.hidden = false;

    for (const d of items) {
      const card = document.createElement("div");
      card.className = `mem-diag-card is-${d.level || "info"}`;

      const textWrap = document.createElement("div");
      textWrap.className = "mem-diag-text";

      const titleEl = document.createElement("div");
      titleEl.className = "mem-diag-title";

      const data = d.data || {};
      let shortLine = "";
      let fullTip = "";
      if (d.code === "uia_active_restart_hint") {
        shortLine = `${tr("memory.diagUiaTitle", "无障碍监听已开启")} · ${formatMemDetail(data.mainMb)}（重启生效）`;
        fullTip = tr("memory.diagUiaRestartDetail", "主程序当前占 {mainMb}。已开启省内存开关，重启一次软件即可释放。", {
          mainMb: formatMemDetail(data.mainMb),
          commitMb: formatMemDetail(data.mainCommitMb),
        });
      } else if (d.code === "uia_active_enable_zero_uia") {
        shortLine = `${tr("memory.diagUiaTitle", "无障碍监听已开启")} · ${formatMemDetail(data.mainMb)}`;
        fullTip = tr("memory.diagUiaEnableDetail", "主程序当前占 {mainMb}，建议开启「禁用无障碍监听」防止内存持续上涨。", {
          mainMb: formatMemDetail(data.mainMb),
        });
      } else if (d.code === "companion_bloat") {
        shortLine = `${data.name || "agy_backdrop"} · ${formatMemDetail(data.privateWsMb)} (${data.uptimeHours || 0}h)`;
        fullTip = tr("memory.diagCompanionDetail", "当前占 {wsMb}（已运行 {hours}h），点重启可立即回落。", {
          wsMb: formatMemDetail(data.privateWsMb),
          commitMb: formatMemDetail(data.privateCommitMb),
          hours: data.uptimeHours || 0,
        });
      } else if (d.code === "large_conv_db") {
        shortLine = `${tr("memory.diagLargeDbTitle", "单会话偏大（{size}）", { size: formatMemDetail(data.sizeMb) })} · 建议 /compact`;
        fullTip = tr("memory.diagLargeDbDetail", "超长对话会增加内存占用，建议执行 /compact 或开新对话。");
      } else if (d.code === "many_renderers") {
        shortLine = `${tr("memory.diagRenderersTitle", "渲染进程 {count} 个", { count: data.count || 0 })} · ${formatMemDetail(data.privateWsMb)}`;
        fullTip = tr("memory.diagRenderersDetail", "共占 {wsMb}，关闭闲置标签或点上方「一键释放」即可。", {
          wsMb: formatMemDetail(data.privateWsMb),
        });
      } else if (d.code === "language_server_enable_slim") {
        shortLine = `Go 语言服务提交 ${formatMemDetail(data.commitMb || data.wsMb)} · 建议开启上方深度瘦身`;
        fullTip = `开启上方「AGY 宿主深度瘦身」（GOMEMLIMIT=${data.goMemLimitMb || 512}M）或使用零侵入 Go 命令。`;
      } else if (d.code === "language_server_restart_hint") {
        shortLine = `Go 语言服务提交 ${formatMemDetail(data.commitMb || data.wsMb)} · 重启软件生效`;
        fullTip = `已配置 GOMEMLIMIT=${data.goMemLimitMb || 512}M，重启一次 Antigravity 生效。`;
      } else if (d.code === "heavy_extensions") {
        shortLine = `其他插件进程 ${data.count || 0} 个 · ${formatMemDetail(data.commitMb || data.wsMb)}`;
        fullTip = "停用长期不用的 MCP 插件可节省真实内存。";
      } else if (d.code === "high_system_pressure") {
        shortLine = `${tr("memory.diagSysPressureTitle", "系统内存紧张（{pct}%）", { pct: data.loadPct || 0 })} · 余 ${formatMemDetail(data.availableMb)}`;
        fullTip = tr("memory.diagSysPressureDetail", "剩余可用仅 {avail} / {total}，建议立即释放。", {
          avail: formatMemDetail(data.availableMb),
          total: formatMemDetail(data.totalMb),
        });
      } else {
        shortLine = String(d.code || d.id || "");
      }

      titleEl.textContent = shortLine;
      if (fullTip) card.title = fullTip;
      textWrap.appendChild(titleEl);
      card.appendChild(textWrap);

      if (d.action === "restart_companions" || d.action === "optimize_now") {
        const actBtn = document.createElement("button");
        actBtn.type = "button";
        actBtn.className = "mem-diag-action-btn";
        actBtn.textContent =
          d.action === "restart_companions"
            ? tr("memory.actionRestartShort", "重启伴侣")
            : tr("memory.actionOptimizeShort", "立即释放");
        actBtn.disabled = optimizing || restarting;
        actBtn.addEventListener("click", () => {
          if (d.action === "restart_companions") {
            void handleRestartCompanions();
          } else {
            void handleOptimizeNow();
          }
        });
        card.appendChild(actBtn);
      }

      diagnosticsList.appendChild(card);
    }
  }

  function renderGroups(status) {
    if (!groupsList) return;
    groupsList.textContent = "";
    const groups = status?.groups || {};
    const totalMb = Math.max(1, Number(status?.summary?.totalPrivateWsMb) || 1);

    const defs = [
      { key: "hostMain", label: tr("memory.groupHostMain", "Antigravity 主进程"), tone: "blue" },
      { key: "hostRenderers", label: tr("memory.groupRenderers", "渲染与 GPU 进程"), tone: "purple" },
      { key: "languageServer", label: tr("memory.groupLangServer", "语言服务 (language_server)"), tone: "amber" },
      { key: "pluginSelf", label: tr("memory.groupPluginSelf", "AGY 控制台与伴侣 (本插件)"), tone: "teal" },
      { key: "otherExtensions", label: tr("memory.groupOtherExt", "其他扩展与子进程"), tone: "muted" },
    ];

    for (const def of defs) {
      const g = groups[def.key] || { privateWsMb: 0, privateCommitMb: 0, count: 0 };
      const pct = Math.max(0, Math.min(100, Math.round((g.privateWsMb / totalMb) * 100)));

      const row = document.createElement("div");
      row.className = "mem-group-row";

      const head = document.createElement("div");
      head.className = "mem-group-head";

      const nameWrap = document.createElement("div");
      nameWrap.className = "mem-group-name-wrap";

      const nameEl = document.createElement("span");
      nameEl.className = "mem-group-name";
      nameEl.textContent = def.label;
      nameWrap.appendChild(nameEl);

      const cntEl = document.createElement("span");
      cntEl.className = "mem-group-count";
      cntEl.textContent = tr("memory.procCountShort", "{count} 进程", { count: g.count || 0 });
      nameWrap.appendChild(cntEl);

      if (def.key === "hostMain" && g.uiaLoaded) {
        const uiaTag = document.createElement("span");
        uiaTag.className = "mem-uia-tag";
        uiaTag.textContent = tr("memory.uiaLoadedTag", "UIA 已加载");
        nameWrap.appendChild(uiaTag);
      }

      const valWrap = document.createElement("div");
      valWrap.className = "mem-group-vals";

      const wsEl = document.createElement("span");
      wsEl.className = "mem-group-ws";
      wsEl.textContent = formatMemDetail(g.privateWsMb);
      valWrap.appendChild(wsEl);

      if (g.privateCommitMb > 0) {
        const cmEl = document.createElement("span");
        cmEl.className = "mem-group-commit";
        cmEl.textContent = `${tr("memory.commitShort", "提交")} ${formatMemDetail(g.privateCommitMb)}`;
        valWrap.appendChild(cmEl);
      }

      head.appendChild(nameWrap);
      head.appendChild(valWrap);

      const track = document.createElement("div");
      track.className = "mem-bar-track";
      const fill = document.createElement("div");
      fill.className = `mem-bar-fill is-${def.tone}`;
      fill.style.width = `${g.privateWsMb > 0 ? Math.max(2, pct) : 0}%`;
      track.appendChild(fill);

      row.appendChild(head);
      row.appendChild(track);
      groupsList.appendChild(row);
    }
  }

  function renderTopProcesses(status) {
    if (!topProcsList) return;
    topProcsList.textContent = "";
    const procs = Array.isArray(status?.topProcesses) ? status.topProcesses : [];
    if (procs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "mem-empty-hint";
      empty.textContent = tr("memory.noProcesses", "暂未检测到进程数据");
      topProcsList.appendChild(empty);
      return;
    }

    for (const p of procs) {
      const row = document.createElement("div");
      row.className = "mem-proc-row";

      const left = document.createElement("div");
      left.className = "mem-proc-left";
      const nameEl = document.createElement("span");
      nameEl.className = "mem-proc-name";
      nameEl.textContent = p.name || "process";
      const pidEl = document.createElement("span");
      pidEl.className = "mem-proc-pid";
      pidEl.textContent = `PID ${p.pid}`;
      left.appendChild(nameEl);
      left.appendChild(pidEl);
      if (p.uiaLoaded) {
        const tag = document.createElement("span");
        tag.className = "mem-uia-tag is-mini";
        tag.textContent = "UIA";
        left.appendChild(tag);
      }

      const right = document.createElement("div");
      right.className = "mem-proc-right";
      const wsEl = document.createElement("span");
      wsEl.className = "mem-proc-ws";
      wsEl.textContent = formatMemDetail(p.privateWsMb);
      const metaEl = document.createElement("span");
      metaEl.className = "mem-proc-meta";
      const commitPart = p.privateCommitMb > 0 ? `提交 ${formatMemDetail(p.privateCommitMb)}` : "";
      const upPart = p.uptimeSec > 0 ? formatUptimeShort(p.uptimeSec) : "";
      metaEl.textContent = [commitPart, upPart].filter(Boolean).join(" · ");
      right.appendChild(wsEl);
      if (metaEl.textContent) right.appendChild(metaEl);

      row.appendChild(left);
      row.appendChild(right);
      topProcsList.appendChild(row);
    }
  }

  function renderSettings(status) {
    const settings = status?.settings || {};
    const zeroUia = Boolean(settings.zeroUiaMode);
    const guard = settings.memoryGuard || { autoTrimEnabled: true, thresholdMb: 1800, intervalMin: 10 };

    if (zeroUiaToggle) {
      zeroUiaToggle.checked = zeroUia;
      zeroUiaToggle.disabled = savingSettings;
    }
    if (autoTrimToggle) {
      autoTrimToggle.checked = Boolean(guard.autoTrimEnabled);
      autoTrimToggle.disabled = savingSettings;
    }
    if (thresholdRow) {
      thresholdRow.textContent = "";
      const activeThreshold = Number(guard.thresholdMb) || 1800;
      for (const mb of THRESHOLD_PRESETS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `mem-threshold-chip${activeThreshold === mb ? " is-active" : ""}`;
        btn.textContent = `${(mb / 1000).toFixed(1)}G`;
        btn.disabled = savingSettings || !guard.autoTrimEnabled;
        btn.addEventListener("click", () => {
          void handleUpdateSettings({ thresholdMb: mb });
        });
        thresholdRow.appendChild(btn);
      }
    }

    const hostSlim = settings.hostSlim || guard.hostSlim || {
      enabled: false,
      goMemLimitMb: 512,
      goGcPercent: 50,
      gpuMemLimitMb: 384,
      v8MaxOldSpaceMb: 1024,
      clearHostCachesOnTrim: true,
    };
    const rt = status?.hostSlimRuntime || {};
    const slimBlocked = Boolean(rt.antiBanBlocked);

    if (hostSlimBadge) {
      if (slimBlocked) {
        hostSlimBadge.className = "other-status-pill is-warn";
        hostSlimBadge.textContent = "防封未注入";
      } else if (rt.needsRestart) {
        hostSlimBadge.className = "other-status-pill is-info";
        hostSlimBadge.textContent = "重启生效";
      } else if (rt.active && hostSlim.enabled) {
        hostSlimBadge.className = "other-status-pill is-on";
        hostSlimBadge.textContent = "已生效";
      } else if (hostSlim.enabled) {
        hostSlimBadge.className = "other-status-pill is-info";
        hostSlimBadge.textContent = "待重启";
      } else {
        hostSlimBadge.className = "other-status-pill is-muted";
        hostSlimBadge.textContent = "未开启";
      }
    }
    if (hostSlimDesc) {
      hostSlimDesc.textContent = slimBlocked
        ? "当前防封档禁用了注入，可使用右下角「零侵入 Go 命令」代替"
        : "Go / GPU / V8 内存软上限 · 重启 Antigravity 生效";
    }
    if (hostSlimToggle) {
      hostSlimToggle.checked = Boolean(hostSlim.enabled);
      hostSlimToggle.disabled = savingSettings || slimBlocked;
    }
    if (clearHostCacheToggle) {
      clearHostCacheToggle.checked = hostSlim.clearHostCachesOnTrim !== false;
      clearHostCacheToggle.disabled = savingSettings;
    }

    const renderSlimChips = (container, presets, activeVal, fieldKey) => {
      if (!container) return;
      container.textContent = "";
      for (const val of presets) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `mem-threshold-chip${Number(activeVal) === val ? " is-active" : ""}`;
        btn.textContent = val <= 0 ? "不限" : val >= 1024 ? `${(val / 1024).toFixed(val % 1024 === 0 ? 0 : 1)}G` : `${val}M`;
        btn.disabled = savingSettings || slimBlocked || !hostSlim.enabled;
        btn.addEventListener("click", () => {
          void handleUpdateSettings({ hostSlim: { [fieldKey]: val } });
        });
        container.appendChild(btn);
      }
    };
    renderSlimChips(hostGoChips, GO_MEM_PRESETS, hostSlim.goMemLimitMb, "goMemLimitMb");
    renderSlimChips(hostGpuChips, GPU_MEM_PRESETS, hostSlim.gpuMemLimitMb, "gpuMemLimitMb");
    renderSlimChips(hostV8Chips, V8_MEM_PRESETS, hostSlim.v8MaxOldSpaceMb, "v8MaxOldSpaceMb");
  }

  function renderModal() {
    renderPill();
    if (!modal) return;
    const st = lastStatus;

    if (healthBadge) {
      healthBadge.classList.remove("is-healthy", "is-elevated", "is-high");
      const level = st?.level || "healthy";
      healthBadge.classList.add(`is-${level}`);
      healthBadge.textContent =
        level === "high"
          ? tr("memory.levelHigh", "压力偏高")
          : level === "elevated"
            ? tr("memory.levelElevated", "中等占用")
            : tr("memory.levelHealthy", "运行轻快");
    }

    if (kpiPrivateWsEl) {
      kpiPrivateWsEl.textContent = st?.summary ? formatMemDetail(st.summary.totalPrivateWsMb) : "--";
    }
    if (kpiCommitEl) {
      kpiCommitEl.textContent = st?.summary ? formatMemDetail(st.summary.totalPrivateCommitMb) : "--";
    }
    if (kpiSystemEl) {
      const sys = st?.system;
      kpiSystemEl.textContent =
        sys && sys.totalMb > 0
          ? `${formatMemCompact(sys.availableMb)} (${sys.loadPct}%)`
          : "--";
    }
    if (kpiFreedEl) {
      const lastOpt = st?.lastOptimize;
      kpiFreedEl.textContent = lastOpt ? formatMemDetail(lastOpt.freedMb) : "--";
    }

    if (optimizeBtn) {
      optimizeBtn.disabled = optimizing || restarting;
      optimizeBtn.textContent = optimizing
        ? tr("memory.optimizing", "正在安全瘦身…")
        : tr("memory.optimizeBtn", "⚡ 一键释放全量内存");
    }
    if (restartBtn) {
      restartBtn.disabled = optimizing || restarting;
      restartBtn.textContent = restarting
        ? tr("memory.restartingCompanions", "正在重启伴侣…")
        : tr("memory.restartCompanionsBtn", "♻️ 重启伴侣进程");
    }
    if (refreshBtn) {
      refreshBtn.classList.toggle("is-spinning", loading);
    }

    renderDiagnostics(st?.diagnostics);
    renderGroups(st);
    renderTopProcesses(st);
    renderSettings(st);

    if (footerMetaEl) {
      const autoStats = st?.autoGuardStats;
      if (st?.supportedScope === "self-only") {
        footerMetaEl.textContent = tr(
          "memory.footerSelfOnly",
          "当前环境仅监控插件自身进程；Windows 下支持全量 AGY 进程瘦身。"
        );
      } else if (autoStats && autoStats.autoRunCount > 0) {
        footerMetaEl.textContent = tr(
          "memory.footerAutoCount",
          "仅安全压缩空闲工作集与缓存，不中断会话 · 已自动守护 {count} 次",
          { count: autoStats.autoRunCount }
        );
      } else {
        footerMetaEl.textContent = tr(
          "memory.footerSafeNote",
          "仅安全压缩空闲工作集与缓存，不关闭窗口、不中断运行中会话。"
        );
      }
    }
  }

  async function refresh({ force = false } = {}) {
    if (destroyed || loading) return lastStatus;
    loading = true;
    if (isOpen) renderModal();
    try {
      const data = await requestMemoryJson(
        apiFetch,
        `/api/memory/status${force ? "?force=1" : ""}`,
        { method: "GET" }
      );
      if (destroyed) return null;
      if (data && data.ok) {
        lastStatus = data;
      }
    } catch {
      // Keep last known snapshot silently on transient poll errors
    } finally {
      loading = false;
      if (!destroyed) {
        renderModal();
      }
    }
    return lastStatus;
  }

  async function handleOptimizeNow() {
    if (destroyed || optimizing || restarting) return;
    optimizing = true;
    renderModal();
    try {
      const res = await requestMemoryJson(apiFetch, "/api/memory/optimize", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (destroyed) return;
      if (res && res.ok) {
        if (res.status) lastStatus = res.status;
        const opt = res.optimize || {};
        const hr = opt.hostReclaim;
        const cacheHint =
          hr && hr.ok
            ? `（已清宿主缓存与 ${hr.clearedWebContents || 0} 个视图）`
            : "";
        onToast?.(
          `${tr("memory.optimizeSuccess", "已安全瘦身 {count} 个进程，释放 {freed}（当前 {after}）", {
            count: opt.trimmedCount || 0,
            freed: formatMemDetail(opt.freedMb || 0),
            after: formatMemDetail(opt.afterMb || 0),
          })}${cacheHint}`,
          "success"
        );
      } else {
        onToast?.(res?.error || tr("memory.optimizeFailed", "内存释放失败"), "error");
      }
    } catch (err) {
      onToast?.(err?.message || tr("memory.optimizeFailed", "内存释放失败"), "error");
    } finally {
      optimizing = false;
      if (!destroyed) renderModal();
    }
  }

  async function handleRestartCompanions() {
    if (destroyed || optimizing || restarting) return;
    restarting = true;
    renderModal();
    try {
      const res = await requestMemoryJson(apiFetch, "/api/memory/restart-companions", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (destroyed) return;
      if (res && res.ok) {
        if (res.status) lastStatus = res.status;
        onToast?.(tr("memory.restartSuccess", "已重启插件伴侣进程，内存已回落"), "success");
      } else {
        onToast?.(res?.error || tr("memory.restartFailed", "重启伴侣进程失败"), "error");
      }
    } catch (err) {
      onToast?.(err?.message || tr("memory.restartFailed", "重启伴侣进程失败"), "error");
    } finally {
      restarting = false;
      if (!destroyed) renderModal();
    }
  }

  async function handleUpdateSettings(patch) {
    if (destroyed || savingSettings) return;
    savingSettings = true;
    renderModal();
    try {
      const res = await requestMemoryJson(apiFetch, "/api/memory/settings", {
        method: "POST",
        body: JSON.stringify(patch),
      });
      if (destroyed) return;
      if (res && res.ok) {
        if (res.status) lastStatus = res.status;
        onToast?.(tr("memory.settingsSaved", "内存优化策略已保存"), "success");
      } else {
        onToast?.(res?.error || tr("memory.settingsSaveFailed", "保存内存设置失败"), "error");
      }
    } catch (err) {
      onToast?.(err?.message || tr("memory.settingsSaveFailed", "保存内存设置失败"), "error");
    } finally {
      savingSettings = false;
      if (!destroyed) renderModal();
    }
  }

  function open() {
    if (!modal || destroyed) return;
    isOpen = true;
    modal.hidden = false;
    renderModal();
    void refresh({ force: true });
  }

  function close() {
    if (!modal) return;
    isOpen = false;
    modal.hidden = true;
  }

  if (triggerBtn) {
    const onOpenClick = () => open();
    triggerBtn.addEventListener("click", onOpenClick);
    cleanups.push(() => triggerBtn.removeEventListener("click", onOpenClick));
  }

  if (modal) {
    const closeTargets = modal.querySelectorAll("[data-memory-close]");
    closeTargets.forEach((el) => {
      const onCloseClick = () => close();
      el.addEventListener("click", onCloseClick);
      cleanups.push(() => el.removeEventListener("click", onCloseClick));
    });
  }

  if (refreshBtn) {
    const onRefClick = () => void refresh({ force: true });
    refreshBtn.addEventListener("click", onRefClick);
    cleanups.push(() => refreshBtn.removeEventListener("click", onRefClick));
  }

  if (optimizeBtn) {
    const onOptClick = () => void handleOptimizeNow();
    optimizeBtn.addEventListener("click", onOptClick);
    cleanups.push(() => optimizeBtn.removeEventListener("click", onOptClick));
  }

  if (restartBtn) {
    const onResClick = () => void handleRestartCompanions();
    restartBtn.addEventListener("click", onResClick);
    cleanups.push(() => restartBtn.removeEventListener("click", onResClick));
  }

  if (zeroUiaToggle) {
    const onZeroUiaChange = () => {
      void handleUpdateSettings({ zeroUiaMode: Boolean(zeroUiaToggle.checked) });
    };
    zeroUiaToggle.addEventListener("change", onZeroUiaChange);
    cleanups.push(() => zeroUiaToggle.removeEventListener("change", onZeroUiaChange));
  }

  if (autoTrimToggle) {
    const onAutoTrimChange = () => {
      void handleUpdateSettings({ autoTrimEnabled: Boolean(autoTrimToggle.checked) });
    };
    autoTrimToggle.addEventListener("change", onAutoTrimChange);
    cleanups.push(() => autoTrimToggle.removeEventListener("change", onAutoTrimChange));
  }

  if (hostSlimToggle) {
    const onHostSlimChange = () => {
      void handleUpdateSettings({ hostSlim: { enabled: Boolean(hostSlimToggle.checked) } });
    };
    hostSlimToggle.addEventListener("change", onHostSlimChange);
    cleanups.push(() => hostSlimToggle.removeEventListener("change", onHostSlimChange));
  }

  if (clearHostCacheToggle) {
    const onClearCacheChange = () => {
      void handleUpdateSettings({ hostSlim: { clearHostCachesOnTrim: Boolean(clearHostCacheToggle.checked) } });
    };
    clearHostCacheToggle.addEventListener("change", onClearCacheChange);
    cleanups.push(() => clearHostCacheToggle.removeEventListener("change", onClearCacheChange));
  }

  function resolveOsFamily() {
    const ds = typeof document !== "undefined" ? document.body?.dataset?.os : "";
    if (ds === "macos" || ds === "linux" || ds === "windows") return ds;
    const scope = String(lastStatus?.supportedScope || lastStatus?.snapshot?.supportedScope || "");
    if (scope === "full-macos") return "macos";
    if (scope === "full-linux") return "linux";
    return "windows";
  }

  if (copyGoEnvBtn) {
    const onCopyGoEnv = async () => {
      const goEnv = lastStatus?.zeroInvasiveGoEnv;
      if (!goEnv) return;
      const osFam = resolveOsFamily();
      const cmd =
        osFam === "macos"
          ? goEnv.macEnableCmd || goEnv.posixEnableCmd
          : osFam === "linux"
            ? goEnv.posixEnableCmd
            : goEnv.winEnableCmd;
      if (!cmd) return;
      await copyTextCompat(cmd);
      const hint =
        osFam === "macos"
          ? "已复制 macOS Go 瘦身命令（终端执行含 launchctl 后重启 Antigravity 生效）"
          : osFam === "linux"
            ? "已复制 Linux Go 瘦身命令（写入 ~/.bashrc 或 ~/.zshrc 后重启生效）"
            : "已复制零侵入 Go 瘦身命令（PowerShell 执行并重启 Antigravity 生效）";
      onToast?.(hint, "success");
    };
    copyGoEnvBtn.addEventListener("click", onCopyGoEnv);
    cleanups.push(() => copyGoEnvBtn.removeEventListener("click", onCopyGoEnv));
  }

  if (copyGoEnvResetBtn) {
    const onCopyGoEnvReset = async () => {
      const goEnv = lastStatus?.zeroInvasiveGoEnv;
      if (!goEnv) return;
      const osFam = resolveOsFamily();
      const cmd =
        osFam === "macos"
          ? goEnv.macDisableCmd || goEnv.posixDisableCmd
          : osFam === "linux"
            ? goEnv.posixDisableCmd
            : goEnv.winDisableCmd;
      if (!cmd) return;
      await copyTextCompat(cmd);
      onToast?.("已复制 Go 环境变量还原命令", "success");
    };
    copyGoEnvResetBtn.addEventListener("click", onCopyGoEnvReset);
    cleanups.push(() => copyGoEnvResetBtn.removeEventListener("click", onCopyGoEnvReset));
  }

  if (typeof document !== "undefined") {
    const onKeyDown = (e) => {
      if (isOpen && e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    cleanups.push(() => document.removeEventListener("keydown", onKeyDown));
  }

  function schedulePoll() {
    if (destroyed) return;
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      if (destroyed) return;
      if (isVisible()) {
        void refresh({ force: false }).finally(() => schedulePoll());
      } else {
        schedulePoll();
      }
    }, MEMORY_POLL_MS);
  }

  // Defer initial poll slightly so first-paint telemetry loads first
  pollTimer = setTimeout(() => {
    if (!destroyed && isVisible()) {
      void refresh({ force: false }).finally(() => schedulePoll());
    } else if (!destroyed) {
      schedulePoll();
    }
  }, 1500);

  return {
    open,
    close,
    refresh,
    setTranslator(nextT) {
      if (typeof nextT === "function") {
        translator = nextT;
        renderModal();
      }
    },
    destroy() {
      destroyed = true;
      clearTimeout(pollTimer);
      pollTimer = null;
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
  };
}
