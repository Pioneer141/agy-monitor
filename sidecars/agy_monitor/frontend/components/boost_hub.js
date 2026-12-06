/**
 * "增强" (Boost) Tab Hub:
 * - Seven independent opt-in AI acceleration & safety toggles (ALL OFF by default):
 *   1. batchOps        ("打包合并做")
 *   2. ttftBoost       ("首字优化")
 *   3. auditSaver      ("防审省额度")
 *   4. quotaAutoResume ("额度重置续跑")
 *   5. codeDiscipline  ("工程纪律")
 *   6. nativeFastIo    ("原生少回合")
 *   7. dangerGuard     ("防误删护栏")
 * - Top bar with one-click Enable All / Disable All buttons.
 * - Each row stays ultra-clean (<= 30 chars) with a dedicated small info button:
 *   hover -> side mini preview card; click -> fullscreen detail modal (<= 100 chars).
 */

export const BOOST_ITEMS = Object.freeze([
  // ── 建议开启（默认开启 · 按实际作用降序）──
  Object.freeze({
    key: "contextOpt",
    tier: "recommended",
    defaultEnabled: true,
    title: "上下文优化",
    shortDesc: "跑测极简过滤、读文件返差量、实证账本防幻觉",
    intro:
      "聚焦削减输入 Token 与防压缩幻觉：跑测全绿压成 3 行、报错仅留堆栈与日志指针；同文件重读返差量、搜索语义提纯防落盘；实证账本钉死未核实边界，进度钩子瘦身去重。",
    imageAssetId: "context-benchmark",
    imageAlt: "上下文优化实测收益：132 轮真实长会话净砍约 226KB（88K–90K tokens），排除系统底噪后净省 26%–27%",
    imageCaption: "实测回放（132 轮真实开发长窗）：净省约 226KB（88K–90K tokens），动态上下文降 26%–27%，点击可放大",
    runtimeMode: "outputSlim",
  }),
  Object.freeze({
    key: "sessionHandoff",
    tier: "recommended",
    defaultEnabled: true,
    title: "跨窗接力",
    shortDesc: "发言带会话 ID 自动拉清洗摘要，换窗不断记忆",
    intro:
      "启用后提供 boost_read_session 工具与本地识别钩子：新对话提到历史会话 ID 自动拉取保活锚点与去噪摘要，换新窗秒接盘不卡顿、防幻觉。",
    imageAssetId: "handoff-benchmark",
    imageAlt: "跨窗接力三方实测对比：单次接力额度省 81.1%（5.3 倍）、上下文轻 5.5 倍、耗时减半且 12 天全史覆盖 ~90%",
    imageCaption: "实测对比（56.4MB / 391 轮主会话）：耗时减半、接力额度省 81.1%（5.3×）、上下文轻 5.5×，点击可放大",
    runtimeMode: "sessionHandoff",
  }),
  Object.freeze({
    key: "ttftBoost",
    tier: "recommended",
    defaultEnabled: true,
    title: "首字优化",
    shortDesc: "图视音轻量化，粘贴附件自动无感压缩减卡顿",
    intro:
      "启用后对图/视频/音频自动轻量化：不仅工具读本地媒体自动压小，直接粘贴或拖入输入框的图片、录屏与音频也在发送前零注入自动同格式压缩，大幅削减重传耗时与首字卡顿。",
    imageAssetId: "ttft-benchmark",
    imageAlt: "首字优化实测对比：4 张 2560×1600 截图带图 3 轮平均 TTFT 从 9.76s 降至 5.65s（-42.1%）",
    imageCaption: "实测对比（同模型 4 张 2560×1600 截图）：带图平均首字 9.76s → 5.65s（-42.1%），点击可放大",
  }),
  Object.freeze({
    key: "batchOps",
    tier: "recommended",
    defaultEnabled: true,
    title: "打包合并做",
    shortDesc: "批量搜代码、看大纲、改文件并顺手跑测",
    intro:
      "启用后为 AI 提供批量搜索、文件结构大纲定位、多文件原子编辑与并发检查工具。一次调用查多处代码、改多个文件并顺手校验，少起 shell 少走轮次。",
  }),
  Object.freeze({
    key: "nativeFastIo",
    tier: "recommended",
    defaultEnabled: true,
    title: "原生少回合",
    shortDesc: "先定位再精读、子代理自动降档，少走回合",
    intro:
      "零 MCP、零 Hook 纯规则提速：引导 AI 大文件先定位行号再精读、广域调研子代理显式降档 flash、合并邻近修改并直给结论，减少卡顿与上下文膨胀。",
  }),
  Object.freeze({
    key: "codeDiscipline",
    tier: "recommended",
    defaultEnabled: true,
    title: "工程纪律",
    shortDesc: "先读后改、连错熔断防盲改、标出改后未测",
    intro:
      "规则与本地轻钩子联动（零外依、全防封）：强制先读后改、实证跑测；同命令连错 ≥2 次自动熔断提醒查根因，并在「掌握」页标出改后未测。",
    runtimeMode: "codeDiscipline",
  }),
  // ── 按需开启（默认关闭 · 按实际作用降序）──
  Object.freeze({
    key: "dangerGuard",
    tier: "optional",
    defaultEnabled: false,
    title: "防误删护栏",
    shortDesc: "拦截高危删库强推与提交前密钥误推",
    intro:
      "纯本地 PreToolUse 钩子，零 Token 消耗：拦截删库强推与外传凭证，并在 git commit/push 前扫描明文密钥弹窗确认（不拦读 .env）。",
    runtimeMode: "dangerGuard",
  }),
  Object.freeze({
    key: "auditSaver",
    tier: "optional",
    defaultEnabled: false,
    title: "防审省额度",
    shortDesc: "顺应白名单减少误审，监测隐性消耗",
    intro:
      "启用后引导 AI 顺应官方白名单：常规读文件直走原生工具、少拼复杂管道命令、避开高敏规则误报，并提供 4× 自定义代理自检与后台三级审查消耗监测，减少静默扣额。",
    hasLiveAudit: true,
  }),
  Object.freeze({
    key: "quotaAutoResume",
    tier: "optional",
    defaultEnabled: false,
    title: "额度重置续跑",
    shortDesc: "撞墙暂停后等额度恢复自动唤醒续跑",
    intro:
      "单账号跑长任务撞 5h/周额度上限暂停后，静默盯着重置倒计时；窗口一恢复且确认有余量，自动唤醒原会话继续干活。仅读本地状态与官方配额，零切号零封号风险。",
    runtimeMode: "quotaResume",
  }),
  Object.freeze({
    key: "sandboxMemory",
    tier: "optional",
    defaultEnabled: false,
    title: "沙盒防撞墙",
    shortDesc: "记住沙盒与低权限报错命令，防重复撞墙",
    intro:
      "纯本地官方钩子（零侵入、全防封可用）：自动捕获 Windows 0xC0000142、adb/Qt 与 EPERM 沙盒报错命令并记忆，后续直接提醒改用中等权限工具或提权，告别反复撞墙。",
    runtimeMode: "sandboxMemory",
  }),
  Object.freeze({
    key: "nestedRules",
    tier: "optional",
    defaultEnabled: false,
    title: "子目录规则",
    shortDesc: "读写子目录时按需加载对应 AGENTS.md",
    intro:
      "纯本地官方钩子（零侵入、全防封可用）：专治 Monorepo 多模块项目，读写深层目录时自动按需注入工作区根以下 AGENTS.md/GEMINI.md，每会话仅注入一次，绝不重复载根目录。",
    runtimeMode: "nestedRules",
  }),
  Object.freeze({
    key: "shellSnapshot",
    tier: "optional",
    defaultEnabled: false,
    title: "命令快照回滚",
    shortDesc: "改写命令前留快照，掌握页可对比撤回",
    intro:
      "纯本地官方钩子（全防封零侵入）：在 Git 仓库运行改写类命令前自动无感留底（不污染 stash 列表），补齐原生撤回盲区；「掌握」页对应命令旁可直接对比或一键安全撤回。",
    runtimeMode: "shellSnapshot",
  }),
  Object.freeze({
    key: "chatUxBoost",
    tier: "optional",
    defaultEnabled: false,
    requiresHostInject: true,
    title: "对话快捷交互",
    shortDesc: "公式洁净复制、一键继续与双击 Esc 停止",
    intro:
      "宿主 DOM 交互增强（中危注入，需防封调至「仅禁高危」或关闭）：复制 KaTeX 公式自动还原干净 $/$$ 源码；底部栏空闲提供「继续 ▶」一键续跑；500ms 内双击 Esc 停止生成。",
  }),
]);

const BOOST_ITEM_BY_KEY = new Map(BOOST_ITEMS.map((item) => [item.key, item]));
const PREFIX_SENSITIVE_BOOST_KEYS = new Set([
  "contextOpt",
  "batchOps",
  "ttftBoost",
  "auditSaver",
  "codeDiscipline",
  "nativeFastIo",
  "sessionHandoff",
]);

function createDefaultBoostState(fill) {
  const out = {};
  for (const item of BOOST_ITEMS) {
    out[item.key] = typeof fill === "boolean" ? fill : Boolean(item.defaultEnabled);
  }
  return out;
}

function normalizeClientBoost(raw) {
  if (!raw || typeof raw !== "object") {
    return createDefaultBoostState();
  }
  const out = {};
  for (const item of BOOST_ITEMS) {
    out[item.key] = raw[item.key] === true;
  }
  return out;
}

function getBoostAssetUrl(assetId) {
  const params = new URLSearchParams({
    kind: "boost",
    id: String(assetId),
  });
  const basePath =
    typeof window !== "undefined" && typeof window.location?.pathname === "string"
      ? window.location.pathname.replace(/[^/]*$/, "")
      : "/";
  const prefix = basePath && basePath !== "/" ? basePath.replace(/\/+$/, "") : "";
  return `${prefix}/api/asset?${params.toString()}`;
}

export function createBoostHub({ apiFetch, onBoostChange, onToast } = {}) {
  const panelEl = document.getElementById("panelBoost");
  const countBadgeEl = document.getElementById("boostCountBadge");
  const enableAllBtn = document.getElementById("boostEnableAllBtn");
  const disableAllBtn = document.getElementById("boostDisableAllBtn");
  const hoverCardEl = document.getElementById("boostHoverCard");
  const hoverTitleEl = document.getElementById("boostHoverTitle");
  const hoverTextEl = document.getElementById("boostHoverText");
  const hoverMediaEl = document.getElementById("boostHoverMedia");
  const hoverImgEl = document.getElementById("boostHoverImg");
  const modalEl = document.getElementById("boostDetailModal");
  const modalTitleEl = document.getElementById("boostDetailTitle");
  const modalStatusEl = document.getElementById("boostDetailStatus");
  const modalTextEl = document.getElementById("boostDetailText");
  const modalMediaEl = document.getElementById("boostDetailMedia");
  const modalImgEl = document.getElementById("boostDetailImg");
  const modalCaptionEl = document.getElementById("boostDetailCaption");
  const auditPanelEl = document.getElementById("boostDetailAudit");
  const auditBadgeEl = document.getElementById("boostDetailAuditBadge");
  const auditRefreshBtn = document.getElementById("boostDetailAuditRefreshBtn");
  const audit4xValEl = document.getElementById("boostAudit4xVal");
  const auditS1ValEl = document.getElementById("boostAuditS1Val");
  const auditS2ValEl = document.getElementById("boostAuditS2Val");
  const auditS3ValEl = document.getElementById("boostAuditS3Val");
  const auditSummaryEl = document.getElementById("boostAuditSummary");
  const runtimePanelEl = document.getElementById("boostDetailRuntime");
  const runtimeTitleEl = document.getElementById("boostRuntimeTitle");
  const runtimeBadgeEl = document.getElementById("boostRuntimeBadge");
  const runtimeRefreshBtn = document.getElementById("boostRuntimeRefreshBtn");
  const runtimeLabel1El = document.getElementById("boostRuntimeLabel1");
  const runtimeVal1El = document.getElementById("boostRuntimeVal1");
  const runtimeLabel2El = document.getElementById("boostRuntimeLabel2");
  const runtimeVal2El = document.getElementById("boostRuntimeVal2");
  const runtimeSummaryEl = document.getElementById("boostRuntimeSummary");
  const modalToggleBtn = document.getElementById("boostDetailToggleBtn");
  const modalCloseBtn = document.getElementById("boostDetailCloseBtn");

  const state = {
    boost: createDefaultBoostState(),
    blockHostInject: true,
    busy: false,
    hoveredKey: "",
    modalKey: "",
    pendingBoost: null,
    pendingConfirm: null,
  };

  function isItemLocked(item) {
    return Boolean(item?.requiresHostInject && state.blockHostInject);
  }

  function resolveBlockHostInject(prefs) {
    if (!prefs || typeof prefs !== "object") return state.blockHostInject;
    if (typeof prefs.antiBanPolicy?.blockHostInject === "boolean") {
      return prefs.antiBanPolicy.blockHostInject;
    }
    const raw = typeof prefs.antiBanLevel === "string" ? prefs.antiBanLevel.trim().toLowerCase() : "";
    if (raw) {
      return raw === "medium" || raw === "strict";
    }
    if (typeof prefs.antiBanMode === "boolean") {
      return prefs.antiBanMode;
    }
    return state.blockHostInject;
  }

  let hoverHideTimer = null;
  let auditReqSeq = 0;
  let runtimeReqSeq = 0;
  let destroyed = false;
  let cacheGuardBannerEl = null;
  const cleanups = [];

  async function postBoost(payload) {
    const res = await apiFetch("/api/preferences/boost", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function isPrefixSensitivePatch(payload) {
    if (!payload || typeof payload !== "object") return false;
    if (typeof payload.all === "boolean") return true;
    for (const key of Object.keys(payload)) {
      if (PREFIX_SENSITIVE_BOOST_KEYS.has(key)) return true;
    }
    return false;
  }

  async function fetchCacheGuardStatus() {
    if (typeof apiFetch !== "function") return { activeHeavySession: { active: false }, pendingBoost: null };
    try {
      const res = await apiFetch("/api/boost/cache-guard", { method: "GET" });
      if (!res?.ok) return { activeHeavySession: { active: false }, pendingBoost: null };
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== "object") return { activeHeavySession: { active: false }, pendingBoost: null };
      return {
        activeHeavySession: data.activeHeavySession || { active: false },
        pendingBoost: data.pendingBoost || null,
      };
    } catch {
      return { activeHeavySession: { active: false }, pendingBoost: null };
    }
  }

  function ensureCacheGuardBanner() {
    if (cacheGuardBannerEl) return cacheGuardBannerEl;
    if (!panelEl || typeof document === "undefined" || typeof document.createElement !== "function") return null;
    if (typeof panelEl.prepend !== "function" && typeof panelEl.insertBefore !== "function") return null;
    const el = document.createElement("div");
    el.id = "boostCacheGuardBanner";
    el.className = "boost-cache-guard-banner";
    el.style.cssText =
      "display:none;margin:0 0 10px;padding:10px 12px;border-radius:10px;border:1px solid rgba(229,168,75,0.45);background:rgba(229,168,75,0.10);font-size:12px;line-height:1.45;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;";
    if (typeof panelEl.prepend === "function") panelEl.prepend(el);
    else panelEl.insertBefore(el, panelEl.firstChild || null);
    cacheGuardBannerEl = el;
    return el;
  }

  function renderCacheGuardBanner() {
    const el = state.pendingConfirm || state.pendingBoost ? ensureCacheGuardBanner() : cacheGuardBannerEl;
    if (!el) return;
    if (!state.pendingConfirm && !state.pendingBoost) {
      el.style.display = "none";
      el.textContent = "";
      return;
    }
    el.style.display = "flex";
    el.textContent = "";
    const msgSpan = document.createElement("span");
    const btnWrap = document.createElement("span");
    btnWrap.style.cssText = "display:inline-flex;gap:6px;flex-wrap:wrap;";

    const mkBtn = (text, primary, onClick) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = text;
      b.style.cssText = primary
        ? "padding:4px 10px;border-radius:6px;border:1px solid rgba(229,168,75,0.7);background:rgba(229,168,75,0.22);color:inherit;cursor:pointer;font-size:12px;"
        : "padding:4px 9px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:transparent;color:inherit;cursor:pointer;font-size:12px;";
      b.addEventListener("click", onClick);
      return b;
    };

    if (state.pendingConfirm) {
      const ctxK = Math.round((Number(state.pendingConfirm.session?.contextTokens) || 0) / 1000);
      msgSpan.textContent = `🛡 活跃长会话（约 ${ctxK}K tokens）：立即改规则/MCP 会击穿前缀缓存。`;
      const pending = state.pendingConfirm;
      btnWrap.appendChild(
        mkBtn("暂存，空闲生效", true, () => {
          state.pendingConfirm = null;
          void commitBoostPatch({ ...pending.payload, defer: true }, "已暂存增强变更，待长会话空闲后自动生效");
        })
      );
      btnWrap.appendChild(
        mkBtn("立即应用", false, () => {
          state.pendingConfirm = null;
          void commitBoostPatch(pending.payload, pending.toastMessage);
        })
      );
      btnWrap.appendChild(
        mkBtn("取消", false, () => {
          state.pendingConfirm = null;
          render();
        })
      );
    } else if (state.pendingBoost) {
      msgSpan.textContent = "⏳ 增强变更已暂存，当前长会话空闲（>3m）或换窗后自动生效。";
      btnWrap.appendChild(
        mkBtn("立即应用", true, () => {
          void commitBoostPatch({ flushDeferred: true }, "已立即应用暂存的增强变更");
        })
      );
      btnWrap.appendChild(
        mkBtn("取消暂存", false, () => {
          void commitBoostPatch({ cancelDeferred: true }, "已取消暂存的增强变更");
        })
      );
    }
    el.appendChild(msgSpan);
    el.appendChild(btnWrap);
  }

  function countEnabled() {
    let n = 0;
    for (const item of BOOST_ITEMS) {
      if (!isItemLocked(item) && state.boost[item.key]) n += 1;
    }
    return n;
  }

  function countUnlocked() {
    let n = 0;
    for (const item of BOOST_ITEMS) {
      if (!isItemLocked(item)) n += 1;
    }
    return n;
  }

  function render() {
    const enabledCount = countEnabled();
    const unlockedCount = countUnlocked();
    const total = BOOST_ITEMS.length;

    if (countBadgeEl) {
      countBadgeEl.textContent = `${enabledCount}/${total}`;
      countBadgeEl.className = `other-status-pill ${enabledCount > 0 ? "is-on" : "is-muted"}`;
    }

    if (enableAllBtn) {
      enableAllBtn.disabled = state.busy || enabledCount >= unlockedCount;
    }
    if (disableAllBtn) {
      disableAllBtn.disabled = state.busy || enabledCount === 0;
    }

    if (panelEl) {
      panelEl.querySelectorAll("[data-boost-toggle]").forEach((input) => {
        const key = input.getAttribute("data-boost-toggle");
        const item = BOOST_ITEM_BY_KEY.get(key);
        const locked = isItemLocked(item);
        const on = !locked && Boolean(state.boost[key]);
        input.checked = on;
        input.disabled = state.busy || locked;
        input.setAttribute("aria-checked", String(on));
        const row = input.closest?.(".boost-row");
        if (row) {
          row.classList.toggle("is-enabled", on);
          row.classList.toggle("is-antiban-locked", locked);
          if (locked) {
            row.setAttribute(
              "data-antiban-lock-tip",
              "当前防封等级已禁用宿主 DOM 注入，请前往「其他」页调低防封模式至「仅禁高危」或关闭后才可启用「对话快捷交互」。"
            );
          } else {
            row.removeAttribute("data-antiban-lock-tip");
          }
        }
      });
    }

    if (state.modalKey && modalEl && !modalEl.hidden) {
      renderModalContent(state.modalKey);
    }
    renderCacheGuardBanner();
  }

  function formatAuditChars(chars) {
    const n = Number(chars) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M 字符`;
    if (n >= 1000) return `${Math.round(n / 1000)}K 字符`;
    return `${n} 字符`;
  }

  function renderAuditData(data) {
    if (!auditPanelEl || !data || typeof data !== "object") return;
    const lvl = data.level === "danger" ? "danger" : data.level === "warn" ? "warn" : "ok";
    if (auditBadgeEl) {
      auditBadgeEl.textContent = lvl === "danger" ? "高风险" : lvl === "warn" ? "有隐性消耗" : "状态良好";
      auditBadgeEl.className = `other-status-pill ${lvl === "danger" ? "is-off" : lvl === "warn" ? "is-warn" : "is-on"}`;
    }
    if (audit4xValEl) {
      const ca = data.customAgents || {};
      audit4xValEl.textContent = ca.risk4x
        ? `检出 ${ca.hits?.length || 1} 处 (4×)`
        : `安全 1× (${ca.installedPlugins || 0} 插件)`;
    }
    if (auditS1ValEl) {
      const s1 = data.stage1 || {};
      auditS1ValEl.textContent = s1.total > 0 ? `${s1.allowed}/${s1.total} (${s1.allowPct}%)` : "暂无记录";
    }
    if (auditS2ValEl) {
      const s2 = data.stage2 || {};
      auditS2ValEl.textContent = `${s2.calls || 0} 次 · ${s2.rateLimited429 || 0} 次 429`;
    }
    if (auditS3ValEl) {
      const s3 = data.stage3 || {};
      auditS3ValEl.textContent =
        (s3.calls || 0) > 0
          ? `${s3.calls} 次 (${formatAuditChars(s3.totalChars)})`
          : "0 次 (0 消耗)";
    }
    if (auditSummaryEl) {
      auditSummaryEl.textContent = data.summary || "只读监测完成";
    }
  }

  async function loadAuditStatus() {
    if (!auditPanelEl || typeof apiFetch !== "function" || destroyed) return;
    const seq = ++auditReqSeq;
    if (auditRefreshBtn) auditRefreshBtn.disabled = true;
    if (auditBadgeEl) {
      auditBadgeEl.textContent = "检测中";
      auditBadgeEl.className = "other-status-pill is-muted";
    }
    try {
      const res = await apiFetch("/api/boost/audit-status", { method: "GET" });
      const data = await res?.json?.().catch(() => null);
      if (destroyed || seq !== auditReqSeq || state.modalKey !== "auditSaver") return;
      if (res?.ok && data?.ok) {
        renderAuditData(data);
      } else if (auditSummaryEl) {
        auditSummaryEl.textContent = data?.error || "暂无法读取本机审查日志";
      }
    } catch {
      if (destroyed || seq !== auditReqSeq || state.modalKey !== "auditSaver") return;
      if (auditSummaryEl) auditSummaryEl.textContent = "暂无法读取本机审查日志";
    } finally {
      if (auditRefreshBtn && seq === auditReqSeq) auditRefreshBtn.disabled = false;
    }
  }

  function formatCountdownMs(ms) {
    const totalSec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    if (totalSec <= 0) return "即将检测";
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}h ${m}m 后`;
    if (m > 0) return `${m}m ${s}s 后`;
    return `${s}s 后`;
  }

  function renderRuntimeData(mode, data) {
    if (!runtimePanelEl || !data || typeof data !== "object") return;
    if (mode === "quotaResume") {
      if (runtimeTitleEl) runtimeTitleEl.textContent = "自动续跑队列状态";
      const pendingCount = Number(data.pendingCount || 0);
      const resumedTotal = Number(data.resumedTotal || 0);
      const supersededTotal = Number(data.supersededTotal || 0);
      const on = Boolean(data.enabled);
      if (runtimeBadgeEl) {
        runtimeBadgeEl.textContent = !on ? "已关闭" : pendingCount > 0 ? "等待重置" : "值守中";
        runtimeBadgeEl.className = `other-status-pill ${!on ? "is-muted" : pendingCount > 0 ? "is-warn" : "is-on"}`;
      }
      if (runtimeLabel1El) runtimeLabel1El.textContent = "待唤醒会话";
      if (runtimeVal1El) {
        runtimeVal1El.textContent =
          pendingCount > 0
            ? `${pendingCount} 个 · ${formatCountdownMs(data.nextWakeInMs)}`
            : "0 个";
      }
      if (runtimeLabel2El) runtimeLabel2El.textContent = "累计自动续跑";
      if (runtimeVal2El) {
        runtimeVal2El.textContent =
          supersededTotal > 0
            ? `${resumedTotal} 次 (人工接管 ${supersededTotal})`
            : `${resumedTotal} 次`;
      }
      if (runtimeSummaryEl) {
        if (pendingCount > 0 && Array.isArray(data.pending) && data.pending[0]) {
          const top = data.pending[0];
          const label = top.title || top.convId.slice(0, 8);
          runtimeSummaryEl.textContent = `已锁定「${label}」，将在额度重置后自动唤醒继续执行。`;
        } else if (data.lastResumed) {
          const label = data.lastResumed.title || String(data.lastResumed.convId || "").slice(0, 8);
          runtimeSummaryEl.textContent = data.lastResumed.ok
            ? `最近已自动唤醒「${label}」继续干活。`
            : `最近尝试唤醒「${label}」失败：${data.lastResumed.error || "未知原因"}`;
        } else {
          runtimeSummaryEl.textContent = on
            ? "当前无撞墙暂停会话；遇到 5h/周额度耗尽报错后会自动登记值守。"
            : "尚未启用；开启后将在后台静默监听额度耗尽并在重置时自动续跑。";
        }
      }
      return;
    }

    if (mode === "dangerGuard") {
      if (runtimeTitleEl) runtimeTitleEl.textContent = "本地防误删护栏状态";
      const on = Boolean(data.enabled);
      const hookReady = Boolean(data.hookEnabledInFile);
      const blockedCount = Number(data.blockedCount || 0);
      const askedCount = Number(data.askedCount || 0);
      if (runtimeBadgeEl) {
        runtimeBadgeEl.textContent = !on ? "已关闭" : hookReady ? "护栏生效中" : "已开启";
        runtimeBadgeEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
      }
      if (runtimeLabel1El) runtimeLabel1El.textContent = "硬拦截 (deny)";
      if (runtimeVal1El) runtimeVal1El.textContent = `${blockedCount} 次`;
      if (runtimeLabel2El) runtimeLabel2El.textContent = "强确认 (force_ask)";
      if (runtimeVal2El) runtimeVal2El.textContent = `${askedCount} 次`;
      if (runtimeSummaryEl) {
        const latest = Array.isArray(data.recent) && data.recent[0] ? data.recent[0] : null;
        if (latest) {
          runtimeSummaryEl.textContent = `最近命中：${latest.summary || latest.ruleId}（${latest.commandPreview || ""}）`;
        } else {
          runtimeSummaryEl.textContent = on
            ? "护栏待命中；普通命令直接放行，高危删改强制确认，毁灭性命令直接拦截。"
            : "尚未启用；开启后在每次 run_command 前毫秒级本机校验，零 Token 消耗。";
        }
      }
      return;
    }

    if (mode === "sessionHandoff") {
      if (runtimeTitleEl) runtimeTitleEl.textContent = "跨窗接力识别状态";
      const on = Boolean(data.enabled);
      const hookReady = Boolean(data.hookEnabledInFile);
      const hintCount = Number(data.hintCount || 0);
      const latest = Array.isArray(data.recent) && data.recent[0] ? data.recent[0] : null;
      if (runtimeBadgeEl) {
        runtimeBadgeEl.textContent = !on ? "已关闭" : hookReady ? "识别生效中" : "已开启";
        runtimeBadgeEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
      }
      if (runtimeLabel1El) runtimeLabel1El.textContent = "自动提醒拉取";
      if (runtimeVal1El) runtimeVal1El.textContent = `${hintCount} 次`;
      if (runtimeLabel2El) runtimeLabel2El.textContent = "最近接力会话";
      if (runtimeVal2El) {
        const lastId = latest?.mentionedIds?.[0] ? String(latest.mentionedIds[0]).slice(0, 8) : "--";
        runtimeVal2El.textContent = lastId;
      }
      if (runtimeSummaryEl) {
        if (latest?.mentionedIds?.length) {
          runtimeSummaryEl.textContent = `最近识别到历史会话 ${latest.mentionedIds.map((x) => String(x).slice(0, 8)).join("、")}，已提示 AI 优先拉取清洗摘要。`;
        } else {
          runtimeSummaryEl.textContent = on
            ? "待命中；在任意新对话中贴入本机历史会话 ID（可在通用页一键复制），即自动引导 AI 拉取精华摘要。"
            : "尚未启用；开启后暴露 boost_read_session 工具并在发言含本机会话 ID 时自动提醒调用。";
        }
      }
      return;
    }

    if (mode === "sandboxMemory") {
      if (runtimeTitleEl) runtimeTitleEl.textContent = "沙盒防撞墙记忆状态";
      const on = Boolean(data.enabled);
      const hookReady = Boolean(data.hookEnabledInFile);
      const entryCount = Number(data.entryCount || 0);
      const captureCount = Number(data.captureCount || 0);
      const hintCount = Number(data.hintCount || 0);
      if (runtimeBadgeEl) {
        runtimeBadgeEl.textContent = !on ? "已关闭" : hookReady ? "记忆生效中" : "已开启";
        runtimeBadgeEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
      }
      if (runtimeLabel1El) runtimeLabel1El.textContent = "已记受限命令";
      if (runtimeVal1El) runtimeVal1El.textContent = `${entryCount} 条 (捕获 ${captureCount} 次)`;
      if (runtimeLabel2El) runtimeLabel2El.textContent = "防撞提醒次数";
      if (runtimeVal2El) runtimeVal2El.textContent = `${hintCount} 次`;
      if (runtimeSummaryEl) {
        const top = Array.isArray(data.entries) && data.entries[0] ? data.entries[0] : null;
        if (top && top.signature) {
          const others = data.entries.slice(1, 3).map((e) => e.signature).filter(Boolean);
          const listStr = [top.signature, ...others].join("、");
          runtimeSummaryEl.textContent = `已记忆：${listStr}（最近原因：${top.reasonLabel || top.reasonCode}），后续对话将自动提醒避免重复撞墙。`;
        } else {
          runtimeSummaryEl.textContent = on
            ? "待命中；当 run_command 触发 0xC0000142 或沙盒权限报错时自动记录，零侵入全防封可用。"
            : "尚未启用；开启后自动记住沙盒受限命令并提醒 AI 改用中等权限工具或请求提权。";
        }
      }
      return;
    }

    if (mode === "nestedRules") {
      if (runtimeTitleEl) runtimeTitleEl.textContent = "子目录规则按需加载状态";
      const on = Boolean(data.enabled);
      const hookReady = Boolean(data.hookEnabledInFile);
      const injectCount = Number(data.injectCount || 0);
      const activeConvs = Number(data.activeConversations || 0);
      if (runtimeBadgeEl) {
        runtimeBadgeEl.textContent = !on ? "已关闭" : hookReady ? "按需生效中" : "已开启";
        runtimeBadgeEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
      }
      if (runtimeLabel1El) runtimeLabel1El.textContent = "累计按需注入";
      if (runtimeVal1El) runtimeVal1El.textContent = `${injectCount} 次`;
      if (runtimeLabel2El) runtimeLabel2El.textContent = "已去重会话数";
      if (runtimeVal2El) runtimeVal2El.textContent = `${activeConvs} 个`;
      if (runtimeSummaryEl) {
        const latest = Array.isArray(data.recent) && data.recent[0] ? data.recent[0] : null;
        if (latest && latest.relPath) {
          runtimeSummaryEl.textContent = latest.blocked
            ? `已拦截疑似提示词越权的子目录规则：${latest.relPath}`
            : `最近加载：${latest.relPath}（约 ${latest.bytes || 0} 字节），同会话自动去重不击穿缓存。`;
        } else {
          runtimeSummaryEl.textContent = on
            ? "待命中；读写包含专属 AGENTS.md/GEMINI.md 的子目录时自动按需注入一次（自动排除根目录防重复）。"
            : "尚未启用；适合 Monorepo 多模块项目，按需加载子目录规范且不拖累普通对话。";
        }
      }
      return;
    }

    if (mode === "shellSnapshot") {
      if (runtimeTitleEl) runtimeTitleEl.textContent = "命令改文件快照留底状态";
      const on = Boolean(data.enabled);
      const hookReady = Boolean(data.hookEnabledInFile);
      const count = Number(data.count || 0);
      if (runtimeBadgeEl) {
        runtimeBadgeEl.textContent = !on ? "已关闭" : hookReady ? "留底中" : "已开启";
        runtimeBadgeEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
      }
      if (runtimeLabel1El) runtimeLabel1El.textContent = "已存快照数";
      if (runtimeVal1El) runtimeVal1El.textContent = `${count} / ${data.maxEntries || 60} 条`;
      if (runtimeLabel2El) runtimeLabel2El.textContent = "自动留存期";
      if (runtimeVal2El) runtimeVal2El.textContent = `${data.ttlDays || 14} 天`;
      if (runtimeSummaryEl) {
        const top = Array.isArray(data.recent) && data.recent[0] ? data.recent[0] : null;
        if (top && top.command) {
          runtimeSummaryEl.textContent = `最近快照 [${top.snapshotSha}]：${top.command}（可在「掌握」页对应命令旁直接对比或撤回）。`;
        } else {
          runtimeSummaryEl.textContent = on
            ? "待命中；当模型在 Git 仓库运行改写类 Shell 命令前自动无感留底，不污染工作区与 stash 列表。"
            : "尚未启用；开启后在「掌握」页的命令记录旁提供「对比」与「撤回」按钮。";
        }
      }
      return;
    }

    if (mode === "outputSlim") {
      if (runtimeTitleEl) runtimeTitleEl.textContent = "原生命令大日志自动瘦身（已内置）";
      const on = Boolean(data.enabled);
      const hookReady = Boolean(data.hookEnabledInFile);
      const slimmed = Number(data.totalSlimmed || 0);
      const savedKb = (Number(data.totalSavedBytes || 0) / 1024).toFixed(1);
      const savedTok = Number(data.estSavedTokens || 0).toLocaleString("en-US");
      if (runtimeBadgeEl) {
        runtimeBadgeEl.textContent = !on ? "已关闭" : hookReady ? "自动护航中" : "已开启";
        runtimeBadgeEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
      }
      if (runtimeLabel1El) runtimeLabel1El.textContent = "累计瘦身次数";
      if (runtimeVal1El) runtimeVal1El.textContent = `${slimmed} 次（接管 ${Number(data.totalIntercepted || 0)} 次）`;
      if (runtimeLabel2El) runtimeLabel2El.textContent = "累计削减输出";
      if (runtimeVal2El) runtimeVal2El.textContent = `${savedKb} KB（≈${savedTok} tok）`;
      if (runtimeSummaryEl) {
        const latest = Array.isArray(data.recent) && data.recent[0] ? data.recent[0] : null;
        runtimeSummaryEl.textContent = latest
          ? `最近瘦身：${latest.command}（${(latest.origBytes / 1024).toFixed(1)}KB → ${(latest.slimBytes / 1024).toFixed(1)}KB，完整日志已落盘可查）。`
          : "超过 8.5KB 的测试/构建/日志原生命令输出会自动折叠保留头尾与报错行，防止触发 10KB 溢盘重读。";
      }
      return;
    }

    if (mode === "codeDiscipline") {
      if (runtimeTitleEl) runtimeTitleEl.textContent = "连错熔断与工程纪律状态";
      const on = Boolean(data.enabled);
      const hookReady = Boolean(data.hookEnabledInFile);
      const breakerCount = Number(data.breakerCount || 0);
      const activeStreaks = Number(data.activeStreaks || 0);
      if (runtimeBadgeEl) {
        runtimeBadgeEl.textContent = !on ? "已关闭" : hookReady ? "护航中" : "已开启";
        runtimeBadgeEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
      }
      if (runtimeLabel1El) runtimeLabel1El.textContent = "累计连错熔断";
      if (runtimeVal1El) runtimeVal1El.textContent = `${breakerCount} 次`;
      if (runtimeLabel2El) runtimeLabel2El.textContent = "当前连错会话";
      if (runtimeVal2El) runtimeVal2El.textContent = `${activeStreaks} 个`;
      if (runtimeSummaryEl) {
        const latest = Array.isArray(data.recent) && data.recent[0] ? data.recent[0] : null;
        if (latest && latest.signature) {
          runtimeSummaryEl.textContent = `最近熔断：「${latest.signature}」连续失败 ${latest.streak || 2} 次，已自动提醒停手定位根因。`;
        } else {
          runtimeSummaryEl.textContent = on
            ? "待命中；同一测试/构建命令连续失败 ≥2 次时自动提醒停止盲改、先做根因定位；改后未测状态同步在「掌握」页显示。"
            : "尚未启用；开启后将启用先读后改规则、连错 ≥2 次自动熔断与改后未测联动提示。";
        }
      }
    }
  }

  async function loadRuntimeStatus(mode, expectedKey) {
    if (!runtimePanelEl || typeof apiFetch !== "function" || destroyed) return;
    const endpoint =
      mode === "quotaResume"
        ? "/api/boost/quota-resume-status"
        : mode === "dangerGuard"
          ? "/api/boost/danger-guard-status"
          : mode === "sessionHandoff"
            ? "/api/boost/session-handoff-status"
            : mode === "sandboxMemory"
              ? "/api/boost/sandbox-memory-status"
              : mode === "nestedRules"
                ? "/api/boost/nested-rules-status"
                : mode === "shellSnapshot"
                  ? "/api/boost/shell-snapshot-status"
                  : mode === "outputSlim"
                    ? "/api/boost/output-slim-status"
                    : mode === "codeDiscipline"
                      ? "/api/boost/code-discipline-status"
                      : "";
    if (!endpoint) return;
    const seq = ++runtimeReqSeq;
    if (runtimeRefreshBtn) runtimeRefreshBtn.disabled = true;
    if (runtimeBadgeEl) {
      runtimeBadgeEl.textContent = "检测中";
      runtimeBadgeEl.className = "other-status-pill is-muted";
    }
    try {
      const res = await apiFetch(endpoint, { method: "GET" });
      const data = await res?.json?.().catch(() => null);
      if (destroyed || seq !== runtimeReqSeq || state.modalKey !== expectedKey) return;
      if (res?.ok && data?.ok) {
        renderRuntimeData(mode, data);
      } else if (runtimeSummaryEl) {
        runtimeSummaryEl.textContent = data?.error || "暂无法读取本机状态";
      }
    } catch {
      if (destroyed || seq !== runtimeReqSeq || state.modalKey !== expectedKey) return;
      if (runtimeSummaryEl) runtimeSummaryEl.textContent = "暂无法读取本机状态";
    } finally {
      if (runtimeRefreshBtn && seq === runtimeReqSeq) runtimeRefreshBtn.disabled = false;
    }
  }

  function renderModalContent(key) {
    const item = BOOST_ITEM_BY_KEY.get(key);
    if (!item) return;
    const locked = isItemLocked(item);
    const on = !locked && Boolean(state.boost[key]);
    if (modalTitleEl) modalTitleEl.textContent = item.title;
    if (modalTextEl) modalTextEl.textContent = item.intro;
    if (modalMediaEl && modalImgEl) {
      if (item.imageAssetId) {
        modalImgEl.src = getBoostAssetUrl(item.imageAssetId);
        modalImgEl.alt = item.imageAlt || item.title;
        modalImgEl.classList?.toggle("is-zoomed", false);
        if (modalCaptionEl) {
          modalCaptionEl.textContent = item.imageCaption || "";
          modalCaptionEl.hidden = !item.imageCaption;
        }
        modalMediaEl.hidden = false;
      } else {
        modalMediaEl.hidden = true;
        modalImgEl.removeAttribute?.("src");
        modalImgEl.src = "";
        modalImgEl.alt = "";
        modalImgEl.classList?.toggle("is-zoomed", false);
        if (modalCaptionEl) {
          modalCaptionEl.textContent = "";
          modalCaptionEl.hidden = true;
        }
      }
    }
    if (auditPanelEl) {
      auditPanelEl.hidden = !item.hasLiveAudit;
    }
    if (runtimePanelEl) {
      runtimePanelEl.hidden = !item.runtimeMode;
    }
    if (modalStatusEl) {
      if (locked) {
        modalStatusEl.textContent = "防封禁用";
        modalStatusEl.className = "other-status-pill is-off";
      } else {
        modalStatusEl.textContent = on ? "已启用" : "已关闭";
        modalStatusEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
      }
    }
    if (modalToggleBtn) {
      modalToggleBtn.disabled = state.busy || locked;
      modalToggleBtn.textContent = locked ? "当前防封等级不可用" : on ? "关闭此功能" : "立即启用";
      modalToggleBtn.classList.toggle("is-primary", !locked && !on);
    }
  }

  function hideHoverCardImmediate() {
    if (hoverHideTimer) {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    }
    state.hoveredKey = "";
    if (hoverCardEl) hoverCardEl.hidden = true;
  }

  function scheduleHideHoverCard() {
    if (hoverHideTimer) clearTimeout(hoverHideTimer);
    hoverHideTimer = setTimeout(() => {
      hoverHideTimer = null;
      state.hoveredKey = "";
      if (hoverCardEl) hoverCardEl.hidden = true;
    }, 120);
  }

  function positionHoverCard(anchorEl) {
    if (!hoverCardEl || !anchorEl || typeof anchorEl.getBoundingClientRect !== "function") return;
    const rect = anchorEl.getBoundingClientRect();
    const vw = typeof window !== "undefined" ? window.innerWidth || 380 : 380;
    const vh = typeof window !== "undefined" ? window.innerHeight || 640 : 640;
    const cardW = Math.min(236, Math.max(176, vw - 24));
    hoverCardEl.style.width = `${cardW}px`;

    // Prefer placing cleanly to the left of the info button (or below if narrow)
    let left = rect.left - cardW - 8;
    let top = rect.top - 6;
    if (left < 10) {
      left = Math.max(10, Math.min(vw - cardW - 10, rect.right - cardW));
      top = rect.bottom + 6;
    }
    const estH = hoverCardEl.offsetHeight || 110;
    if (top + estH > vh - 10) {
      top = Math.max(10, vh - estH - 10);
    }
    hoverCardEl.style.left = `${Math.round(left)}px`;
    hoverCardEl.style.top = `${Math.round(top)}px`;
  }

  function showHoverCard(key, anchorEl) {
    if (destroyed || !hoverCardEl) return;
    if (modalEl && !modalEl.hidden) return;
    const item = BOOST_ITEM_BY_KEY.get(key);
    if (!item) return;
    if (hoverHideTimer) {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    }
    state.hoveredKey = key;
    if (hoverTitleEl) hoverTitleEl.textContent = item.title;
    if (hoverTextEl) hoverTextEl.textContent = item.intro;
    if (hoverMediaEl && hoverImgEl) {
      if (item.imageAssetId) {
        hoverImgEl.src = getBoostAssetUrl(item.imageAssetId);
        hoverImgEl.alt = item.imageAlt || item.title;
        hoverMediaEl.hidden = false;
      } else {
        hoverMediaEl.hidden = true;
        hoverImgEl.removeAttribute?.("src");
        hoverImgEl.src = "";
        hoverImgEl.alt = "";
      }
    }
    hoverCardEl.hidden = false;
    positionHoverCard(anchorEl);
  }

  function openFullscreenModal(key) {
    const item = BOOST_ITEM_BY_KEY.get(key);
    if (!item || !modalEl) return;
    hideHoverCardImmediate();
    state.modalKey = key;
    renderModalContent(key);
    modalEl.hidden = false;
    if (item.hasLiveAudit) {
      void loadAuditStatus();
    }
    if (item.runtimeMode) {
      void loadRuntimeStatus(item.runtimeMode, key);
    }
  }

  function closeFullscreenModal() {
    state.modalKey = "";
    if (modalEl) modalEl.hidden = true;
  }

  async function commitBoostPatch(payload, toastMessage) {
    if (state.busy || destroyed) return;
    const prev = { ...state.boost };
    const isDeferOrControl = Boolean(payload?.defer || payload?.cancelDeferred || payload?.flushDeferred);
    if (!isDeferOrControl) {
      if (typeof payload.all === "boolean") {
        state.boost = createDefaultBoostState(payload.all);
      } else {
        state.boost = { ...state.boost, ...payload };
      }
    }
    state.busy = true;
    render();

    try {
      const res = await postBoost(payload);
      if (destroyed) return;
      if (res?.boost && typeof res.boost === "object") {
        state.boost = normalizeClientBoost(res.boost);
      }
      state.pendingBoost = res?.pendingBoost || null;
      onBoostChange?.(state.boost, res);
      if (toastMessage) onToast?.(toastMessage, "success");
      const activeItem = state.modalKey ? BOOST_ITEM_BY_KEY.get(state.modalKey) : null;
      if (activeItem?.runtimeMode && modalEl && !modalEl.hidden) {
        void loadRuntimeStatus(activeItem.runtimeMode, state.modalKey);
      }
    } catch (err) {
      if (destroyed) return;
      state.boost = prev;
      onToast?.(err?.message || "保存增强设置失败", "error");
    } finally {
      state.busy = false;
      render();
    }
  }

  async function applyBoostPatch(payload, toastMessage) {
    if (state.busy || destroyed) return;
    if (isPrefixSensitivePatch(payload)) {
      const guard = await fetchCacheGuardStatus();
      if (destroyed) return;
      state.pendingBoost = guard.pendingBoost || null;
      if (guard.activeHeavySession?.active && ensureCacheGuardBanner()) {
        state.pendingConfirm = {
          payload,
          toastMessage,
          session: guard.activeHeavySession,
        };
        render();
        return;
      }
    }
    state.pendingConfirm = null;
    await commitBoostPatch(payload, toastMessage);
  }

  if (enableAllBtn) {
    const onEnableAll = () => {
      const unlocked = countUnlocked();
      const msg =
        unlocked < BOOST_ITEMS.length
          ? `已启用全部 ${unlocked} 项零侵入增强（中危 DOM 注入项受当前防封等级锁定）`
          : `已启用全部 ${BOOST_ITEMS.length} 项增强功能`;
      void applyBoostPatch({ all: true }, msg);
    };
    enableAllBtn.addEventListener("click", onEnableAll);
    cleanups.push(() => enableAllBtn.removeEventListener("click", onEnableAll));
  }

  if (disableAllBtn) {
    const onDisableAll = () => void applyBoostPatch({ all: false }, "已关闭全部增强功能");
    disableAllBtn.addEventListener("click", onDisableAll);
    cleanups.push(() => disableAllBtn.removeEventListener("click", onDisableAll));
  }

  if (panelEl) {
    panelEl.querySelectorAll("[data-boost-toggle]").forEach((input) => {
      const key = input.getAttribute("data-boost-toggle");
      const item = BOOST_ITEM_BY_KEY.get(key);
      const onChange = () => {
        if (isItemLocked(item)) {
          input.checked = false;
          onToast?.("当前防封等级已禁用宿主 DOM 注入，请先在「其他」页调低防封等级", "error");
          return;
        }
        const nextVal = Boolean(input.checked);
        void applyBoostPatch(
          { [key]: nextVal },
          nextVal ? `已开启「${item?.title || key}」` : `已关闭「${item?.title || key}」`
        );
      };
      input.addEventListener("change", onChange);
      cleanups.push(() => input.removeEventListener("change", onChange));
    });

    panelEl.querySelectorAll("[data-boost-info]").forEach((btn) => {
      const key = btn.getAttribute("data-boost-info");
      const onEnter = () => showHoverCard(key, btn);
      const onLeave = () => scheduleHideHoverCard();
      const onClick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openFullscreenModal(key);
      };
      btn.addEventListener("mouseenter", onEnter);
      btn.addEventListener("focus", onEnter);
      btn.addEventListener("mouseleave", onLeave);
      btn.addEventListener("blur", onLeave);
      btn.addEventListener("click", onClick);
      cleanups.push(() => {
        btn.removeEventListener("mouseenter", onEnter);
        btn.removeEventListener("focus", onEnter);
        btn.removeEventListener("mouseleave", onLeave);
        btn.removeEventListener("blur", onLeave);
        btn.removeEventListener("click", onClick);
      });
    });
  }

  if (hoverCardEl) {
    const onCardEnter = () => {
      if (hoverHideTimer) {
        clearTimeout(hoverHideTimer);
        hoverHideTimer = null;
      }
    };
    const onCardLeave = () => scheduleHideHoverCard();
    const onCardClick = () => {
      if (state.hoveredKey) openFullscreenModal(state.hoveredKey);
    };
    hoverCardEl.addEventListener("mouseenter", onCardEnter);
    hoverCardEl.addEventListener("mouseleave", onCardLeave);
    hoverCardEl.addEventListener("click", onCardClick);
    cleanups.push(() => {
      hoverCardEl.removeEventListener("mouseenter", onCardEnter);
      hoverCardEl.removeEventListener("mouseleave", onCardLeave);
      hoverCardEl.removeEventListener("click", onCardClick);
    });
  }

  if (modalImgEl) {
    const onImgToggleZoom = () => {
      const nextZoomed = !modalImgEl.classList?.contains("is-zoomed");
      modalImgEl.classList?.toggle("is-zoomed", nextZoomed);
    };
    modalImgEl.addEventListener("click", onImgToggleZoom);
    cleanups.push(() => modalImgEl.removeEventListener("click", onImgToggleZoom));
  }

  if (auditRefreshBtn) {
    const onAuditRefresh = () => {
      void loadAuditStatus();
    };
    auditRefreshBtn.addEventListener("click", onAuditRefresh);
    cleanups.push(() => auditRefreshBtn.removeEventListener("click", onAuditRefresh));
  }

  if (runtimeRefreshBtn) {
    const onRuntimeRefresh = () => {
      const item = state.modalKey ? BOOST_ITEM_BY_KEY.get(state.modalKey) : null;
      if (item?.runtimeMode) {
        void loadRuntimeStatus(item.runtimeMode, state.modalKey);
      }
    };
    runtimeRefreshBtn.addEventListener("click", onRuntimeRefresh);
    cleanups.push(() => runtimeRefreshBtn.removeEventListener("click", onRuntimeRefresh));
  }

  if (modalCloseBtn) {
    const onClose = () => closeFullscreenModal();
    modalCloseBtn.addEventListener("click", onClose);
    cleanups.push(() => modalCloseBtn.removeEventListener("click", onClose));
  }

  if (modalToggleBtn) {
    const onModalToggle = () => {
      if (!state.modalKey) return;
      const key = state.modalKey;
      const item = BOOST_ITEM_BY_KEY.get(key);
      if (isItemLocked(item)) {
        onToast?.("当前防封等级已禁用宿主 DOM 注入，请先在「其他」页调低防封等级", "error");
        return;
      }
      const nextVal = !state.boost[key];
      void applyBoostPatch(
        { [key]: nextVal },
        nextVal ? `已开启「${item?.title || key}」` : `已关闭「${item?.title || key}」`
      );
    };
    modalToggleBtn.addEventListener("click", onModalToggle);
    cleanups.push(() => modalToggleBtn.removeEventListener("click", onModalToggle));
  }

  if (modalEl) {
    const onBackdropClick = (ev) => {
      if (ev.target === modalEl) closeFullscreenModal();
    };
    modalEl.addEventListener("click", onBackdropClick);
    cleanups.push(() => modalEl.removeEventListener("click", onBackdropClick));
  }

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    const onKeyDown = (ev) => {
      if (ev.key === "Escape" && modalEl && !modalEl.hidden) {
        closeFullscreenModal();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    cleanups.push(() => document.removeEventListener("keydown", onKeyDown));
  }

  render();

  return {
    updateFromPreferences(prefs) {
      if (!prefs || typeof prefs !== "object") return;
      state.blockHostInject = resolveBlockHostInject(prefs);
      if (prefs.boost && typeof prefs.boost === "object") {
        state.boost = normalizeClientBoost(prefs.boost);
      }
      render();
    },
    setAntiBanMode(blockHostInject) {
      state.blockHostInject = Boolean(blockHostInject);
      render();
    },
    setTabActive(active) {
      if (!active) {
        hideHoverCardImmediate();
        closeFullscreenModal();
      }
    },
    destroy() {
      destroyed = true;
      hideHoverCardImmediate();
      closeFullscreenModal();
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
  };
}
