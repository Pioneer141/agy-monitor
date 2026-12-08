/**
 * Antigravity Monitor frontend entrypoint:
 * wires window.sidecar.fetch ETag polling, i18n switching, subnav tabs,
 * and all 6 UI components.
 */

import {
  applyDomI18n,
  createTranslator,
  normalizeLang,
  setLanguage as setGlobalLanguage,
} from "./i18n.js";
import { createContextPie } from "./components/context_pie.js";
import { createTokenUsage } from "./components/token_usage.js";
import { createQuotaCards } from "./components/quota_cards.js";
import { createModelAndPrompt } from "./components/model_and_prompt.js";
import { createSessionsHub } from "./components/sessions_hub.js";
import { createRuntimeBar } from "./components/runtime_bar.js";
import { createMasteryHub } from "./components/mastery_hub.js";
import { createAccountsHub } from "./components/accounts_hub.js";
import { createBoostHub } from "./components/boost_hub.js";
import { createOtherHub } from "./components/other_hub.js";
import { createThemeStudio } from "./components/theme_studio.js";
import { createChangelogModal } from "./components/changelog_modal.js";
import { createMemoryModal } from "./components/memory_modal.js";

const POLL_ACTIVE_MS = 1200;
const POLL_IDLE_MS = 2500;

function resolveRequestUrl(url) {
  const raw = String(url || "");
  if (!raw.startsWith("/api/")) return raw;
  if (typeof window === "undefined") return raw;
  const pathname = window.location?.pathname || "";
  if (!pathname || pathname === "/" || pathname === "/index.html") {
    return raw;
  }
  const baseDir = pathname.endsWith("/") ? pathname : pathname.replace(/[^/]*$/, "");
  if (!baseDir || baseDir === "/") return raw;
  return `${baseDir}${raw.slice(1)}`;
}

function apiFetch(url, options = {}) {
  const targetUrl = resolveRequestUrl(url);
  if (typeof window !== "undefined" && window.sidecar && typeof window.sidecar.fetch === "function") {
    return window.sidecar.fetch(targetUrl, options);
  }
  const headers = new Headers(options.headers || {});
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (!headers.has("x-sidecar-token") && typeof window !== "undefined" && window.location?.search) {
    const token = new URLSearchParams(window.location.search).get("token");
    if (token) headers.set("x-sidecar-token", token);
  }
  return fetch(targetUrl, { ...options, headers });
}

async function fetchJson(url, options = {}) {
  const res = await apiFetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.reason || data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function haveModelsChanged(prevList, nextList) {
  if (!Array.isArray(nextList)) return false;
  if (!Array.isArray(prevList) || prevList.length !== nextList.length) return true;
  for (let i = 0; i < nextList.length; i += 1) {
    if ((prevList[i]?.id || "") !== (nextList[i]?.id || "")) return true;
  }
  return false;
}

function findSessionTitle(sessionsHub, convId) {
  if (!sessionsHub || !convId) return "";
  const pools = [
    ...(Array.isArray(sessionsHub.active) ? sessionsHub.active : []),
    ...(Array.isArray(sessionsHub.unread) ? sessionsHub.unread : []),
    ...(Array.isArray(sessionsHub.recent) ? sessionsHub.recent : []),
    ...(Array.isArray(sessionsHub.favorites) ? sessionsHub.favorites : []),
    ...(Array.isArray(sessionsHub.allSelectable) ? sessionsHub.allSelectable : []),
  ];
  const matched = pools.find((item) => item && item.id === convId);
  return matched?.title ? String(matched.title) : "";
}

function initSubnavTabs(cleanups, onTabChange) {
  const entries = [];
  const gliderEl = document.getElementById("subnavGlider");
  let activeKey = "general";

  const syncGlider = () => {
    if (!gliderEl) return;
    const activeEntry = entries.find((e) => e.key === activeKey);
    const btn = activeEntry?.btn;
    if (!btn) {
      gliderEl.style.opacity = "0";
      return;
    }
    const width = Number(btn.offsetWidth) || 0;
    const left = Number(btn.offsetLeft) || 0;
    if (width <= 0) {
      gliderEl.style.opacity = "0";
      return;
    }
    gliderEl.style.opacity = "1";
    gliderEl.style.width = `${width}px`;
    gliderEl.style.transform = `translate3d(${left}px, 0, 0)`;
  };

  const activateTab = (targetKey) => {
    activeKey = targetKey;
    entries.forEach(({ key, btn, panel }) => {
      const isCurrent = key === targetKey;
      btn.classList.toggle("is-active", isCurrent);
      btn.setAttribute("aria-selected", String(isCurrent));
      if (panel) panel.hidden = !isCurrent;
    });
    syncGlider();
    onTabChange?.(targetKey);
    const matched = entries.find((e) => e.key === targetKey);
    matched?.onActivate?.();
  };

  const registerSubnavTab = (key, btn, panel, onActivate) => {
    if (!key || !btn) return;
    entries.push({ key, btn, panel, onActivate });
    const onTabClick = () => activateTab(key);
    btn.addEventListener("click", onTabClick);
    cleanups.push(() => btn.removeEventListener("click", onTabClick));
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(syncGlider);
    } else {
      syncGlider();
    }
  };

  const tabs = document.querySelectorAll(".monitor-subnav .subnav-tab");
  tabs.forEach((btn) => {
    const key = btn.getAttribute("data-subnav");
    const panel = document.querySelector(`.monitor-tab-panel[data-subnav-panel="${key}"]`);
    registerSubnavTab(key, btn, panel, null);
  });

  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(syncGlider);
  } else {
    syncGlider();
  }

  return { registerSubnavTab, activateTab, syncGlider };
}

let activeController = null;

/**
 * Mounts the Antigravity Monitor frontend controller once DOM is ready.
 */
export function mountMonitorApp() {
  if (activeController) return activeController;

  const followModeBtn = document.getElementById("followModeBtn");
  const followModeLabel = document.getElementById("followModeLabel");
  const activeConvChip = document.getElementById("activeConvChip");
  const activeConvNameEl = document.getElementById("activeConvName");
  const updateStatusBtn = document.getElementById("updateStatusBtn");
  const updateStatusLabel = document.getElementById("updateStatusLabel");
  const repoLinkBtn = document.getElementById("repoLinkBtn");
  const manualRefreshBtn = document.getElementById("manualRefreshBtn");
  const otherAboutVersionEl = document.getElementById("otherAboutVersion");
  const otherAboutStatusBadge = document.getElementById("otherAboutStatusBadge");
  const otherAboutUpdateBtn = document.getElementById("otherAboutUpdateBtn");
  const otherAboutChangelogBtn = document.getElementById("otherAboutChangelogBtn");
  const otherAboutStarBtn = document.getElementById("otherAboutStarBtn");
  const otherAboutIssueBtn = document.getElementById("otherAboutIssueBtn");
  const toastBanner = document.getElementById("toastBanner");

  let translator = createTranslator("zh-CN");
  let toastTimer = null;
  let updateCheckTimer = null;
  let pollTimer = null;
  let snapshotInFlight = false;
  let pendingForcedRefresh = false;
  let lastSyncedHostConvId = "";
  let destroyed = false;
  const cleanups = [];

  const updateState = {
    phase: "idle", // idle | checking | latest | available | updating | updated | error
    currentVersion: "1.4.5",
    remoteVersion: "",
    remoteSha: "",
    remoteMessage: "",
    hasUpdate: false,
    needsReload: false,
    error: "",
  };

  const state = {
    language: "zh-CN",
    followLatest: true,
    lockedConvId: "",
    autoLockedForSwitch: false,
    autoLockedAtMs: 0,
    displayConvId: "",
    scope: "current",
    range: "today",
    etag: "",
    quotaQueryEnabled: true,
    liteMode: false,
    antiBanLevel: "medium",
    antiBanMode: true,
    antiBanPolicy: {
      level: "medium",
      enabled: true,
      blockAccounts: true,
      blockHostInject: true,
      blockProxy: true,
      blockActiveQuotaRpc: false,
    },
    preferences: null,
    snapshot: null,
    configuredRulesTokens: 0,
  };

  function resolveConfiguredRulesTokens(prefs) {
    if (!prefs || !Array.isArray(prefs.prompts)) return state.configuredRulesTokens || 0;
    const active = prefs.prompts.find((p) => p && p.id === prefs.activePromptId);
    if (active && typeof active.tokens === "number") return active.tokens;
    return state.configuredRulesTokens || 0;
  }

  function showToast(message, level = "info") {
    if (!toastBanner || !message) return;
    clearTimeout(toastTimer);
    toastBanner.textContent = String(message);
    toastBanner.className = "toast-banner";
    if (level === "success") toastBanner.classList.add("is-success");
    if (level === "error") toastBanner.classList.add("is-error");
    toastBanner.hidden = false;
    toastTimer = setTimeout(() => {
      toastBanner.hidden = true;
    }, 2800);
  }

  function updateFollowModeUi() {
    if (!followModeBtn) return;
    const isFollowing = Boolean(state.followLatest);
    followModeBtn.classList.toggle("is-following", isFollowing);
    followModeBtn.classList.toggle("is-locked", !isFollowing);
    followModeBtn.setAttribute("aria-pressed", String(isFollowing));
    if (followModeLabel) {
      followModeLabel.textContent = translator(
        isFollowing ? "status.followLatest" : "status.lockedSession"
      );
    }
  }

  function updateActiveConvBadge(convIdOverride, titleOverride) {
    if (!activeConvNameEl) return;
    const convId =
      convIdOverride !== undefined
        ? convIdOverride
        : state.displayConvId || state.snapshot?.activeConvId || state.lockedConvId || "";
    const resolvedTitle =
      titleOverride || findSessionTitle(state.snapshot?.sessionsHub, convId);
    if (resolvedTitle) {
      activeConvNameEl.textContent = resolvedTitle;
      if (activeConvChip) activeConvChip.title = `${resolvedTitle} (${convId})`;
    } else if (convId) {
      activeConvNameEl.textContent = convId.slice(0, 8);
      if (activeConvChip) activeConvChip.title = convId;
    } else {
      activeConvNameEl.textContent = translator("status.noActiveConv");
      if (activeConvChip) activeConvChip.title = "";
    }
  }

  const panelGeneralEl = typeof document !== "undefined" ? document.getElementById("panelGeneral") : null;
  let softSwitchTimer = null;
  let softRevealTimer = null;
  let lastRenderedConvId = "";

  function isSoftMotionEnabled() {
    return Boolean(
      panelGeneralEl &&
        !state.liteMode &&
        typeof requestAnimationFrame === "function" &&
        !document.body?.classList?.contains("lite-mode")
    );
  }

  function triggerSoftConversationSwitch() {
    if (!isSoftMotionEnabled()) return;
    clearTimeout(softSwitchTimer);
    panelGeneralEl.classList.remove("is-conv-revealed");
    panelGeneralEl.classList.add("is-conv-switching");
    softSwitchTimer = setTimeout(() => {
      softSwitchTimer = null;
      panelGeneralEl.classList.remove("is-conv-switching");
    }, 420);
  }

  function playSoftConversationReveal() {
    if (!isSoftMotionEnabled()) return;
    clearTimeout(softSwitchTimer);
    softSwitchTimer = null;
    clearTimeout(softRevealTimer);
    panelGeneralEl.classList.remove("is-conv-switching", "is-conv-revealed");
    if (typeof panelGeneralEl.offsetHeight === "number") {
      void panelGeneralEl.offsetHeight;
    }
    panelGeneralEl.classList.add("is-conv-revealed");
    softRevealTimer = setTimeout(() => {
      softRevealTimer = null;
      if (!destroyed) panelGeneralEl.classList.remove("is-conv-revealed");
    }, 280);
  }

  function clearSoftConversationSwitch() {
    if (!panelGeneralEl || !panelGeneralEl.classList.contains("is-conv-switching")) return;
    clearTimeout(softSwitchTimer);
    softSwitchTimer = null;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (!destroyed) panelGeneralEl.classList.remove("is-conv-switching");
      });
    } else {
      panelGeneralEl.classList.remove("is-conv-switching");
    }
  }

  const components = {};
  const mountedExtensions = [];

  const subnav = initSubnavTabs(cleanups, (tabKey) => {
    hideAntiBanLockTooltip?.();
    if (tabKey !== "general") {
      components.quotaCards?.closePools?.();
    }
    components.masteryHub?.setTabActive?.(tabKey === "mastery");
    components.accountsHub?.setTabActive?.(tabKey === "accounts");
    components.boostHub?.setTabActive?.(tabKey === "boost");
    if (tabKey === "theme") {
      components.themeStudio?.refreshBackdropStatus?.();
    } else if (tabKey === "other" || tabKey === "boost") {
      void refreshPreferences();
      if (tabKey === "other") {
        void components.changelogModal?.syncRemoteReleases?.({ force: false });
      }
    }
    mountedExtensions.forEach((ext) => ext?.onTabChange?.(tabKey));
  });
  applyDomI18n(document, translator);

  let antiBanPulseTimer = null;
  const goToAntiBanSettings = () => {
    hideAntiBanLockTooltip?.();
    subnav.activateTab("other");
    const abCard = document.getElementById("otherAntiBanCard");
    if (abCard) {
      abCard.scrollIntoView?.({ behavior: "smooth", block: "center" });
      abCard.classList.remove("is-antiban-focus-pulse");
      abCard.classList.add("is-antiban-focus-pulse");
      clearTimeout(antiBanPulseTimer);
      antiBanPulseTimer = setTimeout(() => {
        abCard.classList.remove("is-antiban-focus-pulse");
      }, 1400);
    }
  };
  document.querySelectorAll("[data-go-antiban-settings]").forEach((btn) => {
    btn.addEventListener("click", goToAntiBanSettings);
    cleanups.push(() => btn.removeEventListener("click", goToAntiBanSettings));
  });

  const lockTipEl = document.getElementById("antiBanLockTooltip");
  const lockTipTitleEl = document.getElementById("antiBanLockTooltipTitle");
  const lockTipTextEl = document.getElementById("antiBanLockTooltipText");
  let activeLockTipTarget = null;

  function hideAntiBanLockTooltip() {
    activeLockTipTarget = null;
    if (lockTipEl) {
      lockTipEl.hidden = true;
    }
  }

  function findHoveredAntiBanLockedEl(event) {
    const target = event?.target;
    if (!target || typeof target.closest !== "function") return null;
    if (target.closest(".modal-overlay")) return null;

    // 1. Direct or ancestor match (locked cards, language section, accounts toolbar)
    const direct = target.closest("[data-antiban-lock-tip]");
    if (direct && !direct.hidden) return direct;

    // 2. Hit-test locked descendants of event.target (handles native <button disabled>
    //    and pointer-events:none bars whose pointer events land on their parent container)
    const x = Number(event?.clientX);
    const y = Number(event?.clientY);
    if (Number.isFinite(x) && Number.isFinite(y) && typeof target.querySelectorAll === "function") {
      let bestEl = null;
      let bestArea = Infinity;
      target.querySelectorAll("[data-antiban-lock-tip]").forEach((el) => {
        if (el.hidden || typeof el.getBoundingClientRect !== "function") return;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
          const area = rect.width * rect.height;
          if (area <= bestArea) {
            bestArea = area;
            bestEl = el;
          }
        }
      });
      if (bestEl) return bestEl;
    }

    return null;
  }

  function positionAntiBanLockTooltip(anchorEl, event) {
    if (!lockTipEl) return;
    const vw = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 420;
    const vh = typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 640;
    const pad = 8;
    const tipRect = typeof lockTipEl.getBoundingClientRect === "function" ? lockTipEl.getBoundingClientRect() : null;
    const tipW = tipRect && tipRect.width > 0 ? tipRect.width : 236;
    const tipH = tipRect && tipRect.height > 0 ? tipRect.height : 64;

    const anchorRect = anchorEl && typeof anchorEl.getBoundingClientRect === "function" ? anchorEl.getBoundingClientRect() : null;
    const rawX = Number.isFinite(Number(event?.clientX))
      ? Number(event.clientX) + 12
      : anchorRect
        ? anchorRect.left
        : pad;
    const rawY = Number.isFinite(Number(event?.clientY))
      ? Number(event.clientY) + 14
      : anchorRect
        ? anchorRect.bottom + 8
        : pad;

    let left = Math.min(Math.max(pad, rawX), Math.max(pad, vw - tipW - pad));
    let top = rawY;
    if (top + tipH + pad > vh) {
      const aboveY = Number.isFinite(Number(event?.clientY))
        ? Number(event.clientY) - tipH - 12
        : anchorRect
          ? anchorRect.top - tipH - 8
          : pad;
      top = Math.max(pad, aboveY);
    }
    lockTipEl.style.left = `${Math.round(left)}px`;
    lockTipEl.style.top = `${Math.round(top)}px`;
  }

  if (lockTipEl && typeof document !== "undefined") {
    const onAntiBanPointerMove = (event) => {
      const matched = findHoveredAntiBanLockedEl(event);
      if (!matched) {
        if (activeLockTipTarget) hideAntiBanLockTooltip();
        return;
      }
      const tipText = matched.getAttribute("data-antiban-lock-tip") || "";
      if (!tipText) {
        hideAntiBanLockTooltip();
        return;
      }
      if (activeLockTipTarget !== matched) {
        activeLockTipTarget = matched;
        if (lockTipTitleEl) {
          lockTipTitleEl.textContent = translator("other.antiBanLockTipTitle");
        }
        if (lockTipTextEl) {
          lockTipTextEl.textContent = tipText;
        }
        lockTipEl.hidden = false;
      }
      positionAntiBanLockTooltip(matched, event);
    };
    const onAntiBanPointerLeave = () => hideAntiBanLockTooltip();
    document.addEventListener("mousemove", onAntiBanPointerMove, { passive: true });
    document.addEventListener("mouseover", onAntiBanPointerMove, { passive: true });
    document.addEventListener("scroll", onAntiBanPointerLeave, { capture: true, passive: true });
    document.documentElement?.addEventListener?.("mouseleave", onAntiBanPointerLeave);
    cleanups.push(() => {
      document.removeEventListener("mousemove", onAntiBanPointerMove);
      document.removeEventListener("mouseover", onAntiBanPointerMove);
      document.removeEventListener("scroll", onAntiBanPointerLeave, true);
      document.documentElement?.removeEventListener?.("mouseleave", onAntiBanPointerLeave);
      clearTimeout(antiBanPulseTimer);
    });
  }

  function applyLanguage(nextLang) {
    const normalized = normalizeLang(nextLang);
    state.language = normalized;
    setGlobalLanguage(normalized);
    translator.setLang(normalized);
    applyDomI18n(document, translator);

    Object.values(components).forEach((comp) => {
      if (comp && typeof comp.setTranslator === "function") {
        comp.setTranslator(translator);
      }
    });
    mountedExtensions.forEach((ext) => ext?.onLanguageChange?.(normalized));
    updateFollowModeUi();
    updateActiveConvBadge();
    renderUpdateButtonUi?.();
  }

  function applyQuotaQueryEnabled(nextEnabled, compliance = null, { fetchIfEnabled = false } = {}) {
    const enabled = nextEnabled !== false;
    state.quotaQueryEnabled = enabled;
    if (state.preferences && typeof state.preferences === "object") {
      state.preferences.quotaQueryEnabled = enabled;
      if (compliance && typeof compliance === "object") {
        state.preferences.quotaCompliance = compliance;
      }
    }
    if (typeof document !== "undefined" && document.body) {
      document.body.classList.toggle("is-quota-disabled", !enabled);
    }
    components.otherHub?.setQuotaEnabled?.(enabled, compliance);
    components.accountsHub?.setQuotaEnabled?.(enabled);
    const quotaPromise = components.quotaCards?.setEnabled?.(enabled, {
      fetchNow: Boolean(fetchIfEnabled && enabled),
    });
    if (!enabled) {
      mountedExtensions.forEach((ext) => ext?.onQuota?.(null));
    }
    if (state.preferences) {
      mountedExtensions.forEach((ext) => ext?.onPreferences?.(state.preferences));
    }
    return quotaPromise;
  }

  function applyLiteMode(nextEnabled) {
    const enabled = Boolean(nextEnabled);
    state.liteMode = enabled;
    if (state.preferences && typeof state.preferences === "object") {
      state.preferences.liteMode = enabled;
    }
    if (typeof document !== "undefined" && document.body) {
      document.body.classList.toggle("lite-mode", enabled);
    }
    components.otherHub?.setLiteMode?.(enabled);
  }

  function resolveAntiBanPolicyLocal(source, legacyEnabled = undefined) {
    if (source && typeof source === "object") {
      if (source.antiBanPolicy && typeof source.antiBanPolicy.level === "string") {
        return source.antiBanPolicy;
      }
      return resolveAntiBanPolicyLocal(
        source.antiBanLevel,
        typeof source.antiBanMode === "boolean" ? source.antiBanMode : undefined,
      );
    }
    let lvl = "medium";
    if (typeof source === "string") {
      const clean = source.trim().toLowerCase();
      if (clean === "off" || clean === "high" || clean === "medium" || clean === "strict") {
        lvl = clean;
      }
    } else if (typeof source === "boolean") {
      lvl = source ? "strict" : "off";
    } else if (typeof legacyEnabled === "boolean") {
      lvl = legacyEnabled ? "strict" : "off";
    }
    return {
      level: lvl,
      enabled: lvl !== "off",
      blockAccounts: lvl === "high" || lvl === "medium" || lvl === "strict",
      blockHostInject: lvl === "medium" || lvl === "strict",
      blockProxy: lvl === "medium" || lvl === "strict",
      blockActiveQuotaRpc: lvl === "strict",
    };
  }

  function applyAntiBanMode(nextLevelOrEnabled, payload = null) {
    const policy =
      payload?.antiBanPolicy && typeof payload.antiBanPolicy.level === "string"
        ? payload.antiBanPolicy
        : resolveAntiBanPolicyLocal(nextLevelOrEnabled);
    state.antiBanLevel = policy.level;
    state.antiBanMode = policy.enabled;
    state.antiBanPolicy = policy;
    if (state.preferences && typeof state.preferences === "object") {
      state.preferences.antiBanLevel = policy.level;
      state.preferences.antiBanMode = policy.enabled;
      state.preferences.antiBanPolicy = policy;
      if (payload?.proxy && typeof payload.proxy === "object") {
        state.preferences.proxy = payload.proxy;
      }
      if (typeof payload?.quotaQueryEnabled === "boolean") {
        state.preferences.quotaQueryEnabled = payload.quotaQueryEnabled;
      }
      if (payload?.language === "zh-CN" || payload?.language === "en") {
        state.preferences.language = payload.language;
      }
      if (payload?.themeState && typeof payload.themeState === "object") {
        state.preferences.themeState = payload.themeState;
      }
      if (payload?.boost && typeof payload.boost === "object") {
        state.preferences.boost = payload.boost;
      }
    }
    if (typeof document !== "undefined" && document.body) {
      document.body.classList.toggle("is-antiban-mode", policy.enabled);
      document.body.classList.toggle("is-antiban-accounts-locked", policy.blockAccounts);
    }
    components.otherHub?.setAntiBanLevel?.(policy.level);
    components.themeStudio?.setAntiBanMode?.(policy.blockHostInject);
    components.boostHub?.setAntiBanMode?.(policy.blockHostInject);
    if (payload?.boost && typeof payload.boost === "object") {
      components.boostHub?.updateFromPreferences?.({
        ...(state.preferences || {}),
        boost: payload.boost,
        antiBanPolicy: policy,
      });
    }
    components.accountsHub?.setAntiBanMode?.(policy.blockAccounts);
    if (payload?.themeState) {
      components.themeStudio?.applyThemeState?.(payload.themeState);
    }
    if (payload?.language === "zh-CN" || payload?.language === "en") {
      components.themeStudio?.setLanguage?.(payload.language);
    }
    components.themeStudio?.refreshBackdropStatus?.();
    if (typeof payload?.quotaQueryEnabled === "boolean" && payload.quotaQueryEnabled !== state.quotaQueryEnabled) {
      void applyQuotaQueryEnabled(payload.quotaQueryEnabled, payload.quotaCompliance || null, {
        fetchIfEnabled: payload.quotaQueryEnabled,
      });
    } else if (state.quotaQueryEnabled) {
      components.quotaCards?.refresh?.({ force: true });
    }
    if (state.preferences) {
      mountedExtensions.forEach((ext) => ext?.onPreferences?.(state.preferences));
    }
  }

  async function refreshPreferences() {
    try {
      const prefs = await fetchJson("/api/preferences");
      if (destroyed) return null;
      state.preferences = prefs;
      const qEnabled = prefs.quotaQueryEnabled !== false;
      const liteEnabled = Boolean(prefs.liteMode);
      const abPolicy = resolveAntiBanPolicyLocal(prefs);
      state.quotaQueryEnabled = qEnabled;
      state.liteMode = liteEnabled;
      state.antiBanLevel = abPolicy.level;
      state.antiBanMode = abPolicy.enabled;
      state.antiBanPolicy = abPolicy;
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.toggle("is-quota-disabled", !qEnabled);
        document.body.classList.toggle("lite-mode", liteEnabled);
        document.body.classList.toggle("is-antiban-mode", abPolicy.enabled);
        document.body.classList.toggle("is-antiban-accounts-locked", abPolicy.blockAccounts);
        const caps = prefs.platformCapabilities;
        if (caps && typeof caps === "object") {
          state.platformCapabilities = caps;
          document.body.dataset.os = caps.osFamily || "";
          document.body.classList.toggle("is-non-win", caps.hasWindowsHost === false);
          document.body.classList.toggle("is-no-asar", caps.supportsAsarPatch === false);
          document.body.classList.toggle("is-no-backdrop", caps.supportsBackdrop === false);
          document.body.classList.toggle("is-no-pet", caps.supportsDesktopPet === false);
          document.body.classList.toggle("is-headless", Boolean(caps.isHeadless));
        }
      }
      state.configuredRulesTokens = resolveConfiguredRulesTokens(prefs);
      components.contextPie?.setConfiguredRulesTokens?.(state.configuredRulesTokens);
      // AGY Console UI stays fixed in zh-CN; language setting exclusively controls Antigravity host UI via CDP.
      components.themeStudio?.update(prefs);
      components.themeStudio?.setAntiBanMode?.(abPolicy.blockHostInject);
      components.modelAndPrompt?.update(prefs);
      components.boostHub?.setAntiBanMode?.(abPolicy.blockHostInject);
      components.boostHub?.updateFromPreferences?.(prefs);
      components.otherHub?.updateFromPreferences?.(prefs);
      components.accountsHub?.setAntiBanMode?.(abPolicy.blockAccounts);
      components.accountsHub?.setQuotaEnabled?.(qEnabled);
      components.quotaCards?.setEnabled?.(qEnabled, { fetchNow: false });
      mountedExtensions.forEach((ext) => ext?.onPreferences?.(prefs));
      const dispId = state.displayConvId || state.snapshot?.activeConvId || state.lockedConvId || "";
      components.runtimeBar?.update(state.snapshot?.runtimeTelemetry, {
        activeConvId: dispId,
        activeConvTitle: findSessionTitle(state.snapshot?.sessionsHub, dispId),
        followLatest: state.followLatest,
        contextOptEnabled: prefs?.boost?.contextOpt !== false,
        isActiveSession: Boolean(
          dispId &&
            Array.isArray(state.snapshot?.sessionsHub?.active) &&
            state.snapshot.sessionsHub.active.some((s) => s && s.id === dispId)
        ),
      });
      if (prefs.windowCap) {
        components.contextPie?.update(state.snapshot?.contextPie, prefs.windowCap, {
          configuredRulesTokens: state.configuredRulesTokens,
        });
      }
      return prefs;
    } catch {
      return null;
    }
  }

  async function refreshSnapshot({ force = false, syncHud = false } = {}) {
    if (destroyed) return;
    if (snapshotInFlight) {
      if (force) pendingForcedRefresh = true;
      return;
    }
    snapshotInFlight = true;
    if (force && manualRefreshBtn) {
      manualRefreshBtn.classList.add("is-spinning");
    }

    try {
      const requestedConvId = state.followLatest ? "" : state.lockedConvId || "";
      const hostConvId =
        typeof window !== "undefined"
          ? String(
              window.sidecar?.conversationId ||
                new URLSearchParams(window.location?.search || "").get("conversationId") ||
                ""
            ).trim()
          : "";
      const params = new URLSearchParams({
        convId: requestedConvId,
        scope: state.scope,
        range: state.range,
        etag: force ? "" : state.etag || "",
      });
      const effectiveSyncHud =
        syncHud ||
        Boolean(
          state.followLatest &&
            hostConvId &&
            hostConvId !== lastSyncedHostConvId &&
            isPanelVisible()
        );
      if (state.followLatest && hostConvId) {
        params.set("hostConvId", hostConvId);
      }
      if (effectiveSyncHud) {
        params.set("syncHud", "1");
        if (hostConvId) lastSyncedHostConvId = hostConvId;
      }
      if (force) {
        params.set("force", "1");
      }
      const data = await fetchJson(`/api/snapshot?${params.toString()}`);
      if (destroyed) return;
      // Discard stale poll response when user already changed scope/range/session while request was in flight
      if (pendingForcedRefresh) return;

      if (data && !data.unchanged) {
        const nextConvId = String(
          data.activeConvId || (!state.followLatest ? state.lockedConvId : "")
        );

        if (
          Array.isArray(data.availableModels) &&
          haveModelsChanged(state.preferences?.availableModels, data.availableModels)
        ) {
          if (state.preferences) {
            state.preferences.availableModels = data.availableModels;
          }
        }

        if (
          typeof data.quotaQueryEnabled === "boolean" &&
          data.quotaQueryEnabled !== state.quotaQueryEnabled
        ) {
          void applyQuotaQueryEnabled(data.quotaQueryEnabled, null, { fetchIfEnabled: false });
        }
        if (typeof data.liteMode === "boolean" && data.liteMode !== state.liteMode) {
          applyLiteMode(data.liteMode);
        }

        const effectiveCap =
          data.contextPie?.windowCap || state.preferences?.windowCap || 512000;

        components.contextPie?.update(data.contextPie, effectiveCap, {
          configuredRulesTokens: state.configuredRulesTokens,
        });
        components.tokenUsage?.update(data.tokenUsage);
        if (state.quotaQueryEnabled) {
          components.quotaCards?.notifyTokenActivity?.(data.tokenUsage?.totalTokens);
        }
        components.sessionsHub?.update(data.sessionsHub, nextConvId);
        lastKnownActiveCount = Array.isArray(data.sessionsHub?.active)
          ? data.sessionsHub.active.length
          : 0;
        components.runtimeBar?.update(data.runtimeTelemetry, {
          activeConvId: nextConvId,
          activeConvTitle: findSessionTitle(data.sessionsHub, nextConvId),
          followLatest: state.followLatest,
          contextOptEnabled: state.preferences?.boost?.contextOpt !== false,
          isActiveSession: Boolean(
            nextConvId &&
              Array.isArray(data.sessionsHub?.active) &&
              data.sessionsHub.active.some((s) => s && s.id === nextConvId)
          ),
        });
        mountedExtensions.forEach((ext) => ext?.onSnapshot?.(data));
        renderBurnAlertBanner(data.activeAlerts);
        state.snapshot = data;
        state.etag = String(data.etag || "");
        // Keep Follow Latest unpinned across polls unless user explicitly locked a conversation
        const didConvChange = Boolean(lastRenderedConvId && nextConvId && nextConvId !== lastRenderedConvId);
        lastRenderedConvId = nextConvId || lastRenderedConvId;
        state.displayConvId = nextConvId;
        if (didConvChange) {
          playSoftConversationReveal();
        }
        updateFollowModeUi();
        updateActiveConvBadge(state.displayConvId);
      }
    } catch (err) {
      if (activeConvNameEl && !state.snapshot) {
        const offlineText = translator("status.offline");
        const reason = err?.message ? String(err.message).slice(0, 36) : "";
        activeConvNameEl.textContent = reason ? `${offlineText} (${reason})` : offlineText;
        if (activeConvChip) {
          activeConvChip.title = err?.message ? String(err.message) : offlineText;
        }
      }
    } finally {
      snapshotInFlight = false;
      if (manualRefreshBtn) {
        manualRefreshBtn.classList.remove("is-spinning");
      }
      if (pendingForcedRefresh && !destroyed) {
        pendingForcedRefresh = false;
        refreshSnapshot({ force: true });
      } else {
        clearSoftConversationSwitch();
      }
    }
  }

  components.contextPie = createContextPie({
    apiFetch,
    t: translator,
    onWindowCapChange: (nextCap) => {
      if (state.preferences) {
        state.preferences.windowCap = nextCap;
      }
      refreshSnapshot({ force: true });
    },
    onToast: showToast,
  });

  components.tokenUsage = createTokenUsage({
    apiFetch,
    t: translator,
    getActiveConvContext: () => ({
      convId: state.followLatest
        ? state.displayConvId || state.snapshot?.activeConvId || ""
        : state.lockedConvId || state.displayConvId || "",
      hostConvId:
        typeof window !== "undefined" && window.sidecar?.conversationId
          ? String(window.sidecar.conversationId).trim()
          : "",
      convTitle: activeConvNameEl ? activeConvNameEl.textContent.trim() : "",
    }),
    onFilterChange: ({ scope, range }) => {
      state.scope = scope || "current";
      state.range = range || "today";
      refreshSnapshot({ force: true });
    },
    onToast: showToast,
  });

  components.quotaCards = createQuotaCards({
    apiFetch,
    t: translator,
    deferStart: true,
    onQuotaUpdate: (quotaData) => {
      mountedExtensions.forEach((ext) => ext?.onQuota?.(quotaData));
    },
  });

  components.modelAndPrompt = createModelAndPrompt({
    apiFetch,
    t: translator,
    onPromptChanged: async (resp) => {
      if (typeof resp?.rulesTokens === "number") {
        state.configuredRulesTokens = resp.rulesTokens;
        components.contextPie?.setConfiguredRulesTokens?.(resp.rulesTokens);
      }
      await refreshPreferences();
      if (resp?.rulesTokens !== undefined && state.snapshot?.contextPie?.segments) {
        state.snapshot.contextPie.segments.rulesAddon = resp.rulesTokens;
      }
      refreshSnapshot({ force: true });
    },
    onToast: showToast,
  });

  const handleConversationSelected = (session) => {
    const nextId = typeof session === "string" ? session : session?.id;
    if (!nextId) return;
    const prevId = state.displayConvId || state.lockedConvId || state.snapshot?.activeConvId || "";
    state.followLatest = false;
    state.lockedConvId = String(nextId);
    state.autoLockedForSwitch = true;
    state.autoLockedAtMs = Date.now();
    state.displayConvId = state.lockedConvId;
    if (prevId !== state.lockedConvId) {
      triggerSoftConversationSwitch();
    }
    updateFollowModeUi();
    updateActiveConvBadge(state.lockedConvId, session?.title);
    refreshSnapshot({ force: true });
  };

  components.sessionsHub = createSessionsHub({
    apiFetch,
    t: translator,
    onSelectConversation: handleConversationSelected,
    onFavoritesChanged: () => {
      refreshSnapshot({ force: true });
      components.masteryHub?.refresh?.({ force: true });
    },
    onMarkRead: () => {
      refreshSnapshot({ force: true });
    },
    onToast: showToast,
  });

  components.runtimeBar = createRuntimeBar({
    t: translator,
    onToast: showToast,
  });

  components.masteryHub = createMasteryHub({
    apiFetch,
    onSelectConversation: handleConversationSelected,
    onFavoritesChanged: () => {
      refreshSnapshot({ force: true });
    },
    onToast: showToast,
  });

  components.accountsHub = createAccountsHub({
    apiFetch,
    onToast: showToast,
    initialAntiBanMode: true,
  });

  components.boostHub = createBoostHub({
    apiFetch,
    onBoostChange: (nextBoost, res) => {
      if (state.preferences && nextBoost && typeof nextBoost === "object") {
        state.preferences.boost = { ...nextBoost };
      }
      if (typeof res?.rulesTokens === "number") {
        state.configuredRulesTokens = res.rulesTokens;
        components.contextPie?.setConfiguredRulesTokens?.(res.rulesTokens);
      }
      const dispId = state.displayConvId || state.snapshot?.activeConvId || state.lockedConvId || "";
      components.runtimeBar?.update(state.snapshot?.runtimeTelemetry, {
        activeConvId: dispId,
        activeConvTitle: findSessionTitle(state.snapshot?.sessionsHub, dispId),
        followLatest: state.followLatest,
        contextOptEnabled: nextBoost?.contextOpt !== false,
        isActiveSession: Boolean(
          dispId &&
            Array.isArray(state.snapshot?.sessionsHub?.active) &&
            state.snapshot.sessionsHub.active.some((s) => s && s.id === dispId)
        ),
      });
    },
    onToast: showToast,
  });

  // Global top burn-anomaly alert banner (visible across all tabs)
  const burnAlertBannerEl = document.getElementById("burnAlertBanner");
  const burnAlertTitleEl = document.getElementById("burnAlertTitle");
  const burnAlertMsgEl = document.getElementById("burnAlertMsg");
  const burnAlertJumpBtn = document.getElementById("burnAlertJumpBtn");
  const burnAlertDismissBtn = document.getElementById("burnAlertDismissBtn");
  let currentBurnAlert = null;
  const dismissedAlertIds = new Set();
  const dismissedDedupeUntil = new Map();

  function renderBurnAlertBanner(alerts) {
    if (!burnAlertBannerEl) return;
    const nowMs = Date.now();
    const list = (Array.isArray(alerts) ? alerts : []).filter((a) => {
      if (!a) return false;
      if (a.id && dismissedAlertIds.has(a.id)) return false;
      const key = String(a.dedupeKey || "");
      if (key && (dismissedDedupeUntil.get(key) || 0) > nowMs) return false;
      return true;
    });
    const top = list[0] || null;
    currentBurnAlert = top;
    if (!top) {
      burnAlertBannerEl.hidden = true;
      return;
    }
    burnAlertBannerEl.classList.toggle("is-critical", top.severity === "critical");
    if (burnAlertTitleEl) {
      const extra = list.length > 1 ? ` (+${list.length - 1})` : "";
      burnAlertTitleEl.textContent = `${top.title || "异常烧额预警"}${extra}`;
    }
    if (burnAlertMsgEl) {
      burnAlertMsgEl.textContent = top.message || "";
    }
    if (burnAlertJumpBtn) {
      burnAlertJumpBtn.hidden = !top.convId;
    }
    burnAlertBannerEl.hidden = false;
  }

  if (burnAlertJumpBtn) {
    burnAlertJumpBtn.addEventListener("click", () => {
      const cid = currentBurnAlert?.convId;
      if (!cid) return;
      state.followLatest = false;
      state.lockedConvId = cid;
      subnav.setActiveTab("general");
      void pollTelemetry({ force: true });
    });
  }
  if (burnAlertDismissBtn) {
    burnAlertDismissBtn.addEventListener("click", async () => {
      const id = currentBurnAlert?.id || "";
      const dedupeKey = currentBurnAlert?.dedupeKey || "";
      if (id) dismissedAlertIds.add(id);
      if (dedupeKey) dismissedDedupeUntil.set(dedupeKey, Date.now() + 60 * 60_000);
      if (burnAlertBannerEl) burnAlertBannerEl.hidden = true;
      currentBurnAlert = null;
      try {
        await apiFetch("/api/alerts/dismiss", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, dedupeKey }),
        });
      } catch {
        // Ignore dismiss network error
      }
    });
  }

  components.otherHub = createOtherHub({
    apiFetch,
    t: translator,
    onQuotaEnabledChange: (nextEnabled, compliance) => {
      void applyQuotaQueryEnabled(nextEnabled, compliance, { fetchIfEnabled: true });
    },
    onLiteModeChange: (nextLiteMode) => {
      applyLiteMode(nextLiteMode);
    },
    onAntiBanModeChange: (nextAntiBan, res) => {
      applyAntiBanMode(nextAntiBan, res);
    },
    onToast: showToast,
  });

  components.themeStudio = createThemeStudio({
    apiFetch,
    t: translator,
    onThemeApplied: (themePayload) => {
      if (state.preferences) {
        state.preferences.themeState = themePayload;
      }
    },
    onUiStyleChange: () => {
      components.contextPie?.syncUiStyle?.();
      if (state.snapshot?.tokenUsage) {
        components.tokenUsage?.update?.(state.snapshot.tokenUsage);
      }
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => subnav.syncGlider());
      } else {
        subnav.syncGlider();
      }
    },
    onLanguageChange: () => {
      // Language selector switches Antigravity host UI only; AGY Console stays fixed in Simplified Chinese.
    },
    onToast: showToast,
  });

  components.changelogModal = createChangelogModal({
    apiFetch,
    t: translator,
    initialVersion: updateState.currentVersion,
    onToast: showToast,
    onVersionApplied: (res) => {
      if (!res || !res.ok) return;
      updateState.currentVersion = String(res.version || updateState.currentVersion);
      if (res.status?.remoteVersion) {
        updateState.remoteVersion = String(res.status.remoteVersion);
      }
      updateState.remoteSha = String(res.shortSha || updateState.remoteSha || "");
      updateState.hasUpdate = Boolean(res.status?.hasUpdate);
      updateState.needsReload = true;
      updateState.phase = "updated";
      renderUpdateButtonUi();
    },
  });

  components.memoryModal = createMemoryModal({
    apiFetch,
    t: translator,
    onToast: showToast,
  });

  // Sync initial filter state from tokenUsage DOM
  const initialFilter = components.tokenUsage.getFilter?.();
  if (initialFilter) {
    state.scope = initialFilter.scope || "current";
    state.range = initialFilter.range || "today";
  }

  updateFollowModeUi();

  if (followModeBtn) {
    const onFollowToggle = () => {
      state.autoLockedForSwitch = false;
      if (state.followLatest) {
        const lockTarget =
          state.displayConvId ||
          state.snapshot?.activeConvId ||
          (typeof window !== "undefined" ? String(window.sidecar?.conversationId || "") : "");
        if (!lockTarget) return;
        state.followLatest = false;
        state.lockedConvId = String(lockTarget);
        state.displayConvId = state.lockedConvId;
      } else {
        state.followLatest = true;
        state.lockedConvId = "";
        triggerSoftConversationSwitch();
      }
      updateFollowModeUi();
      refreshSnapshot({ force: true });
    };
    followModeBtn.addEventListener("click", onFollowToggle);
    cleanups.push(() => followModeBtn.removeEventListener("click", onFollowToggle));
  }

  function renderUpdateButtonUi() {
    if (!updateStatusBtn || !updateStatusLabel) return;
    updateStatusBtn.classList.remove("is-latest", "is-available", "is-updating", "is-updated");
    updateStatusBtn.disabled = updateState.phase === "checking" || updateState.phase === "updating";

    if (updateState.phase === "checking") {
      updateStatusLabel.textContent = translator("nav.updateChecking");
      updateStatusBtn.title = "正在连接 GitHub 检测最新版本…";
    } else if (updateState.phase === "updating") {
      updateStatusBtn.classList.add("is-updating");
      updateStatusLabel.textContent = translator("nav.updating");
      updateStatusBtn.title = "正在从 GitHub 下载并部署最新版本…";
    } else if (updateState.phase === "updated") {
      updateStatusBtn.classList.add("is-updated");
      updateStatusLabel.textContent = translator("nav.updatedReload");
      updateStatusBtn.title = `已更新至 v${updateState.currentVersion}${updateState.remoteSha ? ` (${updateState.remoteSha})` : ""}，点击重载面板（或重启 Antigravity 加载新版后端）`;
    } else if (updateState.phase === "available" && updateState.hasUpdate) {
      updateStatusBtn.classList.add("is-available");
      updateStatusLabel.textContent = translator("nav.updateAvailable");
      const summary = updateState.remoteMessage ? `\n最新提交：${updateState.remoteMessage}` : "";
      const verHint = updateState.remoteSha ? ` (${updateState.remoteSha})` : "";
      updateStatusBtn.title = `发现新版本 v${updateState.remoteVersion || updateState.currentVersion}${verHint}，点击一键更新！${summary}`;
    } else if (updateState.phase === "latest") {
      updateStatusBtn.classList.add("is-latest");
      updateStatusLabel.textContent = translator("nav.updateLatest");
      updateStatusBtn.title = `当前已是最新版本 v${updateState.currentVersion}${updateState.remoteSha ? ` (${updateState.remoteSha})` : ""}（点击重新检测）`;
    } else {
      updateStatusLabel.textContent = translator("nav.updateCheck");
      updateStatusBtn.title = updateState.error || "点击检测 GitHub 是否有新版本";
    }

    if (otherAboutVersionEl) {
      otherAboutVersionEl.textContent = `v${updateState.currentVersion}`;
    }
    if (otherAboutStatusBadge) {
      otherAboutStatusBadge.classList.remove("is-on", "is-warn", "is-muted");
      if (updateState.phase === "available" && updateState.hasUpdate) {
        otherAboutStatusBadge.classList.add("is-warn");
        otherAboutStatusBadge.textContent = updateState.remoteVersion
          ? `发现 v${updateState.remoteVersion}`
          : translator("other.aboutUpdateReady");
      } else if (updateState.phase === "updated") {
        otherAboutStatusBadge.classList.add("is-on");
        otherAboutStatusBadge.textContent = translator("nav.updatedReload");
      } else if (updateState.phase === "checking" || updateState.phase === "updating") {
        otherAboutStatusBadge.classList.add("is-muted");
        otherAboutStatusBadge.textContent =
          updateState.phase === "updating" ? translator("nav.updating") : translator("nav.updateChecking");
      } else {
        otherAboutStatusBadge.classList.add("is-on");
        otherAboutStatusBadge.textContent = translator("other.aboutLatest");
      }
    }
    if (otherAboutUpdateBtn) {
      otherAboutUpdateBtn.disabled = updateState.phase === "checking" || updateState.phase === "updating";
      otherAboutUpdateBtn.classList.toggle("is-primary", updateState.phase === "available" && updateState.hasUpdate);
      if (updateState.phase === "available" && updateState.hasUpdate) {
        otherAboutUpdateBtn.textContent = updateState.remoteVersion
          ? `一键更新 v${updateState.remoteVersion}`
          : translator("nav.updateAvailable");
      } else if (updateState.phase === "updated") {
        otherAboutUpdateBtn.textContent = translator("nav.updatedReload");
      } else if (updateState.phase === "updating") {
        otherAboutUpdateBtn.textContent = translator("nav.updating");
      } else if (updateState.phase === "checking") {
        otherAboutUpdateBtn.textContent = translator("nav.updateChecking");
      } else {
        otherAboutUpdateBtn.textContent = translator("other.aboutCheckUpdate");
      }
    }
  }

  async function checkPluginUpdate({ force = false, notify = false } = {}) {
    if (destroyed || updateState.phase === "updating" || updateState.phase === "checking") return;
    updateState.phase = "checking";
    updateState.error = "";
    renderUpdateButtonUi();

    try {
      const data = await fetchJson(`/api/update/status${force ? "?force=1" : ""}`);
      if (destroyed) return;
      if (data && data.ok) {
        updateState.currentVersion = String(data.currentVersion || "1.1.3");
        components.changelogModal?.setCurrentVersion?.(updateState.currentVersion);
        updateState.remoteVersion = String(data.remoteVersion || updateState.currentVersion);
        updateState.remoteSha = String(data.remoteSha || "");
        updateState.remoteMessage = String(data.remoteMessage || "");
        updateState.hasUpdate = Boolean(data.hasUpdate);
        updateState.phase = updateState.hasUpdate ? "available" : "latest";
        updateState.error = "";
        renderUpdateButtonUi();
        if (notify) {
          if (updateState.hasUpdate) {
            showToast(
              `发现新版本 (${updateState.remoteSha || updateState.remoteVersion})，再次点击「有更新」即可一键更新`,
              "success"
            );
          } else {
            showToast(`当前已是最新版本 v${updateState.currentVersion}`, "success");
          }
        }
      } else {
        updateState.hasUpdate = false;
        updateState.phase = "error";
        updateState.error = String(data?.error || "检测更新失败，点击重试");
        renderUpdateButtonUi();
        if (notify) showToast(updateState.error, "error");
      }
    } catch {
      if (destroyed) return;
      updateState.hasUpdate = false;
      updateState.phase = "error";
      updateState.error = "无法连接更新服务，点击重试";
      renderUpdateButtonUi();
      if (notify) showToast(updateState.error, "error");
    }
  }

  async function applyPluginUpdateNow() {
    if (destroyed || updateState.phase === "updating") return;
    updateState.phase = "updating";
    renderUpdateButtonUi();
    showToast("正在从 GitHub 下载并部署最新版本…", "info");

    try {
      const res = await fetchJson("/api/update/apply", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (destroyed) return;
      if (res && res.ok) {
        updateState.currentVersion = String(res.version || updateState.remoteVersion || updateState.currentVersion);
        components.changelogModal?.setCurrentVersion?.(updateState.currentVersion);
        updateState.remoteSha = String(res.shortSha || updateState.remoteSha || "");
        updateState.hasUpdate = false;
        updateState.needsReload = true;
        updateState.phase = "updated";
        renderUpdateButtonUi();
        showToast(
          `更新成功 (${updateState.remoteSha || `v${updateState.currentVersion}`})！已保留全部配置，请重载插件或重启 Antigravity 生效`,
          "success"
        );
      } else {
        updateState.phase = "available";
        renderUpdateButtonUi();
        showToast(res?.error || "自动更新失败，请稍后重试", "error");
      }
    } catch (err) {
      if (destroyed) return;
      updateState.phase = "available";
      renderUpdateButtonUi();
      showToast(err?.message || "自动更新失败，请检查网络连接", "error");
    }
  }

  if (updateStatusBtn) {
    const onUpdateClick = () => {
      if (updateState.phase === "checking" || updateState.phase === "updating") return;
      if (updateState.phase === "available" && updateState.hasUpdate) {
        void applyPluginUpdateNow();
      } else if (updateState.phase === "updated" && updateState.needsReload) {
        if (typeof window !== "undefined" && typeof window.location?.reload === "function") {
          window.location.reload();
        }
      } else {
        void checkPluginUpdate({ force: true, notify: true });
      }
    };
    updateStatusBtn.addEventListener("click", onUpdateClick);
    cleanups.push(() => updateStatusBtn.removeEventListener("click", onUpdateClick));
  }

  if (repoLinkBtn) {
    const onRepoClick = (e) => {
      e.preventDefault();
      void fetchJson("/api/update/open-repo", {
        method: "POST",
        body: JSON.stringify({}),
      }).catch(() => {
        if (typeof window !== "undefined" && typeof window.open === "function") {
          window.open(repoLinkBtn.href, "_blank", "noopener,noreferrer");
        }
      });
    };
    repoLinkBtn.addEventListener("click", onRepoClick);
    cleanups.push(() => repoLinkBtn.removeEventListener("click", onRepoClick));
  }

  const openGitHubRepo = (fallbackHref) => {
    void fetchJson("/api/update/open-repo", {
      method: "POST",
      body: JSON.stringify({}),
    }).catch(() => {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(fallbackHref || "https://github.com/aishadiaodeqishui/agy-monitor", "_blank", "noopener,noreferrer");
      }
    });
  };

  if (otherAboutUpdateBtn) {
    const onAboutUpdateClick = () => {
      if (updateState.phase === "checking" || updateState.phase === "updating") return;
      if (updateState.phase === "available" && updateState.hasUpdate) {
        void applyPluginUpdateNow();
      } else if (updateState.phase === "updated" && updateState.needsReload) {
        if (typeof window !== "undefined" && typeof window.location?.reload === "function") {
          window.location.reload();
        }
      } else {
        void checkPluginUpdate({ force: true, notify: true });
      }
    };
    otherAboutUpdateBtn.addEventListener("click", onAboutUpdateClick);
    cleanups.push(() => otherAboutUpdateBtn.removeEventListener("click", onAboutUpdateClick));
  }

  if (otherAboutChangelogBtn) {
    const onAboutChangelogClick = () => {
      components.changelogModal?.open?.();
    };
    otherAboutChangelogBtn.addEventListener("click", onAboutChangelogClick);
    cleanups.push(() => otherAboutChangelogBtn.removeEventListener("click", onAboutChangelogClick));
  }

  if (otherAboutStarBtn) {
    const onAboutStarClick = () => openGitHubRepo(repoLinkBtn?.href);
    otherAboutStarBtn.addEventListener("click", onAboutStarClick);
    cleanups.push(() => otherAboutStarBtn.removeEventListener("click", onAboutStarClick));
  }

  if (otherAboutIssueBtn) {
    const onAboutIssueClick = (e) => {
      e.preventDefault();
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(otherAboutIssueBtn.href, "_blank", "noopener,noreferrer");
      }
    };
    otherAboutIssueBtn.addEventListener("click", onAboutIssueClick);
    cleanups.push(() => otherAboutIssueBtn.removeEventListener("click", onAboutIssueClick));
  }

  if (manualRefreshBtn) {
    const onManualRefresh = () => {
      refreshPreferences();
      refreshSnapshot({ force: true, syncHud: true });
      if (state.quotaQueryEnabled) {
        components.quotaCards?.refresh?.({ force: true });
      }
      components.masteryHub?.refresh?.();
      if (!state.antiBanPolicy?.blockAccounts) {
        components.accountsHub?.refresh?.({ silent: true });
      }
      components.memoryModal?.refresh?.({ force: true });
    };
    manualRefreshBtn.addEventListener("click", onManualRefresh);
    cleanups.push(() => manualRefreshBtn.removeEventListener("click", onManualRefresh));
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onWindowMessage = (event) => {
      if (event?.data?.type === "theme-change") {
        components.themeStudio?.applyHostTheme?.(event.data?.payload?.cssVariables);
      }
    };
    window.addEventListener("message", onWindowMessage);
    cleanups.push(() => window.removeEventListener("message", onWindowMessage));
  }

  if (typeof window !== "undefined" && window.sidecar && typeof window.sidecar.onWorkspaceChange === "function") {
    window.sidecar.onWorkspaceChange(() => {
      refreshSnapshot({ force: true });
    });
  }

  function isPanelVisible() {
    if (typeof document === "undefined") return true;
    if (document.visibilityState === "hidden") return false;
    if (typeof window !== "undefined") {
      if (typeof window.innerWidth === "number" && typeof window.innerHeight === "number") {
        if (window.innerWidth < 10 || window.innerHeight < 10) return false;
      }
    }
    return true;
  }

  let lastKnownActiveCount = 1;
  let currentPollDelayMs = POLL_ACTIVE_MS;

  function scheduleNextPoll() {
    if (destroyed) return;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const nextMs = lastKnownActiveCount > 0 ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    currentPollDelayMs = nextMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (destroyed) return;
      if (!isPanelVisible()) {
        scheduleNextPoll();
        return;
      }
      Promise.resolve(refreshSnapshot({ force: false, syncHud: false })).finally(() => {
        scheduleNextPoll();
      });
    }, nextMs);
  }

  function startPolling() {
    if (pollTimer !== null || destroyed) return;
    scheduleNextPoll();
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function releaseAutoSwitchLock({ fromBlur = false } = {}) {
    if (!state.autoLockedForSwitch) return;
    if (fromBlur && state.autoLockedAtMs > 0 && Date.now() - state.autoLockedAtMs < 1500) {
      return;
    }
    state.autoLockedForSwitch = false;
    state.autoLockedAtMs = 0;
    state.followLatest = true;
    state.lockedConvId = "";
    state.etag = "";
    updateFollowModeUi();
  }

  const paneViewportId = `vp_${Math.random().toString(36).slice(2, 10)}`;
  let viewportReportTimer = null;
  let viewportHeartbeatTimer = null;
  let lastReportedPhysW = -1;
  let lastReportedVisible = null;

  function readConsoleViewport() {
    if (typeof window === "undefined") {
      return { visible: false, physW: 0, physH: 0, outerW: 0 };
    }
    const vis =
      (typeof document === "undefined" || document.visibilityState !== "hidden") &&
      (Number(window.innerWidth) || 0) > 0 &&
      (Number(window.innerHeight) || 0) > 0;
    if (!vis) {
      return { visible: false, physW: 0, physH: 0, outerW: 0 };
    }
    const dpr = Math.max(0.5, Math.min(4, Number(window.devicePixelRatio) || 1));
    return {
      visible: true,
      physW: Math.round((Number(window.innerWidth) || 0) * dpr),
      physH: Math.round((Number(window.innerHeight) || 0) * dpr),
      outerW: Math.round((Number(window.outerWidth) || 0) * dpr),
    };
  }

  function isFullscreenConsoleViewport(vp) {
    if (!vp || !vp.visible || !vp.physW) return false;
    if (vp.outerW > 0) {
      return vp.physW >= Math.round(vp.outerW * 0.60);
    }
    return vp.physW >= 1100;
  }

  function syncViewportHeartbeat(vp) {
    if (destroyed) return;
    const needHeartbeat = isFullscreenConsoleViewport(vp);
    if (needHeartbeat && !viewportHeartbeatTimer) {
      viewportHeartbeatTimer = setInterval(() => {
        if (destroyed) return;
        sendConsoleViewport({ force: true });
      }, 3600);
    } else if (!needHeartbeat && viewportHeartbeatTimer) {
      clearInterval(viewportHeartbeatTimer);
      viewportHeartbeatTimer = null;
    }
  }

  function syncFullscreenCoverClass(rawVp) {
    const isFull = Boolean(
      rawVp &&
      rawVp.visible &&
      rawVp.outerW > 0 &&
      rawVp.physW >= Math.round(rawVp.outerW * 0.70)
    );
    const prevFull = Boolean(document.body?.classList?.contains("is-fullscreen-console"));
    if (document.documentElement?.classList) {
      document.documentElement.classList.toggle("is-fullscreen-console", isFull);
    }
    if (document.body?.classList) {
      document.body.classList.toggle("is-fullscreen-console", isFull);
    }
    if (isFull !== prevFull) {
      components.themeStudio?.syncFullscreenFallback?.();
    }
  }

  function sendConsoleViewport({ force = false, forceHidden = false } = {}) {
    if (destroyed || typeof apiFetch !== "function") return;
    const rawVp = forceHidden
      ? { visible: false, physW: 0, physH: 0, outerW: 0 }
      : readConsoleViewport();
    syncFullscreenCoverClass(rawVp);
    const isFullCover = isFullscreenConsoleViewport(rawVp);
    const vp = isFullCover ? rawVp : { visible: false, physW: 0, physH: 0, outerW: rawVp.outerW || 0 };
    syncViewportHeartbeat(vp);
    if (!vp.visible && !lastReportedVisible) {
      return;
    }
    if (
      !force &&
      vp.visible === lastReportedVisible &&
      Math.abs(vp.physW - lastReportedPhysW) < 4
    ) {
      return;
    }
    lastReportedVisible = vp.visible;
    lastReportedPhysW = vp.physW;
    Promise.resolve(
      apiFetch("/api/hud/console-viewport", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paneId: paneViewportId,
          visible: vp.visible,
          physW: vp.physW,
          physH: vp.physH,
          outerW: vp.outerW,
        }),
      })
    ).catch(() => {});
  }

  function scheduleConsoleViewportReport() {
    if (destroyed) return;
    if (viewportReportTimer) clearTimeout(viewportReportTimer);
    viewportReportTimer = setTimeout(() => {
      viewportReportTimer = null;
      sendConsoleViewport({ force: false });
    }, 32);
  }

  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      releaseAutoSwitchLock();
      stopPolling();
      sendConsoleViewport({ force: true, forceHidden: true });
    } else {
      releaseAutoSwitchLock();
      state.etag = "";
      sendConsoleViewport({ force: true });
      refreshSnapshot({ force: false, syncHud: true });
      if (state.quotaQueryEnabled) {
        components.quotaCards?.refresh?.({ force: false });
      }
      startPolling();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  cleanups.push(() => document.removeEventListener("visibilitychange", onVisibilityChange));

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onWindowBlur = () => {
      releaseAutoSwitchLock({ fromBlur: true });
    };
    const onWindowFocus = () => {
      releaseAutoSwitchLock();
      if (isPanelVisible()) {
        state.etag = "";
        sendConsoleViewport({ force: false });
        refreshSnapshot({ force: false, syncHud: true });
        if (state.quotaQueryEnabled) {
          components.quotaCards?.refresh?.({ force: false });
        }
      }
    };
    const onWindowResize = () => {
      scheduleConsoleViewportReport();
      subnav.syncGlider();
    };
    const onWindowHide = () => {
      sendConsoleViewport({ force: true, forceHidden: true });
    };
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("resize", onWindowResize, { passive: true });
    window.addEventListener("pagehide", onWindowHide);
    window.addEventListener("beforeunload", onWindowHide);
    cleanups.push(() => window.removeEventListener("blur", onWindowBlur));
    cleanups.push(() => window.removeEventListener("focus", onWindowFocus));
    cleanups.push(() => window.removeEventListener("resize", onWindowResize));
    cleanups.push(() => window.removeEventListener("pagehide", onWindowHide));
    cleanups.push(() => window.removeEventListener("beforeunload", onWindowHide));
  }
  if (typeof ResizeObserver === "function" && typeof document !== "undefined" && document.documentElement) {
    const vpRo = new ResizeObserver(() => scheduleConsoleViewportReport());
    vpRo.observe(document.documentElement);
    cleanups.push(() => vpRo.disconnect());
  }
  sendConsoleViewport({ force: true });

  const auxPaneShell = document.getElementById("auxPaneShell");
  if (auxPaneShell && typeof auxPaneShell.addEventListener === "function") {
    let lastHoverSyncAt = 0;
    const onPaneEnter = () => {
      if (!isPanelVisible()) return;
      const now = Date.now();
      if (now - lastHoverSyncAt < 800) return;
      lastHoverSyncAt = now;
      refreshSnapshot({ force: false, syncHud: true });
    };
    auxPaneShell.addEventListener("pointerenter", onPaneEnter);
    cleanups.push(() => auxPaneShell.removeEventListener("pointerenter", onPaneEnter));
  }

  // Mount optional pluggable frontend extensions (zero effect when none registered)
  if (typeof window !== "undefined" && Array.isArray(window.__agyExtensions)) {
    window.__agyExtensions.forEach((extDef) => {
      if (!extDef || typeof extDef.mount !== "function") return;
      try {
        const inst = extDef.mount({
          apiFetch,
          showToast,
          getLanguage: () => state.language,
          registerSubnavTab: subnav.registerSubnavTab,
          activateTab: subnav.activateTab,
        });
        if (inst) mountedExtensions.push(inst);
      } catch {
        // Isolate extension errors from core dashboard
      }
    });
  }

  // Initial load & start polling
  if (typeof window !== "undefined") {
    window.__agyMonitorMounted = true;
  }
  const readyPromise = Promise.all([
    refreshPreferences().then((prefs) => {
      const enabled = prefs ? prefs.quotaQueryEnabled !== false : true;
      return applyQuotaQueryEnabled(enabled, prefs?.quotaCompliance || null, {
        fetchIfEnabled: enabled,
      });
    }),
    refreshSnapshot({ force: true, syncHud: true }),
  ]).finally(() => {
    startPolling();
    if (!destroyed && updateStatusBtn) {
      updateCheckTimer = setTimeout(() => {
        if (!destroyed) {
          void checkPluginUpdate({ force: false, notify: false });
          if (!state.antiBanPolicy?.blockAccounts) {
            void components.accountsHub?.refresh?.({ silent: true });
          }
        }
      }, 1200);
    }
  });

  activeController = {
    state,
    components,
    readyPromise,
    refreshPreferences,
    refreshSnapshot,
    applyLanguage,
    destroy() {
      destroyed = true;
      stopPolling();
      clearTimeout(toastTimer);
      clearTimeout(updateCheckTimer);
      clearTimeout(viewportReportTimer);
      clearTimeout(softSwitchTimer);
      softSwitchTimer = null;
      clearTimeout(softRevealTimer);
      softRevealTimer = null;
      clearInterval(viewportHeartbeatTimer);
      viewportHeartbeatTimer = null;
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
      Object.values(components).forEach((comp) => comp?.destroy?.());
      mountedExtensions.forEach((ext) => ext?.destroy?.());
      mountedExtensions.length = 0;
      activeController = null;
    },
  };
  return activeController;
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountMonitorApp, { once: true });
  } else {
    mountMonitorApp();
  }
}
