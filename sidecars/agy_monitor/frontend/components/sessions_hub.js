/**
 * Four-column sessions hub (Active, Unread Done, Recent Activity, Favorites).
 * Handles host window switching via window.sidecar.ui.toggleConversation,
 * immediate mark-read syncing, and drag/reorder/star/add favorites persistence.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

function translate(tFn, key, fallback, vars) {
  let raw = typeof tFn === "function" ? tFn(key, vars) : "";
  if (!raw || raw === key) raw = fallback;
  if (!vars) return raw;
  return String(raw).replace(/\{\{?(\w+)\}?\}/g, (_, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ""
  );
}

async function requestJson(apiFetch, url, options) {
  const fetcher =
    typeof apiFetch === "function"
      ? apiFetch
      : typeof window !== "undefined" && typeof window.sidecar?.fetch === "function"
        ? window.sidecar.fetch
        : null;
  if (!fetcher) {
    throw new Error("window.sidecar.fetch is unavailable");
  }
  const res = await fetcher(url, options);
  if (res && typeof res.json === "function") {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.reason || data?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }
  return res ?? {};
}

function makeSvg(size, paths, extra = {}) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", extra.fill || "none");
  svg.setAttribute("aria-hidden", "true");

  paths.forEach((def) => {
    const node = document.createElementNS(SVG_NS, def.tag || "path");
    Object.entries(def.attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
    svg.appendChild(node);
  });
  return svg;
}

function createFolderIcon() {
  return makeSvg(10, [
    {
      attrs: {
        d: "M2 4.5a1.3 1.3 0 0 1 1.3-1.3h3l1.3 1.4h5.1A1.3 1.3 0 0 1 14 5.9v5.6a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 11.5V4.5Z",
        stroke: "currentColor",
        "stroke-width": "1.35",
      },
    },
  ]);
}

function createStarIcon(filled) {
  return makeSvg(
    11,
    [
      {
        attrs: {
          d: "m8 2.2 1.8 3.65 4.03.59-2.91 2.84.69 4.01L8 11.4l-3.61 1.89.69-4.01-2.91-2.84 4.03-.59L8 2.2Z",
          stroke: "currentColor",
          "stroke-width": "1.25",
          "stroke-linejoin": "round",
        },
      },
    ],
    { fill: filled ? "currentColor" : "none" }
  );
}

function createCheckIcon() {
  return makeSvg(11, [
    {
      attrs: {
        d: "m3.4 8.4 3.1 3.1 6.1-6.5",
        stroke: "currentColor",
        "stroke-width": "1.4",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ]);
}

function createDragHandleIcon() {
  const dots = [
    [5.5, 4],
    [10.5, 4],
    [5.5, 8],
    [10.5, 8],
    [5.5, 12],
    [10.5, 12],
  ];
  return makeSvg(
    10,
    dots.map(([cx, cy]) => ({
      tag: "circle",
      attrs: { cx, cy, r: 1, fill: "currentColor" },
    }))
  );
}

function createArrowIcon(direction) {
  return makeSvg(10, [
    {
      attrs: {
        d: direction === "up" ? "M4.2 9.8 8 6l3.8 3.8" : "M4.2 6.2 8 10l3.8-3.8",
        stroke: "currentColor",
        "stroke-width": "1.5",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ]);
}

function createCloseIcon() {
  return makeSvg(10, [
    {
      attrs: {
        d: "m4.2 4.2 7.6 7.6M11.8 4.2l-7.6 7.6",
        stroke: "currentColor",
        "stroke-width": "1.4",
        "stroke-linecap": "round",
      },
    },
  ]);
}

function createCopyIdIcon() {
  return makeSvg(11, [
    {
      tag: "rect",
      attrs: {
        x: "5.2",
        y: "5.2",
        width: "7.8",
        height: "7.8",
        rx: "1.4",
        stroke: "currentColor",
        "stroke-width": "1.25",
      },
    },
    {
      attrs: {
        d: "M3.2 10.6H3a1.3 1.3 0 0 1-1.3-1.3V3.2A1.3 1.3 0 0 1 3 1.9h6.1a1.3 1.3 0 0 1 1.3 1.3v.2",
        stroke: "currentColor",
        "stroke-width": "1.25",
        "stroke-linecap": "round",
      },
    },
  ]);
}

function extractWorkspaceName(rawWorkspace, fallbackLabel) {
  if (!rawWorkspace || typeof rawWorkspace !== "string") return fallbackLabel;
  let cleaned = rawWorkspace.trim().replace(/^file:\/+/i, "");
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep original if malformed URI encoding
  }
  cleaned = cleaned.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : fallbackLabel;
}

/**
 * Mounts the four-column sessions hub onto #sessionsHubRow DOM nodes.
 */
export function createSessionsHub({
  apiFetch,
  t,
  onSelectConversation,
  onFavoritesChanged,
  onMarkRead,
  onToast,
} = {}) {
  const activeListEl = document.getElementById("activeSessionsList");
  const unreadListEl = document.getElementById("unreadSessionsList");
  const recentListEl = document.getElementById("recentSessionsList");
  const favoriteListEl = document.getElementById("favoriteSessionsList");
  const activeCountEl = document.getElementById("activeSessionsCount");
  const unreadCountEl = document.getElementById("unreadSessionsCount");
  const recentCountEl = document.getElementById("recentSessionsCount");
  const favoriteCountEl = document.getElementById("favoriteSessionsCount");
  const minimalActiveUnreadCountEl = document.getElementById("minimalActiveUnreadCount");
  const sessionsColLeftEl = document.getElementById("sessionsColLeft");
  const sessionsColRightEl = document.getElementById("sessionsColRight");
  const favoriteAddWrap = document.getElementById("favoriteAddWrap");
  const favoriteAddBtn = document.getElementById("favoriteAddBtn");
  const favoriteAddDropdown = document.getElementById("favoriteAddDropdown");
  const feedbackEl = document.getElementById("sessionsFeedback");

  // Full-text session search modal DOM nodes
  const globalSearchBtn = document.getElementById("globalSearchBtn");
  const ssModal = document.getElementById("sessionSearchModal");
  const ssQueryInput = document.getElementById("ssQueryInput");
  const ssCaseBtn = document.getElementById("ssCaseBtn");
  const ssRegexBtn = document.getElementById("ssRegexBtn");
  const ssSubmitBtn = document.getElementById("ssSearchSubmitBtn");
  const ssStatusBar = document.getElementById("ssStatusBar");
  const ssResultsList = document.getElementById("ssResultsList");
  const ssResultsWrap = document.getElementById("ssResultsWrap");
  const ssCloseEls = ssModal ? ssModal.querySelectorAll("[data-ss-modal-close]") : [];
  const ssScopeTabs = ssModal ? ssModal.querySelectorAll("[data-ss-scope]") : [];
  const ssTargetTabs = ssModal ? ssModal.querySelectorAll("[data-ss-target]") : [];

  const ssState = {
    open: false,
    query: "",
    scope: "all",
    targetMode: "all",
    regex: false,
    caseSensitive: false,
    fetchSeq: 0,
    debounceTimer: null,
    lastData: null,
  };

  let translator = t;
  let activeConvId = "";
  let lastScrolledConvId = "";
  let hubData = {
    active: [],
    unread: [],
    recent: [],
    favorites: [],
    allSelectable: [],
  };
  let favoriteIds = [];
  let dragSourceId = null;
  let isDragging = false;
  let feedbackTimer = null;
  let hasRenderedOnce = false;
  const locallyReadModifiedMs = new Map();
  const knownTitleMap = new Map();
  const rowTransitionTimers = new Set();
  const cleanups = [];

  function isSoftAnimationEnabled() {
    return (
      typeof document !== "undefined" &&
      typeof requestAnimationFrame === "function" &&
      !document.body?.classList?.contains("lite-mode")
    );
  }

  function trackRowTimer(fn, delayMs) {
    const id = setTimeout(() => {
      rowTransitionTimers.delete(id);
      if (!destroyed) fn();
    }, delayMs);
    rowTransitionTimers.add(id);
    return id;
  }

  function markRowEntering(row) {
    row.classList.add("is-row-entering");
    trackRowTimer(() => {
      row.classList.remove("is-row-entering");
    }, 240);
  }

  function pulseRowActivated(row) {
    if (!row || !isSoftAnimationEnabled()) return;
    row.classList.remove("is-just-activated");
    if (typeof row.offsetHeight === "number") {
      void row.offsetHeight;
    }
    row.classList.add("is-just-activated");
    trackRowTimer(() => {
      row.classList.remove("is-just-activated");
    }, 320);
  }

  function scheduleRowExit(row) {
    if (!row || row.dataset.exiting === "1") return;
    row.dataset.exiting = "1";
    row.classList.remove("is-row-entering", "is-just-activated");
    const measuredH = Number(row.offsetHeight) || 34;
    row.style.maxHeight = `${measuredH}px`;
    if (typeof row.offsetHeight === "number") {
      void row.offsetHeight;
    }
    row.classList.add("is-row-exiting");
    row.style.maxHeight = "0px";
    trackRowTimer(() => {
      row.remove();
    }, 210);
  }

  const tr = (key, fallback, vars) => translate(translator, key, fallback, vars);

  function showFeedback(text) {
    if (feedbackEl) {
      if (feedbackTimer) {
        clearTimeout(feedbackTimer);
        feedbackTimer = null;
      }
      feedbackEl.textContent = text;
      feedbackEl.hidden = false;
      feedbackTimer = setTimeout(() => {
        if (feedbackEl) feedbackEl.hidden = true;
      }, 2800);
    }
    onToast?.(text, "info");
  }

  function buildSessionLookup() {
    const map = new Map();
    const lists = [
      hubData.favorites,
      hubData.active,
      hubData.unread,
      hubData.recent,
      hubData.allSelectable,
    ];
    lists.forEach((arr) => {
      if (!Array.isArray(arr)) return;
      arr.forEach((item) => {
        if (item && item.id && !map.has(item.id)) {
          map.set(item.id, item);
        } else if (item && item.id) {
          const prev = map.get(item.id);
          map.set(item.id, {
            ...prev,
            ...item,
            title: item.title || prev.title,
            workspace: item.workspace || prev.workspace,
          });
        }
      });
    });
    return map;
  }

  function createFolderBadge(workspaceRaw) {
    const label = extractWorkspaceName(
      workspaceRaw,
      tr("sessions.unknownWorkspace", "全局或未绑定工作区")
    );
    const badge = document.createElement("span");
    badge.className = "session-folder";
    badge.title = label;
    badge.appendChild(createFolderIcon());
    const textSpan = document.createElement("span");
    textSpan.className = "session-folder-text";
    textSpan.textContent = label;
    badge.appendChild(textSpan);
    return badge;
  }

  let favoritesSeq = 0;
  let favoritesInFlight = 0;
  let destroyed = false;
  let lastAddMenuSig = "";

  async function syncFavorites(nextIds) {
    const reqSeq = ++favoritesSeq;
    favoritesInFlight += 1;
    const prevIds = [...favoriteIds];
    favoriteIds = [...new Set(nextIds.map(String).filter(Boolean))];
    const lookup = buildSessionLookup();
    const favoriteTitles = {};
    favoriteIds.forEach((id) => {
      const rec = lookup.get(id);
      const title = rec?.title && rec.title !== id.slice(0, 8) ? rec.title : knownTitleMap.get(id);
      if (title) {
        favoriteTitles[id] = String(title);
      }
    });
    renderAll();

    try {
      const resp = await requestJson(apiFetch, "/api/sessions/favorites", {
        method: "POST",
        body: JSON.stringify({ favoriteIds, favoriteTitles }),
      });
      if (destroyed) return;
      if (resp?.ok === false) {
        throw new Error(resp.reason || resp.error || "favorites sync failed");
      }
      if (reqSeq === favoritesSeq && Array.isArray(resp?.favoriteIds)) {
        favoriteIds = resp.favoriteIds.map(String);
        renderAll();
      }
      if (reqSeq === favoritesSeq) {
        onFavoritesChanged?.([...favoriteIds]);
      }
    } catch {
      if (destroyed) return;
      if (reqSeq === favoritesSeq) {
        favoriteIds = prevIds;
        renderAll();
        onToast?.(tr("sessions.favoritesSyncFailed", "同步常用会话列表失败"), "error");
      }
    } finally {
      favoritesInFlight = Math.max(0, favoritesInFlight - 1);
    }
  }

  function toggleFavorite(id) {
    if (!id) return;
    const nextIds = favoriteIds.includes(id)
      ? favoriteIds.filter((item) => item !== id)
      : [...favoriteIds, id];
    syncFavorites(nextIds);
  }

  async function copyPlainText(text, okMsg, failMsg) {
    const val = String(text || "");
    if (!val) return false;
    let copied = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(val);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied && typeof document !== "undefined" && document.body) {
      try {
        const ta = document.createElement("textarea");
        ta.value = val;
        ta.setAttribute("readonly", "readonly");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        ta.style.pointerEvents = "none";
        document.body.appendChild(ta);
        ta.select();
        copied = Boolean(document.execCommand?.("copy"));
        document.body.removeChild(ta);
      } catch {
        copied = false;
      }
    }
    if (copied && okMsg) {
      showFeedback(okMsg);
    } else if (!copied && failMsg) {
      onToast?.(failMsg, "error");
    }
    return copied;
  }

  async function copySessionId(session) {
    const id = String(session?.id || "").trim();
    if (!id) return;
    await copyPlainText(
      id,
      tr("sessions.copiedIdNotice", "已复制会话 ID：{id}", { id: `${id.slice(0, 8)}…` }),
      tr("sessions.copyIdFailed", "复制失败，请手动查看 ID：{id}", { id }),
    );
  }

  function moveFavorite(id, delta) {
    const idx = favoriteIds.indexOf(id);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= favoriteIds.length) return;
    const next = [...favoriteIds];
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    syncFavorites(next);
  }

  async function markSessionRead(session, showNotice = false) {
    if (!session?.id) return;
    const modifiedMs = Number(session.modifiedMs) || Date.now();
    locallyReadModifiedMs.set(session.id, modifiedMs);
    renderAll();

    try {
      await requestJson(apiFetch, "/api/sessions/mark-read", {
        method: "POST",
        body: JSON.stringify({ conversationId: session.id, modifiedMs }),
      });
      if (destroyed) return;
      if (showNotice) {
        showFeedback(tr("sessions.markedReadNotice", "已标记为已读"));
      }
      onMarkRead?.(session);
    } catch {
      // Silently ignore transient mark-read failure; next snapshot poll reconciles
    }
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatSessionClock(modifiedMs, agoText) {
    const ts = Number(modifiedMs);
    if (Number.isFinite(ts) && ts > 0) {
      const d = new Date(ts);
      const now = new Date();
      const sameDay =
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate();
      const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      const dateStr = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const full = `${d.getFullYear()}-${dateStr} ${clock}:${pad2(d.getSeconds())}`;
      return {
        short: sameDay ? clock : dateStr,
        full,
      };
    }
    const fallback = String(agoText || "").trim();
    return {
      short: fallback,
      full: fallback,
    };
  }

  function sortByModifiedDesc(items) {
    if (!Array.isArray(items) || items.length <= 1) {
      return Array.isArray(items) ? items : [];
    }
    return items.slice().sort((a, b) => (Number(b?.modifiedMs) || 0) - (Number(a?.modifiedMs) || 0));
  }

  function syncRowTimeAndStatus(row, session, mode, { animateActivation = false } = {}) {
    if (!row || !session) return;
    const wasCurrent = row.classList.contains("is-active-conv");
    const isCurrent = Boolean(activeConvId && session.id === activeConvId);
    const isWaiting = session.status === "waiting" && mode !== "active";
    const isRunning = !isWaiting && (session.status === "running" || mode === "active");
    const isUnread = mode === "unread";

    row.classList.toggle("is-active-conv", isCurrent);
    row.dataset.sessionId = session.id;
    if (animateActivation && isCurrent && !wasCurrent) {
      pulseRowActivated(row);
    }

    const refs = row._refs;
    if (!refs) return;

    if (refs.dot) {
      const dotClass = `session-status-dot ${
        isRunning
          ? "is-running"
          : isWaiting
            ? "is-waiting"
            : isCurrent
              ? "is-current"
              : isUnread
                ? "is-unread"
                : "is-idle"
      }`;
      if (refs.dot.className !== dotClass) refs.dot.className = dotClass;
    }

    if (refs.timeSpan) {
      const clock = formatSessionClock(session.modifiedMs, session.agoText);
      refs.timeSpan.hidden = !clock.short;
      if (refs.timeSpan.textContent !== clock.short) refs.timeSpan.textContent = clock.short;
      if (refs.timeSpan.title !== clock.full) refs.timeSpan.title = clock.full;
    }

    if (refs.metaSpan) {
      const stateKey = isRunning ? "running" : isWaiting ? "waiting" : "idle";
      const metaClass = `session-meta-tag is-${stateKey}`;
      const metaText = isRunning
        ? tr("sessions.runningTag", "运行中")
        : isWaiting
          ? tr("sessions.waitingTag", "等待/收尾")
          : tr("sessions.idleTag", "未运行");
      if (refs.metaSpan.className !== metaClass) refs.metaSpan.className = metaClass;
      if (refs.metaSpan.textContent !== metaText) refs.metaSpan.textContent = metaText;
      if (refs.metaSpan.title !== metaText) refs.metaSpan.title = metaText;
    }

    if (refs.currentSpan) {
      const prevHidden = refs.currentSpan.hidden;
      refs.currentSpan.hidden = !isCurrent;
      const curText = tr("sessions.currentTag", "当前");
      if (refs.currentSpan.textContent !== curText) refs.currentSpan.textContent = curText;
      if (refs.currentSpan.title !== curText) refs.currentSpan.title = curText;
      if (isCurrent && prevHidden && isSoftAnimationEnabled()) {
        refs.currentSpan.classList.remove("is-badge-enter");
        if (typeof refs.currentSpan.offsetWidth === "number") {
          void refs.currentSpan.offsetWidth;
        }
        refs.currentSpan.classList.add("is-badge-enter");
        trackRowTimer(() => {
          refs.currentSpan.classList.remove("is-badge-enter");
        }, 240);
      }
    }
  }

  function scrollCurrentSessionIntoViewIfChanged() {
    if (!activeConvId || activeConvId === lastScrolledConvId) return;
    lastScrolledConvId = activeConvId;
    const lists = [activeListEl, unreadListEl, favoriteListEl, recentListEl];
    const runScroll = () => {
      if (destroyed) return;
      for (const listEl of lists) {
        if (!listEl) continue;
        for (const child of Array.from(listEl.children || [])) {
          if (
            child?.classList?.contains("session-row") &&
            child.classList.contains("is-active-conv") &&
            child.dataset?.exiting !== "1" &&
            typeof child.scrollIntoView === "function"
          ) {
            try {
              child.scrollIntoView({
                block: "nearest",
                behavior: isSoftAnimationEnabled() ? "smooth" : "auto",
              });
            } catch {
              // Ignore in minimal/stub DOMs
            }
            return;
          }
        }
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(runScroll);
    } else {
      runScroll();
    }
  }

  function syncActiveRowHighlights({ animateActivation = true } = {}) {
    const lists = [activeListEl, unreadListEl, recentListEl, favoriteListEl];
    lists.forEach((listEl) => {
      if (!listEl) return;
      for (const child of Array.from(listEl.children || [])) {
        if (!child?.classList?.contains("session-row") || child.dataset?.exiting === "1") continue;
        if (child._session) {
          syncRowTimeAndStatus(child, child._session, child._mode, { animateActivation });
        } else {
          const sid = child.dataset?.sessionId || "";
          child.classList.toggle("is-active-conv", Boolean(activeConvId && sid === activeConvId));
        }
      }
    });
    scrollCurrentSessionIntoViewIfChanged();
  }

  function activateSession(session) {
    if (!session?.id) return;
    const title = String(session.title || tr("sessions.untitled", "未命名对话"));
    activeConvId = session.id;
    syncActiveRowHighlights();

    // Persist exact clicked UUID to sidecar before host switches/remounts the sidecar pane
    void requestJson(apiFetch, "/api/sessions/focus", {
      method: "POST",
      body: JSON.stringify({
        conversationId: String(session.id),
        title,
        workspace: String(session.workspace || ""),
      }),
    }).catch(() => {});

    try {
      if (typeof window !== "undefined") {
        window.sidecar?.ui?.toggleConversation?.(String(session.id));
      }
    } catch {
      // Ignore host postMessage error in standalone browser preview
    }

    showFeedback(tr("sessions.switchedNotice", "已发送切换对话指令：{title}", { title }));
    markSessionRead(session, false);
    onSelectConversation?.(session);
  }

  function bindRowActivation(row) {
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.addEventListener("click", (e) => {
      if (e.target && typeof e.target.closest === "function" && e.target.closest("button")) {
        return;
      }
      if (row._session) activateSession(row._session);
    });
    row.addEventListener("keydown", (e) => {
      if (e.target !== row) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (row._session) activateSession(row._session);
      }
    });
  }

  function updateStandardRow(row, session, mode) {
    row._session = session;
    row._mode = mode;
    const title = String(session.title || tr("sessions.untitled", "未命名对话"));
    const isFav = favoriteIds.includes(session.id);

    row.classList.toggle("is-also-favorite", mode === "recent" && isFav);
    syncRowTimeAndStatus(row, session, mode);

    const refs = row._refs;
    if (!refs) return;

    const wsLabel = extractWorkspaceName(
      session.workspace,
      tr("sessions.unknownWorkspace", "全局或未绑定工作区")
    );
    if (refs.folderBadge.title !== wsLabel) refs.folderBadge.title = wsLabel;
    if (refs.folderText.textContent !== wsLabel) refs.folderText.textContent = wsLabel;

    const fullTitle = `${extractWorkspaceName(session.workspace, "")} / ${title}`.replace(/^ \/ /, "");
    if (refs.nameSpan.textContent !== title) refs.nameSpan.textContent = title;
    if (refs.nameSpan.title !== fullTitle) refs.nameSpan.title = fullTitle;

    if (refs.readBtn) {
      const readTitle = tr("sessions.markReadBtn", "标为已读");
      refs.readBtn.title = readTitle;
      refs.readBtn.setAttribute("aria-label", readTitle);
    }

    const copyTitle = tr("sessions.copyIdBtn", "复制会话 ID");
    refs.copyBtn.dataset.copySessionId = session.id;
    refs.copyBtn.title = `${copyTitle} (${session.id.slice(0, 8)})`;
    refs.copyBtn.setAttribute("aria-label", copyTitle);

    const starTitle = isFav
      ? tr("sessions.favRemoveBtn", "移出常用")
      : tr("sessions.favAddBtn", "收藏");
    refs.starBtn.classList.toggle("is-favorited", isFav);
    refs.starBtn.title = starTitle;
    refs.starBtn.setAttribute("aria-label", starTitle);
    if (refs.starSvg) {
      refs.starSvg.setAttribute("fill", isFav ? "currentColor" : "none");
    }
  }

  function createStandardRow(session, mode) {
    const isUnread = mode === "unread";
    const isFav = favoriteIds.includes(session.id);

    const row = document.createElement("div");
    row.className = "session-row";
    row._session = session;
    row._mode = mode;
    bindRowActivation(row);

    const dot = document.createElement("span");
    const folderBadge = createFolderBadge(session.workspace);
    const folderText = folderBadge.querySelector(".session-folder-text") || folderBadge;
    const nameSpan = document.createElement("span");
    nameSpan.className = "session-name";

    const metaGroup = document.createElement("div");
    metaGroup.className = "session-meta-group";
    const timeSpan = document.createElement("span");
    timeSpan.className = "session-time-tag";
    const metaSpan = document.createElement("span");
    const currentSpan = document.createElement("span");
    currentSpan.className = "session-meta-tag is-current";
    currentSpan.hidden = true;
    metaGroup.appendChild(timeSpan);
    metaGroup.appendChild(metaSpan);
    metaGroup.appendChild(currentSpan);

    const actions = document.createElement("div");
    actions.className = "session-row-actions";

    let readBtn = null;
    if (isUnread) {
      readBtn = document.createElement("button");
      readBtn.type = "button";
      readBtn.className = "session-action-btn";
      readBtn.appendChild(createCheckIcon());
      readBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (row._session) markSessionRead(row._session, true);
      });
      actions.appendChild(readBtn);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "session-action-btn";
    copyBtn.appendChild(createCopyIdIcon());
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (row._session) void copySessionId(row._session);
    });
    actions.appendChild(copyBtn);

    const starBtn = document.createElement("button");
    starBtn.type = "button";
    starBtn.className = "session-action-btn";
    const starSvg = createStarIcon(isFav);
    starBtn.appendChild(starSvg);
    starBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (row._session) toggleFavorite(row._session.id);
    });
    actions.appendChild(starBtn);

    row.appendChild(dot);
    row.appendChild(folderBadge);
    row.appendChild(nameSpan);
    row.appendChild(metaGroup);
    row.appendChild(actions);

    row._refs = { dot, folderBadge, folderText, nameSpan, timeSpan, metaSpan, currentSpan, readBtn, copyBtn, starBtn, starSvg };
    updateStandardRow(row, session, mode);
    return row;
  }

  function updateFavoriteRow(row, session, index, total) {
    row._session = session;
    row._mode = "favorite";
    const title = String(session.title || tr("sessions.untitled", "未命名对话"));
    syncRowTimeAndStatus(row, session, "favorite");

    const refs = row._refs;
    if (!refs) return;

    const wsLabel = extractWorkspaceName(
      session.workspace,
      tr("sessions.unknownWorkspace", "全局或未绑定工作区")
    );
    if (refs.folderBadge.title !== wsLabel) refs.folderBadge.title = wsLabel;
    if (refs.folderText.textContent !== wsLabel) refs.folderText.textContent = wsLabel;

    const fullTitle = `${extractWorkspaceName(session.workspace, "")} / ${title}`.replace(/^ \/ /, "");
    if (refs.nameSpan.textContent !== title) refs.nameSpan.textContent = title;
    if (refs.nameSpan.title !== fullTitle) refs.nameSpan.title = fullTitle;

    if (refs.handle) {
      refs.handle.title = tr("sessions.dragHint", "可上移 / 下移调整顺序");
    }

    const copyTitle = tr("sessions.copyIdBtn", "复制会话 ID");
    refs.copyBtn.dataset.copySessionId = session.id;
    refs.copyBtn.title = `${copyTitle} (${session.id.slice(0, 8)})`;
    refs.copyBtn.setAttribute("aria-label", copyTitle);

    const upTitle = tr("sessions.moveUp", "上移");
    refs.upBtn.title = upTitle;
    refs.upBtn.setAttribute("aria-label", upTitle);
    refs.upBtn.disabled = index === 0;

    const downTitle = tr("sessions.moveDown", "下移");
    refs.downBtn.title = downTitle;
    refs.downBtn.setAttribute("aria-label", downTitle);
    refs.downBtn.disabled = index === total - 1;

    if (refs.removeBtn) {
      const removeTitle = tr("sessions.favRemoveBtn", "移出常用");
      refs.removeBtn.title = removeTitle;
      refs.removeBtn.setAttribute("aria-label", removeTitle);
    }
  }

  function createFavoriteRow(session, index, total) {
    const row = document.createElement("div");
    row.className = "session-row";
    row.draggable = true;
    row._session = session;
    row._mode = "favorite";
    bindRowActivation(row);

    const handle = document.createElement("span");
    handle.className = "session-drag-handle";
    handle.title = tr("sessions.dragHint", "可上移 / 下移调整顺序");
    handle.appendChild(createDragHandleIcon());

    const folderBadge = createFolderBadge(session.workspace);
    const folderText = folderBadge.querySelector(".session-folder-text") || folderBadge;

    const nameSpan = document.createElement("span");
    nameSpan.className = "session-name";

    const metaGroup = document.createElement("div");
    metaGroup.className = "session-meta-group";
    const timeSpan = document.createElement("span");
    timeSpan.className = "session-time-tag";
    const metaSpan = document.createElement("span");
    const currentSpan = document.createElement("span");
    currentSpan.className = "session-meta-tag is-current";
    currentSpan.hidden = true;
    metaGroup.appendChild(timeSpan);
    metaGroup.appendChild(metaSpan);
    metaGroup.appendChild(currentSpan);

    const actions = document.createElement("div");
    actions.className = "session-row-actions";

    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "session-action-btn";
    upBtn.title = tr("sessions.moveUp", "上移");
    upBtn.setAttribute("aria-label", tr("sessions.moveUp", "上移"));
    upBtn.appendChild(createArrowIcon("up"));
    upBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (row._session) moveFavorite(row._session.id, -1);
    });

    const downBtn = document.createElement("button");
    downBtn.type = "button";
    downBtn.className = "session-action-btn";
    downBtn.title = tr("sessions.moveDown", "下移");
    downBtn.setAttribute("aria-label", tr("sessions.moveDown", "下移"));
    downBtn.appendChild(createArrowIcon("down"));
    downBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (row._session) moveFavorite(row._session.id, 1);
    });

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "session-action-btn";
    removeBtn.title = tr("sessions.favRemoveBtn", "移出常用");
    removeBtn.setAttribute("aria-label", tr("sessions.favRemoveBtn", "移出常用"));
    removeBtn.appendChild(createCloseIcon());
    removeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (row._session) toggleFavorite(row._session.id);
    });

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "session-action-btn";
    copyBtn.appendChild(createCopyIdIcon());
    copyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (row._session) void copySessionId(row._session);
    });

    actions.appendChild(copyBtn);
    actions.appendChild(upBtn);
    actions.appendChild(downBtn);
    actions.appendChild(removeBtn);

    row.addEventListener("dragstart", (e) => {
      const sid = row._session?.id;
      if (!sid) return;
      dragSourceId = sid;
      isDragging = true;
      row.classList.add("is-dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", sid);
      }
    });

    row.addEventListener("dragover", (e) => {
      e.preventDefault();
      const sid = row._session?.id;
      if (dragSourceId && sid && dragSourceId !== sid) {
        row.classList.add("is-drag-over");
      }
    });

    row.addEventListener("dragleave", () => {
      row.classList.remove("is-drag-over");
    });

    row.addEventListener("drop", (e) => {
      e.preventDefault();
      row.classList.remove("is-drag-over");
      isDragging = false;
      const targetId = row._session?.id;
      if (!dragSourceId || !targetId || dragSourceId === targetId) return;
      const fromIdx = favoriteIds.indexOf(dragSourceId);
      const toIdx = favoriteIds.indexOf(targetId);
      dragSourceId = null;
      if (fromIdx < 0 || toIdx < 0) return;
      const next = [...favoriteIds];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      syncFavorites(next);
    });

    row.addEventListener("dragend", () => {
      isDragging = false;
      dragSourceId = null;
      favoriteListEl?.querySelectorAll(".session-row").forEach((el) => {
        el.classList.remove("is-dragging", "is-drag-over");
      });
    });

    row.appendChild(handle);
    row.appendChild(folderBadge);
    row.appendChild(nameSpan);
    row.appendChild(metaGroup);
    row.appendChild(actions);

    row._refs = { handle, folderBadge, folderText, nameSpan, timeSpan, metaSpan, currentSpan, copyBtn, upBtn, downBtn, removeBtn };
    updateFavoriteRow(row, session, index, total);
    return row;
  }

  function renderEmptyTip(container, text) {
    const tip = document.createElement("div");
    tip.className = "session-empty-tip";
    tip.textContent = text;
    container.appendChild(tip);
  }

  function renderFavoriteAddMenu(lookup, { force = false } = {}) {
    if (!favoriteAddDropdown) return;

    const candidates = [];
    const seen = new Set();
    const pools = [
      ...(Array.isArray(hubData.allSelectable) ? hubData.allSelectable : []),
      ...(Array.isArray(hubData.active) ? hubData.active : []),
      ...(Array.isArray(hubData.unread) ? hubData.unread : []),
      ...(Array.isArray(hubData.recent) ? hubData.recent : []),
    ];
    pools.forEach((item) => {
      if (!item?.id || seen.has(item.id) || favoriteIds.includes(item.id)) return;
      seen.add(item.id);
      candidates.push(lookup.get(item.id) || item);
    });

    const sig = candidates.map((c) => `${c.id}:${c.title || ""}:${c.workspace || ""}`).join("|");
    if (!force && !favoriteAddDropdown.hidden && sig === lastAddMenuSig) {
      return;
    }
    lastAddMenuSig = sig;
    favoriteAddDropdown.innerHTML = "";

    if (candidates.length === 0) {
      const empty = document.createElement("div");
      empty.className = "favorite-add-empty";
      empty.textContent = tr("sessions.allInFavorites", "近期会话均已加入常用列表");
      favoriteAddDropdown.appendChild(empty);
      return;
    }

    candidates.forEach((session) => {
      const opt = document.createElement("button");
      opt.type = "button";
      opt.className = "favorite-add-option";
      opt.setAttribute("role", "option");

      const folderBadge = createFolderBadge(session.workspace);
      const nameSpan = document.createElement("span");
      nameSpan.className = "session-name";
      nameSpan.textContent = String(session.title || tr("sessions.untitled", "未命名对话"));

      opt.appendChild(folderBadge);
      opt.appendChild(nameSpan);
      opt.addEventListener("click", (e) => {
        e.stopPropagation();
        setAddMenuOpen(false);
        toggleFavorite(session.id);
      });

      favoriteAddDropdown.appendChild(opt);
    });
  }

  function setAddMenuOpen(open) {
    if (!favoriteAddWrap || !favoriteAddBtn || !favoriteAddDropdown) return;
    if (open) {
      renderFavoriteAddMenu(buildSessionLookup(), { force: true });
    }
    favoriteAddDropdown.hidden = !open;
    favoriteAddWrap.classList.toggle("is-open", open);
    favoriteAddBtn.setAttribute("aria-expanded", String(open));
  }

  function reconcileList(containerEl, items, { emptyText, createRow, updateRow }) {
    if (!containerEl) return;

    const animateChanges = hasRenderedOnce && isSoftAnimationEnabled();

    if (!items || items.length === 0) {
      const children = Array.from(containerEl.children || []);
      const existingTip = children.find((el) => el?.classList?.contains("session-empty-tip"));
      const liveRows = children.filter(
        (el) => el?.classList?.contains("session-row") && el.dataset?.exiting !== "1"
      );
      if (animateChanges && liveRows.length > 0) {
        liveRows.forEach((row) => scheduleRowExit(row));
        if (!existingTip) {
          renderEmptyTip(containerEl, emptyText);
        } else if (existingTip.textContent !== emptyText) {
          existingTip.textContent = emptyText;
        }
        return;
      }
      containerEl.innerHTML = "";
      if (existingTip) {
        if (existingTip.textContent !== emptyText) existingTip.textContent = emptyText;
        containerEl.appendChild(existingTip);
      } else {
        renderEmptyTip(containerEl, emptyText);
      }
      return;
    }

    const existingRows = new Map();
    const prevTopMap = new Map();

    for (const child of Array.from(containerEl.children || [])) {
      if (child?.classList?.contains("session-empty-tip")) {
        child.remove();
        continue;
      }
      if (!child?.classList?.contains("session-row") || child.dataset?.exiting === "1") continue;
      const sid = child.dataset?.sessionId || child._session?.id;
      if (sid && !existingRows.has(sid)) {
        existingRows.set(sid, child);
        if (animateChanges && typeof child.getBoundingClientRect === "function") {
          const rect = child.getBoundingClientRect();
          if (rect && rect.height > 0) prevTopMap.set(child, rect.top);
        }
      } else {
        child.remove();
      }
    }

    const desiredRows = [];
    const claimed = new Set();
    const seenIds = new Set();

    items.forEach((item, idx) => {
      const sid = item?.id ? String(item.id) : "";
      if (sid && seenIds.has(sid)) return;
      if (sid) seenIds.add(sid);

      const reused = sid ? existingRows.get(sid) : null;
      if (reused && !claimed.has(reused)) {
        claimed.add(reused);
        updateRow(reused, item, idx, items.length);
        desiredRows.push(reused);
      } else {
        const created = createRow(item, idx, items.length);
        if (animateChanges) markRowEntering(created);
        desiredRows.push(created);
      }
    });

    for (const row of existingRows.values()) {
      if (!claimed.has(row)) {
        if (animateChanges) scheduleRowExit(row);
        else row.remove();
      }
    }

    const liveRows = Array.from(containerEl.children || []).filter(
      (el) => el?.classList?.contains("session-row") && el.dataset?.exiting !== "1"
    );
    const sameOrder =
      liveRows.length === desiredRows.length &&
      liveRows.every((el, idx) => el === desiredRows[idx]);

    if (!sameOrder) {
      if (typeof containerEl.insertBefore === "function") {
        let cursor = 0;
        desiredRows.forEach((row) => {
          const children = Array.from(containerEl.children || []);
          let refNode = null;
          let matchedAtCursor = false;
          let seenLive = 0;
          for (let i = 0; i < children.length; i += 1) {
            const ch = children[i];
            if (ch?.dataset?.exiting === "1") continue;
            if (seenLive === cursor) {
              if (ch === row) matchedAtCursor = true;
              else refNode = ch;
              break;
            }
            seenLive += 1;
          }
          if (!matchedAtCursor) {
            containerEl.insertBefore(row, refNode);
          }
          cursor += 1;
        });
      } else {
        liveRows.forEach((el) => el.remove());
        desiredRows.forEach((row) => containerEl.appendChild(row));
      }
    }

    if (animateChanges && prevTopMap.size > 0) {
      const flipTargets = [];
      desiredRows.forEach((row) => {
        const prevTop = prevTopMap.get(row);
        if (prevTop === undefined || typeof row.getBoundingClientRect !== "function") return;
        const nextRect = row.getBoundingClientRect();
        if (!nextRect || nextRect.height <= 0) return;
        const deltaY = prevTop - nextRect.top;
        if (Math.abs(deltaY) >= 2 && Math.abs(deltaY) <= 260) {
          flipTargets.push({ row, deltaY });
        }
      });
      if (flipTargets.length > 0) {
        flipTargets.forEach(({ row, deltaY }) => {
          row.style.transition = "none";
          row.style.transform = `translate3d(0, ${deltaY.toFixed(1)}px, 0)`;
        });
        if (typeof containerEl.offsetHeight === "number") {
          void containerEl.offsetHeight;
        }
        requestAnimationFrame(() => {
          flipTargets.forEach(({ row }) => {
            row.style.transition = "";
            row.style.transform = "";
          });
        });
      }
    }
  }

  function renderAll() {
    if (!activeListEl || !unreadListEl || !recentListEl || !favoriteListEl) return;
    const lookup = buildSessionLookup();

    const activeItems = sortByModifiedDesc(Array.isArray(hubData.active) ? hubData.active : []);
    const unreadItems = sortByModifiedDesc(
      (Array.isArray(hubData.unread) ? hubData.unread : []).filter((s) => {
        const seenMs = locallyReadModifiedMs.get(s.id);
        return !(seenMs && Number(s.modifiedMs || 0) <= seenMs);
      })
    );
    const rawRecent = Array.isArray(hubData.recent) ? [...hubData.recent] : [];
    if (activeConvId && !rawRecent.some((s) => s && s.id === activeConvId)) {
      const activeFallback = lookup.get(activeConvId);
      if (activeFallback) {
        rawRecent.push(activeFallback);
      }
    }
    const recentItems = sortByModifiedDesc(rawRecent);
    const favoriteItems = favoriteIds
      .map((id) => lookup.get(id) || { id, title: id.slice(0, 8), workspace: "", modifiedMs: 0 })
      .filter(Boolean);

    if (activeCountEl) activeCountEl.textContent = String(activeItems.length);
    if (unreadCountEl) unreadCountEl.textContent = String(unreadItems.length);
    if (recentCountEl) recentCountEl.textContent = String(recentItems.length);
    if (favoriteCountEl) favoriteCountEl.textContent = String(favoriteItems.length);
    if (minimalActiveUnreadCountEl) {
      minimalActiveUnreadCountEl.textContent = String(activeItems.length + unreadItems.length);
    }
    if (sessionsColLeftEl) {
      sessionsColLeftEl.classList.toggle("has-active", activeItems.length > 0);
      sessionsColLeftEl.classList.toggle("has-unread", unreadItems.length > 0);
    }
    if (sessionsColRightEl) {
      const hasUniqueRecent = recentItems.some((s) => s && !favoriteIds.includes(s.id));
      sessionsColRightEl.classList.toggle("has-favorites", favoriteItems.length > 0);
      sessionsColRightEl.classList.toggle("has-recent", recentItems.length > 0);
      sessionsColRightEl.classList.toggle("has-unique-recent", hasUniqueRecent);
    }
    activeListEl.classList.toggle("is-empty", activeItems.length === 0);
    unreadListEl.classList.toggle("is-empty", unreadItems.length === 0);
    recentListEl.classList.toggle("is-empty", recentItems.length === 0);
    favoriteListEl.classList.toggle("is-empty", favoriteItems.length === 0);

    reconcileList(activeListEl, activeItems, {
      emptyText: tr("sessions.emptyActive", "暂无运行中会话"),
      createRow: (s) => createStandardRow(s, "active"),
      updateRow: (row, s) => updateStandardRow(row, s, "active"),
    });

    reconcileList(unreadListEl, unreadItems, {
      emptyText: tr("sessions.emptyUnread", "暂无未读完成会话"),
      createRow: (s) => createStandardRow(s, "unread"),
      updateRow: (row, s) => updateStandardRow(row, s, "unread"),
    });

    reconcileList(recentListEl, recentItems, {
      emptyText: tr("sessions.emptyRecent", "暂无最近对话记录"),
      createRow: (s) => createStandardRow(s, "recent"),
      updateRow: (row, s) => updateStandardRow(row, s, "recent"),
    });

    if (!isDragging) {
      reconcileList(favoriteListEl, favoriteItems, {
        emptyText: tr("sessions.emptyFavorites", "点击“加入”固定常用会话"),
        createRow: (s, idx, total) => createFavoriteRow(s, idx, total),
        updateRow: (row, s, idx, total) => updateFavoriteRow(row, s, idx, total),
      });
    }

    hasRenderedOnce = true;
    scrollCurrentSessionIntoViewIfChanged();
    renderFavoriteAddMenu(lookup);
  }

  if (favoriteAddWrap && favoriteAddBtn && favoriteAddDropdown) {
    const onAddBtnClick = (e) => {
      e.stopPropagation();
      setAddMenuOpen(favoriteAddDropdown.hidden);
    };
    const onDocClick = (e) => {
      if (!favoriteAddWrap.contains(e.target)) {
        setAddMenuOpen(false);
      }
    };
    const onDocKeyDown = (e) => {
      if (e.key === "Escape" && !favoriteAddDropdown.hidden) {
        setAddMenuOpen(false);
        favoriteAddBtn.focus();
      }
    };

    favoriteAddBtn.addEventListener("click", onAddBtnClick);
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onDocKeyDown);
    cleanups.push(() => favoriteAddBtn.removeEventListener("click", onAddBtnClick));
    cleanups.push(() => document.removeEventListener("click", onDocClick));
    cleanups.push(() => document.removeEventListener("keydown", onDocKeyDown));
  }

  // ========== Full-Text Session Search Modal (Commands / Code / Dialogue) ==========
  function appendHighlightedText(parentEl, rawText, queryStr, { regex = false, caseSensitive = false } = {}) {
    const text = String(rawText || "");
    const q = String(queryStr || "").trim();
    if (!q) {
      parentEl.appendChild(document.createTextNode(text));
      return;
    }
    let re = null;
    try {
      const src = regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      re = new RegExp(src, caseSensitive ? "g" : "gi");
    } catch {
      parentEl.appendChild(document.createTextNode(text));
      return;
    }
    let lastIndex = 0;
    let count = 0;
    let m;
    while ((m = re.exec(text)) !== null && count < 40) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (m.index > lastIndex) {
        parentEl.appendChild(document.createTextNode(text.slice(lastIndex, m.index)));
      }
      const mark = document.createElement("mark");
      mark.className = "ss-hl";
      mark.textContent = m[0];
      parentEl.appendChild(mark);
      lastIndex = m.index + m[0].length;
      count += 1;
    }
    if (lastIndex < text.length) {
      parentEl.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function formatSearchHitTime(ms) {
    const ts = Number(ms);
    if (!Number.isFinite(ts) || ts <= 0) return "";
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function syncSearchFilterDom() {
    ssScopeTabs.forEach((btn) => {
      const cur = btn.getAttribute("data-ss-scope") === ssState.scope;
      btn.classList.toggle("is-active", cur);
      btn.setAttribute("aria-selected", String(cur));
    });
    ssTargetTabs.forEach((btn) => {
      const cur = btn.getAttribute("data-ss-target") === ssState.targetMode;
      btn.classList.toggle("is-active", cur);
      btn.setAttribute("aria-selected", String(cur));
    });
    if (ssCaseBtn) {
      ssCaseBtn.classList.toggle("is-active", ssState.caseSensitive);
      ssCaseBtn.setAttribute("aria-pressed", String(ssState.caseSensitive));
    }
    if (ssRegexBtn) {
      ssRegexBtn.classList.toggle("is-active", ssState.regex);
      ssRegexBtn.setAttribute("aria-pressed", String(ssState.regex));
    }
  }

  function renderSearchEmpty(text, isError = false) {
    if (!ssResultsList) return;
    ssResultsList.textContent = "";
    const el = document.createElement("div");
    el.className = `ss-empty-state${isError ? " is-error" : ""}`;
    el.textContent = text;
    ssResultsList.appendChild(el);
  }

  function renderSearchResults(data) {
    if (!ssResultsList) return;
    const hits = Array.isArray(data?.hits) ? data.hits : [];
    const searched = Number(data?.searchedConversations || 0);
    const matched = Number(data?.matchedConversations || 0);

    if (ssStatusBar) {
      if (ssState.query) {
        ssStatusBar.textContent = tr(
          "search.statusResult",
          "检索 {searched} 个会话 · 命中 {matched} 个会话 / {total} 条",
          { searched, matched, total: hits.length },
        );
      } else {
        ssStatusBar.textContent = tr(
          "search.statusBrowse",
          "最近 {total} 条{kind}（检索 {searched} 个会话，输入关键字可即时筛选）",
          {
            total: hits.length,
            kind:
              ssState.scope === "commands"
                ? tr("search.scopeCommands", "历史命令")
                : tr("search.scopeCode", "代码块"),
            searched,
          },
        );
      }
    }

    if (hits.length === 0) {
      renderSearchEmpty(tr("search.noHits", "未找到匹配的历史记录"));
      return;
    }

    ssResultsList.textContent = "";
    const kindLabels = {
      command: tr("search.kindCommand", "命令"),
      code: tr("search.kindCode", "代码"),
      dialogue: tr("search.kindDialogue", "对话"),
      tool: tr("search.kindTool", "工具"),
    };

    hits.forEach((hit) => {
      const card = document.createElement("article");
      card.className = `ss-hit-card is-${hit.kind || "dialogue"}`;

      const topRow = document.createElement("div");
      topRow.className = "ss-hit-header";

      const metaLeft = document.createElement("div");
      metaLeft.className = "ss-hit-meta";

      const kindPill = document.createElement("span");
      kindPill.className = `ss-kind-pill is-${hit.kind || "dialogue"}`;
      const baseKindLabel = kindLabels[hit.kind] || hit.role || "对话";
      kindPill.textContent =
        hit.kind === "code" && hit.meta && hit.meta !== "code"
          ? `${baseKindLabel} · ${hit.meta}`
          : hit.kind === "command" && hit.meta && hit.meta !== "run_command"
            ? `${baseKindLabel} · ${hit.meta}`
            : baseKindLabel;
      metaLeft.appendChild(kindPill);

      const titleSpan = document.createElement("span");
      titleSpan.className = "ss-hit-title";
      titleSpan.textContent = hit.title || hit.shortId || tr("sessions.untitled", "未命名对话");
      titleSpan.title = `${hit.title || hit.id} (${hit.id})`;
      metaLeft.appendChild(titleSpan);

      if (hit.workspace) {
        const wsSpan = document.createElement("span");
        wsSpan.className = "ss-hit-ws";
        wsSpan.textContent = extractWorkspaceName(hit.workspace, "");
        if (wsSpan.textContent) metaLeft.appendChild(wsSpan);
      }

      const timeStr = formatSearchHitTime(hit.createdAtMs);
      if (timeStr) {
        const timeSpan = document.createElement("span");
        timeSpan.className = "ss-hit-time is-mono";
        timeSpan.textContent = timeStr;
        metaLeft.appendChild(timeSpan);
      }

      const actions = document.createElement("div");
      actions.className = "ss-hit-actions";

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "ss-action-btn";
      copyBtn.textContent =
        hit.kind === "command"
          ? tr("search.copyCmd", "复制命令")
          : hit.kind === "code"
            ? tr("search.copyCode", "复制代码")
            : tr("search.copyText", "复制");
      copyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void copyPlainText(
          hit.copyText || hit.preview || hit.snippet || "",
          tr("search.copiedNotice", "已复制到剪贴板"),
          tr("search.copyFailed", "复制失败"),
        );
      });

      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "ss-action-btn is-primary";
      jumpBtn.textContent = tr("search.openConv", "跳转会话");
      jumpBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeSearchModal();
        activateSession({ id: hit.id, title: hit.title, workspace: hit.workspace });
      });

      const idBtn = document.createElement("button");
      idBtn.type = "button";
      idBtn.className = "ss-action-btn";
      idBtn.textContent = "ID";
      idBtn.title = tr("sessions.copyIdBtn", "复制会话 ID");
      idBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void copySessionId({ id: hit.id });
      });

      actions.appendChild(copyBtn);
      actions.appendChild(jumpBtn);
      actions.appendChild(idBtn);

      topRow.appendChild(metaLeft);
      topRow.appendChild(actions);
      card.appendChild(topRow);

      const isCodeLike = hit.kind === "command" || hit.kind === "code";
      const bodyEl = document.createElement(isCodeLike ? "pre" : "div");
      bodyEl.className = isCodeLike ? "ss-hit-code is-mono" : "ss-hit-text";
      appendHighlightedText(bodyEl, hit.preview || hit.snippet || "", ssState.query, {
        regex: ssState.regex,
        caseSensitive: ssState.caseSensitive,
      });
      card.appendChild(bodyEl);

      ssResultsList.appendChild(card);
    });
  }

  async function executeSessionSearch() {
    if (!ssState.open || destroyed) return;
    syncSearchFilterDom();
    const q = ssState.query.trim();
    const canBrowseEmpty = ssState.scope === "commands" || ssState.scope === "code";
    if (!q && !canBrowseEmpty) {
      if (ssStatusBar) {
        ssStatusBar.textContent = tr(
          "search.idleHint",
          "输入关键词搜索全部历史对话、命令与代码块，或点击「历史命令 / 代码块」直接浏览最近记录",
        );
      }
      renderSearchEmpty(tr("search.startTyping", "输入关键词开始全会话搜索…"));
      return;
    }

    const seq = ++ssState.fetchSeq;
    if (ssStatusBar) ssStatusBar.textContent = tr("search.searching", "正在检索本地会话记录…");
    renderSearchEmpty(tr("search.searching", "正在检索本地会话记录…"));

    try {
      const qs = new URLSearchParams({
        q,
        scope: ssState.scope,
        regex: ssState.regex ? "1" : "0",
        caseSensitive: ssState.caseSensitive ? "1" : "0",
        limit: "50",
        maxPerConv: "6",
      });
      if (ssState.targetMode === "current" && activeConvId) {
        qs.set("convId", activeConvId);
      }
      const data = await requestJson(apiFetch, `/api/sessions/search?${qs.toString()}`, { method: "GET" });
      if (destroyed || !ssState.open || seq !== ssState.fetchSeq) return;
      if (data?.ok === false) {
        throw new Error(data.error || tr("search.failed", "搜索失败"));
      }
      ssState.lastData = data;
      renderSearchResults(data);
      if (ssResultsWrap) ssResultsWrap.scrollTop = 0;
    } catch (err) {
      if (destroyed || !ssState.open || seq !== ssState.fetchSeq) return;
      const msg = err?.message || tr("search.failed", "搜索失败");
      if (ssStatusBar) ssStatusBar.textContent = msg;
      renderSearchEmpty(msg, true);
    }
  }

  function scheduleSessionSearch(immediate = false) {
    if (ssState.debounceTimer) {
      clearTimeout(ssState.debounceTimer);
      ssState.debounceTimer = null;
    }
    if (immediate) {
      void executeSessionSearch();
      return;
    }
    ssState.debounceTimer = setTimeout(() => {
      ssState.debounceTimer = null;
      void executeSessionSearch();
    }, 220);
  }

  function openSearchModal(initialScope) {
    if (!ssModal) return;
    if (initialScope) ssState.scope = initialScope;
    ssState.open = true;
    ssModal.hidden = false;
    syncSearchFilterDom();
    if (ssQueryInput) {
      ssQueryInput.value = ssState.query;
      ssQueryInput.focus();
      ssQueryInput.select();
    }
    scheduleSessionSearch(true);
  }

  function closeSearchModal() {
    if (!ssModal || !ssState.open) return;
    ssState.open = false;
    ssState.fetchSeq += 1;
    if (ssState.debounceTimer) {
      clearTimeout(ssState.debounceTimer);
      ssState.debounceTimer = null;
    }
    ssModal.hidden = true;
  }

  if (globalSearchBtn) {
    const onOpenSearch = () => openSearchModal();
    globalSearchBtn.addEventListener("click", onOpenSearch);
    cleanups.push(() => globalSearchBtn.removeEventListener("click", onOpenSearch));
  }

  ssCloseEls.forEach((el) => {
    const onCloseSearch = () => closeSearchModal();
    el.addEventListener("click", onCloseSearch);
    cleanups.push(() => el.removeEventListener("click", onCloseSearch));
  });

  if (ssQueryInput) {
    const onInput = () => {
      ssState.query = ssQueryInput.value || "";
      scheduleSessionSearch(false);
    };
    const onInputKeyDown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        ssState.query = ssQueryInput.value || "";
        scheduleSessionSearch(true);
      }
    };
    ssQueryInput.addEventListener("input", onInput);
    ssQueryInput.addEventListener("keydown", onInputKeyDown);
    cleanups.push(() => ssQueryInput.removeEventListener("input", onInput));
    cleanups.push(() => ssQueryInput.removeEventListener("keydown", onInputKeyDown));
  }

  if (ssSubmitBtn) {
    const onSubmit = () => {
      if (ssQueryInput) ssState.query = ssQueryInput.value || "";
      scheduleSessionSearch(true);
    };
    ssSubmitBtn.addEventListener("click", onSubmit);
    cleanups.push(() => ssSubmitBtn.removeEventListener("click", onSubmit));
  }

  if (ssCaseBtn) {
    const onCase = () => {
      ssState.caseSensitive = !ssState.caseSensitive;
      syncSearchFilterDom();
      scheduleSessionSearch(true);
    };
    ssCaseBtn.addEventListener("click", onCase);
    cleanups.push(() => ssCaseBtn.removeEventListener("click", onCase));
  }

  if (ssRegexBtn) {
    const onRegex = () => {
      ssState.regex = !ssState.regex;
      syncSearchFilterDom();
      scheduleSessionSearch(true);
    };
    ssRegexBtn.addEventListener("click", onRegex);
    cleanups.push(() => ssRegexBtn.removeEventListener("click", onRegex));
  }

  ssScopeTabs.forEach((btn) => {
    const onScope = () => {
      const next = btn.getAttribute("data-ss-scope");
      if (!next || next === ssState.scope) return;
      ssState.scope = next;
      syncSearchFilterDom();
      scheduleSessionSearch(true);
    };
    btn.addEventListener("click", onScope);
    cleanups.push(() => btn.removeEventListener("click", onScope));
  });

  ssTargetTabs.forEach((btn) => {
    const onTarget = () => {
      const next = btn.getAttribute("data-ss-target");
      if (!next || next === ssState.targetMode) return;
      ssState.targetMode = next;
      syncSearchFilterDom();
      scheduleSessionSearch(true);
    };
    btn.addEventListener("click", onTarget);
    cleanups.push(() => btn.removeEventListener("click", onTarget));
  });

  const onGlobalSearchKeyDown = (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key || "").toLowerCase() === "k") {
      e.preventDefault();
      if (ssState.open) closeSearchModal();
      else openSearchModal();
      return;
    }
    if (e.key === "Escape" && ssState.open) {
      e.stopImmediatePropagation?.();
      closeSearchModal();
    }
  };
  document.addEventListener("keydown", onGlobalSearchKeyDown, true);
  cleanups.push(() => document.removeEventListener("keydown", onGlobalSearchKeyDown, true));

  renderAll();

  return {
    update(sessionsHub, nextActiveConvId) {
      if (typeof nextActiveConvId === "string") {
        activeConvId = nextActiveConvId;
      }
      if (sessionsHub && typeof sessionsHub === "object") {
        hubData = {
          active: Array.isArray(sessionsHub.active) ? sessionsHub.active : [],
          unread: Array.isArray(sessionsHub.unread) ? sessionsHub.unread : [],
          recent: Array.isArray(sessionsHub.recent) ? sessionsHub.recent : [],
          favorites: Array.isArray(sessionsHub.favorites) ? sessionsHub.favorites : [],
          allSelectable: Array.isArray(sessionsHub.allSelectable) ? sessionsHub.allSelectable : [],
        };
        [
          ...hubData.active,
          ...hubData.unread,
          ...hubData.recent,
          ...hubData.favorites,
          ...hubData.allSelectable,
        ].forEach((item) => {
          if (item?.id && item?.title && item.title !== item.id.slice(0, 8)) {
            knownTitleMap.set(String(item.id), String(item.title));
          }
        });
        if (favoritesInFlight === 0) {
          favoriteIds = hubData.favorites.map((s) => String(s.id)).filter(Boolean);
        }

        // Prune local optimistic read entries once backend caught up
        const unreadIdSet = new Set(hubData.unread.map((s) => s.id));
        for (const id of locallyReadModifiedMs.keys()) {
          if (!unreadIdSet.has(id)) {
            locallyReadModifiedMs.delete(id);
          }
        }
      }
      renderAll();
    },
    setTranslator(nextT) {
      translator = nextT;
      renderAll();
      if (ssState.open && ssState.lastData) {
        renderSearchResults(ssState.lastData);
      }
    },
    destroy() {
      destroyed = true;
      closeSearchModal();
      if (feedbackTimer) {
        clearTimeout(feedbackTimer);
        feedbackTimer = null;
      }
      rowTransitionTimers.forEach((id) => clearTimeout(id));
      rowTransitionTimers.clear();
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
  };
}
