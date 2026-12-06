/**
 * "其他" (Other) Tab Hub:
 * - Master toggle for official quota viewing & querying (ON by default).
 * - Official Antigravity compliance overview (statusLine callback + host loopback LS,
 *   zero direct cloudcode-pa.googleapis.com calls).
 * - One-click official Antigravity CLI `statusLine` bridge installer & command copy.
 */

function translate(tFn, key, fallback, vars) {
  let raw = typeof tFn === "function" ? tFn(key, vars) : "";
  if (!raw || raw === key) raw = fallback;
  if (!vars) return raw;
  return String(raw).replace(/\{\{?(\w+)\}?\}/g, (_, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ""
  );
}

async function copyTextSafe(text) {
  const value = String(text || "");
  if (!value) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document === "undefined" || !document.body) return false;
  const ta = document.createElement("textarea");
  ta.value = value;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-9999px";
  ta.style.left = "-9999px";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  try {
    ta.focus();
    ta.select();
    return Boolean(document.execCommand?.("copy"));
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

const ANTI_BAN_SAFETY_RANK = Object.freeze({
  off: 0,
  high: 1,
  medium: 2,
  strict: 3,
});

function normalizeAntiBanLevelLocal(raw, legacyEnabled = undefined) {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (clean === "off" || clean === "high" || clean === "medium" || clean === "strict") {
      return clean;
    }
  }
  if (typeof legacyEnabled === "boolean") {
    return legacyEnabled ? "strict" : "off";
  }
  return "medium";
}

function isAntiBanDowngrade(fromLevel, toLevel) {
  const fromRank = ANTI_BAN_SAFETY_RANK[normalizeAntiBanLevelLocal(fromLevel)] ?? 2;
  const toRank = ANTI_BAN_SAFETY_RANK[normalizeAntiBanLevelLocal(toLevel)] ?? 2;
  return toRank < fromRank;
}

function buildAntiBanPolicyLocal(level) {
  const lvl = normalizeAntiBanLevelLocal(level);
  return {
    level: lvl,
    enabled: lvl !== "off",
    blockAccounts: lvl === "high" || lvl === "medium" || lvl === "strict",
    blockHostInject: lvl === "medium" || lvl === "strict",
    blockProxy: lvl === "medium" || lvl === "strict",
    blockActiveQuotaRpc: lvl === "strict",
  };
}

export function createOtherHub({
  apiFetch,
  t,
  onQuotaEnabledChange,
  onLiteModeChange,
  onAntiBanModeChange,
  onToast,
} = {}) {
  const proxyCardEl = document.getElementById("otherProxyCard");
  const proxyToggleInput = document.getElementById("otherProxyToggle");
  const proxyBadgeEl = document.getElementById("otherProxyBadge");
  const proxyBodyEl = document.getElementById("otherProxyBody");
  const proxyUrlInput = document.getElementById("otherProxyUrlInput");
  const proxySaveBtn = document.getElementById("otherProxySaveBtn");
  const proxyTestBtn = document.getElementById("otherProxyTestBtn");
  const proxyHttp1Input = document.getElementById("otherProxyHttp1Toggle");
  const proxyHintEl = document.getElementById("otherProxyHint");

  const gnetBadgeEl = document.getElementById("otherGeminiNetBadge");

  // Notify & Mobile Webhook Push DOM
  const notifyBadgeEl = document.getElementById("otherNotifyBadge");
  const burnAlertToggleEl = document.getElementById("otherBurnAlertToggle");
  const desktopNotifyCheckEl = document.getElementById("otherDesktopNotifyCheck");
  const petBubbleAlertCheckEl = document.getElementById("otherPetBubbleAlertCheck");
  const webhookEnabledCheckEl = document.getElementById("otherWebhookEnabledCheck");
  const webhookConfigPanelEl = document.getElementById("otherWebhookConfigPanel");
  const webhookChannelSelectEl = document.getElementById("otherWebhookChannelSelect");
  const webhookUrlInputEl = document.getElementById("otherWebhookUrlInput");
  const webhookSecretInputEl = document.getElementById("otherWebhookSecretInput");
  const notifyEventDoneEl = document.getElementById("otherNotifyEventDone");
  const notifyEventApprovalEl = document.getElementById("otherNotifyEventApproval");
  const notifyEventBurnEl = document.getElementById("otherNotifyEventBurn");
  const notifySaveBtnEl = document.getElementById("otherNotifySaveBtn");
  const notifyTestBtnEl = document.getElementById("otherNotifyTestBtn");

  // Installed Plugins Security & Token Tax Audit DOM
  const pluginAuditBadgeEl = document.getElementById("otherPluginAuditBadge");
  const pluginAuditBtnEl = document.getElementById("otherPluginAuditBtn");
  const pluginAuditModalEl = document.getElementById("pluginAuditModal");
  const pluginAuditScannedAtEl = document.getElementById("pluginAuditScannedAt");
  const pluginAuditSummaryEl = document.getElementById("pluginAuditSummary");
  const pluginAuditListEl = document.getElementById("pluginAuditList");
  const pluginAuditRescanBtnEl = document.getElementById("pluginAuditRescanBtn");
  const pluginAuditCloseEls = pluginAuditModalEl
    ? pluginAuditModalEl.querySelectorAll("[data-plugin-audit-close]")
    : [];
  const gnetModeGroup = document.getElementById("otherGeminiNodeModeGroup");
  const gnetModeNoteEl = document.getElementById("otherGeminiNetModeNote");
  const gnetDisableQuicInput = document.getElementById("otherGeminiDisableQuicToggle");
  const gnetWarmInput = document.getElementById("otherGeminiWarmToggle");
  const gnetCheckupBtn = document.getElementById("otherGeminiCheckupBtn");
  const gnetBaselineBtn = document.getElementById("otherGeminiBaselineBtn");
  const gnetCopyOverrideBtn = document.getElementById("otherGeminiCopyOverrideBtn");
  const gnetCheckupBox = document.getElementById("otherGeminiCheckupBox");
  const gnetClashUrlInput = document.getElementById("otherGeminiClashUrlInput");
  const gnetClashSecretInput = document.getElementById("otherGeminiClashSecretInput");
  const gnetClashSaveBtn = document.getElementById("otherGeminiClashSaveBtn");
  const gnetClashTestBtn = document.getElementById("otherGeminiClashTestBtn");
  const gnetClashResEl = document.getElementById("otherGeminiClashResult");

  const antiBanCardEl = document.getElementById("otherAntiBanCard");
  const antiBanToggleInput = document.getElementById("otherAntiBanToggle");
  const antiBanBadgeEl = document.getElementById("otherAntiBanBadge");
  const antiBanLevelGroup = document.getElementById("otherAntiBanLevelGroup");
  const antiBanNoteEl = document.getElementById("otherAntiBanNote");
  const antiBanTagEls = antiBanCardEl ? Array.from(antiBanCardEl.querySelectorAll("[data-antiban-tag]")) : [];

  const confirmModalEl = document.getElementById("antiBanConfirmModal");
  const confirmTransitionEl = document.getElementById("antiBanConfirmTransition");
  const confirmLeadEl = document.getElementById("antiBanConfirmLead");
  const confirmClausesEl = document.getElementById("antiBanConfirmClauses");
  const confirmOkBtn = document.getElementById("antiBanConfirmOkBtn");
  const confirmCancelBtn = document.getElementById("antiBanConfirmCancelBtn");
  const confirmCloseEls = confirmModalEl ? Array.from(confirmModalEl.querySelectorAll("[data-antiban-confirm-close]")) : [];

  const toggleInput = document.getElementById("otherQuotaToggle");
  const statusBadgeEl = document.getElementById("otherQuotaStatusBadge");
  const channelValEl = document.getElementById("otherQuotaChannelVal");
  const guardValEl = document.getElementById("otherQuotaGuardVal");
  const scopeValEl = document.getElementById("otherQuotaScopeVal");
  const slBadgeEl = document.getElementById("otherStatusLineBadge");
  const slInstallBtn = document.getElementById("otherStatusLineInstallBtn");
  const slCopyBtn = document.getElementById("otherStatusLineCopyBtn");
  const slCmdInput = document.getElementById("otherStatusLineCmdInput");
  const quotaCardEl = document.getElementById("otherQuotaMasterCard");
  const liteCardEl = document.getElementById("otherLiteModeCard");
  const liteToggleInput = document.getElementById("otherLiteModeToggle");
  const liteBadgeEl = document.getElementById("otherLiteModeBadge");
  const liteEffectValEl = document.getElementById("otherLiteEffectVal");
  const liteCostValEl = document.getElementById("otherLiteCostVal");

  const uninstallBtn = document.getElementById("otherUninstallBtn");
  const uninstallStatusEl = document.getElementById("otherUninstallStatus");
  const uninstallModalEl = document.getElementById("uninstallConfirmModal");
  const uninstallPurgeCheckbox = document.getElementById("uninstallPurgeDataCheckbox");
  const uninstallOkBtn = document.getElementById("uninstallConfirmOkBtn");
  const uninstallCancelBtn = document.getElementById("uninstallConfirmCancelBtn");
  const uninstallCloseEls = uninstallModalEl
    ? Array.from(uninstallModalEl.querySelectorAll("[data-uninstall-confirm-close]"))
    : [];

  let translator = t;
  let busyProxy = false;
  let busyProxyTest = false;
  let proxyUrlDirty = false;
  let busyAntiBan = false;
  let lastNonOffAntiBanLevel = "medium";
  let pendingDowngradeLevel = "";
  let busyToggle = false;
  let busyLite = false;
  let busySl = false;
  let busyGnet = false;
  let busyGnetCheckup = false;
  let busyGnetClash = false;
  let busyNotify = false;
  let busyNotifyTest = false;
  let notifyUrlDirty = false;
  let busyPluginAudit = false;
  let busyUninstall = false;
  let uninstallDone = false;
  let uninstallMessage = "";
  let uninstallIsError = false;
  let destroyed = false;
  const cleanups = [];

  const state = {
    antiBanLevel: "medium",
    antiBanMode: true,
    proxy: {
      enabled: false,
      mode: "auto",
      url: "",
      bypass: "localhost,127.0.0.1,::1",
      forceHttp1: false,
    },
    proxyStatus: null,
    proxyTest: null,
    geminiNet: {
      nodeMode: "follow",
      disableQuic: true,
      warmKeepAlive: true,
      clashControllerUrl: "",
      hasClashSecret: false,
      clashGroupName: "",
      pinCooldownMin: 30,
    },
    geminiWarmStatus: null,
    geminiCheckup: null,
    geminiComparison: null,
    geminiOverride: null,
    geminiClashResult: null,
    notify: {
      burnAlertEnabled: true,
      desktopNotifyEnabled: true,
      petBubbleAlertEnabled: true,
      webhookEnabled: false,
      webhookChannel: "feishu",
      webhookUrl: "",
      hasWebhookSecret: false,
      burnThresholdK: 600,
      events: { taskDone: true, waitingApproval: true, burnAlert: true },
    },
    pluginAudit: null,
    quotaQueryEnabled: true,
    liteMode: false,
    compliance: {
      quotaQueryEnabled: true,
      activeSource: "official_local_ls",
      hasLocalLs: true,
      directCloudCodeBlocked: true,
      statusLine: {
        configured: false,
        configuredByOther: false,
        fresh: false,
        slashCommand: "",
        command: "",
      },
    },
  };

  const tr = (key, fallback, vars) => translate(translator, key, fallback, vars);

  async function requestJson(url, options = {}) {
    const res = await apiFetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function renderProxy() {
    const proxy = state.proxy || {};
    const ps = state.proxyStatus || {};
    const abPolicy = buildAntiBanPolicyLocal(state.antiBanLevel);
    const antiBanLocked = abPolicy.blockProxy;
    const enabled = !antiBanLocked && proxy.enabled !== false;

    if (proxyToggleInput) {
      proxyToggleInput.checked = enabled;
      proxyToggleInput.disabled = busyProxy || antiBanLocked;
      proxyToggleInput.setAttribute("aria-checked", String(enabled));
    }
    if (proxyCardEl) {
      proxyCardEl.classList.toggle("is-proxy-active", enabled);
      proxyCardEl.classList.toggle("is-disabled", !enabled);
      proxyCardEl.classList.toggle("is-antiban-locked", antiBanLocked);
      if (antiBanLocked) {
        proxyCardEl.setAttribute(
          "data-antiban-lock-tip",
          tr(
            "other.antiBanLockTipProxy",
            "当前防封等级已禁用免 TUN 代理，请前往「其他」页修改防封模式等级（调低至「仅禁高危」或关闭）后才可使用。"
          )
        );
      } else {
        proxyCardEl.removeAttribute("data-antiban-lock-tip");
      }
    }
    if (proxyBodyEl) {
      proxyBodyEl.hidden = !enabled;
    }
    if (proxyUrlInput && !proxyUrlDirty && document.activeElement !== proxyUrlInput) {
      proxyUrlInput.value = typeof proxy.url === "string" ? proxy.url : "";
    }
    if (proxyUrlInput) {
      proxyUrlInput.disabled = busyProxy || antiBanLocked;
    }
    if (proxyHttp1Input) {
      proxyHttp1Input.checked = Boolean(proxy.forceHttp1);
      proxyHttp1Input.disabled = busyProxy || antiBanLocked;
    }
    if (proxySaveBtn) {
      proxySaveBtn.disabled = busyProxy || antiBanLocked;
      proxySaveBtn.textContent = busyProxy
        ? tr("other.slWorking", "处理中…")
        : tr("other.proxySaveBtn", "保存");
    }
    if (proxyTestBtn) {
      proxyTestBtn.disabled = busyProxyTest || busyProxy || antiBanLocked;
      proxyTestBtn.textContent = busyProxyTest
        ? tr("other.proxyTesting", "测速中…")
        : tr("other.proxyTestBtn", "测速");
    }

    if (proxyBadgeEl) {
      const runtimeState = ps.state || (enabled ? "on" : "disabled");
      if (antiBanLocked) {
        proxyBadgeEl.className = "other-status-pill is-off";
        proxyBadgeEl.textContent = tr("other.antiBanLockedBadge", "防封禁用");
        proxyBadgeEl.title = tr("other.proxyHintAntiBan", "防封模式已禁止代理注入（可直接使用系统代理）");
      } else if (!enabled || runtimeState === "disabled") {
        proxyBadgeEl.className = "other-status-pill is-off";
        proxyBadgeEl.textContent = tr("other.proxyBadgeOff", "已关闭");
        proxyBadgeEl.title = "";
      } else if (runtimeState === "active") {
        proxyBadgeEl.className = "other-status-pill is-on";
        proxyBadgeEl.textContent = tr("other.proxyBadgeLive", "已生效");
        proxyBadgeEl.title = ps.effectiveUrl || "";
      } else if (runtimeState === "partial_restart") {
        proxyBadgeEl.className = "other-status-pill is-info";
        proxyBadgeEl.textContent = tr("other.proxyBadgeRestart", "重启全生效");
        proxyBadgeEl.title = "窗口流量已热切换，重启 Antigravity 后语言服务同步生效";
      } else if (runtimeState === "needs_restart") {
        proxyBadgeEl.className = "other-status-pill is-warn";
        proxyBadgeEl.textContent = tr("other.proxyBadgeNeedsRestart", "重启生效");
        proxyBadgeEl.title = "配置已写入，重启 Antigravity 后生效";
      } else if (runtimeState === "auto_direct") {
        proxyBadgeEl.className = "other-status-pill is-muted";
        proxyBadgeEl.textContent = tr("other.proxyBadgeDirect", "自动直连");
        proxyBadgeEl.title = "未检测到系统代理，当前直连";
      } else {
        proxyBadgeEl.className = "other-status-pill is-on";
        proxyBadgeEl.textContent = tr("other.proxyBadgeOn", "已开启");
        proxyBadgeEl.title = "";
      }
    }

    if (proxyHintEl) {
      proxyHintEl.classList.remove("is-ok", "is-err", "is-warn");
      if (antiBanLocked) {
        proxyHintEl.textContent = tr("other.proxyHintAntiBan", "防封模式已禁止代理注入（可直接使用系统代理）");
        proxyHintEl.title = proxyHintEl.textContent;
      } else if (state.proxyTest) {
        const res = state.proxyTest;
        if (res.ok) {
          proxyHintEl.classList.add("is-ok");
          const ms = Number(res.latencyMs) || 0;
          proxyHintEl.textContent = `✓ 隧道正常 · ${ms}ms`;
          proxyHintEl.title = `${res.url || ""} → ${res.target || ""}`;
        } else {
          proxyHintEl.classList.add("is-err");
          proxyHintEl.textContent = `✕ ${res.error || "连接失败"}`;
          proxyHintEl.title = res.error || "";
        }
      } else if (!enabled) {
        proxyHintEl.textContent = tr("other.proxyHintOff", "已关闭免 TUN 代理");
        proxyHintEl.title = "";
      } else if (ps.source === "custom" && ps.effectiveUrl) {
        const suffix = ps.needsRestart ? " · 重启生效" : "";
        if (ps.needsRestart) proxyHintEl.classList.add("is-warn");
        proxyHintEl.textContent = `${ps.effectiveUrl}${suffix}`;
        proxyHintEl.title = proxyHintEl.textContent;
      } else if (ps.source === "system" && ps.effectiveUrl) {
        const suffix = ps.needsRestart ? " · 重启生效" : "";
        if (ps.needsRestart) proxyHintEl.classList.add("is-warn");
        proxyHintEl.textContent = `系统代理 ${ps.effectiveUrl}${suffix}`;
        proxyHintEl.title = proxyHintEl.textContent;
      } else {
        proxyHintEl.textContent = tr("other.proxyHintDirect", "未开系统代理，当前直连");
        proxyHintEl.title = "留空将自动跟随系统代理；也可手动填写 http:// 或 socks5:// 地址实现纯独立代理";
      }
    }
  }

  function renderNotifyAndAudit() {
    const n = state.notify || {};
    if (burnAlertToggleEl) {
      burnAlertToggleEl.checked = n.burnAlertEnabled !== false;
      burnAlertToggleEl.disabled = busyNotify;
    }
    if (desktopNotifyCheckEl) {
      desktopNotifyCheckEl.checked = n.desktopNotifyEnabled !== false;
      desktopNotifyCheckEl.disabled = busyNotify || n.burnAlertEnabled === false;
    }
    if (petBubbleAlertCheckEl) {
      petBubbleAlertCheckEl.checked = n.petBubbleAlertEnabled !== false;
      petBubbleAlertCheckEl.disabled = busyNotify || n.burnAlertEnabled === false;
    }
    if (webhookEnabledCheckEl) {
      webhookEnabledCheckEl.checked = Boolean(n.webhookEnabled);
      webhookEnabledCheckEl.disabled = busyNotify;
    }
    if (webhookConfigPanelEl) {
      webhookConfigPanelEl.hidden = !Boolean(n.webhookEnabled);
    }
    if (webhookChannelSelectEl) {
      webhookChannelSelectEl.value = n.webhookChannel || "feishu";
      webhookChannelSelectEl.disabled = busyNotify;
    }
    if (webhookUrlInputEl && !notifyUrlDirty) {
      webhookUrlInputEl.value = n.webhookUrl || "";
    }
    if (webhookSecretInputEl) {
      webhookSecretInputEl.placeholder = n.hasWebhookSecret
        ? "已配置签名密钥（留空保持不变，输入新值可覆盖）"
        : "可选：签名密钥（飞书/钉钉加签）";
    }
    if (notifyEventDoneEl) notifyEventDoneEl.checked = n.events?.taskDone !== false;
    if (notifyEventApprovalEl) notifyEventApprovalEl.checked = n.events?.waitingApproval !== false;
    if (notifyEventBurnEl) notifyEventBurnEl.checked = n.events?.burnAlert !== false;
    if (notifySaveBtnEl) notifySaveBtnEl.disabled = busyNotify;
    if (notifyTestBtnEl) {
      notifyTestBtnEl.disabled = busyNotify || busyNotifyTest;
      notifyTestBtnEl.textContent = busyNotifyTest ? "发送中…" : "发送测试";
    }
    if (notifyBadgeEl) {
      if (n.webhookEnabled && n.webhookUrl) {
        notifyBadgeEl.className = "other-status-pill is-on";
        notifyBadgeEl.textContent = "推送已开启";
      } else if (n.burnAlertEnabled !== false) {
        notifyBadgeEl.className = "other-status-pill is-info";
        notifyBadgeEl.textContent = "预警开启";
      } else {
        notifyBadgeEl.className = "other-status-pill is-muted";
        notifyBadgeEl.textContent = "已关闭";
      }
    }

    if (pluginAuditBadgeEl) {
      const s = state.pluginAudit?.summary;
      if (busyPluginAudit) {
        pluginAuditBadgeEl.className = "other-status-pill is-muted";
        pluginAuditBadgeEl.textContent = "体检中…";
      } else if (s) {
        if (s.highRiskCount > 0) {
          pluginAuditBadgeEl.className = "other-status-pill is-off";
          pluginAuditBadgeEl.textContent = `${s.highRiskCount} 项高风险`;
        } else if (s.mediumRiskCount > 0) {
          pluginAuditBadgeEl.className = "other-status-pill is-warn";
          pluginAuditBadgeEl.textContent = `${s.pluginCount} 插件 · ${s.totalFirstTurnTokens} tok`;
        } else {
          pluginAuditBadgeEl.className = "other-status-pill is-on";
          pluginAuditBadgeEl.textContent = `${s.pluginCount} 插件安全`;
        }
      }
    }
    if (pluginAuditBtnEl) {
      pluginAuditBtnEl.disabled = busyPluginAudit;
    }
  }

  function render() {
    renderProxy();
    renderGeminiNet();
    renderNotifyAndAudit();
    const abPolicy = buildAntiBanPolicyLocal(state.antiBanLevel);
    const antiBanEnabled = abPolicy.enabled;
    const quotaLockedByAntiBan = abPolicy.blockActiveQuotaRpc;
    if (antiBanToggleInput) {
      antiBanToggleInput.checked = antiBanEnabled;
      antiBanToggleInput.disabled = busyAntiBan;
      antiBanToggleInput.setAttribute("aria-checked", String(antiBanEnabled));
    }
    if (antiBanCardEl) {
      antiBanCardEl.classList.toggle("is-antiban-active", antiBanEnabled);
      antiBanCardEl.setAttribute("data-antiban-level", abPolicy.level);
    }
    if (antiBanBadgeEl) {
      if (abPolicy.level === "high") {
        antiBanBadgeEl.className = "other-status-pill is-info";
        antiBanBadgeEl.textContent = tr("other.antiBanLevelHigh", "仅禁高危");
      } else if (abPolicy.level === "medium") {
        antiBanBadgeEl.className = "other-status-pill is-warn";
        antiBanBadgeEl.textContent = tr("other.antiBanLevelMedium", "禁中高危");
      } else if (abPolicy.level === "strict") {
        antiBanBadgeEl.className = "other-status-pill is-on";
        antiBanBadgeEl.textContent = tr("other.antiBanLevelStrict", "极致防封");
      } else {
        antiBanBadgeEl.className = "other-status-pill is-muted";
        antiBanBadgeEl.textContent = tr("other.antiBanBadgeOff", "未开启");
      }
    }
    if (antiBanLevelGroup) {
      antiBanLevelGroup.querySelectorAll("[data-antiban-level]").forEach((btn) => {
        const lvl = btn.getAttribute("data-antiban-level");
        const isCurrent = lvl === abPolicy.level;
        btn.classList.toggle("is-active", isCurrent);
        btn.setAttribute("aria-selected", String(isCurrent));
        btn.disabled = busyAntiBan;
      });
    }
    antiBanTagEls.forEach((tag) => {
      const kind = tag.getAttribute("data-antiban-tag");
      const blocked =
        (kind === "accounts" && abPolicy.blockAccounts) ||
        (kind === "hostInject" && abPolicy.blockHostInject) ||
        (kind === "proxy" && abPolicy.blockProxy) ||
        (kind === "quotaRpc" && abPolicy.blockActiveQuotaRpc);
      tag.classList.toggle("is-blocked", blocked);
    });
    if (antiBanNoteEl) {
      if (abPolicy.level === "high") {
        antiBanNoteEl.textContent = tr(
          "other.antiBanNoteHigh",
          "仅禁高危：已灰显禁用多账号 OAuth/切号，保留原生壁纸、状态栏、免 TUN 代理与本机额度。"
        );
      } else if (abPolicy.level === "medium") {
        antiBanNoteEl.textContent = tr(
          "other.antiBanNoteMedium",
          "禁中高危：已禁多账号、宿主注入与免 TUN 代理，自动还原原版 app.asar 并切至贴背透明/旧版浮窗，保留本机官方额度。"
        );
      } else if (abPolicy.level === "strict") {
        antiBanNoteEl.textContent = tr(
          "other.antiBanNoteStrict",
          "极致防封：全面禁用多账号、宿主注入、免 TUN 代理与主动额度 RPC，仅保留官方 CLI statusLine 被动同步与纯本地功能。"
        );
      } else {
        antiBanNoteEl.textContent = tr(
          "other.antiBanNoteOff",
          "当前未开启防封拦截，全部功能可自由使用；可按需选择风险档位精准灰显禁用对应能力。"
        );
      }
    }

    const enabled = state.quotaQueryEnabled !== false;
    const comp = state.compliance || {};
    const sl = comp.statusLine || {};

    if (toggleInput) {
      toggleInput.checked = !quotaLockedByAntiBan && enabled;
      toggleInput.disabled = busyToggle || quotaLockedByAntiBan;
      toggleInput.setAttribute("aria-checked", String(!quotaLockedByAntiBan && enabled));
    }
    if (quotaCardEl) {
      quotaCardEl.classList.toggle("is-disabled", !enabled || quotaLockedByAntiBan);
      quotaCardEl.classList.toggle("is-antiban-locked", quotaLockedByAntiBan);
      if (quotaLockedByAntiBan) {
        quotaCardEl.setAttribute(
          "data-antiban-lock-tip",
          tr(
            "other.antiBanLockTipQuota",
            "当前「极致防封」已禁用主动额度查询，请前往「其他」页修改防封模式等级（调低至「禁中高危」或以下）后才可使用。"
          )
        );
      } else {
        quotaCardEl.removeAttribute("data-antiban-lock-tip");
      }
    }

    if (statusBadgeEl) {
      if (quotaLockedByAntiBan) {
        statusBadgeEl.className = "other-status-pill is-off";
        statusBadgeEl.textContent = tr("other.antiBanLockedBadge", "防封禁用");
      } else {
        statusBadgeEl.className = `other-status-pill ${enabled ? "is-on" : "is-off"}`;
        statusBadgeEl.textContent = enabled
          ? tr("other.quotaBadgeOn", "已开启")
          : tr("other.quotaBadgeOff", "已关闭");
      }
    }

    if (channelValEl) {
      if (!enabled) {
        channelValEl.textContent = tr("other.channelDisabled", "已停用");
      } else if (comp.activeSource === "official_statusline" || sl.fresh) {
        channelValEl.textContent = tr("other.channelStatusLine", "CLI 回调");
      } else if (quotaLockedByAntiBan) {
        channelValEl.textContent = tr("other.channelPassiveOnly", "仅官方被动");
      } else if (comp.hasLocalLs || comp.activeSource === "official_local_ls") {
        channelValEl.textContent = tr("other.channelLocalLs", "本机官方");
      } else {
        channelValEl.textContent = tr("other.channelWaiting", "等待就绪");
      }
    }

    if (guardValEl) {
      guardValEl.textContent = tr("other.guardBlocked", "仅官方安全通道");
    }

    if (scopeValEl) {
      scopeValEl.textContent = enabled
        ? tr("other.scopeOn", "全局生效")
        : tr("other.scopeOff", "已隐藏额度栏");
    }

    if (slBadgeEl) {
      if (sl.fresh) {
        slBadgeEl.className = "other-status-pill is-on";
        slBadgeEl.textContent = tr("other.slBadgeFresh", "同步中");
      } else if (sl.configured) {
        slBadgeEl.className = "other-status-pill is-info";
        slBadgeEl.textContent = tr("other.slBadgeConfigured", "已配置");
      } else if (sl.configuredByOther) {
        slBadgeEl.className = "other-status-pill is-warn";
        slBadgeEl.textContent = tr("other.slBadgeCustom", "已有自定义");
      } else {
        slBadgeEl.className = "other-status-pill is-muted";
        slBadgeEl.textContent = tr("other.slBadgeIdle", "未接入");
      }
    }

    if (slInstallBtn) {
      slInstallBtn.disabled = busySl;
      slInstallBtn.classList.toggle("is-toggled", Boolean(sl.configured));
      slInstallBtn.textContent = busySl
        ? tr("other.slWorking", "处理中…")
        : sl.configured
          ? tr("other.slUninstallBtn", "移除配置")
          : tr("other.slInstallBtn", "一键配置");
    }

    const slashCmd = sl.slashCommand || "";
    if (slCmdInput) {
      slCmdInput.value = slashCmd;
      slCmdInput.hidden = !slashCmd;
    }
    if (slCopyBtn) {
      slCopyBtn.disabled = !slashCmd;
    }

    const liteEnabled = Boolean(state.liteMode);
    if (liteToggleInput) {
      liteToggleInput.checked = liteEnabled;
      liteToggleInput.disabled = busyLite;
      liteToggleInput.setAttribute("aria-checked", String(liteEnabled));
    }
    if (liteCardEl) {
      liteCardEl.classList.toggle("is-lite-active", liteEnabled);
    }
    if (liteBadgeEl) {
      liteBadgeEl.className = `other-status-pill ${liteEnabled ? "is-on" : "is-muted"}`;
      liteBadgeEl.textContent = liteEnabled
        ? tr("other.liteBadgeOn", "省显存")
        : tr("other.liteBadgeOff", "标准");
    }
    if (liteEffectValEl) {
      liteEffectValEl.textContent = liteEnabled
        ? tr("other.liteEffectOn", "已关闭模糊与装饰动效")
        : tr("other.liteEffectOff", "完整毛玻璃与动效");
    }
    if (liteCostValEl) {
      liteCostValEl.className = `other-meta-value${liteEnabled ? " is-safe" : ""}`;
      liteCostValEl.textContent = liteEnabled
        ? tr("other.liteCostOn", "低显存合成已激活")
        : tr("other.liteCostOff", "未启用（默认画质）");
    }

    renderUninstall();
  }

  function renderUninstall() {
    if (uninstallBtn) {
      uninstallBtn.disabled = busyUninstall || uninstallDone;
      uninstallBtn.textContent = busyUninstall
        ? tr("other.uninstallWorking", "卸载中…")
        : uninstallDone
          ? tr("other.uninstallDoneBtn", "已卸载")
          : tr("other.uninstallBtn", "卸载");
    }
    if (uninstallOkBtn) {
      uninstallOkBtn.disabled = busyUninstall || uninstallDone;
      uninstallOkBtn.textContent = busyUninstall
        ? tr("other.uninstallWorking", "卸载中…")
        : tr("other.uninstallConfirmOk", "确认修复并卸载");
    }
    if (uninstallCancelBtn) {
      uninstallCancelBtn.disabled = busyUninstall;
    }
    if (uninstallPurgeCheckbox) {
      uninstallPurgeCheckbox.disabled = busyUninstall;
    }
    if (uninstallStatusEl) {
      if (uninstallMessage) {
        uninstallStatusEl.hidden = false;
        uninstallStatusEl.classList.toggle("is-error", uninstallIsError);
        uninstallStatusEl.textContent = uninstallMessage;
      } else {
        uninstallStatusEl.hidden = true;
        uninstallStatusEl.classList.remove("is-error");
        uninstallStatusEl.textContent = "";
      }
    }
  }

  function openUninstallConfirmModal() {
    if (!uninstallModalEl || busyUninstall || uninstallDone || destroyed) return false;
    if (uninstallPurgeCheckbox) {
      uninstallPurgeCheckbox.checked = false;
    }
    uninstallModalEl.hidden = false;
    renderUninstall();
    uninstallCancelBtn?.focus?.();
    return true;
  }

  function closeUninstallConfirmModal() {
    if (busyUninstall) return;
    if (uninstallModalEl) {
      uninstallModalEl.hidden = true;
    }
    renderUninstall();
  }

  async function executeUninstall() {
    if (busyUninstall || uninstallDone || destroyed) return;
    const purgeData = Boolean(uninstallPurgeCheckbox?.checked);
    busyUninstall = true;
    uninstallIsError = false;
    renderUninstall();

    try {
      const res = await requestJson("/api/plugin/uninstall", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true, purgeData }),
      });
      if (destroyed) return;
      uninstallDone = true;
      uninstallIsError = false;
      uninstallMessage =
        res?.message || tr("other.toastUninstallSuccess", "本机设置已修复并完成卸载，请重启一次 Antigravity 生效");
      if (uninstallModalEl) {
        uninstallModalEl.hidden = true;
      }
      onToast?.(uninstallMessage, "success");
    } catch (err) {
      if (destroyed) return;
      uninstallIsError = true;
      uninstallMessage = err?.message || tr("other.toastUninstallFailed", "修复并卸载插件失败");
      onToast?.(uninstallMessage, "error");
    } finally {
      busyUninstall = false;
      if (!destroyed) renderUninstall();
    }
  }

  function getAntiBanLevelLabel(level) {
    const lvl = normalizeAntiBanLevelLocal(level);
    if (lvl === "strict") return tr("other.antiBanLevelStrict", "极致防封");
    if (lvl === "medium") return tr("other.antiBanLevelMedium", "禁中高危");
    if (lvl === "high") return tr("other.antiBanLevelHigh", "仅禁高危");
    return tr("other.antiBanLevelOff", "关闭");
  }

  function buildDowngradeClauses(fromLevel, toLevel) {
    const fromPolicy = buildAntiBanPolicyLocal(fromLevel);
    const toPolicy = buildAntiBanPolicyLocal(toLevel);
    const clauses = [];
    if (fromPolicy.blockAccounts && !toPolicy.blockAccounts) {
      clauses.push({
        title: tr("other.antiBanClause6aTitle", "条款 6(a) · 官方运行时外使用凭证"),
        desc: tr(
          "other.antiBanClause6aDesc",
          "解锁多账号 OAuth 抓取、凭证导入/导出与外部令牌刷新。官方条款禁止在 Antigravity 官方运行时之外使用其发放的 OAuth 凭证或权益。"
        ),
        lowRisk: false,
      });
      clauses.push({
        title: tr("other.antiBanClause6cTitle", "条款 6(c) · 权益池化与多号轮换风险"),
        desc: tr(
          "other.antiBanClause6cDesc",
          "解锁多账号手动/自动切号。官方条款禁止共享、池化或规避个人配额限制，高频切号存在封禁风险。"
        ),
        lowRisk: false,
      });
    }
    if ((fromPolicy.blockHostInject && !toPolicy.blockHostInject) || (fromPolicy.blockProxy && !toPolicy.blockProxy)) {
      clauses.push({
        title: tr("other.antiBanClause6bTitle", "条款 6(b) · 修改或介入官方运行时"),
        desc: tr(
          "other.antiBanClause6bDesc",
          "解锁 app.asar 持久注入（原生壁纸 / 输入框状态栏 / 免 TUN 代理）、CDP 调试注入与主窗口汉化。官方白名单仅适用于未修改的官方客户端。"
        ),
        lowRisk: false,
      });
    }
    if (fromPolicy.blockActiveQuotaRpc && !toPolicy.blockActiveQuotaRpc) {
      clauses.push({
        title: tr("other.antiBanClauseLocalRpcTitle", "低风险提示 · 本机内部额度 RPC"),
        desc: tr(
          "other.antiBanClauseLocalRpcDesc",
          "解锁本机回环 language_server 只读额度查询。不修改官方客户端且风控风险极低，但仍属非公开内部接口；追求零调用请维持「极致防封」。"
        ),
        lowRisk: true,
      });
    }
    return clauses;
  }

  function closeAntiBanConfirmModal() {
    pendingDowngradeLevel = "";
    if (confirmModalEl) {
      confirmModalEl.hidden = true;
    }
    render();
  }

  function openAntiBanConfirmModal(fromLevel, toLevel) {
    if (!confirmModalEl) return false;
    pendingDowngradeLevel = toLevel;
    const fromLabel = getAntiBanLevelLabel(fromLevel);
    const toLabel = getAntiBanLevelLabel(toLevel);
    if (confirmTransitionEl) {
      confirmTransitionEl.textContent = `${fromLabel} → ${toLabel}`;
    }
    if (confirmLeadEl) {
      confirmLeadEl.textContent = tr(
        "other.antiBanConfirmLead",
        "你即将把防封模式从「{from}」切换为「{to}」，解锁的功能将触及以下 Google Antigravity 服务条款：",
        { from: fromLabel, to: toLabel }
      );
    }
    if (confirmClausesEl) {
      confirmClausesEl.textContent = "";
      const clauses = buildDowngradeClauses(fromLevel, toLevel);
      clauses.forEach((item) => {
        const card = document.createElement("div");
        card.className = `antiban-clause-item${item.lowRisk ? " is-low-risk" : ""}`;
        card.setAttribute("role", "listitem");
        const titleEl = document.createElement("strong");
        titleEl.className = "antiban-clause-title";
        titleEl.textContent = item.title;
        const descEl = document.createElement("p");
        descEl.className = "antiban-clause-desc";
        descEl.textContent = item.desc;
        card.appendChild(titleEl);
        card.appendChild(descEl);
        confirmClausesEl.appendChild(card);
      });
    }
    confirmModalEl.hidden = false;
    render();
    confirmCancelBtn?.focus?.();
    return true;
  }

  async function applyAntiBanLevel(nextLevel, { confirmed = false } = {}) {
    if (busyAntiBan || destroyed) return;
    const normalizedLevel = normalizeAntiBanLevelLocal(nextLevel);
    if (normalizedLevel === state.antiBanLevel) return;
    if (!confirmed && isAntiBanDowngrade(state.antiBanLevel, normalizedLevel)) {
      if (openAntiBanConfirmModal(state.antiBanLevel, normalizedLevel)) {
        return;
      }
    }
    pendingDowngradeLevel = "";
    if (confirmModalEl) {
      confirmModalEl.hidden = true;
    }
    busyAntiBan = true;
    render();

    try {
      const res = await requestJson("/api/preferences/anti-ban", {
        method: "POST",
        body: JSON.stringify({ level: normalizedLevel }),
      });
      if (destroyed) return;
      const persistedLevel = normalizeAntiBanLevelLocal(res?.antiBanLevel, Boolean(res?.antiBanMode));
      state.antiBanLevel = persistedLevel;
      state.antiBanMode = persistedLevel !== "off";
      if (persistedLevel !== "off") {
        lastNonOffAntiBanLevel = persistedLevel;
      }
      if (res?.proxy && typeof res.proxy === "object") {
        state.proxy = { ...state.proxy, ...res.proxy };
      }
      if (res?.proxyStatus && typeof res.proxyStatus === "object") {
        state.proxyStatus = res.proxyStatus;
      }
      if (typeof res?.quotaQueryEnabled === "boolean") {
        state.quotaQueryEnabled = res.quotaQueryEnabled;
      }
      if (res?.quotaCompliance && typeof res.quotaCompliance === "object") {
        state.compliance = res.quotaCompliance;
      }
      onAntiBanModeChange?.(persistedLevel, res);

      const queuedRestoreRestart = Boolean(res?.asarRestore?.queuedForExit);
      const queuedInstallRestart = Boolean(res?.asarInstall?.queuedForExit);
      if (persistedLevel === "high") {
        onToast?.(
          queuedInstallRestart
            ? tr("other.toastAntiBanHighRestart", "已切回「仅禁高危」并恢复原设置；重启一次 Antigravity 即可恢复原生注入")
            : tr("other.toastAntiBanHigh", "防封已设为「仅禁高危」：多账号切号已禁用，壁纸/代理/额度保持可用"),
          "success"
        );
      } else if (persistedLevel === "medium") {
        onToast?.(
          queuedRestoreRestart
            ? tr("other.toastAntiBanMediumRestart", "防封已设为「禁中高危」；请重启一次 Antigravity 完成原版 app.asar 还原")
            : tr("other.toastAntiBanMedium", "防封已设为「禁中高危」：已禁多账号、宿主注入与免 TUN 代理，保留本机官方额度"),
          "success"
        );
      } else if (persistedLevel === "strict") {
        onToast?.(
          queuedRestoreRestart
            ? tr("other.toastAntiBanEnabledRestart", "已开启极致防封；请重启一次 Antigravity 完成原版 app.asar 还原")
            : tr("other.toastAntiBanEnabled", "已开启极致防封：全部风险项已禁灰，仅保留官方 CLI statusLine 与纯本地功能"),
          "success"
        );
      } else {
        onToast?.(
          queuedInstallRestart
            ? tr("other.toastAntiBanDisabledRestart", "已关闭防封模式并恢复原设置；重启一次 Antigravity 即可恢复原生注入")
            : tr("other.toastAntiBanDisabled", "已关闭防封模式，恢复全部功能可用"),
          "info"
        );
      }
    } catch (err) {
      if (destroyed) return;
      render();
      onToast?.(err?.message || tr("other.toastAntiBanFailed", "切换防封模式失败"), "error");
    } finally {
      busyAntiBan = false;
      render();
    }
  }

  async function handleToggleAntiBan() {
    if (!antiBanToggleInput || busyAntiBan || destroyed) return;
    const nextEnabled = Boolean(antiBanToggleInput.checked);
    await applyAntiBanLevel(nextEnabled ? lastNonOffAntiBanLevel || "medium" : "off");
  }

  async function handleToggleQuota() {
    if (!toggleInput || busyToggle || destroyed || buildAntiBanPolicyLocal(state.antiBanLevel).blockActiveQuotaRpc) return;
    const nextEnabled = Boolean(toggleInput.checked);
    busyToggle = true;
    render();

    try {
      const res = await requestJson("/api/preferences/quota-query", {
        method: "POST",
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (destroyed) return;
      state.quotaQueryEnabled = res?.quotaQueryEnabled !== false;
      if (res?.quotaCompliance && typeof res.quotaCompliance === "object") {
        state.compliance = res.quotaCompliance;
      }
      onQuotaEnabledChange?.(state.quotaQueryEnabled, state.compliance);
      onToast?.(
        state.quotaQueryEnabled
          ? tr("other.toastQuotaEnabled", "已开启官方额度查看与同步")
          : tr("other.toastQuotaDisabled", "已彻底停止全部额度查询，界面空位已自动填充"),
        "success"
      );
    } catch (err) {
      if (destroyed) return;
      // Roll back checkbox to persisted state
      render();
      onToast?.(err?.message || tr("other.toastQuotaFailed", "切换额度查询开关失败"), "error");
    } finally {
      busyToggle = false;
      render();
    }
  }

  async function handleStatusLineToggle() {
    if (busySl || destroyed) return;
    const isConfigured = Boolean(state.compliance?.statusLine?.configured);
    busySl = true;
    render();

    try {
      const endpoint = isConfigured ? "/api/quota/statusline/uninstall" : "/api/quota/statusline/install";
      const res = await requestJson(endpoint, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (destroyed) return;
      if (res?.quotaCompliance && typeof res.quotaCompliance === "object") {
        state.compliance = res.quotaCompliance;
      } else if (res?.statusLine) {
        state.compliance = { ...state.compliance, statusLine: res.statusLine };
      }
      onToast?.(
        isConfigured
          ? tr("other.toastSlRemoved", "已移除 CLI statusLine 接入配置")
          : tr("other.toastSlInstalled", "已写入官方 CLI statusLine 回调桥接，运行 agy 时自动同步"),
        "success"
      );
    } catch (err) {
      if (destroyed) return;
      onToast?.(err?.message || tr("other.toastSlFailed", "配置官方 statusLine 失败"), "error");
    } finally {
      busySl = false;
      render();
    }
  }

  async function handleCopySlashCommand() {
    const cmd = state.compliance?.statusLine?.slashCommand || "";
    if (!cmd) return;
    const ok = await copyTextSafe(cmd);
    onToast?.(
      ok
        ? tr("other.toastCmdCopied", "已复制 /statusline 配置命令，可在 agy 终端直接运行")
        : tr("other.toastCmdCopyFailed", "复制失败，请手动选中命令复制"),
      ok ? "success" : "error"
    );
  }

  async function handleToggleLiteMode() {
    if (!liteToggleInput || busyLite || destroyed) return;
    const nextEnabled = Boolean(liteToggleInput.checked);
    busyLite = true;
    render();

    try {
      const res = await requestJson("/api/preferences/lite-mode", {
        method: "POST",
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (destroyed) return;
      state.liteMode = Boolean(res?.liteMode ?? nextEnabled);
      onLiteModeChange?.(state.liteMode);
      onToast?.(
        state.liteMode
          ? tr("other.toastLiteEnabled", "已开启轻量省显存模式，侧边栏与宿主已同步降耗")
          : tr("other.toastLiteDisabled", "已关闭轻量省显存模式，恢复完整视觉效果"),
        "success"
      );
    } catch (err) {
      if (destroyed) return;
      // Roll back checkbox to persisted state
      render();
      onToast?.(err?.message || tr("other.toastLiteFailed", "切换轻量省显存模式失败"), "error");
    } finally {
      busyLite = false;
      render();
    }
  }

  async function saveProxyPatch(patch, { successToast = "" } = {}) {
    if (busyProxy || destroyed || buildAntiBanPolicyLocal(state.antiBanLevel).blockProxy) return false;
    busyProxy = true;
    state.proxyTest = null;
    render();
    try {
      const res = await requestJson("/api/preferences/proxy", {
        method: "POST",
        body: JSON.stringify(patch),
      });
      if (destroyed) return false;
      if (res?.proxy && typeof res.proxy === "object") {
        state.proxy = { ...state.proxy, ...res.proxy };
      }
      if (res?.proxyStatus && typeof res.proxyStatus === "object") {
        state.proxyStatus = res.proxyStatus;
      }
      if (Object.prototype.hasOwnProperty.call(patch, "url")) {
        proxyUrlDirty = false;
      }
      const needRestartSuffix = state.proxyStatus?.needsRestart ? "（重启 Antigravity 后完全生效）" : "";
      if (successToast) {
        onToast?.(`${successToast}${needRestartSuffix}`, "success");
      }
      return true;
    } catch (err) {
      if (destroyed) return false;
      render();
      onToast?.(err?.message || tr("other.toastProxyFailed", "保存免 TUN 代理设置失败"), "error");
      return false;
    } finally {
      busyProxy = false;
      render();
    }
  }

  async function handleToggleProxy() {
    if (!proxyToggleInput || busyProxy || destroyed) return;
    const nextEnabled = Boolean(proxyToggleInput.checked);
    await saveProxyPatch(
      { enabled: nextEnabled },
      {
        successToast: nextEnabled
          ? tr("other.toastProxyEnabled", "已开启免 TUN 代理")
          : tr("other.toastProxyDisabled", "已关闭免 TUN 代理"),
      }
    );
  }

  async function handleSaveProxyUrl() {
    if (busyProxy || destroyed) return;
    const rawUrl = proxyUrlInput ? proxyUrlInput.value.trim() : "";
    const forceHttp1 = proxyHttp1Input ? Boolean(proxyHttp1Input.checked) : Boolean(state.proxy?.forceHttp1);
    await saveProxyPatch(
      { enabled: true, url: rawUrl, forceHttp1 },
      {
        successToast: rawUrl
          ? tr("other.toastProxySavedCustom", "已保存独立代理地址")
          : tr("other.toastProxySavedAuto", "已切换为自动识别系统代理"),
      }
    );
  }

  async function handleToggleProxyHttp1() {
    if (!proxyHttp1Input || busyProxy || destroyed) return;
    const nextHttp1 = Boolean(proxyHttp1Input.checked);
    await saveProxyPatch(
      { forceHttp1: nextHttp1 },
      {
        successToast: nextHttp1
          ? tr("other.toastProxyHttp1On", "已开启强制 HTTP/1.1（修复 Go HTTP/2 EOF）")
          : tr("other.toastProxyHttp1Off", "已恢复默认 HTTP/2"),
      }
    );
  }

  async function handleTestProxy() {
    if (busyProxyTest || busyProxy || destroyed || buildAntiBanPolicyLocal(state.antiBanLevel).blockProxy) return;
    busyProxyTest = true;
    state.proxyTest = null;
    render();
    try {
      const rawUrl = proxyUrlInput ? proxyUrlInput.value.trim() : "";
      const res = await requestJson("/api/proxy/test", {
        method: "POST",
        body: JSON.stringify({ url: rawUrl }),
      });
      if (destroyed) return;
      state.proxyTest = res;
      if (res?.ok) {
        onToast?.(`代理隧道畅通（${res.latencyMs || 0}ms）`, "success");
      } else {
        onToast?.(res?.error || tr("other.toastProxyTestFailed", "代理连通测试失败"), "error");
      }
    } catch (err) {
      if (destroyed) return;
      state.proxyTest = { ok: false, error: err?.message || "代理连通测试失败" };
      onToast?.(err?.message || tr("other.toastProxyTestFailed", "代理连通测试失败"), "error");
    } finally {
      busyProxyTest = false;
      render();
    }
  }

  if (proxyToggleInput) {
    const onProxyToggle = () => void handleToggleProxy();
    proxyToggleInput.addEventListener("change", onProxyToggle);
    cleanups.push(() => proxyToggleInput.removeEventListener("change", onProxyToggle));
  }
  if (proxyUrlInput) {
    const onUrlInput = () => {
      proxyUrlDirty = true;
      state.proxyTest = null;
    };
    const onUrlKeyDown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void handleSaveProxyUrl();
      }
    };
    proxyUrlInput.addEventListener("input", onUrlInput);
    proxyUrlInput.addEventListener("keydown", onUrlKeyDown);
    cleanups.push(() => {
      proxyUrlInput.removeEventListener("input", onUrlInput);
      proxyUrlInput.removeEventListener("keydown", onUrlKeyDown);
    });
  }
  if (proxySaveBtn) {
    const onSaveClick = () => void handleSaveProxyUrl();
    proxySaveBtn.addEventListener("click", onSaveClick);
    cleanups.push(() => proxySaveBtn.removeEventListener("click", onSaveClick));
  }
  if (proxyTestBtn) {
    const onTestClick = () => void handleTestProxy();
    proxyTestBtn.addEventListener("click", onTestClick);
    cleanups.push(() => proxyTestBtn.removeEventListener("click", onTestClick));
  }
  if (proxyHttp1Input) {
    const onHttp1Change = () => void handleToggleProxyHttp1();
    proxyHttp1Input.addEventListener("change", onHttp1Change);
    cleanups.push(() => proxyHttp1Input.removeEventListener("change", onHttp1Change));
  }

  function renderGeminiNet() {
    const cfg = state.geminiNet || {};
    const warm = state.geminiWarmStatus || {};
    const mode = cfg.nodeMode === "auto" ? "auto" : "follow";

    if (gnetModeGroup) {
      gnetModeGroup.querySelectorAll("[data-gnet-mode]").forEach((btn) => {
        const m = btn.getAttribute("data-gnet-mode");
        const isCurrent = m === mode;
        btn.classList.toggle("is-active", isCurrent);
        btn.setAttribute("aria-selected", String(isCurrent));
        btn.disabled = busyGnet;
      });
    }
    if (gnetModeNoteEl) {
      gnetModeNoteEl.textContent =
        mode === "auto"
          ? "自动切换：仅测速并切换独立 AI/Gemini 组（稳态锁定 30 分钟），绝不碰前台主组。"
          : "跟随设置：绝不自动切换梯子节点，保护固定 IP、养号稳定性与前台流量。";
    }
    if (gnetDisableQuicInput) {
      gnetDisableQuicInput.checked = cfg.disableQuic !== false;
      gnetDisableQuicInput.disabled = busyGnet;
    }
    if (gnetWarmInput) {
      gnetWarmInput.checked = cfg.warmKeepAlive !== false;
      gnetWarmInput.disabled = busyGnet;
    }
    if (gnetBadgeEl) {
      if (warm.active && warm.connected && typeof warm.lastPingMs === "number") {
        gnetBadgeEl.className = "other-status-pill is-on";
        gnetBadgeEl.textContent = `热连 ${Math.round(warm.lastPingMs)}ms`;
      } else if (mode === "auto") {
        gnetBadgeEl.className = "other-status-pill is-info";
        gnetBadgeEl.textContent = "自动优选";
      } else {
        gnetBadgeEl.className = "other-status-pill is-muted";
        gnetBadgeEl.textContent = "跟随设置";
      }
    }
    if (gnetCheckupBtn) {
      gnetCheckupBtn.disabled = busyGnetCheckup;
      gnetCheckupBtn.textContent = busyGnetCheckup ? "3轮测速中…" : "三轮体检";
    }
    if (gnetBaselineBtn) {
      gnetBaselineBtn.disabled = busyGnetCheckup;
    }
    if (gnetClashUrlInput && document.activeElement !== gnetClashUrlInput) {
      gnetClashUrlInput.value = cfg.clashControllerUrl || "";
    }
    if (gnetClashSecretInput) {
      gnetClashSecretInput.placeholder = cfg.hasClashSecret ? "已保存(留空沿用)" : "可选 Secret";
    }
    if (gnetClashSaveBtn) gnetClashSaveBtn.disabled = busyGnet;
    if (gnetClashTestBtn) {
      gnetClashTestBtn.disabled = busyGnetClash;
      gnetClashTestBtn.textContent = busyGnetClash ? "测速中…" : "独立 AI 组测速";
    }

    if (gnetCheckupBox) {
      const ck = state.geminiCheckup;
      if (!ck) {
        gnetCheckupBox.hidden = true;
      } else {
        gnetCheckupBox.hidden = false;
        gnetCheckupBox.textContent = "";
        const grid = document.createElement("div");
        grid.className = "other-gnet-grid";

        const addStat = (label, value, tone = "") => {
          const item = document.createElement("div");
          item.className = "other-gnet-stat";
          const l = document.createElement("span");
          l.className = "other-gnet-stat-label";
          l.textContent = label;
          const v = document.createElement("span");
          v.className = `other-gnet-stat-val${tone ? ` is-${tone}` : ""}`;
          v.textContent = value;
          item.append(l, v);
          grid.appendChild(item);
        };

        const fmtMean = (stat) => {
          if (!stat || stat.mean === null || stat.mean === undefined) return "--";
          const dropTxt = Array.isArray(stat.dropped) && stat.dropped.length > 0 ? ` (去异${stat.dropped.length})` : "";
          return `${stat.mean}ms${dropTxt}`;
        };

        addStat("H2 冷连均值(3轮)", fmtMean(ck.h2?.coldTtfb));
        addStat("H1 冷连均值(3轮)", fmtMean(ck.h1?.coldTtfb));

        const warmMean = ck.warmPool?.mean ?? ck.h2?.warmTtfb?.mean ?? null;
        const coldRef = ck.h2?.coldTtfb?.mean ?? null;
        let warmTxt = warmMean !== null ? `${warmMean}ms` : "--";
        if (warmMean !== null && coldRef && coldRef > 0) {
          const pct = Math.round(((coldRef - warmMean) / coldRef) * 100);
          if (pct > 0) warmTxt += ` (-${pct}%)`;
        }
        addStat("热复用均值", warmTxt, warmMean !== null ? "good" : "");

        const hist = ck.historicalTtft;
        const histTxt = hist?.trimmedMeanMs ? `${hist.trimmedMeanMs}ms (${hist.sampleCount}次)` : "暂无样本";
        addStat("历史真实首字", histTxt);

        const geo = ck.exitGeo;
        if (geo && typeof geo === "object") {
          const coloSuffix = geo.colo ? ` (${geo.colo})` : "";
          const geoTxt = geo.ok ? `${geo.label || geo.loc}${coloSuffix}` : (geo.label || "未识别");
          const geoTone = geo.severity === "good" ? "good" : geo.severity === "warn" ? "warn" : "";
          addStat("出口地区(防送中)", geoTxt, geoTone);
        }

        const sec = ck.secondaryEndpoint;
        if (sec && typeof sec === "object") {
          const primaryOk = (ck.h2?.okCount || 0) > 0 || (ck.h1?.okCount || 0) > 0;
          const dualTxt = primaryOk && sec.ok
            ? `双端点通${sec.coldTtfbMs ? ` (${sec.coldTtfbMs}ms)` : ""}`
            : sec.ok
              ? "仅副端点通"
              : "副端点异常";
          addStat("双端点校验", dualTxt, primaryOk && sec.ok ? "good" : "warn");
        }

        const cmp = state.geminiComparison;
        if (cmp && cmp.h2Cold && cmp.h2Cold.deltaMs !== 0) {
          const sign = cmp.h2Cold.deltaMs > 0 ? "+" : "";
          addStat(
            "对比基线 (H2)",
            `${sign}${cmp.h2Cold.deltaMs}ms (${sign}${cmp.h2Cold.deltaPct}%)`,
            cmp.h2Cold.deltaMs < 0 ? "good" : "warn"
          );
        }
        gnetCheckupBox.appendChild(grid);

        const recs = Array.isArray(ck.recommendations) ? ck.recommendations : [];
        if (recs.length > 0) {
          const recWrap = document.createElement("div");
          recWrap.className = "other-gnet-recs";
          for (const r of recs.slice(0, 5)) {
            const line = document.createElement("div");
            line.className = `other-gnet-rec is-${r.level || "tip"}`;
            line.textContent = `• ${r.text}`;
            recWrap.appendChild(line);
          }
          gnetCheckupBox.appendChild(recWrap);
        }
      }
    }

    if (gnetClashResEl) {
      const cr = state.geminiClashResult;
      if (!cr) {
        gnetClashResEl.hidden = true;
      } else {
        gnetClashResEl.hidden = false;
        gnetClashResEl.textContent = cr;
      }
    }
  }

  async function saveGeminiNetPatch(patch, toastText = "") {
    if (busyGnet || destroyed) return;
    busyGnet = true;
    renderGeminiNet();
    try {
      const res = await requestJson("/api/network/gemini/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (destroyed) return;
      if (res.config) state.geminiNet = { ...state.geminiNet, ...res.config };
      if (res.warmStatus) state.geminiWarmStatus = res.warmStatus;
      if (res.mihomoOverride) state.geminiOverride = res.mihomoOverride;
      if (toastText) onToast?.(toastText, "success");
    } catch (err) {
      if (!destroyed) onToast?.(err?.message || "保存网络优化设置失败", "error");
    } finally {
      busyGnet = false;
      if (!destroyed) renderGeminiNet();
    }
  }

  async function runGeminiCheckup({ saveAsBaseline = false } = {}) {
    if (busyGnetCheckup || destroyed) return;
    busyGnetCheckup = true;
    renderGeminiNet();
    try {
      const res = await requestJson("/api/network/gemini/checkup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rounds: 3, saveAsBaseline }),
      });
      if (destroyed) return;
      if (res.checkup) state.geminiCheckup = res.checkup;
      state.geminiComparison = res.comparison || null;
      if (res.warmStatus) state.geminiWarmStatus = res.warmStatus;
      onToast?.(saveAsBaseline ? "三轮体检完成并已保存为基线" : "三轮网络体检已完成", "success");
    } catch (err) {
      if (!destroyed) onToast?.(err?.message || "网络体检失败", "error");
    } finally {
      busyGnetCheckup = false;
      if (!destroyed) renderGeminiNet();
    }
  }

  async function handleCopyMihomoOverride() {
    try {
      let overrideObj = state.geminiOverride;
      if (!overrideObj) {
        const st = await requestJson("/api/network/gemini/status");
        overrideObj = st?.mihomoOverride || null;
        state.geminiOverride = overrideObj;
      }
      const text = overrideObj?.jsOverride || "";
      if (!text) return;
      await copyTextSafe(text);
      onToast?.("已复制 Mihomo 专属分流覆写脚本（仅分流 Antigravity 与 Gemini，不动前台）", "success");
    } catch (err) {
      onToast?.(err?.message || "复制失败", "error");
    }
  }

  async function handleClashAiTest() {
    if (busyGnetClash || destroyed) return;
    busyGnetClash = true;
    renderGeminiNet();
    try {
      const applyBest = state.geminiNet?.nodeMode === "auto";
      const res = await requestJson("/api/network/gemini/clash/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          controllerUrl: gnetClashUrlInput ? gnetClashUrlInput.value.trim() : "",
          secret: gnetClashSecretInput ? gnetClashSecretInput.value.trim() : "",
          applyBest,
        }),
      });
      if (destroyed) return;
      if (!res.ok) {
        state.geminiClashResult = res.error || "连接 Clash/Mihomo 失败";
        onToast?.(state.geminiClashResult, "info");
      } else if (!res.selectedGroup) {
        state.geminiClashResult = res.message || "未检测到独立 AI 组";
        onToast?.("未检测到独立 AI 组，已保护前台节点", "info");
      } else {
        const top = (res.benchmark?.results || [])
          .filter((x) => x.ok)
          .slice(0, 3)
          .map((x, idx) => `${idx + 1}. ${x.name}: ${x.meanMs}ms (${x.successRate}%)${x.geoWarning ? " [地区风控]" : ""}`)
          .join("\n");
        const statusLine = res.switched
          ? `已切换独立组 [${res.selectedGroup.name}] → ${res.switchedTo}`
          : res.blockedReason === "follow_mode"
            ? `跟随设置模式（仅测速，未切节点；当前 [${res.selectedGroup.name}]: ${res.selectedGroup.now}）`
            : `独立组 [${res.selectedGroup.name}] 当前: ${res.selectedGroup.now}`;
        state.geminiClashResult = `${statusLine}${top ? `\n${top}` : ""}`;
        onToast?.(res.switched ? `已优选切换至 ${res.switchedTo}` : "独立 AI 组三轮测速完成", "success");
      }
    } catch (err) {
      if (!destroyed) {
        state.geminiClashResult = err?.message || "测速失败";
        onToast?.(state.geminiClashResult, "error");
      }
    } finally {
      busyGnetClash = false;
      if (!destroyed) renderGeminiNet();
    }
  }

  if (gnetModeGroup) {
    gnetModeGroup.querySelectorAll("[data-gnet-mode]").forEach((btn) => {
      const onClick = () => {
        const nextMode = btn.getAttribute("data-gnet-mode") === "auto" ? "auto" : "follow";
        if (nextMode === state.geminiNet?.nodeMode) return;
        void saveGeminiNetPatch(
          { nodeMode: nextMode },
          nextMode === "auto"
            ? "已切换为「自动切换」（仅管理独立 AI 组，30 分钟稳态锁定）"
            : "已切换为「跟随设置」（绝不自动切换节点）"
        );
      };
      btn.addEventListener("click", onClick);
      cleanups.push(() => btn.removeEventListener("click", onClick));
    });
  }
  if (gnetDisableQuicInput) {
    const onQuicChange = () => {
      void saveGeminiNetPatch(
        { disableQuic: Boolean(gnetDisableQuicInput.checked) },
        gnetDisableQuicInput.checked ? "已开启禁用 QUIC（重启 Antigravity 生效）" : "已关闭禁用 QUIC（重启生效）"
      );
    };
    gnetDisableQuicInput.addEventListener("change", onQuicChange);
    cleanups.push(() => gnetDisableQuicInput.removeEventListener("change", onQuicChange));
  }
  if (gnetWarmInput) {
    const onWarmChange = () => {
      void saveGeminiNetPatch(
        { warmKeepAlive: Boolean(gnetWarmInput.checked) },
        gnetWarmInput.checked ? "已开启隧道预热保活" : "已关闭隧道预热保活"
      );
    };
    gnetWarmInput.addEventListener("change", onWarmChange);
    cleanups.push(() => gnetWarmInput.removeEventListener("change", onWarmChange));
  }
  if (gnetCheckupBtn) {
    const onCheckup = () => void runGeminiCheckup({ saveAsBaseline: false });
    gnetCheckupBtn.addEventListener("click", onCheckup);
    cleanups.push(() => gnetCheckupBtn.removeEventListener("click", onCheckup));
  }
  if (gnetBaselineBtn) {
    const onBaseline = () => void runGeminiCheckup({ saveAsBaseline: true });
    gnetBaselineBtn.addEventListener("click", onBaseline);
    cleanups.push(() => gnetBaselineBtn.removeEventListener("click", onBaseline));
  }
  if (gnetCopyOverrideBtn) {
    const onCopyOv = () => void handleCopyMihomoOverride();
    gnetCopyOverrideBtn.addEventListener("click", onCopyOv);
    cleanups.push(() => gnetCopyOverrideBtn.removeEventListener("click", onCopyOv));
  }
  if (gnetClashSaveBtn) {
    const onSaveClash = () => {
      const urlVal = gnetClashUrlInput ? gnetClashUrlInput.value.trim() : "";
      const secretVal = gnetClashSecretInput ? gnetClashSecretInput.value.trim() : "";
      const patch = { clashControllerUrl: urlVal };
      if (secretVal) patch.clashSecret = secretVal;
      void saveGeminiNetPatch(patch, "已保存 Clash/Mihomo 控制配置");
      if (gnetClashSecretInput) gnetClashSecretInput.value = "";
    };
    gnetClashSaveBtn.addEventListener("click", onSaveClash);
    cleanups.push(() => gnetClashSaveBtn.removeEventListener("click", onSaveClash));
  }
  if (gnetClashTestBtn) {
    const onClashTest = () => void handleClashAiTest();
    gnetClashTestBtn.addEventListener("click", onClashTest);
    cleanups.push(() => gnetClashTestBtn.removeEventListener("click", onClashTest));
  }

  if (antiBanToggleInput) {
    const onAntiBanChange = () => void handleToggleAntiBan();
    antiBanToggleInput.addEventListener("change", onAntiBanChange);
    cleanups.push(() => antiBanToggleInput.removeEventListener("change", onAntiBanChange));
  }
  if (antiBanLevelGroup) {
    antiBanLevelGroup.querySelectorAll("[data-antiban-level]").forEach((btn) => {
      const onLevelClick = () => {
        const lvl = btn.getAttribute("data-antiban-level") || "off";
        void applyAntiBanLevel(lvl);
      };
      btn.addEventListener("click", onLevelClick);
      cleanups.push(() => btn.removeEventListener("click", onLevelClick));
    });
  }
  if (toggleInput) {
    const onChange = () => void handleToggleQuota();
    toggleInput.addEventListener("change", onChange);
    cleanups.push(() => toggleInput.removeEventListener("change", onChange));
  }
  if (liteToggleInput) {
    const onLiteChange = () => void handleToggleLiteMode();
    liteToggleInput.addEventListener("change", onLiteChange);
    cleanups.push(() => liteToggleInput.removeEventListener("change", onLiteChange));
  }
  if (slInstallBtn) {
    const onInstallClick = () => void handleStatusLineToggle();
    slInstallBtn.addEventListener("click", onInstallClick);
    cleanups.push(() => slInstallBtn.removeEventListener("click", onInstallClick));
  }
  if (slCopyBtn) {
    const onCopyClick = () => void handleCopySlashCommand();
    slCopyBtn.addEventListener("click", onCopyClick);
    cleanups.push(() => slCopyBtn.removeEventListener("click", onCopyClick));
  }
  if (confirmCloseEls.length > 0) {
    const onCancelConfirm = () => closeAntiBanConfirmModal();
    confirmCloseEls.forEach((el) => {
      el.addEventListener("click", onCancelConfirm);
      cleanups.push(() => el.removeEventListener("click", onCancelConfirm));
    });
  }
  if (confirmOkBtn) {
    const onConfirmProceed = () => {
      const target = pendingDowngradeLevel;
      if (!target) {
        closeAntiBanConfirmModal();
        return;
      }
      void applyAntiBanLevel(target, { confirmed: true });
    };
    confirmOkBtn.addEventListener("click", onConfirmProceed);
    cleanups.push(() => confirmOkBtn.removeEventListener("click", onConfirmProceed));
  }
  if (confirmModalEl && typeof document !== "undefined") {
    const docRef = document;
    const onConfirmKeyDown = (e) => {
      if (e.key === "Escape" && !confirmModalEl.hidden) {
        e.preventDefault();
        closeAntiBanConfirmModal();
      }
    };
    docRef.addEventListener("keydown", onConfirmKeyDown);
    cleanups.push(() => docRef.removeEventListener("keydown", onConfirmKeyDown));
  }
  if (uninstallBtn) {
    const onUninstallClick = () => openUninstallConfirmModal();
    uninstallBtn.addEventListener("click", onUninstallClick);
    cleanups.push(() => uninstallBtn.removeEventListener("click", onUninstallClick));
  }
  if (uninstallCloseEls.length > 0) {
    const onUninstallCancel = () => closeUninstallConfirmModal();
    uninstallCloseEls.forEach((el) => {
      el.addEventListener("click", onUninstallCancel);
      cleanups.push(() => el.removeEventListener("click", onUninstallCancel));
    });
  }
  if (uninstallOkBtn) {
    const onUninstallConfirm = () => void executeUninstall();
    uninstallOkBtn.addEventListener("click", onUninstallConfirm);
    cleanups.push(() => uninstallOkBtn.removeEventListener("click", onUninstallConfirm));
  }
  if (uninstallModalEl && typeof document !== "undefined") {
    const docRef = document;
    const onUninstallKeyDown = (e) => {
      if (e.key === "Escape" && !uninstallModalEl.hidden) {
        e.preventDefault();
        closeUninstallConfirmModal();
      }
    };
    docRef.addEventListener("keydown", onUninstallKeyDown);
    cleanups.push(() => docRef.removeEventListener("keydown", onUninstallKeyDown));
  }

  async function saveNotifyPatch(patch, successMsg = "") {
    if (busyNotify || destroyed) return false;
    busyNotify = true;
    renderNotifyAndAudit();
    try {
      const res = await requestJson("/api/preferences/notify", {
        method: "POST",
        body: JSON.stringify({ notify: patch }),
      });
      if (destroyed) return false;
      if (res?.notify) {
        state.notify = { ...state.notify, ...res.notify };
      }
      notifyUrlDirty = false;
      if (webhookSecretInputEl) webhookSecretInputEl.value = "";
      if (successMsg) onToast?.(successMsg, "success");
      return true;
    } catch (err) {
      if (destroyed) return false;
      onToast?.(err?.message || "保存预警与推送配置失败", "error");
      return false;
    } finally {
      busyNotify = false;
      renderNotifyAndAudit();
    }
  }

  function collectNotifyFormPayload() {
    const rawSecret = webhookSecretInputEl ? webhookSecretInputEl.value.trim() : "";
    return {
      burnAlertEnabled: Boolean(burnAlertToggleEl?.checked),
      desktopNotifyEnabled: Boolean(desktopNotifyCheckEl?.checked),
      petBubbleAlertEnabled: Boolean(petBubbleAlertCheckEl?.checked),
      webhookEnabled: Boolean(webhookEnabledCheckEl?.checked),
      webhookChannel: webhookChannelSelectEl?.value || "feishu",
      webhookUrl: webhookUrlInputEl ? webhookUrlInputEl.value.trim() : state.notify.webhookUrl || "",
      ...(rawSecret ? { webhookSecret: rawSecret } : {}),
      events: {
        taskDone: Boolean(notifyEventDoneEl?.checked),
        waitingApproval: Boolean(notifyEventApprovalEl?.checked),
        burnAlert: Boolean(notifyEventBurnEl?.checked),
      },
    };
  }

  if (burnAlertToggleEl) {
    const onBurnToggle = () =>
      void saveNotifyPatch(
        { burnAlertEnabled: Boolean(burnAlertToggleEl.checked) },
        burnAlertToggleEl.checked ? "已开启异常烧额多端预警" : "已关闭异常烧额多端预警",
      );
    burnAlertToggleEl.addEventListener("change", onBurnToggle);
    cleanups.push(() => burnAlertToggleEl.removeEventListener("change", onBurnToggle));
  }
  if (desktopNotifyCheckEl) {
    const onDeskChange = () =>
      void saveNotifyPatch({ desktopNotifyEnabled: Boolean(desktopNotifyCheckEl.checked) });
    desktopNotifyCheckEl.addEventListener("change", onDeskChange);
    cleanups.push(() => desktopNotifyCheckEl.removeEventListener("change", onDeskChange));
  }
  if (petBubbleAlertCheckEl) {
    const onPetChange = () =>
      void saveNotifyPatch({ petBubbleAlertEnabled: Boolean(petBubbleAlertCheckEl.checked) });
    petBubbleAlertCheckEl.addEventListener("change", onPetChange);
    cleanups.push(() => petBubbleAlertCheckEl.removeEventListener("change", onPetChange));
  }
  if (webhookEnabledCheckEl) {
    const onWhToggle = () => {
      const checked = Boolean(webhookEnabledCheckEl.checked);
      state.notify.webhookEnabled = checked;
      renderNotifyAndAudit();
      if (!checked) {
        void saveNotifyPatch({ webhookEnabled: false }, "已关闭手机端推送");
      }
    };
    webhookEnabledCheckEl.addEventListener("change", onWhToggle);
    cleanups.push(() => webhookEnabledCheckEl.removeEventListener("change", onWhToggle));
  }
  if (webhookUrlInputEl) {
    const onUrlInput = () => {
      notifyUrlDirty = true;
    };
    webhookUrlInputEl.addEventListener("input", onUrlInput);
    cleanups.push(() => webhookUrlInputEl.removeEventListener("input", onUrlInput));
  }
  if (notifySaveBtnEl) {
    const onSaveNotify = () =>
      void saveNotifyPatch(collectNotifyFormPayload(), "手机端推送配置已保存");
    notifySaveBtnEl.addEventListener("click", onSaveNotify);
    cleanups.push(() => notifySaveBtnEl.removeEventListener("click", onSaveNotify));
  }
  if (notifyTestBtnEl) {
    const onTestNotify = async () => {
      if (busyNotifyTest || destroyed) return;
      busyNotifyTest = true;
      renderNotifyAndAudit();
      try {
        const payload = collectNotifyFormPayload();
        const res = await requestJson("/api/notify/test", {
          method: "POST",
          body: JSON.stringify({ notify: payload }),
        });
        if (destroyed) return;
        if (res?.ok) {
          onToast?.("测试消息已发送，请检查手机端是否收到", "success");
        } else {
          onToast?.(res?.error || "测试发送失败", "error");
        }
      } catch (err) {
        if (!destroyed) onToast?.(err?.message || "测试发送失败", "error");
      } finally {
        busyNotifyTest = false;
        renderNotifyAndAudit();
      }
    };
    notifyTestBtnEl.addEventListener("click", onTestNotify);
    cleanups.push(() => notifyTestBtnEl.removeEventListener("click", onTestNotify));
  }

  function renderPluginAuditModal(report) {
    if (!pluginAuditSummaryEl || !pluginAuditListEl) return;
    pluginAuditSummaryEl.textContent = "";
    pluginAuditListEl.textContent = "";
    if (!report || !report.summary) {
      const empty = document.createElement("div");
      empty.className = "plugin-audit-empty";
      empty.textContent = "暂无扫描结果";
      pluginAuditListEl.appendChild(empty);
      return;
    }

    const s = report.summary;
    if (pluginAuditScannedAtEl && report.scannedAtMs) {
      pluginAuditScannedAtEl.textContent = `扫描于 ${new Date(report.scannedAtMs).toLocaleTimeString("zh-CN", { hour12: false })}`;
    }

    const stats = [
      { label: "已装插件", value: `${s.pluginCount} 个`, cls: "" },
      {
        label: "风险提示",
        value: s.highRiskCount > 0 ? `${s.highRiskCount} 高 / ${s.mediumRiskCount} 中` : s.mediumRiskCount > 0 ? `${s.mediumRiskCount} 项中风险` : "全部安全",
        cls: s.highRiskCount > 0 ? "is-danger" : s.mediumRiskCount > 0 ? "is-warn" : "is-safe",
      },
      {
        label: "首轮固定开销",
        value: `~${Number(s.totalFirstTurnTokens || 0).toLocaleString("en-US")} tok`,
        cls: s.totalFirstTurnTokens >= 20000 ? "is-danger" : s.totalFirstTurnTokens >= 12000 ? "is-warn" : "",
      },
    ];
    stats.forEach((st) => {
      const box = document.createElement("div");
      box.className = `plugin-audit-stat ${st.cls}`;
      const k = document.createElement("span");
      k.className = "plugin-audit-stat-k";
      k.textContent = st.label;
      const v = document.createElement("strong");
      v.className = "plugin-audit-stat-v is-mono";
      v.textContent = st.value;
      box.appendChild(k);
      box.appendChild(v);
      pluginAuditSummaryEl.appendChild(box);
    });

    const plugins = Array.isArray(report.plugins) ? report.plugins : [];
    if (plugins.length === 0) {
      const empty = document.createElement("div");
      empty.className = "plugin-audit-empty";
      empty.textContent = "本机插件目录下暂未发现已安装插件";
      pluginAuditListEl.appendChild(empty);
      return;
    }

    const maxTok = Math.max(8000, ...plugins.map((p) => Number(p.totalFirstTurnTokens || 0)));
    const riskText = { high: "高风险", medium: "需关注", low: "低风险" };

    plugins.forEach((p) => {
      const card = document.createElement("div");
      card.className = `plugin-audit-item is-${p.riskLevel || "low"}`;

      const head = document.createElement("div");
      head.className = "plugin-audit-item-head";

      const titleWrap = document.createElement("div");
      titleWrap.className = "plugin-audit-item-title";
      const nameEl = document.createElement("strong");
      nameEl.textContent = p.displayName || p.id;
      titleWrap.appendChild(nameEl);
      if (p.version) {
        const ver = document.createElement("span");
        ver.className = "plugin-audit-ver is-mono";
        ver.textContent = `v${p.version}`;
        titleWrap.appendChild(ver);
      }
      if (p.isSelf) {
        const selfTag = document.createElement("span");
        selfTag.className = "plugin-audit-self-tag";
        selfTag.textContent = "本插件";
        titleWrap.appendChild(selfTag);
      }

      const riskBadge = document.createElement("span");
      riskBadge.className = `plugin-audit-risk is-${p.riskLevel || "low"}`;
      riskBadge.textContent = riskText[p.riskLevel] || "低风险";

      head.appendChild(titleWrap);
      head.appendChild(riskBadge);
      card.appendChild(head);

      const meta = document.createElement("div");
      meta.className = "plugin-audit-meta is-mono";
      meta.textContent = `首轮 ~${Number(p.totalFirstTurnTokens || 0).toLocaleString("en-US")} tok（规则 ${p.rulesTokens} · 技能 ${p.skillsPromptTokens} · MCP ${p.mcpSchemaTokens}） · Hook ${p.enabledHookCount} · 工具 ${p.eagerToolCount}常驻/${p.lazyToolCount}懒加载`;
      card.appendChild(meta);

      const bar = document.createElement("div");
      bar.className = "plugin-audit-bar";
      const fill = document.createElement("div");
      const pTok = Number(p.totalFirstTurnTokens || 0);
      const tokBarTone = pTok >= 15000 ? "high" : pTok >= 6000 ? "medium" : "low";
      fill.className = `plugin-audit-bar-fill is-${tokBarTone}`;
      fill.style.width = `${Math.max(3, Math.round((pTok / maxTok) * 100))}%`;
      bar.appendChild(fill);
      card.appendChild(bar);

      if (Array.isArray(p.findings) && p.findings.length > 0) {
        const ul = document.createElement("ul");
        ul.className = "plugin-audit-findings";
        p.findings.forEach((f) => {
          const li = document.createElement("li");
          li.className = `is-${f.severity || "info"}`;
          li.textContent = f.detail ? `${f.label}（${f.detail}）` : f.label;
          ul.appendChild(li);
        });
        card.appendChild(ul);
      }

      pluginAuditListEl.appendChild(card);
    });
  }

  async function runPluginAudit({ openModal = true } = {}) {
    if (busyPluginAudit || destroyed) return;
    busyPluginAudit = true;
    renderNotifyAndAudit();
    if (openModal && pluginAuditModalEl) {
      pluginAuditModalEl.hidden = false;
      if (pluginAuditListEl) {
        pluginAuditListEl.textContent = "";
        const loading = document.createElement("div");
        loading.className = "plugin-audit-empty";
        loading.textContent = "正在只读扫描本机已装插件的权限与首轮开销…";
        pluginAuditListEl.appendChild(loading);
      }
    }
    try {
      const report = await requestJson("/api/plugins/audit", { method: "GET" });
      if (destroyed) return;
      state.pluginAudit = report;
      renderPluginAuditModal(report);
    } catch (err) {
      if (!destroyed) {
        onToast?.(err?.message || "插件体检失败", "error");
      }
    } finally {
      busyPluginAudit = false;
      renderNotifyAndAudit();
    }
  }

  function closePluginAuditModal() {
    if (pluginAuditModalEl) pluginAuditModalEl.hidden = true;
  }

  if (pluginAuditBtnEl) {
    const onAuditBtn = () => void runPluginAudit({ openModal: true });
    pluginAuditBtnEl.addEventListener("click", onAuditBtn);
    cleanups.push(() => pluginAuditBtnEl.removeEventListener("click", onAuditBtn));
  }
  if (pluginAuditRescanBtnEl) {
    const onRescan = () => void runPluginAudit({ openModal: true });
    pluginAuditRescanBtnEl.addEventListener("click", onRescan);
    cleanups.push(() => pluginAuditRescanBtnEl.removeEventListener("click", onRescan));
  }
  if (pluginAuditCloseEls.length > 0) {
    pluginAuditCloseEls.forEach((el) => {
      el.addEventListener("click", closePluginAuditModal);
      cleanups.push(() => el.removeEventListener("click", closePluginAuditModal));
    });
  }
  if (pluginAuditModalEl && typeof document !== "undefined") {
    const onAuditEsc = (e) => {
      if (e.key === "Escape" && !pluginAuditModalEl.hidden) {
        e.preventDefault();
        closePluginAuditModal();
      }
    };
    document.addEventListener("keydown", onAuditEsc);
    cleanups.push(() => document.removeEventListener("keydown", onAuditEsc));
  }

  render();

  return {
    updateFromPreferences(prefs) {
      if (!prefs || typeof prefs !== "object") return;
      if (prefs.notify && typeof prefs.notify === "object") {
        state.notify = {
          ...state.notify,
          ...prefs.notify,
          events: {
            ...(state.notify.events || {}),
            ...(prefs.notify.events || {}),
          },
        };
      }
      if (prefs.proxy && typeof prefs.proxy === "object") {
        state.proxy = { ...state.proxy, ...prefs.proxy };
      }
      if (prefs.proxyStatus && typeof prefs.proxyStatus === "object") {
        state.proxyStatus = prefs.proxyStatus;
      }
      if (prefs.geminiNet && typeof prefs.geminiNet === "object") {
        state.geminiNet = { ...state.geminiNet, ...prefs.geminiNet };
      }
      if (prefs.platformCapabilities && typeof prefs.platformCapabilities === "object") {
        const supportsPet = prefs.platformCapabilities.supportsDesktopPet !== false;
        const petRow = petBubbleAlertCheckEl?.closest?.("label") || petBubbleAlertCheckEl?.parentElement;
        if (petRow) petRow.hidden = !supportsPet;
      }
      if (prefs.geminiWarmStatus && typeof prefs.geminiWarmStatus === "object") {
        state.geminiWarmStatus = prefs.geminiWarmStatus;
      }
      if (typeof prefs.quotaQueryEnabled === "boolean") {
        state.quotaQueryEnabled = prefs.quotaQueryEnabled;
      }
      if (prefs.quotaCompliance && typeof prefs.quotaCompliance === "object") {
        state.compliance = prefs.quotaCompliance;
      }
      state.antiBanLevel = normalizeAntiBanLevelLocal(prefs.antiBanLevel, Boolean(prefs.antiBanMode));
      state.antiBanMode = state.antiBanLevel !== "off";
      if (state.antiBanLevel !== "off") {
        lastNonOffAntiBanLevel = state.antiBanLevel;
      }
      state.liteMode = Boolean(prefs.liteMode);
      render();
    },
    setAntiBanLevel(level) {
      state.antiBanLevel = normalizeAntiBanLevelLocal(level);
      state.antiBanMode = state.antiBanLevel !== "off";
      if (state.antiBanLevel !== "off") {
        lastNonOffAntiBanLevel = state.antiBanLevel;
      }
      render();
    },
    setAntiBanMode(enabled) {
      const lvl = typeof enabled === "string" ? normalizeAntiBanLevelLocal(enabled) : enabled ? "strict" : "off";
      state.antiBanLevel = lvl;
      state.antiBanMode = lvl !== "off";
      if (lvl !== "off") {
        lastNonOffAntiBanLevel = lvl;
      }
      render();
    },
    setQuotaEnabled(enabled, compliance = null) {
      state.quotaQueryEnabled = enabled !== false;
      if (compliance && typeof compliance === "object") {
        state.compliance = compliance;
      }
      render();
    },
    setLiteMode(enabled) {
      state.liteMode = Boolean(enabled);
      render();
    },
    setTranslator(nextT) {
      translator = nextT;
      render();
    },
    destroy() {
      destroyed = true;
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
  };
}
