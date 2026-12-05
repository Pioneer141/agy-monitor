/**
 * Bottom runtime telemetry bar: generation speed (tok/s) and latest upstream model ID
 * with baseline comparison badge (no fabricated 5h quota pool estimator).
 */

function translate(tFn, key, zhFallback, enFallback, vars) {
  let raw = typeof tFn === "function" ? tFn(key, vars) : "";
  if (!raw || raw === key) {
    const lang = typeof tFn?.getLang === "function" ? tFn.getLang() : "zh-CN";
    raw = lang === "en" ? (enFallback ?? zhFallback) : zhFallback;
  }
  if (!vars) return raw;
  return String(raw).replace(/\{\{?(\w+)\}?\}/g, (_, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ""
  );
}

function formatSessionLabel(contextInfo, tr) {
  const title = typeof contextInfo?.activeConvTitle === "string" ? contextInfo.activeConvTitle.trim() : "";
  const id = typeof contextInfo?.activeConvId === "string" ? contextInfo.activeConvId.trim() : "";
  const rawName = title || (id ? id.slice(0, 8) : "");
  if (!rawName) return "";
  const shortName = rawName.length > 22 ? `${rawName.slice(0, 21)}…` : rawName;
  return contextInfo?.followLatest === false
    ? tr("runtime.lockedSessionTag", "已锁定 {title}", "Locked {title}", { title: shortName })
    : tr("runtime.followSessionTag", "跟随 {title}", "Following {title}", { title: shortName });
}

function renderSubSegments(el, segments) {
  if (!el) return;
  const fullText = segments.map((seg) => seg.text).join(" · ");
  el.textContent = "";
  segments.forEach((seg, idx) => {
    if (idx > 0) {
      const sep = document.createElement("span");
      sep.textContent = " · ";
      el.appendChild(sep);
    }
    const span = document.createElement("span");
    if (seg.highlight) {
      span.className =
        seg.tone === "model"
          ? "telemetry-sub-highlight is-model-tone"
          : "telemetry-sub-highlight is-speed-tone";
    }
    span.textContent = seg.text;
    el.appendChild(span);
  });
  el.title = fullText;
}

async function copyTextFallback(text) {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body?.appendChild?.(ta);
      ta.select?.();
      const ok = Boolean(document.execCommand?.("copy"));
      ta.remove?.();
      return ok;
    }
  } catch {
    // ignore
  }
  return false;
}

function formatTokensCompact(tokens) {
  const n = Math.max(0, Number(tokens) || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/**
 * Mounts the 2-column runtime telemetry bar onto #runtimeTelemetryRow DOM nodes
 * plus the zero-invasive #idleCacheGuardBanner for long-idle large contexts.
 */
export function createRuntimeBar({ t, onToast } = {}) {
  const speedDot = document.getElementById("telemetrySpeedDot");
  const speedNumEl = document.getElementById("telemetrySpeedNum");
  const speedSubEl = document.getElementById("telemetrySpeedSub");

  const upstreamBadgeEl = document.getElementById("telemetryUpstreamBadge");
  const upstreamModelEl = document.getElementById("telemetryUpstreamModel");
  const upstreamSubEl = document.getElementById("telemetryUpstreamSub");

  const idleBannerEl = document.getElementById("idleCacheGuardBanner");
  const idleTextEl = document.getElementById("idleCacheGuardText");
  const idleCompactBtn = document.getElementById("idleCacheCompactBtn");
  const idleHandoffBtn = document.getElementById("idleCacheHandoffBtn");
  const idleDismissBtn = document.getElementById("idleCacheDismissBtn");

  let translator = t;
  let lastTelemetry = null;
  let lastContext = {};
  let dismissedKey = "";
  const cleanups = [];

  const tr = (key, zh, en, vars) => translate(translator, key, zh, en, vars);

  const renderSpeed = (telemetry, contextInfo) => {
    const latest = telemetry?.latestTokPerSec;
    const avg = telemetry?.avgTokPerSec;
    const source = telemetry?.speedSource;

    const hasLatest = typeof latest === "number" && Number.isFinite(latest) && latest > 0;
    if (speedDot) {
      speedDot.classList.toggle("is-idle", !hasLatest);
    }
    if (speedNumEl) {
      speedNumEl.textContent = hasLatest ? latest.toFixed(1) : "--";
    }
    if (speedSubEl) {
      const sessionTag = formatSessionLabel(contextInfo, tr);
      if (!hasLatest) {
        const waitingText = sessionTag
          ? `${tr("runtime.speedSampling", "等待首轮流式输出采样", "Waiting for streamed step sample")} · ${sessionTag}`
          : tr("runtime.speedSampling", "等待首轮流式输出采样", "Waiting for streamed step sample");
        speedSubEl.textContent = waitingText;
        speedSubEl.title = waitingText;
        return;
      }
      const sourceLabel =
        source === "conv_db_exact"
          ? tr("runtime.speedSourceExact", "会话精确耗时", "Exact turn timing")
          : source === "tool_step_e2e_est"
            ? tr("runtime.speedSourceTool", "工具步端到端参考", "Tool-step e2e est.")
            : tr("runtime.speedSourceRecent", "最近响应估算", "Recent step est.");
      const hasAvg = typeof avg === "number" && Number.isFinite(avg) && avg > 0;
      const segments = [{ text: sourceLabel, highlight: false }];
      if (hasAvg) {
        segments.push({
          text: tr("runtime.speedAvgOnly", "均值 {avg}", "Avg {avg}", { avg: avg.toFixed(1) }),
          highlight: true,
          tone: "speed",
        });
      }
      if (sessionTag) {
        segments.push({ text: sessionTag, highlight: false });
      }
      renderSubSegments(speedSubEl, segments);
    }
  };

  const renderUpstream = (telemetry) => {
    const modelId = telemetry?.upstreamModelId || "";
    const status = telemetry?.upstreamModelStatus || (modelId ? "no_baseline" : "unreported");
    const source = telemetry?.upstreamModelSource || "";
    const requestedDisplay = telemetry?.requestedModelLabel || telemetry?.requestedModelId || "";
    const cacheHitPct = telemetry?.cacheHitPct;

    if (upstreamModelEl) {
      const displayId =
        modelId || tr("runtime.upstreamNone", "尚无上游模型回传记录", "No upstream model logged yet");
      upstreamModelEl.textContent = displayId;
      upstreamModelEl.title =
        modelId && requestedDisplay && requestedDisplay.toLowerCase() !== modelId.toLowerCase()
          ? `${displayId} · ${tr("runtime.requestedModelTag", "请求 {model}", "Requested {model}", { model: requestedDisplay })}`
          : displayId;
      upstreamModelEl.classList.toggle(
        "is-alert",
        status === "downgrade_suspected" || status === "ab_or_alias"
      );
    }

    if (upstreamBadgeEl) {
      let badgeText = "";
      let badgeClass = "telemetry-status-pill";
      if (status === "match" && modelId) {
        badgeText = tr("runtime.statusMatch", "一致", "Match");
        badgeClass += " is-match";
      } else if (status === "downgrade_suspected") {
        badgeText = tr("runtime.statusDowngrade", "疑似降级", "Downgrade?");
        badgeClass += " is-danger";
      } else if (status === "ab_or_alias") {
        badgeText = tr("runtime.statusAlias", "灰测/别名", "A/B · Alias");
        badgeClass += " is-warning";
      } else if (status === "no_baseline" && modelId) {
        badgeText = tr("runtime.statusNoBaseline", "未设对照", "No Baseline");
        badgeClass += " is-muted";
      } else {
        badgeText = tr("runtime.statusUnreported", "未上报", "Unreported");
        badgeClass += " is-muted";
      }
      upstreamBadgeEl.className = badgeClass;
      upstreamBadgeEl.textContent = badgeText;
      upstreamBadgeEl.hidden = !badgeText;
    }

    if (upstreamSubEl) {
      const segments = [];
      if (typeof cacheHitPct === "number" && Number.isFinite(cacheHitPct)) {
        segments.push({
          text: tr("runtime.cacheHitSub", "缓存命中 {pct}%", "Cache hit {pct}%", {
            pct: Math.round(cacheHitPct),
          }),
          highlight: true,
          tone: "model",
        });
      }
      if (status === "downgrade_suspected") {
        segments.push({
          text:
            source === "conv_db_gen_metadata"
              ? tr("runtime.downgradeRequestedHint", "与本次请求模型不一致", "Differs from requested model")
              : tr("runtime.downgradeHint", "与默认选定模型不一致", "Differs from selected default"),
          highlight: false,
        });
      } else if (status === "ab_or_alias") {
        segments.push({
          text: tr("runtime.aliasHint", "检测到上游别名或灰测", "Upstream alias / A/B detected"),
          highlight: false,
        });
      } else if (status === "no_baseline" && modelId) {
        segments.push({
          text: tr("runtime.noBaselineHint", "未设发起偏好 · 仅读当前日志", "No launch baseline · logs only"),
          highlight: false,
        });
      } else if (status === "match" && requestedDisplay && requestedDisplay.toLowerCase() !== modelId.toLowerCase()) {
        segments.push({
          text: tr("runtime.requestedModelTag", "请求 {model}", "Requested {model}", {
            model: requestedDisplay,
          }),
          highlight: false,
        });
      }
      if (segments.length === 0) {
        segments.push({
          text: tr("runtime.upstreamSourceLog", "来自本地执行日志真实字段", "Read from local step logs"),
          highlight: false,
        });
      }
      renderSubSegments(upstreamSubEl, segments);
    }
  };

  const renderIdleCacheGuard = (telemetry, contextInfo) => {
    if (!idleBannerEl) return;
    const guard = telemetry?.idleCacheGuard;
    const contextOptEnabled = contextInfo?.contextOptEnabled !== false;
    const isRunning = Boolean(contextInfo?.isActiveSession);
    const convId = String(guard?.convId || contextInfo?.activeConvId || "");
    const stepMs = Number(telemetry?.latestStepAtMs || 0);
    const key = `${convId}|${stepMs}`;
    const shouldShow = Boolean(
      contextOptEnabled &&
      !isRunning &&
      guard &&
      guard.atRisk &&
      key !== dismissedKey
    );
    idleBannerEl.hidden = !shouldShow;
    if (!shouldShow) return;
    const tokLabel = formatTokensCompact(guard.contextTokens);
    const mins = Math.max(1, Number(guard.idleMin) || 10);
    if (idleTextEl) {
      idleTextEl.textContent = tr(
        "runtime.idleCacheRiskText",
        "长上下文（{tokens}）已闲置 {min} 分钟，提示缓存可能已过期，续问前建议先压缩或跨窗接力",
        "Large context ({tokens}) idle {min}m — prompt cache may have expired; compact or hand off first",
        { tokens: tokLabel, min: mins }
      );
    }
    if (idleHandoffBtn) {
      idleHandoffBtn.hidden = !convId;
    }
  };

  if (idleCompactBtn) {
    const onCompactClick = async () => {
      const ok = await copyTextFallback("/compact");
      onToast?.(
        ok
          ? tr("runtime.toastCopiedCompact", "已复制 /compact，发给 AI 即可安全压缩当前会话", "Copied /compact")
          : tr("runtime.toastCopyFailed", "复制失败，请手动输入 /compact", "Copy failed"),
        ok ? "success" : "error"
      );
    };
    idleCompactBtn.addEventListener("click", onCompactClick);
    cleanups.push(() => idleCompactBtn.removeEventListener("click", onCompactClick));
  }

  if (idleHandoffBtn) {
    const onHandoffClick = async () => {
      const convId = String(lastTelemetry?.idleCacheGuard?.convId || lastContext?.activeConvId || "").trim();
      if (!convId) return;
      const prompt = `请用 boost_read_session 接力会话 ${convId}，继续未完成任务。`;
      const ok = await copyTextFallback(prompt);
      onToast?.(
        ok
          ? tr("runtime.toastCopiedHandoff", "已复制跨窗接力指令，新建会话粘贴即可无缝续跑", "Copied session handoff prompt")
          : tr("runtime.toastCopyFailed", "复制失败，请手动复制会话 ID", "Copy failed"),
        ok ? "success" : "error"
      );
    };
    idleHandoffBtn.addEventListener("click", onHandoffClick);
    cleanups.push(() => idleHandoffBtn.removeEventListener("click", onHandoffClick));
  }

  if (idleDismissBtn) {
    const onDismissClick = () => {
      const convId = String(lastTelemetry?.idleCacheGuard?.convId || lastContext?.activeConvId || "");
      const stepMs = Number(lastTelemetry?.latestStepAtMs || 0);
      dismissedKey = `${convId}|${stepMs}`;
      if (idleBannerEl) idleBannerEl.hidden = true;
    };
    idleDismissBtn.addEventListener("click", onDismissClick);
    cleanups.push(() => idleDismissBtn.removeEventListener("click", onDismissClick));
  }

  const renderAll = () => {
    renderSpeed(lastTelemetry, lastContext);
    renderUpstream(lastTelemetry);
    renderIdleCacheGuard(lastTelemetry, lastContext);
  };

  renderAll();

  return {
    update(runtimeTelemetry, contextInfo) {
      if (runtimeTelemetry && typeof runtimeTelemetry === "object") {
        lastTelemetry = runtimeTelemetry;
      }
      if (contextInfo && typeof contextInfo === "object") {
        lastContext = contextInfo;
      }
      renderAll();
    },
    setTranslator(nextT) {
      translator = nextT;
      renderAll();
    },
    destroy() {
      cleanups.forEach((fn) => fn());
    },
  };
}
