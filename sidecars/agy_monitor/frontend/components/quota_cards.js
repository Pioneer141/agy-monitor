/**
 * Native Antigravity quota cards strip (Gemini / GPT&Claude).
 *
 * Displays official 5-hour and weekly remaining quota rings with live reset
 * countdowns directly beneath the Model Token Usage list.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const RING_RADIUS = 10.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const AUTO_POLL_MS = 120_000;
const COUNTDOWN_TICK_MS = 30_000;
const ACTIVITY_REFRESH_DEBOUNCE_MS = 15_000;

const DEFAULT_GROUPS = [
  { key: "gemini", label: "Gemini", displayName: "Gemini Models" },
  { key: "gpt_claude", label: "GPT&Claude", displayName: "Claude and GPT models" },
];

function translate(tFn, key, fallback, vars) {
  let raw = typeof tFn === "function" ? tFn(key, vars) : "";
  if (!raw || raw === key) raw = fallback;
  if (!vars) return raw;
  return String(raw).replace(/\{\{?(\w+)\}?\}/g, (_, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ""
  );
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatLocalResetClock(resetTimeMs) {
  const ts = Number(resetTimeMs);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatResetCountdown(resetTimeMs, nowMs, tr) {
  const ts = Number(resetTimeMs);
  if (!Number.isFinite(ts) || ts <= 0) {
    return { short: tr("quota.ready", "可用"), long: "" };
  }
  const diffMs = ts - nowMs;
  if (diffMs <= 0) {
    return {
      short: tr("quota.resettingSoon", "即将重置"),
      long: tr("quota.resettingSoon", "即将重置"),
    };
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const mins = totalMinutes % 60;

  if (days >= 1) {
    const short =
      hours > 0
        ? tr("quota.resetDaysHours", "{d}天{h}时重置", { d: days, h: hours })
        : tr("quota.resetDaysOnly", "{d}天后重置", { d: days });
    const long =
      hours > 0 ? `${days}天${hours}小时后` : `${days}天后`;
    return { short, long };
  }
  if (hours >= 1) {
    const short =
      mins > 0
        ? tr("quota.resetHoursMins", "{h}时{m}分重置", { h: hours, m: mins })
        : tr("quota.resetHoursOnly", "{h}小时重置", { h: hours });
    const long =
      mins > 0 ? `${hours}小时${mins}分钟后` : `${hours}小时后`;
    return { short, long };
  }
  if (mins >= 1) {
    const short = tr("quota.resetMinsOnly", "{m}分钟重置", { m: mins });
    return { short, long: `${mins}分钟后` };
  }
  return {
    short: tr("quota.resettingSoon", "即将重置"),
    long: tr("quota.resettingSoon", "即将重置"),
  };
}

function resolveHealthClass(bucket) {
  if (!bucket || bucket.disabled || bucket.remainingFraction === null || bucket.remainingFraction === undefined) {
    return "is-na";
  }
  const pct = Number(bucket.remainingPct);
  if (!Number.isFinite(pct)) return "is-na";
  if (pct < 20) return "is-danger";
  if (pct < 50) return "is-warn";
  return "is-healthy";
}

function createRingSvg(fraction, isAvailable) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "quota-ring-svg");
  svg.setAttribute("width", "24");
  svg.setAttribute("height", "24");
  svg.setAttribute("viewBox", "0 0 28 28");
  svg.setAttribute("aria-hidden", "true");

  const track = document.createElementNS(SVG_NS, "circle");
  track.setAttribute("class", "quota-ring-track");
  track.setAttribute("cx", "14");
  track.setAttribute("cy", "14");
  track.setAttribute("r", String(RING_RADIUS));
  track.setAttribute("fill", "none");
  svg.appendChild(track);

  if (isAvailable) {
    const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
    const dashOffset = RING_CIRCUMFERENCE * (1 - clamped);

    const fill = document.createElementNS(SVG_NS, "circle");
    fill.setAttribute("class", "quota-ring-fill");
    fill.setAttribute("cx", "14");
    fill.setAttribute("cy", "14");
    fill.setAttribute("r", String(RING_RADIUS));
    fill.setAttribute("fill", "none");
    fill.setAttribute("transform", "rotate(-90 14 14)");
    fill.setAttribute("stroke-dasharray", RING_CIRCUMFERENCE.toFixed(2));
    fill.setAttribute("stroke-dashoffset", dashOffset.toFixed(2));
    svg.appendChild(fill);
  }

  return svg;
}

async function requestQuotaJson(apiFetch, url, options = {}) {
  const fetcher =
    typeof apiFetch === "function"
      ? apiFetch
      : typeof window !== "undefined" && typeof window.sidecar?.fetch === "function"
        ? window.sidecar.fetch
        : null;
  if (!fetcher) {
    throw new Error("window.sidecar.fetch is unavailable");
  }
  const reqOpts = { method: "GET", ...options };
  if (reqOpts.body !== undefined && !reqOpts.headers) {
    reqOpts.headers = { "Content-Type": "application/json" };
  }
  const res = await fetcher(url, reqOpts);
  if (res && typeof res.json === "function") {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error || `HTTP ${res.status}`);
      err.status = Number(res.status) || 0;
      err.data = data;
      throw err;
    }
    return data;
  }
  return res ?? {};
}

/**
 * Mounts the 3-column official quota strip onto #quotaCardsStrip.
 */
export function createQuotaCards({ apiFetch, t, onQuotaUpdate, initialEnabled = true, deferStart = false } = {}) {
  const container = document.getElementById("quotaCardsStrip");
  const footerBar = document.getElementById("quotaFooterBar");
  const minimalSourceEl = document.getElementById("quotaMinimalSource");
  const poolsToggleBtn = document.getElementById("quotaPoolsToggleBtn");
  const poolsPopover = document.getElementById("quotaPoolsPopover");
  const poolsGrid = document.getElementById("quotaPoolsGrid");
  const poolsCloseBtn = document.getElementById("quotaPoolsCloseBtn");
  const familyCfgBtn = document.getElementById("quotaFamilyCfgBtn");
  const familySummaryEl = document.getElementById("quotaFamilySummary");
  const familyEditorEl = document.getElementById("quotaFamilyEditor");
  const popoverOriginalParent = poolsPopover?.parentNode || null;
  const popoverOriginalNextSibling = poolsPopover?.nextSibling || null;

  let translator = t;
  let enabled = initialEnabled !== false;
  let poolsOpen = false;
  let familyEditorOpen = false;
  let editorDraftAccountKey = "";
  let familyBusy = false;
  let familyFeedback = "";
  let familyFeedbackTimer = null;
  let stateEpoch = 0;
  let activeFamilyReqId = 0;
  let state = {
    phase: "loading", // loading | ready | unavailable | disabled
    stale: false,
    source: "",
    error: "",
    fetchedAtMs: 0,
    groups: [],
    detailedPools: [],
    familyQuota: null,
  };
  let inFlight = false;
  let destroyed = false;
  let pollTimer = null;
  let tickTimer = null;
  let activityTimer = null;
  let lastNotifiedTokens = null;
  const cleanups = [];

  const tr = (key, fallback, vars) => translate(translator, key, fallback, vars);

  function formatRunwayBrief(runway) {
    if (!runway || typeof runway !== "object") return "";
    if (runway.mode === "exhausted") return tr("quota.runwayExhausted", "已耗尽");
    if (runway.mode === "until_reset") return tr("quota.runwayUntilReset", "可撑至重置");
    if (runway.mode === "depleting" && Number.isFinite(Number(runway.estimatedRunwaySec))) {
      const sec = Math.max(60, Math.round(Number(runway.estimatedRunwaySec)));
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const dur = h > 0 ? (m > 0 ? `${h}h${m}m` : `${h}h`) : `${Math.max(1, m)}m`;
      return tr("quota.runwayEst", "约剩 {dur}", { dur });
    }
    return "";
  }

  function formatCompactTok(n) {
    const v = Math.max(0, Number(n) || 0);
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function formatPct1(n) {
    const v = Math.max(0, Number(n) || 0);
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  }

  function safeFocus(el, preventScroll = true) {
    if (typeof el?.focus !== "function") return;
    try {
      el.focus(preventScroll ? { preventScroll: true } : undefined);
    } catch {
      try { el.focus(); } catch { /* headless DOM */ }
    }
  }

  function isFamilyBudgetEnabled() {
    return Boolean(state.familyQuota?.budget) && state.familyQuota.budget.enabled !== false;
  }

  function showFamilyFeedback(text) {
    familyFeedback = String(text || "");
    if (familyFeedbackTimer) clearTimeout(familyFeedbackTimer);
    if (familyFeedback) {
      familyFeedbackTimer = setTimeout(() => {
        familyFeedbackTimer = null;
        familyFeedback = "";
        if (poolsOpen) { renderFamilySummary(); positionPoolsPopover(); }
      }, 2400);
    }
    if (poolsOpen) renderFamilySummary();
  }

  function syncPoolsButtonBudgetBadge() {
    if (!poolsToggleBtn) return;
    const status = enabled && state.phase === "ready" && isFamilyBudgetEnabled() ? state.familyQuota?.overallBudgetStatus || "ok" : "ok";
    poolsToggleBtn.classList.toggle("is-budget-warn", status === "warn");
    poolsToggleBtn.classList.toggle("is-budget-over", status === "over");
    poolsToggleBtn.title = status === "over"
      ? tr("quota.fourPoolsTitleOver", "本机共享估算已超预算上限，点击展开四池详情")
      : status === "warn"
        ? tr("quota.fourPoolsTitleWarn", "本机共享估算临近预算上限，点击展开四池详情")
        : tr("quota.fourPoolsTitleDefault", "展开查看细分四池配额、本机估算占比与预计可用时长");
  }

  function ensurePoolsPopoverPortaled() {
    if (poolsPopover && typeof document !== "undefined" && document.body && poolsPopover.parentNode !== document.body) {
      document.body.appendChild(poolsPopover);
    }
  }

  function restorePoolsPopoverHome() {
    if (!poolsPopover || !popoverOriginalParent || poolsPopover.parentNode === popoverOriginalParent) return;
    try {
      if (popoverOriginalNextSibling?.parentNode === popoverOriginalParent) popoverOriginalParent.insertBefore(poolsPopover, popoverOriginalNextSibling);
      else popoverOriginalParent.appendChild(poolsPopover);
    } catch { /* detached parent */ }
  }

  function positionPoolsPopover() {
    if (!poolsPopover || !poolsOpen || typeof window === "undefined") return;
    ensurePoolsPopoverPortaled();
    const vw = Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 480);
    const vh = Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 640);
    const margin = vw < 160 || vh < 160 ? 2 : Math.min(10, Math.max(4, Math.floor(vw * 0.03)));
    const gap = Math.min(8, Math.max(2, margin));
    const popW = Math.min(492, Math.max(1, vw - margin * 2));
    const maxAllowedH = Math.max(1, vh - margin * 2);
    poolsPopover.style.width = `${popW}px`;
    poolsPopover.style.maxHeight = `${maxAllowedH}px`;
    poolsPopover.classList.toggle("is-narrow", popW < 400);
    poolsPopover.classList.toggle("is-ultra-narrow", popW < 220);

    const rawRect = poolsToggleBtn?.getBoundingClientRect?.() || null;
    const anchorVisible = Boolean(rawRect && rawRect.width > 0 && rawRect.height > 0 && rawRect.bottom >= 0 && rawRect.top <= vh && rawRect.right >= 0 && rawRect.left <= vw);
    const anchorRight = anchorVisible ? rawRect.right : vw - margin;
    const anchorTop = anchorVisible ? Math.max(margin, Math.min(vh - margin, rawRect.top)) : vh - margin;
    const anchorBottom = anchorVisible ? Math.max(margin, Math.min(vh - margin, rawRect.bottom)) : vh - margin;
    const naturalH = Math.min(maxAllowedH, Math.ceil(poolsPopover.scrollHeight || maxAllowedH));
    const left = Math.max(margin, Math.min(Math.max(margin, vw - margin - popW), anchorRight - popW));
    const rawTop = !anchorVisible
      ? Math.round((vh - naturalH) / 2)
      : (anchorTop - gap - naturalH >= margin || anchorBottom + gap + naturalH > vh - margin ? anchorTop - gap - naturalH : anchorBottom + gap);
    poolsPopover.style.left = `${Math.round(left)}px`;
    poolsPopover.style.top = `${Math.round(Math.max(margin, Math.min(Math.max(margin, vh - margin - naturalH), rawTop)))}px`;
  }

  const getFocusableInPopover = () => poolsPopover
    ? Array.from(poolsPopover.querySelectorAll('button:not([disabled]):not([hidden]), input:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"])')).filter((el) => !el.closest("[hidden]"))
    : [];

  function setFamilyEditorOpen(nextOpen) {
    familyEditorOpen = Boolean(nextOpen) && poolsOpen;
    if (familyEditorEl) familyEditorEl.hidden = !familyEditorOpen;
    if (familyCfgBtn) {
      familyCfgBtn.setAttribute("aria-expanded", String(familyEditorOpen));
      familyCfgBtn.classList.toggle("is-open", familyEditorOpen);
    }
    if (familyEditorOpen) renderFamilyEditor();
    if (poolsOpen) {
      renderFamilySummary();
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(positionPoolsPopover);
      else positionPoolsPopover();
    }
  }

  function setPoolsOpen(nextOpen, { restoreFocus = false } = {}) {
    const wasOpen = poolsOpen;
    poolsOpen = Boolean(nextOpen) && enabled;
    if (poolsOpen) ensurePoolsPopoverPortaled();
    if (poolsPopover) {
      poolsPopover.hidden = !poolsOpen;
      if (poolsOpen && !poolsPopover.hasAttribute("tabindex")) poolsPopover.setAttribute("tabindex", "-1");
    }
    if (poolsToggleBtn) {
      poolsToggleBtn.setAttribute("aria-expanded", String(poolsOpen));
      poolsToggleBtn.classList.toggle("is-open", poolsOpen);
    }
    if (!poolsOpen) {
      setFamilyEditorOpen(false);
      if (wasOpen && restoreFocus && enabled) safeFocus(poolsToggleBtn, false);
      return;
    }
    renderDetailedPools();
    positionPoolsPopover();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(positionPoolsPopover);
    if (!wasOpen && poolsPopover) safeFocus(familyCfgBtn || poolsCloseBtn || poolsPopover);
  }

  function classifyFamilyRequestError(err) {
    const status = Number(err?.status || 0);
    const code = String(err?.data?.errorCode || "").trim();
    if (status === 404) return tr("quota.familyNeedRestart", "需重启插件");
    const byCode = {
      unsupported_state_version: ["quota.familyErrUnsupportedVersion", "本地状态版本过高，已保留原文件"],
      corrupt_state_file: ["quota.familyErrCorruptState", "本地状态文件异常，已保留原文件"],
      lock_lost: ["quota.familyErrLockConflict", "写入冲突，请重试"],
      lock_timeout: ["quota.familyErrLockConflict", "写入冲突，请重试"],
      account_changed: ["quota.familyErrAccountChanged", "账号已切换，请刷新"],
      missing_account: ["quota.familyErrMissingAccount", "尚未识别当前账号"],
      invalid_member_count: ["quota.familyErrInvalidMembers", "人数需为 1~12 整数"],
      invalid_cap: ["quota.familyInvalidInput", "请输入 1~100 整数"],
      invalid_payload: ["quota.familyInvalidInput", "请输入 1~100 整数"],
    };
    if (byCode[code]) return tr(byCode[code][0], byCode[code][1]);
    if (status === 409) return tr("quota.familyErrAccountChanged", "账号已切换，请刷新");
    if (status === 400) return tr("quota.familyInvalidInput", "请输入 1~100 整数");
    return tr("quota.familySaveFailed", "保存失败");
  }

  function isStaleFamilyMutation(reqId, reqEpoch, targetKey) {
    if (destroyed || reqId !== activeFamilyReqId || reqEpoch !== stateEpoch || state.phase !== "ready") return true;
    return Boolean(targetKey) && String(state.familyQuota?.accountKey || "") !== targetKey;
  }

  async function runFamilyMutation(url, buildBody, { boundAccountKey = "", validateRes, onApplied } = {}) {
    if (familyBusy || destroyed) return;
    const currentKey = String(state.familyQuota?.accountKey || "");
    const targetKey = String(boundAccountKey || editorDraftAccountKey || currentKey);
    if (boundAccountKey && currentKey && boundAccountKey !== currentKey) {
      showFamilyFeedback(tr("quota.familyErrAccountChanged", "账号已切换，请刷新"));
      if (poolsOpen && familyEditorOpen) renderFamilyEditor();
      return;
    }
    const reqId = ++activeFamilyReqId;
    const reqEpoch = stateEpoch;
    familyBusy = true;
    showFamilyFeedback(tr("quota.familySaving", "保存中…"));
    try {
      const res = await requestQuotaJson(apiFetch, url, { method: "POST", body: JSON.stringify(buildBody(targetKey)) });
      const respKey = String(res?.familyQuota?.accountKey || res?.accountKey || "");
      if (isStaleFamilyMutation(reqId, reqEpoch, targetKey) || (targetKey && respKey && respKey !== targetKey)) {
        if (reqId === activeFamilyReqId) familyBusy = false;
        return;
      }
      if (!validateRes(res)) throw Object.assign(new Error("Backend not reloaded"), { status: 404 });
      stateEpoch += 1;
      state = {
        ...state,
        ...(Array.isArray(res.detailedPools) ? { detailedPools: res.detailedPools } : {}),
        ...(res.familyQuota ? { familyQuota: res.familyQuota } : res.budget ? { familyQuota: { ...(state.familyQuota || {}), budget: res.budget } } : {}),
      };
      familyBusy = false;
      syncPoolsButtonBudgetBadge();
      onApplied(res);
    } catch (err) {
      if (isStaleFamilyMutation(reqId, reqEpoch, targetKey)) {
        if (reqId === activeFamilyReqId) familyBusy = false;
        return;
      }
      familyBusy = false;
      showFamilyFeedback(classifyFamilyRequestError(err));
    }
  }

  function saveFamilyBudget(payload, { focusKey = "", boundAccountKey = "" } = {}) {
    return runFamilyMutation(
      "/api/quota/family-budget",
      (targetKey) => ({ ...payload, ...(targetKey ? { accountKey: targetKey } : {}) }),
      {
        boundAccountKey,
        validateRes: (res) => Boolean(res?.budget),
        onApplied: (res) => {
          const justDisabled = payload.enabled === false && res.budget?.enabled === false;
          showFamilyFeedback(justDisabled ? tr("quota.familyDisabledDone", "已关闭共享预算") : tr("quota.familySaved", "已保存"));
          if (!poolsOpen) return;
          if (justDisabled) { setFamilyEditorOpen(false); safeFocus(familyCfgBtn); }
          renderDetailedPools();
          if (familyEditorOpen && !justDisabled) renderFamilyEditor({ restoreFocusKey: focusKey });
        },
      }
    );
  }

  function resetFamilyTracking({ boundAccountKey = "" } = {}) {
    return runFamilyMutation(
      "/api/quota/family-reset",
      (targetKey) => ({ accountKey: targetKey }),
      {
        boundAccountKey,
        validateRes: (res) => res?.ok === true,
        onApplied: () => {
          showFamilyFeedback(tr("quota.familyResetDone", "已重置本账号统计"));
          if (poolsOpen) renderDetailedPools();
        },
      }
    );
  }

  function renderFamilySummary() {
    if (!familySummaryEl) return;
    familySummaryEl.textContent = "";
    const backendReady = Boolean(state.familyQuota?.budget);
    const identityReady = state.familyQuota?.identityReady !== false;
    const budgetEnabled = isFamilyBudgetEnabled();
    if (!budgetEnabled && !familyEditorOpen && !familyFeedback) {
      familySummaryEl.hidden = true;
      familySummaryEl.title = "";
      return;
    }
    familySummaryEl.hidden = false;
    const budget = state.familyQuota?.budget || { enabled: false, memberCount: 4, fiveHourCapPct: 25, weeklyCapPct: 25 };
    const status = backendReady && identityReady && budgetEnabled ? state.familyQuota?.overallBudgetStatus || "ok" : (!backendReady || !identityReady ? "warn" : "ok");

    const txt = document.createElement("span");
    txt.className = "quota-family-summary-text";
    txt.textContent = !budgetEnabled && backendReady
      ? tr("quota.familyDisabledLine", "共享预算已关闭（仅显示共享池配额）")
      : tr("quota.familySummaryLine", "共享预算（{n}人）：5h ≤ {h}% · 周 ≤ {w}%", { n: budget.memberCount, h: budget.fiveHourCapPct, w: budget.weeklyCapPct });

    const pill = document.createElement("span");
    pill.className = `quota-family-status-pill is-${status}`;
    familySummaryEl.title = "";
    if (familyFeedback) pill.textContent = familyFeedback;
    else if (!backendReady && state.phase === "ready") {
      pill.textContent = tr("quota.familyNeedRestart", "需重启插件");
      familySummaryEl.title = tr("quota.familyNeedRestartTip", "前端界面已更新，但后台服务仍是旧进程；请在插件管理中关闭再开启 AGY 控制台（或重启 Antigravity）即可生效。");
    } else if (backendReady && !identityReady) pill.textContent = tr("quota.familyIdentityPending", "待识别账号");
    else if (!budgetEnabled) pill.textContent = tr("quota.familyStatusOff", "已关闭");
    else if (status === "over") pill.textContent = tr("quota.familyStatusOver", "已超预算");
    else if (status === "warn") pill.textContent = tr("quota.familyStatusWarn", "临近上限");
    else pill.textContent = tr("quota.familyStatusOk", "预算内");

    familySummaryEl.appendChild(txt);
    familySummaryEl.appendChild(pill);
  }

  function renderFamilyEditor({ restoreFocusKey = "" } = {}) {
    if (!familyEditorEl) return;
    const activeFocusKey = restoreFocusKey || (document.activeElement && familyEditorEl.contains(document.activeElement) ? document.activeElement.getAttribute?.("data-focus-key") || "" : "");
    const focusMap = new Map();
    const identityBlocked = Boolean(state.familyQuota) && state.familyQuota.identityReady === false;
    const makeBtn = (fk, cls, text, onClick) => {
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = cls; btn.textContent = text;
      btn.setAttribute("data-focus-key", fk); focusMap.set(fk, btn);
      if (identityBlocked) {
        btn.disabled = true;
        btn.setAttribute("disabled", "true");
        btn.title = tr("quota.familyErrMissingAccount", "尚未识别当前账号");
      }
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (btn.disabled) return;
        onClick();
      });
      return btn;
    };
    const makeCapInput = (fk, label, val) => {
      const grp = document.createElement("label");
      grp.className = "quota-family-input-group"; grp.textContent = label;
      const inp = document.createElement("input");
      inp.type = "number"; inp.min = "1"; inp.max = "100"; inp.step = "1"; inp.value = String(val);
      inp.className = "quota-family-num-input is-mono"; inp.setAttribute("data-focus-key", fk);
      if (identityBlocked) {
        inp.disabled = true;
        inp.setAttribute("disabled", "true");
      }
      focusMap.set(fk, inp); inp.addEventListener("click", (e) => e.stopPropagation());
      grp.appendChild(inp); grp.appendChild(document.createTextNode("%"));
      return { grp, inp };
    };
    const parseStrictCap = (s) => (/^\d{1,3}$/.test(String(s ?? "").trim()) && Number(s) >= 1 && Number(s) <= 100 ? Number(s) : null);

    familyEditorEl.textContent = "";
    const draftAccountKey = String(state.familyQuota?.accountKey || "");
    editorDraftAccountKey = draftAccountKey;
    const budgetEnabled = isFamilyBudgetEnabled();
    const budget = state.familyQuota?.budget || { enabled: false, memberCount: 4, fiveHourCapPct: 25, weeklyCapPct: 25 };

    const toggleRow = document.createElement("div");
    toggleRow.className = "quota-family-editor-row";
    const toggleLabel = document.createElement("span");
    toggleLabel.textContent = tr("quota.familyToggleLabel", "个人共享估算");
    toggleRow.appendChild(toggleLabel);
    toggleRow.appendChild(makeBtn(
      "toggle-enabled",
      budgetEnabled ? "quota-family-action-btn is-secondary" : "quota-family-action-btn",
      budgetEnabled ? tr("quota.familyDisableBtn", "关闭显示") : tr("quota.familyEnableBtn", "开启共享预算"),
      () => void saveFamilyBudget({ enabled: !budgetEnabled }, { focusKey: "toggle-enabled", boundAccountKey: draftAccountKey })
    ));
    familyEditorEl.appendChild(toggleRow);

    const presetRow = document.createElement("div");
    presetRow.className = "quota-family-editor-row";
    const presetLabel = document.createElement("span");
    presetLabel.textContent = tr("quota.familyMembersLabel", "按人数均分");
    presetRow.appendChild(presetLabel);
    [2, 3, 4, 5, 6].forEach((count) => {
      const share = Math.floor(100 / count);
      const fk = `preset-${count}`;
      const isAct = budgetEnabled && Number(budget.memberCount) === count && Number(budget.fiveHourCapPct) === share && Number(budget.weeklyCapPct) === share;
      const label = 100 % count !== 0
        ? tr("quota.familyPresetApprox", "{n}人 ~{pct}%", { n: count, pct: share })
        : tr("quota.familyPresetItem", "{n}人 {pct}%", { n: count, pct: share });
      presetRow.appendChild(makeBtn(fk, `quota-family-preset-btn${isAct ? " is-active" : ""}`, label, () =>
        void saveFamilyBudget({ enabled: true, memberCount: count, fiveHourCapPct: share, weeklyCapPct: share }, { focusKey: fk, boundAccountKey: draftAccountKey })
      ));
    });
    familyEditorEl.appendChild(presetRow);

    const customRow = document.createElement("div");
    customRow.className = "quota-family-editor-row";
    const c5 = makeCapInput("cap-5h", tr("quota.familyCap5hLabel", "5h上限"), budget.fiveHourCapPct);
    const cW = makeCapInput("cap-weekly", tr("quota.familyCapWeeklyLabel", "周上限"), budget.weeklyCapPct);
    customRow.appendChild(c5.grp);
    customRow.appendChild(cW.grp);
    customRow.appendChild(makeBtn("save", "quota-family-action-btn", tr("quota.familySaveBtn", "保存"), () => {
      const cap5 = parseStrictCap(c5.inp.value);
      const capW = parseStrictCap(cW.inp.value);
      if (cap5 === null) { showFamilyFeedback(tr("quota.familyInvalidInput", "请输入 1~100 整数")); c5.inp.focus?.(); return; }
      if (capW === null) { showFamilyFeedback(tr("quota.familyInvalidInput", "请输入 1~100 整数")); cW.inp.focus?.(); return; }
      void saveFamilyBudget({ enabled: true, memberCount: budget.memberCount, fiveHourCapPct: cap5, weeklyCapPct: capW }, { focusKey: "save", boundAccountKey: draftAccountKey });
    }));
    if (budgetEnabled) {
      const resetBtn = makeBtn("reset", "quota-family-action-btn is-secondary", tr("quota.familyResetBtn", "重置本账号追踪"), () =>
        void resetFamilyTracking({ boundAccountKey: draftAccountKey })
      );
      resetBtn.title = tr("quota.familyResetTitle", "仅清零当前账号的本机 5h 与周统计基线，不影响其他账号");
      customRow.appendChild(resetBtn);
    }
    familyEditorEl.appendChild(customRow);

    const hint = document.createElement("div");
    hint.className = "quota-family-hint";
    hint.textContent = tr("quota.familyHint", "基于本机请求与官方快照差分估算；并发时段按自校准拆分，窗口重置自动清零。");
    familyEditorEl.appendChild(hint);

    if (activeFocusKey && focusMap.has(activeFocusKey)) safeFocus(focusMap.get(activeFocusKey));
  }

  function buildPersonalShareRow({ labelText, winData, sharedWithParent, subSharePct }) {
    if (!winData) return null;
    const status = winData.budgetStatus || "ok";
    const row = document.createElement("div"); row.className = "quota-personal-row";
    const line = document.createElement("div"); line.className = "quota-personal-line is-mono";
    const mine = document.createElement("span"); mine.className = "quota-personal-mine";
    mine.appendChild(document.createTextNode(`${labelText} `));
    const val = document.createElement("span"); val.className = `quota-personal-val is-${status}`;
    val.textContent = `${winData.estimated ? "~" : ""}${formatPct1(winData.myUsedPct)}%`;
    const cap = document.createElement("span"); cap.className = "quota-personal-cap"; cap.textContent = `/${winData.capPct}%`;
    mine.appendChild(val); mine.appendChild(cap);
    if (status === "over" || status === "warn") {
      const badge = document.createElement("span"); badge.className = `quota-personal-badge is-${status}`;
      badge.textContent = status === "over" ? tr("quota.familyOverTag", "超限") : tr("quota.familyWarnTag", "临近");
      mine.appendChild(badge);
    }
    const right = document.createElement("span"); right.className = "quota-personal-pool";
    right.textContent = sharedWithParent
      ? tr("quota.familySubPoolShare", "本池占 {pct}%", { pct: formatPct1(subSharePct) })
      : tr("quota.familyPoolUsed", "池用 {pct}%", { pct: formatPct1(winData.poolUsedPct) });
    line.appendChild(mine); line.appendChild(right); row.appendChild(line);

    const bar = document.createElement("div"); bar.className = "quota-personal-bar";
    const fill = document.createElement("div"); fill.className = `quota-personal-bar-fill is-${status}`;
    fill.style.width = `${Math.max(0, Math.min(100, Number(winData.budgetRatioPct) || 0))}%`;
    bar.appendChild(fill); row.appendChild(bar);
    return row;
  }

  function buildPersonalShareTooltip(ps) {
    if (!ps) return "";
    return [
      [tr("quota.familyTipWin5h", "5h 窗口"), ps.fiveHour],
      [tr("quota.familyTipWinWeekly", "周窗口"), ps.weekly],
    ]
      .filter(([, w]) => Boolean(w))
      .map(([win, w]) => tr("quota.familyTipCompact", "{win}：本机估算 {est}{mine}% / 预算 {cap}%（池用 {pool}% · 剩余 {rem}%）", {
        win, est: w.estimated ? "~" : "", mine: formatPct1(w.myUsedPct), cap: w.capPct,
        pool: formatPct1(w.poolUsedPct), rem: formatPct1(w.remainingPct),
      }))
      .join("\n");
  }

  function renderDetailedPools() {
    renderFamilySummary();
    const curAcctKey = String(state.familyQuota?.accountKey || "");
    const accountSwitchedWhileEditing =
      familyEditorOpen && Boolean(editorDraftAccountKey) && Boolean(curAcctKey) && editorDraftAccountKey !== curAcctKey;
    if (accountSwitchedWhileEditing) {
      showFamilyFeedback(tr("quota.familyErrAccountChanged", "账号已切换，请刷新"));
      renderFamilyEditor();
    } else if (
      familyEditorOpen &&
      familyEditorEl &&
      (!document.activeElement || !familyEditorEl.contains(document.activeElement))
    ) {
      renderFamilyEditor();
    }
    if (!poolsGrid) return;
    poolsGrid.textContent = "";
    const pools = Array.isArray(state.detailedPools) ? state.detailedPools : [];
    if (pools.length === 0) {
      const empty = document.createElement("div");
      empty.className = "quota-pools-empty";
      empty.textContent = tr("quota.fourPoolsEmpty", "暂未读取到配额数据，点击下方配额卡可刷新");
      poolsGrid.appendChild(empty);
      return;
    }
    const nowMs = Date.now();
    pools.forEach((pool) => {
      const card = document.createElement("div");
      card.className = `quota-pool-item is-${pool.key}`;

      const head = document.createElement("div");
      head.className = "quota-pool-head";
      const nameEl = document.createElement("span");
      nameEl.className = "quota-pool-name";
      nameEl.textContent = pool.label || pool.shortLabel || pool.key;
      const badge = document.createElement("span");
      badge.className = pool.isSharedPool ? "quota-pool-tag is-shared" : "quota-pool-tag";
      badge.textContent = pool.isSharedPool
        ? tr("quota.poolShared", "共享主池")
        : tr("quota.poolDirect", "独立配额");
      head.appendChild(nameEl);
      head.appendChild(badge);
      card.appendChild(head);

      const b5 = pool.fiveHour;
      const bw = pool.weekly;
      const pct5 = b5 && !b5.disabled && Number.isFinite(Number(b5.remainingPct)) ? Math.round(Number(b5.remainingPct)) : null;
      const pctW = bw && !bw.disabled && Number.isFinite(Number(bw.remainingPct)) ? Math.round(Number(bw.remainingPct)) : null;

      const bar = document.createElement("div");
      bar.className = "quota-pool-bar";
      const fill = document.createElement("div");
      fill.className = `quota-pool-fill ${resolveHealthClass(b5 || bw)}`;
      fill.style.width = `${pct5 !== null ? pct5 : pctW !== null ? pctW : 0}%`;
      bar.appendChild(fill);
      card.appendChild(bar);

      const metrics = document.createElement("div");
      metrics.className = "quota-pool-metrics is-mono";
      const leftTxt = document.createElement("span");
      const resetStr = b5 && !b5.isFull && b5.resetTimeMs ? ` (${formatResetCountdown(b5.resetTimeMs, nowMs, tr).short})` : "";
      leftTxt.textContent = `5h ${pct5 !== null ? `${pct5}%` : "—"}${resetStr} · 周 ${pctW !== null ? `${pctW}%` : "—"}`;
      const rightTxt = document.createElement("span");
      const rwText = formatRunwayBrief(pool.runway);
      rightTxt.className = "quota-pool-runway";
      rightTxt.textContent = rwText || (pool.tokens5h > 0 ? `5h用 ${formatCompactTok(pool.tokens5h)}` : tr("quota.poolIdle", "近期空闲"));
      metrics.appendChild(leftTxt);
      metrics.appendChild(rightTxt);
      card.appendChild(metrics);

      const ps = pool.personalShare || null;
      if (isFamilyBudgetEnabled() && ps && (ps.fiveHour || ps.weekly)) {
        const personalBox = document.createElement("div");
        personalBox.className = "quota-pool-personal";
        personalBox.title = buildPersonalShareTooltip(ps);

        const row5h = buildPersonalShareRow({
          labelText: ps.sharedWithParent
            ? tr("quota.familyParentMy5h", "主池本机5h")
            : tr("quota.familyMy5h", "本机5h"),
          winData: ps.fiveHour,
          sharedWithParent: ps.sharedWithParent,
          subSharePct: ps.subShare5hPct,
        });
        const rowWk = buildPersonalShareRow({
          labelText: ps.sharedWithParent
            ? tr("quota.familyParentMyWeekly", "主池本机周")
            : tr("quota.familyMyWeekly", "本机周"),
          winData: ps.weekly,
          sharedWithParent: ps.sharedWithParent,
          subSharePct: ps.subShareWeeklyPct,
        });
        if (row5h) personalBox.appendChild(row5h);
        if (rowWk) personalBox.appendChild(rowWk);
        card.appendChild(personalBox);
      }

      const foot = document.createElement("div");
      foot.className = "quota-pool-foot";
      const shareStr = pool.isSharedPool && pool.shareOfParent5hPct > 0 ? ` · 占主池 ${pool.shareOfParent5hPct}%` : "";
      const burnStr = pool.tokens1h > 0 ? `近1h ${formatCompactTok(pool.tokens1h)} tok` : "近1h 无消耗";
      foot.textContent = `5h ${formatCompactTok(pool.tokens5h)} tok${shareStr} · ${burnStr}`;
      card.appendChild(foot);

      poolsGrid.appendChild(card);
    });
    if (poolsOpen) positionPoolsPopover();
  }

  if (familyCfgBtn) {
    const onToggleFamilyCfg = (e) => {
      e.stopPropagation();
      setFamilyEditorOpen(!familyEditorOpen);
    };
    familyCfgBtn.addEventListener("click", onToggleFamilyCfg);
    cleanups.push(() => familyCfgBtn.removeEventListener("click", onToggleFamilyCfg));
  }

  if (poolsToggleBtn) {
    const onTogglePools = (e) => {
      e.stopPropagation();
      setPoolsOpen(!poolsOpen);
    };
    poolsToggleBtn.addEventListener("click", onTogglePools);
    cleanups.push(() => poolsToggleBtn.removeEventListener("click", onTogglePools));
  }
  if (poolsCloseBtn) {
    const onClosePools = (e) => {
      e.stopPropagation();
      setPoolsOpen(false, { restoreFocus: true });
    };
    poolsCloseBtn.addEventListener("click", onClosePools);
    cleanups.push(() => poolsCloseBtn.removeEventListener("click", onClosePools));
  }
  const onDocClickPools = (e) => {
    if (!poolsOpen) return;
    if (poolsPopover && poolsPopover.contains(e.target)) return;
    if (poolsToggleBtn && poolsToggleBtn.contains(e.target)) return;
    setPoolsOpen(false, { restoreFocus: false });
  };
  const onDocKeyPools = (e) => {
    if (!poolsOpen) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setPoolsOpen(false, { restoreFocus: true });
      return;
    }
    if (e.key === "Tab" && poolsPopover && poolsPopover.contains(document.activeElement)) {
      const focusables = getFocusableInPopover();
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first) {
          e.preventDefault();
          last.focus?.();
        }
      } else if (active === last) {
        e.preventDefault();
        first.focus?.();
      }
    }
  };
  const onWinRepositionPools = (e) => {
    if (!poolsOpen) return;
    if (e && e.type === "scroll" && poolsPopover && (e.target === poolsPopover || poolsPopover.contains(e.target))) {
      return;
    }
    positionPoolsPopover();
  };
  document.addEventListener("click", onDocClickPools);
  document.addEventListener("keydown", onDocKeyPools);
  window.addEventListener("resize", onWinRepositionPools, { passive: true });
  window.addEventListener("scroll", onWinRepositionPools, { passive: true, capture: true });
  cleanups.push(() => document.removeEventListener("click", onDocClickPools));
  cleanups.push(() => document.removeEventListener("keydown", onDocKeyPools));
  cleanups.push(() => window.removeEventListener("resize", onWinRepositionPools));
  cleanups.push(() => window.removeEventListener("scroll", onWinRepositionPools, { capture: true }));

  function stopTimers() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (activityTimer !== null) {
      clearTimeout(activityTimer);
      activityTimer = null;
    }
    if (familyFeedbackTimer !== null) {
      clearTimeout(familyFeedbackTimer);
      familyFeedbackTimer = null;
    }
  }

  function buildRowElement(group, bucket, windowKind, nowMs) {
    const isFiveHour = windowKind === "5h";
    const titleLabel = isFiveHour
      ? tr("quota.fiveHour", "5小时")
      : tr("quota.weekly", "周额度");

    const row = document.createElement("div");
    const hasBucket = Boolean(bucket && !bucket.disabled && bucket.remainingFraction !== null && bucket.remainingFraction !== undefined);
    const healthClass = state.phase === "ready" ? resolveHealthClass(bucket) : "is-na";
    row.className = `quota-metric-row ${healthClass}`;

    const ringWrap = document.createElement("span");
    ringWrap.className = "quota-ring-wrap";
    ringWrap.appendChild(createRingSvg(hasBucket ? bucket.remainingFraction : 0, state.phase === "ready" && hasBucket));

    const body = document.createElement("div");
    body.className = "quota-metric-body";

    const titleLine = document.createElement("div");
    titleLine.className = "quota-metric-title";

    const nameEl = document.createElement("span");
    nameEl.className = "quota-metric-name";
    nameEl.textContent = titleLabel;

    const pctEl = document.createElement("span");
    pctEl.className = "quota-metric-pct";

    const labelEl = document.createElement("div");
    labelEl.className = "quota-metric-label";

    if (state.phase === "loading") {
      pctEl.textContent = "…";
      labelEl.textContent = tr("quota.loading", "读取中…");
    } else if (state.phase !== "ready") {
      pctEl.textContent = "—";
      labelEl.textContent = tr("quota.unavailable", "暂不可用");
    } else if (!bucket) {
      pctEl.textContent = "—";
      labelEl.textContent = tr("quota.noSeparateLimit", "无独立限额");
    } else if (bucket.disabled) {
      pctEl.textContent = "—";
      labelEl.textContent = tr("quota.disabled", "未启用");
    } else {
      const pctNum = Number.isFinite(Number(bucket.remainingPct)) ? Number(bucket.remainingPct) : 0;
      pctEl.textContent = `${pctNum}%`;

      const runwayStr = isFiveHour ? formatRunwayBrief(group.runway) : "";
      if (bucket.isFull) {
        labelEl.textContent = runwayStr ? `${tr("quota.fullAvailable", "满额可用")} · ${runwayStr}` : tr("quota.fullAvailable", "满额可用");
      } else if (bucket.resetTimeMs) {
        const cd = formatResetCountdown(bucket.resetTimeMs, nowMs, tr);
        labelEl.textContent = runwayStr ? `${cd.short} · ${runwayStr}` : cd.short;
      } else {
        labelEl.textContent = runwayStr || tr("quota.fullAvailable", "满额可用");
      }
    }

    titleLine.appendChild(nameEl);
    titleLine.appendChild(pctEl);
    body.appendChild(titleLine);
    body.appendChild(labelEl);

    row.appendChild(ringWrap);
    row.appendChild(body);

    // Rich hover tooltip with exact remaining fraction, local reset time, and group description
    const tipParts = [`${group.displayName || group.label} · ${titleLabel}`];
    if (state.phase === "ready" && bucket && !bucket.disabled) {
      const exactText =
        bucket.remainingPctExact !== null && bucket.remainingPctExact !== undefined
          ? `${bucket.remainingPctExact}%`
          : `${bucket.remainingPct ?? 0}%`;
      if (bucket.isFull) {
        tipParts.push(tr("quota.tipFull", "剩余：{pct}（满额可用）", { pct: exactText }));
      } else if (bucket.resetTimeMs) {
        const cd = formatResetCountdown(bucket.resetTimeMs, nowMs, tr);
        const clock = formatLocalResetClock(bucket.resetTimeMs);
        tipParts.push(
          tr("quota.tipReset", "剩余：{pct} · 将于 {clock} 重置（{after}）", {
            pct: exactText,
            clock,
            after: cd.long || cd.short,
          })
        );
      } else {
        tipParts.push(tr("quota.tipPctOnly", "剩余：{pct}", { pct: exactText }));
      }
    } else if (state.phase === "ready" && !bucket) {
      tipParts.push(tr("quota.tipNoSeparate", "当前分组未单独设置该周期限额"));
    } else if (state.phase === "unavailable" && state.error) {
      tipParts.push(state.error);
    }
    if (group.description) {
      tipParts.push(group.description);
    }
    if (state.source === "official_statusline") {
      tipParts.push(tr("quota.sourceStatusLine", "数据来源：官方 CLI statusLine 回调（零额外请求）"));
    } else if (state.source === "official_local_ls") {
      tipParts.push(tr("quota.sourceLocalLs", "数据来源：Antigravity 官方本机语言服务"));
    }
    tipParts.push(tr("quota.tipClickRefresh", "点击卡片立即刷新官方配额"));
    row.title = tipParts.join("\n");

    return row;
  }

  function syncCardLayoutClass() {
    const usageCard =
      container?.closest?.(".token-usage-card") ||
      (typeof document !== "undefined" ? document.querySelector(".token-usage-card") : null);
    if (usageCard) {
      usageCard.classList.toggle("is-quota-disabled", !enabled);
    }
    if (container) {
      container.hidden = !enabled;
    }
    if (footerBar) {
      footerBar.hidden = !enabled;
    }
  }

  let lastQuotaRenderSig = "";

  function render() {
    if (!container) return;
    syncCardLayoutClass();
    if (!enabled) {
      if (lastQuotaRenderSig !== "disabled") {
        lastQuotaRenderSig = "disabled";
        container.innerHTML = "";
      }
      container.classList.remove("is-loading", "is-stale", "is-unavailable", "is-refreshing");
      return;
    }
    const nowMs = Date.now();
    const activeGroups =
      state.phase === "ready" && Array.isArray(state.groups)
        ? state.groups.filter((g) => g && g.key !== "argon")
        : [];
    const groupsToRender =
      activeGroups.length > 0
        ? activeGroups
        : DEFAULT_GROUPS.map((g) => ({ ...g, description: "", fiveHour: null, weekly: null }));

    const renderSig = [
      state.phase,
      state.stale ? 1 : 0,
      inFlight ? 1 : 0,
      groupsToRender
        .map((g) => {
          const b5 = g.fiveHour;
          const bw = g.weekly;
          return [
            g.key || "",
            g.label || g.displayName || "",
            b5 ? `${b5.remainingPct ?? ""}:${b5.isFull ? 1 : 0}:${formatResetCountdown(b5.resetTimeMs, nowMs, tr).short}` : "",
            bw ? `${bw.remainingPct ?? ""}:${bw.isFull ? 1 : 0}:${formatResetCountdown(bw.resetTimeMs, nowMs, tr).short}` : "",
          ].join("~");
        })
        .join("|"),
    ].join("#");

    container.classList.toggle("is-loading", state.phase === "loading" || inFlight);
    container.classList.toggle("is-stale", Boolean(state.stale));
    container.classList.toggle("is-unavailable", state.phase === "unavailable");

    if (renderSig === lastQuotaRenderSig) return;
    lastQuotaRenderSig = renderSig;

    if (minimalSourceEl) {
      minimalSourceEl.textContent =
        state.source === "official_statusline"
          ? tr("quota.minimalSourceCli", "官方 CLI")
          : tr("quota.minimalSourceLocal", "本机官方");
    }

    container.innerHTML = "";

    groupsToRender.forEach((group) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "quota-card";
      card.setAttribute("data-quota-group", String(group.key || "other"));
      card.setAttribute(
        "aria-label",
        `${group.label || group.displayName || "Quota"} ${tr("quota.cardAria", "配额余量，点击刷新")}`
      );

      const head = document.createElement("div");
      head.className = "quota-card-head";

      const dot = document.createElement("span");
      dot.className = `quota-group-dot is-${String(group.key || "other")}`;
      dot.setAttribute("aria-hidden", "true");

      const title = document.createElement("span");
      title.className = "quota-card-title";
      title.textContent = String(group.label || group.displayName || "");

      head.appendChild(dot);
      head.appendChild(title);

      const rows = document.createElement("div");
      rows.className = "quota-card-rows";
      const row5h = buildRowElement(group, group.fiveHour || null, "5h", nowMs);
      const rowWk = buildRowElement(group, group.weekly || null, "weekly", nowMs);
      rows.appendChild(row5h);
      rows.appendChild(rowWk);

      // Minimal monochrome horizontal quota bar + concise 5h/weekly readout
      const b5 = group.fiveHour || null;
      const bw = group.weekly || null;
      const pct5 =
        state.phase === "ready" && b5 && !b5.disabled && Number.isFinite(Number(b5.remainingPct))
          ? Math.max(0, Math.min(100, Math.round(Number(b5.remainingPct))))
          : null;
      const pctW =
        state.phase === "ready" && bw && !bw.disabled && Number.isFinite(Number(bw.remainingPct))
          ? Math.max(0, Math.min(100, Math.round(Number(bw.remainingPct))))
          : null;
      const barPct = pct5 !== null ? pct5 : pctW !== null ? pctW : 0;

      const minTrack = document.createElement("span");
      minTrack.className = "quota-minimal-track";
      const minFill = document.createElement("span");
      minFill.className = "quota-minimal-fill";
      minFill.style.width = `${barPct}%`;
      minTrack.appendChild(minFill);

      const minReadout = document.createElement("span");
      minReadout.className = "quota-minimal-readout";
      const part5 = document.createElement("span");
      part5.className = "quota-minimal-pair";
      part5.textContent = "5h ";
      const strong5 = document.createElement("strong");
      strong5.textContent = pct5 !== null ? `${pct5}%` : "—";
      part5.appendChild(strong5);

      const sep = document.createElement("span");
      sep.className = "quota-minimal-sep";
      sep.textContent = " · ";

      const partW = document.createElement("span");
      partW.className = "quota-minimal-pair";
      partW.textContent = "周 ";
      const strongW = document.createElement("strong");
      strongW.textContent = pctW !== null ? `${pctW}%` : "—";
      partW.appendChild(strongW);

      const rwLabel = formatRunwayBrief(group.runway);
      if (rwLabel) {
        const rwSpan = document.createElement("span");
        rwSpan.className = "quota-minimal-runway";
        rwSpan.textContent = ` · ${rwLabel}`;
        minReadout.appendChild(part5);
        minReadout.appendChild(sep);
        minReadout.appendChild(partW);
        minReadout.appendChild(rwSpan);
      } else {
        minReadout.appendChild(part5);
        minReadout.appendChild(sep);
        minReadout.appendChild(partW);
      }

      card.title = [row5h.title, rowWk.title].filter(Boolean).join("\n\n");
      card.appendChild(head);
      card.appendChild(minTrack);
      card.appendChild(minReadout);
      card.appendChild(rows);

      card.addEventListener("click", () => {
        void refresh({ force: true, refreshTier: true });
      });

      container.appendChild(card);
    });
  }

  async function refresh({ force = false, refreshTier = false } = {}) {
    if (destroyed || !container || !enabled || inFlight) return null;
    inFlight = true;
    const reqEpoch = stateEpoch;
    container.classList.add("is-refreshing");

    try {
      const qs = force ? (refreshTier ? "?force=1&refreshTier=1" : "?force=1") : "";
      const data = await requestQuotaJson(apiFetch, `/api/quota${qs}`);
      if (destroyed || !enabled) return null;
      if (data && data.disabled) {
        setEnabled(false);
        return data;
      }
      // Discard stale GET responses if a newer POST mutation already updated state
      if (reqEpoch !== stateEpoch) {
        return data;
      }
      if (data && data.ok && Array.isArray(data.groups) && data.groups.length > 0) {
        const prevAccountKey = String(state.familyQuota?.accountKey || "");
        const nextFamilyQuota =
          data.familyQuota && typeof data.familyQuota === "object" ? data.familyQuota : null;
        const nextAccountKey = String(nextFamilyQuota?.accountKey || "");
        if (nextAccountKey !== prevAccountKey) {
          stateEpoch += 1;
          activeFamilyReqId += 1;
          familyBusy = false;
        }
        state = {
          phase: "ready",
          stale: Boolean(data.stale),
          source: typeof data.source === "string" ? data.source : "",
          error: data.error ? String(data.error) : "",
          fetchedAtMs: Number(data.fetchedAtMs) || Date.now(),
          groups: data.groups,
          detailedPools: Array.isArray(data.detailedPools) ? data.detailedPools : [],
          familyQuota: nextFamilyQuota,
        };
        syncPoolsButtonBudgetBadge();
        if (poolsOpen) renderDetailedPools();
        onQuotaUpdate?.(data);
      } else if (data && data.passiveOnly) {
        stateEpoch += 1;
        activeFamilyReqId += 1;
        familyBusy = false;
        state = {
          phase: "unavailable",
          stale: false,
          source: typeof data.source === "string" ? data.source : "anti_ban_passive",
          error: String(data.error || ""),
          fetchedAtMs: Date.now(),
          groups: [],
          detailedPools: [],
          familyQuota: null,
        };
        syncPoolsButtonBudgetBadge();
        setPoolsOpen(false, { restoreFocus: false });
        onQuotaUpdate?.(null);
      } else if (state.phase === "ready" && state.groups.length > 0) {
        state = {
          ...state,
          stale: true,
          error: String(data?.error || ""),
        };
      } else {
        stateEpoch += 1;
        activeFamilyReqId += 1;
        familyBusy = false;
        state = {
          phase: "unavailable",
          stale: false,
          source: typeof data?.source === "string" ? data.source : "",
          error: String(data?.error || ""),
          fetchedAtMs: Date.now(),
          groups: [],
          detailedPools: [],
          familyQuota: null,
        };
        syncPoolsButtonBudgetBadge();
        setPoolsOpen(false, { restoreFocus: false });
      }
      render();
      return data;
    } catch (err) {
      if (destroyed || !enabled || reqEpoch !== stateEpoch) return null;
      if (state.phase === "ready" && state.groups.length > 0) {
        state = {
          ...state,
          stale: true,
          error: err?.message ? String(err.message) : "",
        };
      } else {
        stateEpoch += 1;
        activeFamilyReqId += 1;
        familyBusy = false;
        state = {
          phase: "unavailable",
          stale: false,
          error: err?.message ? String(err.message) : "",
          fetchedAtMs: Date.now(),
          groups: [],
          detailedPools: [],
          familyQuota: null,
        };
        syncPoolsButtonBudgetBadge();
        setPoolsOpen(false, { restoreFocus: false });
      }
      render();
      return null;
    } finally {
      inFlight = false;
      if (container) {
        container.classList.remove("is-refreshing");
        container.classList.toggle("is-loading", state.phase === "loading");
      }
    }
  }

  function isVisible() {
    if (typeof document === "undefined") return true;
    return document.visibilityState !== "hidden";
  }

  function startTimers() {
    if (!enabled || destroyed) return;
    if (pollTimer === null) {
      pollTimer = setInterval(() => {
        if (!destroyed && enabled && isVisible()) {
          void refresh({ force: false });
        }
      }, AUTO_POLL_MS);
    }
    if (tickTimer === null) {
      tickTimer = setInterval(() => {
        if (destroyed || !enabled || !isVisible() || state.phase !== "ready") return;
        const nowMs = Date.now();
        const needsReFetch = state.groups.some((g) => {
          const b5 = g.fiveHour;
          const bw = g.weekly;
          return (
            (b5 && !b5.isFull && b5.resetTimeMs && b5.resetTimeMs <= nowMs) ||
            (bw && !bw.isFull && bw.resetTimeMs && bw.resetTimeMs <= nowMs)
          );
        });
        if (needsReFetch) {
          void refresh({ force: true });
        } else {
          render();
        }
      }, COUNTDOWN_TICK_MS);
    }
  }

  function setEnabled(nextEnabled, { fetchNow = false } = {}) {
    const target = nextEnabled !== false;
    const prev = enabled;
    enabled = target;
    if (!enabled) {
      stateEpoch += 1;
      activeFamilyReqId += 1;
      familyBusy = false;
      stopTimers();
      setPoolsOpen(false, { restoreFocus: false });
      state = {
        phase: "disabled",
        stale: false,
        source: "disabled",
        error: "",
        fetchedAtMs: 0,
        groups: [],
        detailedPools: [],
        familyQuota: null,
      };
      syncPoolsButtonBudgetBadge();
      render();
      onQuotaUpdate?.(null);
      return Promise.resolve(null);
    }
    if (!prev || state.phase === "disabled") {
      state = {
        phase: "loading",
        stale: false,
        source: "",
        error: "",
        fetchedAtMs: 0,
        groups: [],
      };
    }
    render();
    startTimers();
    if (fetchNow) {
      return refresh({ force: false });
    }
    return Promise.resolve(null);
  }

  function notifyTokenActivity(totalTokens) {
    if (!enabled || destroyed) return;
    const n = Number(totalTokens);
    if (!Number.isFinite(n)) return;
    if (lastNotifiedTokens === null) {
      lastNotifiedTokens = n;
      return;
    }
    if (n === lastNotifiedTokens) return;
    lastNotifiedTokens = n;
    if (activityTimer) clearTimeout(activityTimer);
    activityTimer = setTimeout(() => {
      activityTimer = null;
      if (!destroyed && enabled && isVisible()) {
        void refresh({ force: true });
      }
    }, ACTIVITY_REFRESH_DEBOUNCE_MS);
  }

  // Initial skeleton render + timers (deferred when app.js gates on /api/preferences first)
  render();
  if (!deferStart && enabled) {
    startTimers();
  }

  return {
    refresh,
    setEnabled,
    isEnabled: () => enabled,
    closePools: () => setPoolsOpen(false, { restoreFocus: false }),
    notifyTokenActivity,
    setTranslator(nextT) {
      translator = nextT;
      render();
      if (poolsOpen) renderDetailedPools();
    },
    destroy() {
      destroyed = true;
      setPoolsOpen(false, { restoreFocus: false });
      if (familySummaryEl) familySummaryEl.textContent = "";
      if (familyEditorEl) familyEditorEl.textContent = "";
      if (poolsGrid) poolsGrid.textContent = "";
      restorePoolsPopoverHome();
      stopTimers();
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
  };
}
