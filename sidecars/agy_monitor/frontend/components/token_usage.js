/**
 * Model token usage breakdown with Global/Current x Today/7d/30d filters,
 * accordion details (cache hit/miss/output), and API reference cost estimate
 * (marked clearly as reference only with zero subscription billing).
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const REQ_PAGE_SIZE = 80;

function isSafetyAuditModelKey(id) {
  const s = String(id || "").trim().toLowerCase();
  return s === "__safety_audit__" || s.startsWith("safety-");
}

function translate(tFn, key, fallback, vars) {
  let raw = typeof tFn === "function" ? tFn(key, vars) : "";
  if (!raw || raw === key) raw = fallback;
  if (!vars) return raw;
  return String(raw).replace(/\{\{?(\w+)\}?\}/g, (_, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ""
  );
}

function formatUsd(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return "$0.00";
  if (num < 0.01) return `$${num.toFixed(4)}`;
  if (num < 1) return `$${num.toFixed(4).replace(/0{1,2}$/, "")}`;
  return `$${num.toFixed(2)}`;
}

function formatRowCostUsd(val) {
  if (val === null || val === undefined) return "—";
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return "—";
  if (num === 0) return "$0.00";
  if (num < 0.01) return `$${num.toFixed(4)}`;
  if (num < 1) return `$${num.toFixed(3)}`;
  return `$${num.toFixed(2)}`;
}

function formatCompactTokens(val) {
  const n = Math.max(0, Number(val) || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return Math.round(n).toLocaleString("en-US");
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatRequestTime(ms) {
  const ts = Number(ms);
  if (!Number.isFinite(ts) || ts <= 0) {
    return { short: "—", full: "" };
  }
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const timePart = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const datePart = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const full = `${d.getFullYear()}-${datePart} ${timePart}`;
  return {
    short: sameDay ? timePart : `${datePart} ${timePart}`,
    full,
  };
}

function formatDurationMs(ms) {
  if (ms === null || ms === undefined) return "—";
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const mins = Math.floor(n / 60_000);
  const secs = Math.round((n % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function formatTtftMs(ms) {
  if (ms === null || ms === undefined) return "—";
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(2)}s`;
  const mins = Math.floor(n / 60_000);
  const secs = Math.round((n % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

async function requestJson(apiFetch, url) {
  const fetcher =
    typeof apiFetch === "function"
      ? apiFetch
      : typeof window !== "undefined" && typeof window.sidecar?.fetch === "function"
        ? window.sidecar.fetch
        : null;
  if (!fetcher) {
    throw new Error("window.sidecar.fetch is unavailable");
  }
  const res = await fetcher(url, { method: "GET" });
  if (res && typeof res.json === "function") {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.reason || data?.error || `HTTP ${res.status}`);
    }
    return data;
  }
  return res ?? {};
}

function createSvgIcon(kind) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const path = document.createElementNS(SVG_NS, "path");
  if (kind === "spark") {
    svg.setAttribute("class", "model-spark-icon");
    path.setAttribute("d", "M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8 6.4 6.4 8 1.5Z");
    path.setAttribute("fill", "currentColor");
  } else if (kind === "shield") {
    svg.setAttribute("class", "model-shield-icon");
    path.setAttribute("d", "M8 1.6 13.4 3.8v3.9c0 3.4-2.3 6.2-5.4 7.1-3.1-.9-5.4-3.7-5.4-7.1V3.8L8 1.6Z");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.35");
    path.setAttribute("stroke-linejoin", "round");
  } else {
    svg.setAttribute("class", "model-chevron");
    path.setAttribute("d", "M6 4.2 9.8 8 6 11.8");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.45");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
  }
  svg.appendChild(path);
  return svg;
}

function createDetailRow({ label, pillText, pillClass, valueText, title }) {
  const row = document.createElement("div");
  row.className = "model-detail-row";
  if (title) row.title = title;

  const labelGroup = document.createElement("span");
  labelGroup.className = "detail-label-group";

  const labelSpan = document.createElement("span");
  labelSpan.textContent = label;
  labelGroup.appendChild(labelSpan);

  if (pillText) {
    const pill = document.createElement("span");
    pill.className = `detail-rate-pill ${pillClass || ""}`.trim();
    pill.textContent = pillText;
    labelGroup.appendChild(pill);
  }

  const valueSpan = document.createElement("span");
  valueSpan.className = "detail-value";
  valueSpan.textContent = valueText;

  row.appendChild(labelGroup);
  row.appendChild(valueSpan);
  return row;
}

/**
 * Mounts the model token usage component onto the #panelGeneral DOM nodes.
 */
export function createTokenUsage({ apiFetch, t, onFilterChange, getActiveConvContext, onToast } = {}) {
  const card = document.querySelector(".token-usage-card");
  const headerEl = card ? card.querySelector(".token-card-header") : null;
  const titleBarEl = card ? card.querySelector(".token-title-bar") : null;
  const titleLeftEl = card ? card.querySelector(".token-title-left") : null;
  const totalMetaEl = card ? card.querySelector(".token-total-meta") : null;
  const container = document.getElementById("tokenModelsList");
  const totalCountEl = document.getElementById("tokenTotalCount");
  const totalCostEl = document.getElementById("tokenTotalCost");
  const filterTabs = card ? card.querySelectorAll(".card-title-filters .filter-tab") : [];

  // Per-request records modal DOM nodes
  const openRequestsBtn = document.getElementById("tokenRequestsBtn");
  const tokenExportBtn = document.getElementById("tokenExportBtn");
  const reqModal = document.getElementById("tokenRequestsModal");
  const reqScopeBadgeEl = document.getElementById("reqModalScopeBadge");
  const reqExportBtn = document.getElementById("reqModalExportBtn");
  const reqRefreshBtn = document.getElementById("reqModalRefreshBtn");
  const reqModelSelect = document.getElementById("reqModelFilter");
  const reqSummaryBar = document.getElementById("reqSummaryBar");
  const reqTableBody = document.getElementById("reqTableBody");
  const reqTableWrap = document.getElementById("reqTableWrap");
  const reqPrevPageBtn = document.getElementById("reqPrevPageBtn");
  const reqNextPageBtn = document.getElementById("reqNextPageBtn");
  const reqPageInfoEl = document.getElementById("reqPageInfo");
  const reqCloseEls = reqModal ? reqModal.querySelectorAll("[data-req-modal-close]") : [];
  const reqScopeTabs = reqModal ? reqModal.querySelectorAll("[data-req-scope]") : [];
  const reqRangeTabs = reqModal ? reqModal.querySelectorAll("[data-req-range]") : [];
  const reqStatusTabs = reqModal ? reqModal.querySelectorAll("[data-req-status]") : [];

  // 53-week Usage Heatmap modal DOM nodes
  const openHeatmapBtn = document.getElementById("tokenHeatmapBtn");
  const hmModal = document.getElementById("tokenHeatmapModal");
  const hmRangeBadge = document.getElementById("hmRangeBadge");
  const hmRefreshBtn = document.getElementById("hmModalRefreshBtn");
  const hmModelSelect = document.getElementById("hmModelFilter");
  const hmSummaryBar = document.getElementById("hmSummaryBar");
  const hmGridScroll = document.getElementById("hmGridScroll");
  const hmMonthRow = document.getElementById("hmMonthRow");
  const hmCellsGrid = document.getElementById("hmCellsGrid");
  const hmPeakNote = document.getElementById("hmPeakNote");
  const hmDayDetail = document.getElementById("hmDayDetail");
  const hmCloseEls = hmModal ? hmModal.querySelectorAll("[data-hm-modal-close]") : [];
  const hmMetricTabs = hmModal ? hmModal.querySelectorAll("[data-hm-metric]") : [];

  let translator = t;
  let activeScope = "current";
  let activeRange = "today";
  let lastSnapshot = null;
  let lastModelsSig = "";
  let lastHeaderTextSig = "";
  let lastObservedHeaderWidth = -1;
  let headerLayoutRaf = 0;
  let hasUserToggled = false;
  let destroyed = false;
  const expandedNames = new Set();
  const cleanups = [];
  const collapseActionBtns = [tokenExportBtn, openHeatmapBtn, openRequestsBtn].filter(Boolean);

  function measureLeftSingleLineWidth() {
    if (!titleLeftEl || !titleLeftEl.children) return 0;
    const style =
      typeof window !== "undefined" && typeof window.getComputedStyle === "function"
        ? window.getComputedStyle(titleLeftEl)
        : null;
    const gap = parseFloat(style?.columnGap || style?.gap || "6") || 6;
    let total = 0;
    let count = 0;
    for (const child of titleLeftEl.children) {
      if (child.hidden || typeof child.getBoundingClientRect !== "function") continue;
      const w = child.getBoundingClientRect().width;
      if (w > 0) {
        total += w;
        count += 1;
      }
    }
    return total + Math.max(0, count - 1) * gap;
  }

  function syncTokenHeaderLayout() {
    if (
      destroyed ||
      !titleBarEl ||
      !titleLeftEl ||
      !totalMetaEl ||
      typeof titleBarEl.getBoundingClientRect !== "function" ||
      typeof totalMetaEl.getBoundingClientRect !== "function"
    ) {
      return;
    }
    const availWidth = titleBarEl.getBoundingClientRect().width;
    if (!Number.isFinite(availWidth) || availWidth <= 0) return;

    for (const btn of collapseActionBtns) {
      btn.classList.remove("is-icon-only");
    }
    titleBarEl.classList.remove("is-compact-total");

    const barStyle =
      typeof window !== "undefined" && typeof window.getComputedStyle === "function"
        ? window.getComputedStyle(titleBarEl)
        : null;
    const barGap = parseFloat(barStyle?.columnGap || barStyle?.gap || "10") || 10;
    const fits = () => {
      const leftW = measureLeftSingleLineWidth();
      const metaW = totalMetaEl.getBoundingClientRect().width;
      return leftW + metaW + barGap <= availWidth - 2;
    };

    if (fits()) return;

    for (const btn of collapseActionBtns) {
      btn.classList.add("is-icon-only");
      if (fits()) return;
    }

    titleBarEl.classList.add("is-compact-total");
  }

  function scheduleHeaderLayoutSync() {
    if (destroyed) return;
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      syncTokenHeaderLayout();
      return;
    }
    if (headerLayoutRaf) return;
    headerLayoutRaf = window.requestAnimationFrame(() => {
      headerLayoutRaf = 0;
      syncTokenHeaderLayout();
    });
  }

  const reqState = {
    open: false,
    scope: "current",
    range: "today",
    status: "all",
    model: "",
    page: 0,
    totalCount: 0,
    fetchSeq: 0,
    lastData: null,
  };

  const hmState = {
    open: false,
    metric: "tokens",
    model: "",
    selectedDate: "",
    fetchSeq: 0,
    lastData: null,
  };

  const tr = (key, fallback, vars) => translate(translator, key, fallback, vars);

  // Read initial active tabs from DOM
  filterTabs.forEach((tab) => {
    if (tab.classList.contains("is-active")) {
      if (tab.dataset.scope) activeScope = tab.dataset.scope;
      if (tab.dataset.range) activeRange = tab.dataset.range;
    }
  });

  function syncFilterDom() {
    filterTabs.forEach((tab) => {
      let isCurrent = false;
      if (tab.dataset.scope) isCurrent = tab.dataset.scope === activeScope;
      if (tab.dataset.range) isCurrent = tab.dataset.range === activeRange;
      tab.classList.toggle("is-active", isCurrent);
      tab.setAttribute("aria-selected", String(isCurrent));
    });
  }

  function render() {
    if (!container) return;
    const data = lastSnapshot || { totalTokens: 0, estimatedApiRefCostUsd: 0, models: [] };
    const totalTokens = Math.max(0, Number(data.totalTokens) || 0);
    const totalCostUsd = Number(data.estimatedApiRefCostUsd) || 0;
    const models = Array.isArray(data.models) ? data.models : [];

    if (totalCountEl) {
      const exactStr = Math.round(totalTokens).toLocaleString("en-US");
      const isMinimal =
        typeof document !== "undefined" &&
        document.documentElement?.classList?.contains("ui-minimal");
      totalCountEl.textContent = isMinimal ? formatCompactTokens(totalTokens) : exactStr;
      totalCountEl.title = `${exactStr} tokens`;
    }
    const hasUnpriced = models.some((m) => {
      const isSafety = isSafetyAuditModelKey(m?.model || m?.name) || Boolean(m?.isSafetyAudit);
      if (isSafety) return false;
      return Boolean(m?.isUnpriced) || m?.estimatedCostUsd === null || m?.estimatedCostUsd === undefined;
    });
    const hasPriced = models.some((m) => {
      const isSafety = isSafetyAuditModelKey(m?.model || m?.name) || Boolean(m?.isSafetyAudit);
      if (isSafety) return false;
      return !m?.isUnpriced && m?.estimatedCostUsd !== null && m?.estimatedCostUsd !== undefined;
    });
    if (totalCostEl) {
      if (models.length > 0 && hasUnpriced && !hasPriced) {
        totalCostEl.textContent = tr("usage.unpricedRef", "未定价参考");
        totalCostEl.title = "";
      } else if (hasUnpriced) {
        totalCostEl.textContent = `${formatUsd(totalCostUsd)}+`;
        totalCostEl.title = "";
      } else {
        totalCostEl.textContent = formatUsd(totalCostUsd);
        totalCostEl.title = "";
      }
    }

    const headerTextSig = `${totalCountEl?.textContent || ""}|${totalCostEl?.textContent || ""}`;
    if (headerTextSig !== lastHeaderTextSig) {
      lastHeaderTextSig = headerTextSig;
      scheduleHeaderLayoutSync();
    }

    if (!hasUserToggled && expandedNames.size === 0 && models[0]?.model) {
      expandedNames.add(String(models[0].model));
    }

    const modelsSig = [
      totalTokens,
      ...models.map((m) => [
        m.model || m.name || "",
        m.totalTokens || 0,
        m.estimatedCostUsd ?? "",
        m.isUnpriced ? 1 : 0,
        m.cacheRead || 0,
        m.uncachedInput || 0,
        m.output || 0,
        m.cacheHitPct ?? "",
        m.sharePct ?? "",
        m.auditMeta
          ? `${m.auditMeta.calls || 0},${m.auditMeta.stage || 0},${m.auditMeta.triggeredCalls || 0},${m.auditMeta.fallbackCalls || 0},${m.auditMeta.errorCalls || 0},${m.auditMeta.inputChars || 0},${m.auditMeta.outputChars || 0},${m.auditMeta.blockedMs || 0},${m.auditMeta.estimatedRefCostUsd || 0}`
          : "",
      ].join(":")),
    ].join("|");
    if (modelsSig === lastModelsSig && container.children?.length > 0) {
      return;
    }
    lastModelsSig = modelsSig;

    container.innerHTML = "";

    if (models.length === 0) {
      const emptyEl = document.createElement("div");
      emptyEl.className = "token-empty-tip";
      emptyEl.textContent = tr("usage.empty", "当前筛选范围暂无模型用量");
      container.appendChild(emptyEl);
      return;
    }

    models.forEach((m, modelIdx) => {
      const rawModelKey = String(m.model || m.name || "unknown");
      const isUnrecorded = rawModelKey === "__unrecorded__";
      const isSafetyAudit = isSafetyAuditModelKey(rawModelKey) || Boolean(m.isSafetyAudit);
      const isUnpriced =
        Boolean(m.isUnpriced) || m.estimatedCostUsd === null || m.estimatedCostUsd === undefined;
      const displayName = isUnrecorded
        ? tr("usage.unrecordedModel", "历史未记录模型（v2.33前）")
        : rawModelKey === "__safety_audit__"
          ? tr("usage.safetyAuditModel", "安全审查")
          : rawModelKey;
      const costText = isSafetyAudit
        ? tr("usage.safetyAuditBadge", "估算")
        : isUnpriced
          ? tr("usage.unpricedRef", "未定价参考")
          : formatUsd(m.estimatedCostUsd);

      const modelTotal = Math.max(0, Number(m.totalTokens) || 0);
      const cacheRead = Math.max(0, Number(m.cacheRead) || 0);
      const uncachedInput = Math.max(0, Number(m.uncachedInput) || 0);
      const output = Math.max(0, Number(m.output) || 0);
      const totalInput = cacheRead + uncachedInput;

      const hitPct = Number.isFinite(Number(m.cacheHitPct))
        ? Math.min(100, Math.max(0, Math.round(Number(m.cacheHitPct))))
        : (totalInput > 0 ? Math.round((cacheRead / totalInput) * 100) : 0);
      const missPct = totalInput > 0 ? Math.max(0, 100 - hitPct) : 0;

      const rawShare = Number.isFinite(Number(m.sharePct))
        ? Number(m.sharePct)
        : (totalTokens > 0 ? (modelTotal / totalTokens) * 100 : 0);
      const barWidth = modelTotal > 0 ? Math.min(100, Math.max(1.5, rawShare)) : 0;
      const isExpanded = expandedNames.has(rawModelKey);

      const tierClass = modelIdx === 0 ? " is-primary" : modelIdx === 1 ? " is-secondary" : " is-tertiary";
      const item = document.createElement("div");
      item.className = `model-item${tierClass}${isSafetyAudit ? " is-safety-audit" : ""}${isExpanded ? " is-expanded" : ""}`;

      const headerBtn = document.createElement("button");
      headerBtn.type = "button";
      headerBtn.className = "model-header";
      headerBtn.setAttribute("aria-expanded", String(isExpanded));

      const headerTop = document.createElement("div");
      headerTop.className = "model-header-top";

      const nameWrap = document.createElement("div");
      nameWrap.className = "model-name-wrap";
      nameWrap.appendChild(createSvgIcon("chevron"));
      nameWrap.appendChild(createSvgIcon(isSafetyAudit ? "shield" : "spark"));

      const nameSpan = document.createElement("span");
      nameSpan.className = "model-item-name";
      if (isSafetyAudit) {
        const am = m.auditMeta || {};
        const totalChars =
          Number(am.inputChars ?? am.totalInputChars ?? 0) +
          Number(am.outputChars ?? am.totalOutputChars ?? 0);
        const stageTag = am.stage === 3 ? "Stage 3 复审" : "Stage 2 初审";
        const refCost = Number(am.estimatedRefCostUsd || 0);
        const refNote = refCost > 0 ? `；按 API 单价参考约 ${formatRowCostUsd(refCost)}（不计入主账单）` : "（不计入主账单）";
        nameSpan.title = `${displayName} · 后台安全审查 ${stageTag}（${Number(am.calls || 0)} 次；原始模型 ${am.rawModel || am.resolvedModel || displayName}；日志 ${totalChars.toLocaleString("en-US")} 字符 ÷ 3.5 估算${refNote}）`;
      } else {
        nameSpan.title = displayName;
      }
      nameSpan.textContent = displayName;
      nameWrap.appendChild(nameSpan);

      if (isSafetyAudit) {
        const auditBadge = document.createElement("span");
        auditBadge.className = "model-audit-tag";
        auditBadge.textContent = tr("usage.safetyAuditBadge", "估算");
        nameWrap.appendChild(auditBadge);
      }

      const metricsRight = document.createElement("div");
      metricsRight.className = "model-metrics-right";

      const tokensSpan = document.createElement("span");
      tokensSpan.className = "model-item-tokens";
      tokensSpan.textContent = isSafetyAudit
        ? `~${Math.round(modelTotal).toLocaleString("en-US")}`
        : Math.round(modelTotal).toLocaleString("en-US");

      const costSpan = document.createElement("span");
      costSpan.className = "model-item-cost";
      costSpan.textContent = costText;
      if (isSafetyAudit) {
        const refCost = Number(m.auditMeta?.estimatedRefCostUsd || 0);
        costSpan.title =
          refCost > 0
            ? `不计入主账单；按 API 单价参考约 ${formatRowCostUsd(refCost)}`
            : "日志字节估算，不计入主账单";
      }

      metricsRight.appendChild(tokensSpan);
      metricsRight.appendChild(costSpan);

      headerTop.appendChild(nameWrap);
      headerTop.appendChild(metricsRight);

      const barTrack = document.createElement("div");
      barTrack.className = "model-bar-track";
      const barFill = document.createElement("div");
      barFill.className = "model-bar-fill";
      barFill.style.width = `${barWidth.toFixed(2)}%`;
      barTrack.appendChild(barFill);

      headerBtn.appendChild(headerTop);
      headerBtn.appendChild(barTrack);

      const details = document.createElement("div");
      details.className = "model-details";
      if (isSafetyAudit) {
        const am = m.auditMeta || {};
        const calls = Number(am.calls || 0);
        const triggered = Number(am.triggeredCalls || 0);
        const fallbacks = Number(am.fallbackCalls || 0);
        const errCalls = Number(am.errorCalls || 0);
        const maxSev = Number(am.maxSeverity || 0);
        const blockedMs = Math.max(0, Number(am.blockedMs || 0));
        const avgDurMs = Math.max(0, Number(am.avgDurationMs || 0));
        const inChars = Math.max(0, Number(am.inputChars ?? am.totalInputChars ?? 0));
        const outChars = Math.max(0, Number(am.outputChars ?? am.totalOutputChars ?? 0));
        const inLow = Math.max(0, Number(am.estInputLower ?? Math.round(inChars / 4)));
        const inHigh = Math.max(0, Number(am.estInputUpper ?? Math.round(inChars / 3)));
        const refCost = Number(am.estimatedRefCostUsd || 0);

        const callPillParts = [`${calls} 次`];
        if (triggered > 0) callPillParts.push(am.stage === 3 ? `拦截 ${triggered}` : `升级 ${triggered}`);
        if (fallbacks > 0) callPillParts.push(`降级 ${fallbacks}`);

        const callTitleParts = [
          am.monitorName ? `监控器 ${am.monitorName}` : "",
          am.rawModel ? `原始模型 ${am.rawModel}` : "",
          `调用 ${calls} 次`,
          triggered > 0 ? `触发 ${triggered} 次` : "",
          fallbacks > 0 ? `降级直通 ${fallbacks} 次` : "",
          maxSev > 0 ? `最高严重度 ${maxSev}` : "",
          blockedMs > 0 ? `累计耗时 ${formatDurationMs(blockedMs)}` : "",
        ].filter(Boolean);

        details.appendChild(
          createDetailRow({
            label: tr("usage.safetyAuditCalls", "调用 / 触发"),
            pillText: callPillParts.join(" · "),
            pillClass: triggered > 0 || fallbacks > 0 ? "detail-rate-miss" : "detail-rate-audit",
            valueText: avgDurMs > 0 ? `${formatDurationMs(avgDurMs)}/次` : `Stage ${am.stage || 2}`,
            title: callTitleParts.join(" · "),
          })
        );
        details.appendChild(
          createDetailRow({
            label: tr("usage.safetyAuditEstIn", "估算输入"),
            pillText: `${formatCompactTokens(inChars)} 字符`,
            pillClass: "detail-rate-audit",
            valueText: `~${Math.round(uncachedInput).toLocaleString("en-US")}`,
            title: `日志格式化轨迹 ${inChars.toLocaleString("en-US")} 字符；估算区间 ${inLow.toLocaleString("en-US")} ~ ${inHigh.toLocaleString("en-US")} tok（字符÷4 ~ 字符÷3）`,
          })
        );
        details.appendChild(
          createDetailRow({
            label: tr("usage.safetyAuditEstOut", "估算输出"),
            pillText:
              errCalls > 0
                ? `异常 ${errCalls}`
                : refCost > 0
                  ? `参考 ${formatRowCostUsd(refCost)}`
                  : tr("usage.safetyAuditBadge", "估算"),
            pillClass: errCalls > 0 ? "detail-rate-miss" : "detail-rate-audit",
            valueText: `~${Math.round(output).toLocaleString("en-US")}`,
            title: `日志审查响应 ${outChars.toLocaleString("en-US")} 字符；不计入主账单${refCost > 0 ? `（按 API 单价参考约 ${formatRowCostUsd(refCost)}）` : ""}`,
          })
        );
      } else {
        details.appendChild(
          createDetailRow({
            label: tr("usage.cacheHit", "输入 (缓存命中)"),
            pillText: `${hitPct}%`,
            pillClass: "detail-rate-hit",
            valueText: Math.round(cacheRead).toLocaleString("en-US"),
          })
        );
        details.appendChild(
          createDetailRow({
            label: tr("usage.cacheMiss", "输入 (缓存未命中)"),
            pillText: `${missPct}%`,
            pillClass: "detail-rate-miss",
            valueText: Math.round(uncachedInput).toLocaleString("en-US"),
          })
        );
        details.appendChild(
          createDetailRow({
            label: tr("usage.output", "输出"),
            valueText: Math.round(output).toLocaleString("en-US"),
          })
        );
      }

      headerBtn.addEventListener("click", () => {
        hasUserToggled = true;
        const nextExpanded = !item.classList.contains("is-expanded");
        item.classList.toggle("is-expanded", nextExpanded);
        headerBtn.setAttribute("aria-expanded", String(nextExpanded));
        if (nextExpanded) {
          expandedNames.add(rawModelKey);
        } else {
          expandedNames.delete(rawModelKey);
        }
      });

      item.appendChild(headerBtn);
      item.appendChild(details);
      container.appendChild(item);
    });
  }

  filterTabs.forEach((tab) => {
    const onTabClick = () => {
      const nextScope = tab.dataset.scope || activeScope;
      const nextRange = tab.dataset.range || activeRange;
      if (nextScope === activeScope && nextRange === activeRange) return;

      activeScope = nextScope;
      activeRange = nextRange;
      syncFilterDom();
      onFilterChange?.({ scope: activeScope, range: activeRange });
    };
    tab.addEventListener("click", onTabClick);
    cleanups.push(() => tab.removeEventListener("click", onTabClick));
  });

  // ========== Per-Request Logs Modal ==========
  function syncReqModalFilterDom() {
    reqScopeTabs.forEach((btn) => {
      const cur = btn.getAttribute("data-req-scope") === reqState.scope;
      btn.classList.toggle("is-active", cur);
      btn.setAttribute("aria-selected", String(cur));
    });
    reqRangeTabs.forEach((btn) => {
      const cur = btn.getAttribute("data-req-range") === reqState.range;
      btn.classList.toggle("is-active", cur);
      btn.setAttribute("aria-selected", String(cur));
    });
    reqStatusTabs.forEach((btn) => {
      const cur = btn.getAttribute("data-req-status") === reqState.status;
      btn.classList.toggle("is-active", cur);
      btn.setAttribute("aria-selected", String(cur));
    });
    if (reqScopeBadgeEl) {
      const scopeLabel =
        reqState.scope === "global"
          ? tr("usage.scopeGlobal", "全局")
          : tr("usage.scopeCurrent", "当前");
      const rangeLabel =
        reqState.range === "today"
          ? tr("usage.rangeToday", "今天")
          : reqState.range === "7d"
            ? tr("usage.range7d", "近七天")
            : tr("usage.range30d", "近一个月");
      const ctx = typeof getActiveConvContext === "function" ? getActiveConvContext() : null;
      const convSuffix =
        reqState.scope === "current" && ctx?.convTitle && ctx.convTitle !== "同步中…"
          ? ` · ${ctx.convTitle}`
          : "";
      reqScopeBadgeEl.textContent = `${scopeLabel} · ${rangeLabel}${convSuffix}`;
      reqScopeBadgeEl.title = reqScopeBadgeEl.textContent;
    }
  }

  function renderReqMessageRow(text, isError = false) {
    if (!reqTableBody) return;
    reqTableBody.textContent = "";
    const trEl = document.createElement("tr");
    trEl.className = "req-empty-row";
    const td = document.createElement("td");
    td.setAttribute("colspan", "10");
    td.className = isError ? "req-empty-cell is-error" : "req-empty-cell";
    td.textContent = text;
    trEl.appendChild(td);
    reqTableBody.appendChild(trEl);
  }

  function renderReqSummary(summary) {
    if (!reqSummaryBar) return;
    reqSummaryBar.textContent = "";
    const s = summary || {};
    const totalCount = Number(s.totalCount || 0);
    const errorCount = Number(s.errorCount || 0);
    const hitText =
      s.avgCacheHitPct === null || s.avgCacheHitPct === undefined ? "—" : `${s.avgCacheHitPct}%`;
    const costText =
      s.hasUnpriced && Number(s.estimatedCostUsd || 0) === 0
        ? tr("usage.unpricedRef", "未定价参考")
        : s.hasUnpriced
          ? `${formatUsd(s.estimatedCostUsd)}+`
          : formatUsd(s.estimatedCostUsd);
    const speedText =
      s.avgTokPerSec !== null && s.avgTokPerSec !== undefined
        ? `${Number(s.avgTokPerSec).toFixed(1)} tok/s`
        : "—";

    const chips = [
      {
        label: "请求数",
        value: errorCount > 0 ? `${totalCount}（异常 ${errorCount}）` : String(totalCount),
        mod: errorCount > 0 ? "is-warn" : "",
      },
      { label: "总输入", value: formatCompactTokens(s.totalInput || 0) },
      { label: "总输出", value: formatCompactTokens(s.totalOutput || 0) },
      { label: "平均命中", value: hitText, mod: Number(s.avgCacheHitPct) >= 70 ? "is-hit" : "" },
      { label: "估算费用", value: costText },
      { label: "均速", value: speedText },
    ];

    chips.forEach((chip) => {
      const box = document.createElement("div");
      box.className = `req-summary-chip${chip.mod ? ` ${chip.mod}` : ""}`;
      const lbl = document.createElement("span");
      lbl.className = "req-summary-label";
      lbl.textContent = chip.label;
      const val = document.createElement("span");
      val.className = "req-summary-val";
      val.textContent = chip.value;
      box.appendChild(lbl);
      box.appendChild(val);
      reqSummaryBar.appendChild(box);
    });
  }

  function renderReqModelOptions(models) {
    if (!reqModelSelect) return;
    const prevVal = reqState.model;
    reqModelSelect.textContent = "";

    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = tr("usage.reqAllModels", "全部模型");
    reqModelSelect.appendChild(allOpt);

    const list = Array.isArray(models) ? models : [];
    let hasPrev = prevVal === "";
    list.forEach((m) => {
      const id = String(m?.id || "");
      if (!id) return;
      if (id === prevVal) hasPrev = true;
      const opt = document.createElement("option");
      opt.value = id;
      const label =
        id === "__unrecorded__"
          ? tr("usage.unrecordedModel", "历史未记录模型（v2.33前）")
          : id === "__safety_audit__"
            ? `${tr("usage.safetyAuditModel", "安全审查")} (${tr("usage.safetyAuditBadge", "估算")})`
            : isSafetyAuditModelKey(id)
              ? `${id} (${tr("usage.safetyAuditBadge", "估算")})`
              : id;
      opt.textContent = `${label} (${Number(m.calls || 0)})`;
      reqModelSelect.appendChild(opt);
    });

    if (prevVal && !hasPrev) {
      const staleOpt = document.createElement("option");
      staleOpt.value = prevVal;
      staleOpt.textContent = prevVal;
      reqModelSelect.appendChild(staleOpt);
    }
    reqModelSelect.value = prevVal;
  }

  function renderReqRows(data) {
    if (!reqTableBody) return;
    const items = Array.isArray(data?.items) ? data.items : [];
    const totalCount = Number(data?.totalCount || 0);
    reqState.totalCount = totalCount;

    renderReqSummary(data?.summary);
    renderReqModelOptions(data?.models);

    const totalPages = Math.max(1, Math.ceil(totalCount / REQ_PAGE_SIZE));
    const curPage = Math.min(reqState.page, totalPages - 1);
    reqState.page = Math.max(0, curPage);

    if (reqPageInfoEl) {
      reqPageInfoEl.textContent =
        totalCount > 0
          ? `第 ${reqState.page + 1} / ${totalPages} 页 · 共 ${totalCount.toLocaleString("en-US")} 条`
          : "0 / 0";
    }
    if (reqPrevPageBtn) reqPrevPageBtn.disabled = reqState.page <= 0;
    if (reqNextPageBtn) reqNextPageBtn.disabled = !data?.hasMore;

    if (items.length === 0) {
      renderReqMessageRow(tr("usage.reqEmpty", "当前筛选条件下暂无请求记录"));
      return;
    }

    reqTableBody.textContent = "";
    items.forEach((row) => {
      const trEl = document.createElement("tr");
      trEl.className = `req-row is-${row.status || "ok"}`;

      // 1. 时间
      const timeInfo = formatRequestTime(row.createdAtMs);
      const tdTime = document.createElement("td");
      tdTime.className = "col-time is-mono";
      tdTime.textContent = timeInfo.short;
      const convMeta = row.convTitle
        ? `${row.convWorkspace ? `[${row.convWorkspace}] ` : ""}${row.convTitle}`
        : row.convId
          ? row.convId.slice(0, 8)
          : "";
      tdTime.title = [timeInfo.full, convMeta, `#${row.stepIndex}`].filter(Boolean).join(" · ");

      // 2. model_id
      const isSafetyAudit = isSafetyAuditModelKey(row.model) || Boolean(row.isSafetyAudit);
      const tdModel = document.createElement("td");
      tdModel.className = "col-model";
      const modelSpan = document.createElement("span");
      modelSpan.className = isSafetyAudit
        ? "req-model-pill is-mono is-safety-audit"
        : "req-model-pill is-mono";
      const modelDisplay =
        row.model === "__unrecorded__"
          ? tr("usage.unrecordedModel", "历史未记录模型（v2.33前）")
          : row.model === "__safety_audit__"
            ? `${tr("usage.safetyAuditModel", "安全审查")} · S${row.auditStage || 2}`
            : row.model || "—";
      modelSpan.textContent = modelDisplay;
      if (isSafetyAudit) {
        const parts = [
          `${modelDisplay} (S${row.auditStage || 2})`,
          row.auditRawModel || row.upstreamModel || "",
          row.auditMonitor ? `[${row.auditMonitor}]` : "",
          row.auditSeverity > 0 ? `严重度 ${row.auditSeverity}` : "",
          row.auditConfidence > 0 ? `置信度 ${row.auditConfidence}` : "",
          row.auditFallback ? "降级直通" : "",
          row.auditTriggerRule ? `规则: ${row.auditTriggerRule}` : "",
          row.auditReason ? `· ${row.auditReason}` : "",
        ].filter(Boolean);
        modelSpan.title = parts.join(" ");
      } else {
        const reqSource = row.requestedModelLabel || row.requestedModel || "";
        modelSpan.title =
          reqSource && reqSource !== modelDisplay
            ? `${modelDisplay}（请求：${reqSource}）`
            : modelDisplay;
      }
      tdModel.appendChild(modelSpan);

      // 3. 输入 (总输入 = 缓存命中 + 未命中)
      const tdIn = document.createElement("td");
      tdIn.className = "col-num is-mono";
      if (isSafetyAudit) {
        tdIn.textContent = row.totalInput > 0 ? `~${row.totalInput.toLocaleString("en-US")}` : "0";
        const inChars = Number(row.auditInputChars || 0);
        if (inChars > 0 || row.totalInput > 0) {
          tdIn.title = `估算输入 ~${row.totalInput.toLocaleString("en-US")} tok（日志格式化轨迹 ${inChars.toLocaleString("en-US")} 字节 ÷ 3.5）`;
        }
      } else {
        tdIn.textContent = row.totalInput > 0 ? row.totalInput.toLocaleString("en-US") : "0";
        if (row.totalInput > 0) {
          tdIn.title = `总输入 ${row.totalInput.toLocaleString("en-US")}（缓存命中 ${row.cacheRead.toLocaleString("en-US")} + 未命中 ${row.uncachedInput.toLocaleString("en-US")}）`;
        }
      }

      // 4. 输出 (含精确思考/可见拆分)
      const tdOut = document.createElement("td");
      tdOut.className = "col-num is-mono";
      const outLabel = row.output > 0 ? row.output.toLocaleString("en-US") : "0";
      if (isSafetyAudit) {
        tdOut.textContent = row.output > 0 ? `~${outLabel}` : "0";
        const outChars = Number(row.auditOutputChars || 0);
        if (outChars > 0 || row.output > 0) {
          tdOut.title = `估算输出 ~${outLabel} tok（审查返回 ${outChars.toLocaleString("en-US")} 字节 ÷ 3.5）`;
        }
      } else if (typeof row.thinkingTokens === "number" && row.thinkingTokens > 0 && typeof row.thinkingPct === "number") {
        tdOut.textContent = row.thinkingPct >= 20 ? `${outLabel} (思${row.thinkingPct}%)` : outLabel;
        const visOut =
          typeof row.visibleOutput === "number"
            ? row.visibleOutput
            : Math.max(0, row.output - row.thinkingTokens);
        tdOut.title = `总输出 ${outLabel} = 思考 ${row.thinkingTokens.toLocaleString("en-US")} (${row.thinkingPct}%) + 可见/工具 ${visOut.toLocaleString("en-US")}`;
      } else {
        tdOut.textContent = outLabel;
      }

      // 5. 缓存命中率 (附活跃会话缓存掉底诊断)
      const tdHit = document.createElement("td");
      tdHit.className = "col-center";
      if (row.cacheHitPct === null || row.cacheHitPct === undefined) {
        tdHit.textContent = "—";
        tdHit.classList.add("is-muted");
      } else {
        const hitPill = document.createElement("span");
        const hitPct = Number(row.cacheHitPct);
        const hitTier = hitPct >= 70 ? "is-high" : hitPct >= 30 ? "is-mid" : "is-low";
        hitPill.className = `req-hit-pill ${hitTier}`;
        hitPill.textContent = `${hitPct}%`;
        tdHit.appendChild(hitPill);

        const dropLabels = {
          model_switch: { tag: "切换模型", cls: "is-switch", tip: "切换模型导致前缀缓存重算" },
          tier_switch: { tag: "切换档位", cls: "is-tier", tip: "同模型切换思考档位，服务端缓存池不互通" },
          compact_reset: { tag: "对话压缩", cls: "is-compact", tip: "执行 /compact 压缩上下文后重建前缀缓存" },
          idle_ttl: { tag: "空闲超时", cls: "is-idle", tip: "与上轮间隔超过 5 分钟，服务端隐式缓存过期重算" },
          error_retry: { tag: "异常重试", cls: "is-error", tip: "请求异常/拦截或上轮报错重试导致缓存失效" },
          host_restart: { tag: "宿主重建", cls: "is-restart", tip: "上下文骤降（对话回溯或宿主/服务重建）" },
          prefix_break: { tag: "部分失效", cls: "is-prefix", tip: "仅命中前段前缀，后续历史缓存失效或分片被驱逐" },
          cache_evict: { tag: "节点穿透", cls: "is-evict", tip: "活跃期内缓存归零（多为服务端切节点/KV驱逐，偶见规则或工具变更）" },
        };
        const dropInfo = row.cacheDropReason ? dropLabels[row.cacheDropReason] : null;
        if (dropInfo) {
          const dropBadge = document.createElement("span");
          dropBadge.className = `req-cache-drop-badge ${dropInfo.cls}`;
          dropBadge.textContent =
            row.cacheDropReason === "idle_ttl" && row.cacheDropGapMin
              ? `超时${row.cacheDropGapMin}m`
              : dropInfo.tag;
          dropBadge.title = row.cacheDropDetail || dropInfo.tip;
          tdHit.appendChild(dropBadge);
        }
      }

      // 6. 费用
      const tdCost = document.createElement("td");
      tdCost.className = "col-num is-mono";
      if (isSafetyAudit) {
        tdCost.textContent = tr("usage.safetyAuditBadge", "估算");
        tdCost.classList.add("is-muted");
        tdCost.title =
          Number(row.auditRefCostUsd || 0) > 0
            ? `不计入主账单；按 API 公开单价参考约 ${formatRowCostUsd(row.auditRefCostUsd)}`
            : "安全审查按日志字节估算，不计入主账单";
      } else {
        tdCost.textContent = formatRowCostUsd(row.estimatedCostUsd);
        if (row.estimatedCostUsd === null) {
          tdCost.classList.add("is-muted");
          tdCost.title = tr("usage.unpricedRef", "未定价参考");
        } else {
          tdCost.title = "按 API 公开单价估算参考";
        }
      }

      // 7. 首字 (TTFT - 注明含隐藏思考等待)
      const tdTtft = document.createElement("td");
      tdTtft.className = "col-num is-mono";
      tdTtft.textContent = formatTtftMs(row.ttftMs);
      if (!row.ttftMs) {
        tdTtft.classList.add("is-muted");
        tdTtft.title = "当前会话库未记录首字时间 (TTFT)";
      } else if (typeof row.thinkingTokens === "number" && row.thinkingTokens > 0) {
        tdTtft.title = `首字延迟 (TTFT) ${formatTtftMs(row.ttftMs)}（${row.ttftMs}ms；含隐藏思考等待，本轮思考 ${row.thinkingTokens.toLocaleString("en-US")} tok / 占 ${row.thinkingPct ?? 0}%）`;
      } else {
        tdTtft.title = `首字延迟 (TTFT) ${formatTtftMs(row.ttftMs)}（${row.ttftMs}ms；注：含模型隐藏思考耗时）`;
      }

      // 8. 耗时
      const tdDur = document.createElement("td");
      tdDur.className = "col-num is-mono";
      tdDur.textContent = formatDurationMs(row.durationMs);
      if (!row.durationMs) {
        tdDur.classList.add("is-muted");
        tdDur.title =
          row.status === "error"
            ? "异常中断请求未记录完整耗时"
            : "当前记录暂无精确结束时刻";
      } else if (row.ttftMs && row.durationMs > row.ttftMs) {
        const streamMs = row.durationMs - row.ttftMs;
        tdDur.title = `总耗时 ${formatDurationMs(row.durationMs)}（含思考首字 ${formatTtftMs(row.ttftMs)} + 后续输出 ${formatDurationMs(streamMs)}）`;
      } else {
        tdDur.title = `端到端总耗时 ${row.durationMs}ms`;
      }

      // 9. tok速度
      const tdSpeed = document.createElement("td");
      tdSpeed.className = "col-num is-mono";
      if (row.tokPerSec !== null && row.tokPerSec !== undefined) {
        tdSpeed.textContent = `${Number(row.tokPerSec).toFixed(1)}`;
        const streamMs =
          row.ttftMs && row.durationMs > row.ttftMs ? row.durationMs - row.ttftMs : 0;
        const thinkNote =
          typeof row.thinkingTokens === "number" && row.thinkingTokens > 0
            ? `；其中思考 ${row.thinkingTokens} tok (${row.thinkingPct ?? 0}%)`
            : "";
        if (streamMs >= 1500 && row.output > 0) {
          const streamTokS = (row.output / (streamMs / 1000)).toFixed(1);
          tdSpeed.title = `${Number(row.tokPerSec).toFixed(1)} tok/s（端到端：${row.output} tokens / ${(row.durationMs / 1000).toFixed(1)}s${thinkNote}；首字后约 ${streamTokS} tok/s）`;
        } else {
          tdSpeed.title = `${Number(row.tokPerSec).toFixed(1)} tok/s（端到端：${row.output} tokens / ${(row.durationMs / 1000).toFixed(1)}s${thinkNote}；短输出轮受首字与思考等待影响偏低）`;
        }
      } else {
        tdSpeed.textContent = "—";
        tdSpeed.classList.add("is-muted");
      }

      // 10. 状态
      const tdStatus = document.createElement("td");
      tdStatus.className = "col-status";
      const badge = document.createElement("span");
      badge.className = `req-status-badge is-${row.status || "ok"}`;
      const dot = document.createElement("span");
      dot.className = "req-status-dot";
      const labelSpan = document.createElement("span");
      labelSpan.textContent = row.statusLabel || (row.status === "error" ? "失败" : "成功");
      badge.appendChild(dot);
      badge.appendChild(labelSpan);
      if (row.errorText) {
        badge.title = row.errorText;
      } else if (row.toolCallsCount > 0) {
        badge.title = `包含 ${row.toolCallsCount} 次工具调用`;
      }
      tdStatus.appendChild(badge);

      trEl.appendChild(tdTime);
      trEl.appendChild(tdModel);
      trEl.appendChild(tdIn);
      trEl.appendChild(tdOut);
      trEl.appendChild(tdHit);
      trEl.appendChild(tdCost);
      trEl.appendChild(tdTtft);
      trEl.appendChild(tdDur);
      trEl.appendChild(tdSpeed);
      trEl.appendChild(tdStatus);
      reqTableBody.appendChild(trEl);
    });
  }

  async function fetchRequestLogs() {
    if (!reqState.open || destroyed) return;
    const seq = ++reqState.fetchSeq;
    syncReqModalFilterDom();
    if (reqRefreshBtn) reqRefreshBtn.classList.add("is-spinning");
    renderReqMessageRow(tr("usage.reqLoading", "正在加载请求记录…"));

    try {
      const ctx = typeof getActiveConvContext === "function" ? getActiveConvContext() : {};
      const qs = new URLSearchParams({
        scope: reqState.scope,
        range: reqState.range,
        status: reqState.status,
        limit: String(REQ_PAGE_SIZE),
        offset: String(reqState.page * REQ_PAGE_SIZE),
      });
      if (reqState.model) qs.set("model", reqState.model);
      if (reqState.scope === "current") {
        if (ctx?.convId) qs.set("convId", String(ctx.convId));
        if (ctx?.hostConvId) qs.set("hostConvId", String(ctx.hostConvId));
      }
      const data = await requestJson(apiFetch, `/api/telemetry/requests?${qs.toString()}`);
      if (destroyed || !reqState.open || seq !== reqState.fetchSeq) return;
      const fetchedTotal = Number(data?.totalCount || 0);
      const fetchedItems = Array.isArray(data?.items) ? data.items : [];
      if (fetchedTotal > 0 && fetchedItems.length === 0 && reqState.page > 0) {
        reqState.page = Math.max(0, Math.ceil(fetchedTotal / REQ_PAGE_SIZE) - 1);
        void fetchRequestLogs();
        return;
      }
      reqState.lastData = data;
      renderReqRows(data);
      if (reqTableWrap) reqTableWrap.scrollTop = 0;
    } catch (err) {
      if (destroyed || !reqState.open || seq !== reqState.fetchSeq) return;
      const msg = err?.message || tr("usage.reqLoadError", "加载请求记录失败");
      renderReqMessageRow(msg, true);
      onToast?.(msg, "error");
    } finally {
      if (reqRefreshBtn && seq === reqState.fetchSeq) {
        reqRefreshBtn.classList.remove("is-spinning");
      }
    }
  }

  function openRequestsModal() {
    if (!reqModal) return;
    reqState.open = true;
    reqState.scope = activeScope;
    reqState.range = activeRange;
    reqState.status = "all";
    reqState.model = "";
    reqState.page = 0;
    reqModal.hidden = false;
    void fetchRequestLogs();
  }

  function closeRequestsModal() {
    if (!reqModal || !reqState.open) return;
    reqState.open = false;
    reqState.fetchSeq += 1;
    reqModal.hidden = true;
  }

  if (openRequestsBtn) {
    const onOpenClick = () => openRequestsModal();
    openRequestsBtn.addEventListener("click", onOpenClick);
    cleanups.push(() => openRequestsBtn.removeEventListener("click", onOpenClick));
  }

  reqCloseEls.forEach((el) => {
    const onCloseClick = () => closeRequestsModal();
    el.addEventListener("click", onCloseClick);
    cleanups.push(() => el.removeEventListener("click", onCloseClick));
  });

  let exportBusy = false;
  async function exportUsageCsv({ mode = "summary", scope, range, status = "all", model = "" } = {}) {
    if (exportBusy || !apiFetch) return;
    exportBusy = true;
    try {
      const ctx = typeof getActiveConvContext === "function" ? getActiveConvContext() : {};
      const params = new URLSearchParams();
      params.set("mode", mode);
      params.set("scope", scope || activeScope);
      params.set("range", range || activeRange);
      if (status && status !== "all") params.set("status", status);
      if (model) params.set("model", model);
      if ((scope || activeScope) === "current" && ctx?.convId) {
        params.set("convId", ctx.convId);
      }
      const res = await requestJson(apiFetch, `/api/usage/export?${params.toString()}`);
      if (!res || !res.ok) throw new Error(res?.error || "export_failed");
      const csvText = typeof res.csv === "string" ? res.csv : "";
      const filename = res.filename || `agy-usage-${mode}.csv`;
      const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      onToast?.(
        tr("usage.exportSuccess", "已导出 {count} 条记录到 {file}", {
          count: Number(res.rowCount || 0),
          file: filename,
        }),
        "success",
      );
    } catch (err) {
      onToast?.(tr("usage.exportFailed", "导出表格失败：{msg}", { msg: err?.message || "请重试" }), "error");
    } finally {
      exportBusy = false;
    }
  }

  if (tokenExportBtn) {
    const onCardExportClick = () =>
      void exportUsageCsv({ mode: "summary", scope: activeScope, range: activeRange });
    tokenExportBtn.addEventListener("click", onCardExportClick);
    cleanups.push(() => tokenExportBtn.removeEventListener("click", onCardExportClick));
  }

  if (reqExportBtn) {
    const onReqExportClick = () =>
      void exportUsageCsv({
        mode: "requests",
        scope: reqState.scope,
        range: reqState.range,
        status: reqState.status,
        model: reqState.model,
      });
    reqExportBtn.addEventListener("click", onReqExportClick);
    cleanups.push(() => reqExportBtn.removeEventListener("click", onReqExportClick));
  }

  if (reqRefreshBtn) {
    const onRefreshClick = () => void fetchRequestLogs();
    reqRefreshBtn.addEventListener("click", onRefreshClick);
    cleanups.push(() => reqRefreshBtn.removeEventListener("click", onRefreshClick));
  }

  reqScopeTabs.forEach((btn) => {
    const onScopeClick = () => {
      const next = btn.getAttribute("data-req-scope");
      if (!next || next === reqState.scope) return;
      reqState.scope = next;
      reqState.page = 0;
      void fetchRequestLogs();
    };
    btn.addEventListener("click", onScopeClick);
    cleanups.push(() => btn.removeEventListener("click", onScopeClick));
  });

  reqRangeTabs.forEach((btn) => {
    const onRangeClick = () => {
      const next = btn.getAttribute("data-req-range");
      if (!next || next === reqState.range) return;
      reqState.range = next;
      reqState.page = 0;
      void fetchRequestLogs();
    };
    btn.addEventListener("click", onRangeClick);
    cleanups.push(() => btn.removeEventListener("click", onRangeClick));
  });

  reqStatusTabs.forEach((btn) => {
    const onStatusClick = () => {
      const next = btn.getAttribute("data-req-status");
      if (!next || next === reqState.status) return;
      reqState.status = next;
      reqState.page = 0;
      void fetchRequestLogs();
    };
    btn.addEventListener("click", onStatusClick);
    cleanups.push(() => btn.removeEventListener("click", onStatusClick));
  });

  if (reqModelSelect) {
    const onModelChange = () => {
      reqState.model = reqModelSelect.value || "";
      reqState.page = 0;
      void fetchRequestLogs();
    };
    reqModelSelect.addEventListener("change", onModelChange);
    cleanups.push(() => reqModelSelect.removeEventListener("change", onModelChange));
  }

  if (reqPrevPageBtn) {
    const onPrev = () => {
      if (reqState.page <= 0) return;
      reqState.page -= 1;
      void fetchRequestLogs();
    };
    reqPrevPageBtn.addEventListener("click", onPrev);
    cleanups.push(() => reqPrevPageBtn.removeEventListener("click", onPrev));
  }

  if (reqNextPageBtn) {
    const onNext = () => {
      if (!reqState.lastData?.hasMore) return;
      reqState.page += 1;
      void fetchRequestLogs();
    };
    reqNextPageBtn.addEventListener("click", onNext);
    cleanups.push(() => reqNextPageBtn.removeEventListener("click", onNext));
  }

  // ========== 53-Week Usage Heatmap Modal ==========
  function syncHeatmapFilterDom() {
    hmMetricTabs.forEach((btn) => {
      const cur = btn.getAttribute("data-hm-metric") === hmState.metric;
      btn.classList.toggle("is-active", cur);
      btn.setAttribute("aria-selected", String(cur));
    });
  }

  function renderHeatmapModelOptions(models) {
    if (!hmModelSelect) return;
    const prevVal = hmState.model;
    hmModelSelect.textContent = "";

    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = tr("usage.reqAllModels", "全部模型");
    hmModelSelect.appendChild(allOpt);

    const list = Array.isArray(models) ? models : [];
    let hasPrev = prevVal === "";
    list.forEach((m) => {
      const id = String(m?.id || "");
      if (!id) return;
      if (id === prevVal) hasPrev = true;
      const opt = document.createElement("option");
      opt.value = id;
      const label =
        id === "__unrecorded__"
          ? tr("usage.unrecordedModel", "历史未记录模型（v2.33前）")
          : id === "__safety_audit__"
            ? `${tr("usage.safetyAuditModel", "安全审查")} (${tr("usage.safetyAuditBadge", "估算")})`
            : isSafetyAuditModelKey(id)
              ? `${id} (${tr("usage.safetyAuditBadge", "估算")})`
              : id;
      opt.textContent = `${label} (${formatCompactTokens(m.totalTokens || 0)})`;
      hmModelSelect.appendChild(opt);
    });

    if (prevVal && !hasPrev) {
      const staleOpt = document.createElement("option");
      staleOpt.value = prevVal;
      staleOpt.textContent = prevVal;
      hmModelSelect.appendChild(staleOpt);
    }
    hmModelSelect.value = prevVal;
  }

  function renderHeatmapSummary(summary) {
    if (!hmSummaryBar) return;
    hmSummaryBar.textContent = "";
    const s = summary || {};
    const costText =
      s.hasUnpriced && Number(s.estimatedCostUsd || 0) === 0
        ? tr("usage.unpricedRef", "未定价参考")
        : s.hasUnpriced
          ? `${formatUsd(s.estimatedCostUsd)}+`
          : formatUsd(s.estimatedCostUsd);
    const chips = [
      { label: tr("usage.heatmapTotalTokens", "53 周总 Token"), value: formatCompactTokens(s.totalTokens || 0) },
      { label: tr("usage.heatmapTotalCalls", "总调用"), value: Number(s.totalCalls || 0).toLocaleString("en-US") },
      { label: tr("usage.heatmapEstCost", "估算费用"), value: costText },
      {
        label: tr("usage.heatmapActiveDays", "活跃天数"),
        value: `${Number(s.activeDays || 0)} / ${Number(s.totalDays || 0)}`,
        mod: Number(s.activeDays || 0) > 0 ? "is-hit" : "",
      },
      {
        label: tr("usage.heatmapStreak", "连续 / 最长"),
        value: `${Number(s.currentStreak || 0)}d / ${Number(s.longestStreak || 0)}d`,
      },
    ];
    chips.forEach((chip) => {
      const box = document.createElement("div");
      box.className = `req-summary-chip${chip.mod ? ` ${chip.mod}` : ""}`;
      const lbl = document.createElement("span");
      lbl.className = "req-summary-label";
      lbl.textContent = chip.label;
      const val = document.createElement("span");
      val.className = "req-summary-val";
      val.textContent = chip.value;
      box.appendChild(lbl);
      box.appendChild(val);
      hmSummaryBar.appendChild(box);
    });
  }

  function renderHeatmapDayDetail(day) {
    if (!hmDayDetail) return;
    hmDayDetail.textContent = "";
    if (!day) {
      const tip = document.createElement("div");
      tip.className = "hm-detail-empty";
      tip.textContent = tr("usage.heatmapHoverTip", "悬停或点击任意日期查看当日 Token 拆解与主力模型");
      hmDayDetail.appendChild(tip);
      return;
    }

    const head = document.createElement("div");
    head.className = "hm-detail-head";
    const dateEl = document.createElement("span");
    dateEl.className = "hm-detail-date is-mono";
    dateEl.textContent = day.isToday ? `${day.date} · ${tr("usage.rangeToday", "今天")}` : day.date;
    head.appendChild(dateEl);

    const statsEl = document.createElement("div");
    statsEl.className = "hm-detail-stats";
    const parts = [
      `${formatCompactTokens(day.totalTokens || 0)} tok`,
      `${Number(day.calls || 0).toLocaleString("en-US")} ${tr("usage.heatmapCallsUnit", "次请求")}`,
      `${Number(day.convCount || 0)} ${tr("usage.heatmapConvsUnit", "会话")}`,
    ];
    if (day.cacheHitPct !== null && day.cacheHitPct !== undefined) {
      parts.push(`${tr("usage.heatmapCacheHit", "命中")} ${day.cacheHitPct}%`);
    }
    if (day.estimatedCostUsd > 0) {
      parts.push(formatRowCostUsd(day.estimatedCostUsd));
    }
    statsEl.textContent = parts.join(" · ");
    head.appendChild(statsEl);
    hmDayDetail.appendChild(head);

    const modelsWrap = document.createElement("div");
    modelsWrap.className = "hm-detail-models";
    const tops = Array.isArray(day.topModels) ? day.topModels : [];
    if (tops.length === 0) {
      const empty = document.createElement("span");
      empty.className = "hm-detail-empty";
      empty.textContent = tr("usage.heatmapDayEmpty", "当日无模型请求记录");
      modelsWrap.appendChild(empty);
    } else {
      tops.forEach((m) => {
        const pill = document.createElement("span");
        pill.className = "hm-model-chip is-mono";
        const label =
          m.id === "__unrecorded__"
            ? tr("usage.unrecordedModel", "历史未记录模型（v2.33前）")
            : m.id === "__safety_audit__"
              ? tr("usage.safetyAuditModel", "安全审查")
              : m.id;
        pill.textContent = `${label} · ${formatCompactTokens(m.totalTokens)} (${m.sharePct}%)`;
        modelsWrap.appendChild(pill);
      });
    }
    hmDayDetail.appendChild(modelsWrap);
  }

  function renderHeatmap(data) {
    if (!hmCellsGrid) return;
    const days = Array.isArray(data?.days) ? data.days : [];
    const weeks = Math.max(1, Number(data?.weeks || 53));

    if (hmRangeBadge) {
      hmRangeBadge.textContent =
        data?.startDate && data?.endDate ? `${data.startDate} ~ ${data.endDate}` : "";
    }
    renderHeatmapModelOptions(data?.models);
    renderHeatmapSummary(data?.summary);

    if (hmPeakNote) {
      const pk = data?.summary?.peakDay;
      hmPeakNote.textContent = pk
        ? tr("usage.heatmapPeak", "峰值日：{date}（{tokens} · {calls} 次）", {
            date: pk.date,
            tokens: formatCompactTokens(pk.totalTokens),
            calls: Number(pk.calls || 0).toLocaleString("en-US"),
          })
        : tr("usage.heatmapEmpty", "近 53 周暂无活跃用量记录");
    }

    // Month labels aligned to week columns
    if (hmMonthRow) {
      hmMonthRow.textContent = "";
      hmMonthRow.style.gridTemplateColumns = `repeat(${weeks}, 12px)`;
      let lastMonth = -1;
      for (let w = 0; w < weeks; w += 1) {
        const cell = days[w * 7];
        const span = document.createElement("span");
        span.className = "hm-month-lbl";
        if (cell && cell.month !== lastMonth) {
          span.textContent = `${cell.month}月`;
          lastMonth = cell.month;
        }
        hmMonthRow.appendChild(span);
      }
    }

    hmCellsGrid.textContent = "";
    hmCellsGrid.style.gridTemplateColumns = `repeat(${weeks}, 12px)`;

    let selectedObj = null;
    if (hmState.selectedDate) {
      selectedObj = days.find((d) => d.date === hmState.selectedDate && !d.isFuture) || null;
    }
    if (!selectedObj) {
      selectedObj =
        days.find((d) => d.isToday) ||
        [...days].reverse().find((d) => !d.isFuture && (d.totalTokens > 0 || d.calls > 0)) ||
        days.find((d) => !d.isFuture) ||
        null;
      if (selectedObj) hmState.selectedDate = selectedObj.date;
    }

    days.forEach((day) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const lv = hmState.metric === "calls" ? Number(day.callLevel || 0) : Number(day.tokenLevel || 0);
      const isSelected = Boolean(selectedObj && day.date === selectedObj.date);
      btn.className = `hm-cell hm-lv-${lv}${day.isFuture ? " is-future" : ""}${day.isToday ? " is-today" : ""}${isSelected ? " is-selected" : ""}`;
      btn.disabled = Boolean(day.isFuture);
      btn.dataset.date = day.date;
      if (!day.isFuture) {
        const tip = `${day.date} · ${formatCompactTokens(day.totalTokens)} tok · ${day.calls} ${tr("usage.heatmapCallsUnit", "次请求")}`;
        btn.title = tip;
        btn.setAttribute("aria-label", tip);
        const selectThis = () => {
          hmState.selectedDate = day.date;
          hmCellsGrid.querySelectorAll(".hm-cell.is-selected").forEach((el) => el.classList.remove("is-selected"));
          btn.classList.add("is-selected");
          renderHeatmapDayDetail(day);
        };
        btn.addEventListener("mouseenter", () => renderHeatmapDayDetail(day));
        btn.addEventListener("focus", () => renderHeatmapDayDetail(day));
        btn.addEventListener("click", selectThis);
      }
      hmCellsGrid.appendChild(btn);
    });

    renderHeatmapDayDetail(selectedObj);
    if (hmGridScroll) {
      hmGridScroll.scrollLeft = hmGridScroll.scrollWidth;
    }
  }

  async function fetchHeatmap() {
    if (!hmState.open || destroyed) return;
    const seq = ++hmState.fetchSeq;
    syncHeatmapFilterDom();
    if (hmRefreshBtn) hmRefreshBtn.classList.add("is-spinning");
    if (hmDayDetail && !hmState.lastData) {
      hmDayDetail.textContent = tr("usage.heatmapLoading", "正在聚合 53 周用量数据…");
    }

    try {
      const qs = new URLSearchParams({ weeks: "53" });
      if (hmState.model) qs.set("model", hmState.model);
      const data = await requestJson(apiFetch, `/api/telemetry/heatmap?${qs.toString()}`);
      if (destroyed || !hmState.open || seq !== hmState.fetchSeq) return;
      hmState.lastData = data;
      renderHeatmap(data);
    } catch (err) {
      if (destroyed || !hmState.open || seq !== hmState.fetchSeq) return;
      const msg = err?.message || tr("usage.heatmapLoadError", "加载 53 周热力图失败");
      if (hmDayDetail) hmDayDetail.textContent = msg;
      onToast?.(msg, "error");
    } finally {
      if (hmRefreshBtn && seq === hmState.fetchSeq) {
        hmRefreshBtn.classList.remove("is-spinning");
      }
    }
  }

  function openHeatmapModal() {
    if (!hmModal) return;
    hmState.open = true;
    hmModal.hidden = false;
    void fetchHeatmap();
  }

  function closeHeatmapModal() {
    if (!hmModal || !hmState.open) return;
    hmState.open = false;
    hmState.fetchSeq += 1;
    hmModal.hidden = true;
  }

  if (openHeatmapBtn) {
    const onOpenHm = () => openHeatmapModal();
    openHeatmapBtn.addEventListener("click", onOpenHm);
    cleanups.push(() => openHeatmapBtn.removeEventListener("click", onOpenHm));
  }

  hmCloseEls.forEach((el) => {
    const onCloseHm = () => closeHeatmapModal();
    el.addEventListener("click", onCloseHm);
    cleanups.push(() => el.removeEventListener("click", onCloseHm));
  });

  if (hmRefreshBtn) {
    const onRefreshHm = () => void fetchHeatmap();
    hmRefreshBtn.addEventListener("click", onRefreshHm);
    cleanups.push(() => hmRefreshBtn.removeEventListener("click", onRefreshHm));
  }

  hmMetricTabs.forEach((btn) => {
    const onMetricClick = () => {
      const next = btn.getAttribute("data-hm-metric");
      if (!next || next === hmState.metric) return;
      hmState.metric = next;
      syncHeatmapFilterDom();
      if (hmState.lastData) renderHeatmap(hmState.lastData);
    };
    btn.addEventListener("click", onMetricClick);
    cleanups.push(() => btn.removeEventListener("click", onMetricClick));
  });

  if (hmModelSelect) {
    const onHmModelChange = () => {
      hmState.model = hmModelSelect.value || "";
      void fetchHeatmap();
    };
    hmModelSelect.addEventListener("change", onHmModelChange);
    cleanups.push(() => hmModelSelect.removeEventListener("change", onHmModelChange));
  }

  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      if (hmState.open) {
        e.stopImmediatePropagation?.();
        closeHeatmapModal();
      } else if (reqState.open) {
        e.stopImmediatePropagation?.();
        closeRequestsModal();
      }
    }
  };
  document.addEventListener("keydown", onKeyDown, true);
  cleanups.push(() => document.removeEventListener("keydown", onKeyDown, true));

  if (headerEl && typeof ResizeObserver === "function") {
    const headerRo = new ResizeObserver((entries) => {
      const nextWidth = entries?.[0]?.contentRect?.width ?? 0;
      if (Math.abs(nextWidth - lastObservedHeaderWidth) < 0.5) return;
      lastObservedHeaderWidth = nextWidth;
      scheduleHeaderLayoutSync();
    });
    headerRo.observe(headerEl);
    cleanups.push(() => headerRo.disconnect());
  }

  if (typeof MutationObserver === "function" && typeof document !== "undefined" && document.documentElement) {
    const htmlMo = new MutationObserver(() => {
      scheduleHeaderLayoutSync();
    });
    htmlMo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    cleanups.push(() => htmlMo.disconnect());
  }

  cleanups.push(() => {
    if (headerLayoutRaf && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(headerLayoutRaf);
      headerLayoutRaf = 0;
    }
  });

  if (typeof document !== "undefined" && document.fonts?.ready?.then) {
    document.fonts.ready.then(() => {
      if (!destroyed) scheduleHeaderLayoutSync();
    });
  }

  render();
  scheduleHeaderLayoutSync();

  return {
    update(tokenUsage) {
      if (tokenUsage && typeof tokenUsage === "object") {
        lastSnapshot = tokenUsage;
      }
      render();
    },
    getFilter() {
      return { scope: activeScope, range: activeRange };
    },
    setFilter({ scope, range } = {}) {
      if (scope) activeScope = scope;
      if (range) activeRange = range;
      syncFilterDom();
    },
    setTranslator(nextT) {
      translator = nextT;
      lastModelsSig = "";
      lastHeaderTextSig = "";
      render();
      scheduleHeaderLayoutSync();
      if (reqState.open && reqState.lastData) {
        syncReqModalFilterDom();
        renderReqRows(reqState.lastData);
      }
      if (hmState.open && hmState.lastData) {
        syncHeatmapFilterDom();
        renderHeatmap(hmState.lastData);
      }
    },
    destroy() {
      destroyed = true;
      closeRequestsModal();
      closeHeatmapModal();
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
  };
}
