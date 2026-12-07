/**
 * Custom Composer Style validation, CSS compiler, attribute tweaks, and AI starter prompt builder.
 *
 * Shared by storage.mjs, hud_injector.mjs, main.mjs, composer_style_mcp.mjs, and composer_style_cli.mjs.
 */

import crypto from 'node:crypto';

export const BUILTIN_COMPOSER_STYLE_IDS = Object.freeze([
  'default',
  'cloud',
  'glass',
  'siri',
  'claude',
  'swiss',
  'raycast',
  'deck',
  'cyber',
  'sakura',
  'tactile',
  'zen',
  'pill',
]);

export const BUILTIN_COMPOSER_STYLE_SET = new Set(BUILTIN_COMPOSER_STYLE_IDS);
export const CUSTOM_COMPOSER_ID_RE = /^custom_cs_[a-z0-9][a-z0-9_-]{0,47}$/;
export const MAX_CUSTOM_COMPOSER_STYLES = 24;
export const MAX_CUSTOM_COMPOSER_CSS_CHARS = 16000;

export const COMPOSER_TWEAK_BOUNDS = Object.freeze({
  radius: { min: 0, max: 36 },
  borderWidth: { min: 0, max: 4 },
  blur: { min: 0, max: 40 },
  padding: { min: 0, max: 20 },
  shadow: { min: 0, max: 100 },
});

export function defaultComposerTweaks() {
  return {
    radius: null,
    borderWidth: null,
    blur: null,
    padding: null,
    shadow: null,
  };
}

function clampNullableInt(val, min, max) {
  if (val === null || val === undefined || val === '' || val === 'auto') {
    return null;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeComposerTweaks(raw) {
  const base = defaultComposerTweaks();
  if (!raw || typeof raw !== 'object') return base;
  return {
    radius: clampNullableInt(raw.radius, COMPOSER_TWEAK_BOUNDS.radius.min, COMPOSER_TWEAK_BOUNDS.radius.max),
    borderWidth: clampNullableInt(
      raw.borderWidth,
      COMPOSER_TWEAK_BOUNDS.borderWidth.min,
      COMPOSER_TWEAK_BOUNDS.borderWidth.max,
    ),
    blur: clampNullableInt(raw.blur, COMPOSER_TWEAK_BOUNDS.blur.min, COMPOSER_TWEAK_BOUNDS.blur.max),
    padding: clampNullableInt(raw.padding, COMPOSER_TWEAK_BOUNDS.padding.min, COMPOSER_TWEAK_BOUNDS.padding.max),
    shadow: clampNullableInt(raw.shadow, COMPOSER_TWEAK_BOUNDS.shadow.min, COMPOSER_TWEAK_BOUNDS.shadow.max),
  };
}

export function hasActiveComposerTweaks(raw) {
  const t = normalizeComposerTweaks(raw);
  return (
    t.radius !== null ||
    t.borderWidth !== null ||
    t.blur !== null ||
    t.padding !== null ||
    t.shadow !== null
  );
}

export function isValidComposerStyleId(rawId, customStyles = []) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id) return false;
  if (BUILTIN_COMPOSER_STYLE_SET.has(id)) return true;
  if (!CUSTOM_COMPOSER_ID_RE.test(id)) return false;
  if (!Array.isArray(customStyles)) return false;
  return customStyles.some((item) => item && item.id === id);
}

export function resolveActiveComposerStyleId(rawId, customStyles = []) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  return isValidComposerStyleId(id, customStyles) ? id : 'default';
}

export function sanitizeCustomStyleId(rawId, fallbackName = '') {
  const cleanRaw = typeof rawId === 'string' ? rawId.trim().toLowerCase() : '';
  if (CUSTOM_COMPOSER_ID_RE.test(cleanRaw)) return cleanRaw;

  const baseSource = cleanRaw || (typeof fallbackName === 'string' ? fallbackName.trim().toLowerCase() : '');
  const stripped = baseSource.replace(/^custom_cs_/, '');
  const slug = stripped
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 36);
  if (slug && /^[a-z0-9]/.test(slug)) {
    return `custom_cs_${slug}`;
  }
  const hash = crypto
    .createHash('sha1')
    .update(`${baseSource}:${Date.now()}:${Math.random()}`)
    .digest('hex')
    .slice(0, 10);
  return `custom_cs_s_${hash}`;
}

const FORBIDDEN_CSS_RULES = [
  {
    re: /<\/style/i,
    error: '样式 CSS 不允许包含 </style 标签',
  },
  {
    re: /@import\b/i,
    error: '样式 CSS 不允许使用 @import 引入外部资源',
  },
  {
    re: /javascript\s*:|expression\s*\(|behavior\s*:/i,
    error: '样式 CSS 包含不安全的脚本表达式',
  },
  {
    re: /url\s*\(\s*['"]?\s*(?:https?:|file:|ftp:|\/\/)/i,
    error: '样式 CSS 不允许加载外部网络或本地文件 url()，请使用纯 CSS 渐变/阴影',
  },
  {
    re: /::(?:before|after)\b/i,
    error:
      '禁止使用 ::before / ::after 伪元素（会破坏宿主输入框布局与点击层级），请改用原生多重 background-image + background-clip: padding-box, border-box 与 box-shadow',
  },
  {
    re: /#antigravity\\?\.agentSidePanelInputBox/i,
    error:
      '请勿直接修饰内层编辑器 #antigravity.agentSidePanelInputBox（会自动清空为透明无框），请使用 {{CARD}} / {{CARD_FOCUS}} / {{FOOTER}} / {{SEND}} 占位符或 .surface-composer-card',
  },
];

export function validateCustomComposerCss(rawCss, { allowEmpty = false, fieldName = 'css' } = {}) {
  if (rawCss === undefined || rawCss === null || rawCss === '') {
    return allowEmpty ? { ok: true, css: '' } : { ok: false, error: `${fieldName} 不能为空` };
  }
  if (typeof rawCss !== 'string') {
    return { ok: false, error: `${fieldName} 必须是字符串` };
  }
  const css = rawCss.replace(/\r\n?/g, '\n').trim();
  if (!css) {
    return allowEmpty ? { ok: true, css: '' } : { ok: false, error: `${fieldName} 不能为空` };
  }
  if (css.length > MAX_CUSTOM_COMPOSER_CSS_CHARS) {
    return {
      ok: false,
      error: `${fieldName} 过长（上限 ${MAX_CUSTOM_COMPOSER_CSS_CHARS} 字符）`,
    };
  }
  for (const rule of FORBIDDEN_CSS_RULES) {
    if (rule.re.test(css)) {
      return { ok: false, error: rule.error };
    }
  }
  return { ok: true, css };
}

function sanitizePreviewValue(raw, fallback = '') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().slice(0, 180);
  if (!cleaned) return fallback;
  if (/[;{}<>]|url\s*\(|javascript\s*:/i.test(cleaned)) return fallback;
  return cleaned;
}

export function normalizeCustomComposerPreview(rawPreview) {
  const p = rawPreview && typeof rawPreview === 'object' ? rawPreview : {};
  const radiusRaw = Number(p.radius);
  return {
    bg: sanitizePreviewValue(p.bg, 'linear-gradient(145deg, rgba(28, 34, 52, 0.92), rgba(18, 22, 34, 0.96))'),
    border: sanitizePreviewValue(p.border, 'rgba(130, 178, 255, 0.52)'),
    accent: sanitizePreviewValue(p.accent, 'rgb(96, 165, 250)'),
    radius: Number.isFinite(radiusRaw) ? Math.max(2, Math.min(24, Math.round(radiusRaw))) : 12,
  };
}

export function normalizeCustomComposerStyle(raw, { strict = false, nowMs = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') {
    if (strict) throw new Error('自定义样式数据格式无效');
    return null;
  }
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 32) : '';
  if (!name) {
    if (strict) throw new Error('自定义样式名称不能为空');
    return null;
  }
  const cssCheck = validateCustomComposerCss(raw.css, { allowEmpty: false, fieldName: 'css' });
  if (!cssCheck.ok) {
    if (strict) throw new Error(cssCheck.error);
    return null;
  }
  const lightCheck = validateCustomComposerCss(raw.lightCss || '', { allowEmpty: true, fieldName: 'lightCss' });
  if (!lightCheck.ok) {
    if (strict) throw new Error(lightCheck.error);
    return null;
  }

  const id = sanitizeCustomStyleId(raw.id, name);
  const description = typeof raw.description === 'string' ? raw.description.trim().slice(0, 100) : '';
  const createdAtMs =
    Number.isFinite(Number(raw.createdAtMs)) && Number(raw.createdAtMs) > 0
      ? Math.round(Number(raw.createdAtMs))
      : nowMs;
  const updatedAtMs =
    Number.isFinite(Number(raw.updatedAtMs)) && Number(raw.updatedAtMs) > 0
      ? Math.round(Number(raw.updatedAtMs))
      : nowMs;

  return {
    id,
    name,
    description,
    css: cssCheck.css,
    lightCss: lightCheck.css,
    preview: normalizeCustomComposerPreview(raw.preview),
    createdAtMs,
    updatedAtMs,
  };
}

export function normalizeCustomComposerStyles(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = normalizeCustomComposerStyle(item, { strict: false });
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
    if (out.length >= MAX_CUSTOM_COMPOSER_STYLES) break;
  }
  return out;
}

function stripKeyframesBlocks(cssText) {
  let out = '';
  let i = 0;
  const src = String(cssText || '');
  while (i < src.length) {
    const rest = src.slice(i);
    const m = /^@(?:-[a-z]+-)?keyframes\b/i.exec(rest);
    if (!m) {
      out += src[i];
      i += 1;
      continue;
    }
    const braceStart = src.indexOf('{', i);
    if (braceStart < 0) break;
    let depth = 0;
    let j = braceStart;
    while (j < src.length) {
      if (src[j] === '{') depth += 1;
      else if (src[j] === '}') {
        depth -= 1;
        if (depth === 0) {
          j += 1;
          break;
        }
      }
      j += 1;
    }
    i = j;
  }
  return out;
}

function adaptCssForLiteMode(cssText) {
  let out = stripKeyframesBlocks(cssText);
  out = out.replace(/(?:-webkit-)?backdrop-filter\s*:[^;{}]+;?/gi, 'backdrop-filter: none !important; -webkit-backdrop-filter: none !important;');
  out = out.replace(/\banimation(?:-[a-z]+)?\s*:[^;{}]+;?/gi, '');
  return out;
}

function prefixLightSelectors(cssText, lightSelFn) {
  const src = String(cssText || '').trim();
  if (!src) return '';
  return src.replace(/(^|[}\n])\s*([^@{}\n][^{}]*)\{/g, (match, lead, rawSel) => {
    const sel = rawSel.trim();
    if (!sel) return match;
    if (
      sel.includes('html.light') ||
      sel.includes('html.vscode-light') ||
      sel.includes('body.light') ||
      sel.includes('body.vscode-light') ||
      sel.includes('data-theme="light"') ||
      sel.includes('data-agy-theme="light"') ||
      sel.includes('data-agy-host-tone="light"') ||
      sel.includes('data-agy-composer-tone="light"')
    ) {
      return `${lead}${sel} {`;
    }
    return `${lead}${lightSelFn(sel)} {`;
  });
}

export function compileCustomComposerStyleCss(
  styleObj,
  { C, CF, W, FT, SEND, lightSel, liteMode = false } = {},
) {
  const clean = normalizeCustomComposerStyle(styleObj, { strict: false });
  if (!clean) return '';

  const expandPlaceholders = (input) =>
    String(input || '')
      .replace(/\{\{\s*CARD_FOCUS\s*\}\}/g, CF)
      .replace(/\{\{\s*CARD\s*\}\}/g, C)
      .replace(/\{\{\s*WRAP\s*\}\}/g, W)
      .replace(/\{\{\s*FOOTER\s*\}\}/g, FT)
      .replace(/\{\{\s*SEND\s*\}\}/g, SEND);

  let mainCss = expandPlaceholders(clean.css);
  let lightCss = clean.lightCss ? prefixLightSelectors(expandPlaceholders(clean.lightCss), lightSel) : '';

  if (liteMode) {
    mainCss = adaptCssForLiteMode(mainCss);
    lightCss = adaptCssForLiteMode(lightCss);
  }

  return [mainCss, lightCss].filter(Boolean).join('\n');
}

export function buildComposerTweaksCss(rawTweaks, { C, cardOnly = '', popupOnly = '', liteMode = false } = {}) {
  const t = normalizeComposerTweaks(rawTweaks);
  if (!hasActiveComposerTweaks(t)) return '';

  const sharedDecls = [];
  const cardOnlyDecls = [];
  const popupOnlyDecls = [];
  if (t.radius !== null) {
    sharedDecls.push(`  border-radius: ${t.radius}px !important;`);
    if (popupOnly && t.radius > 20) {
      popupOnlyDecls.push('  border-radius: 20px !important;');
    }
  }
  if (t.borderWidth !== null) {
    if (t.borderWidth === 0) {
      sharedDecls.push('  border-width: 0 !important;');
    } else {
      sharedDecls.push(`  border-width: ${t.borderWidth}px !important;`);
      sharedDecls.push('  border-style: solid !important;');
    }
  }
  if (t.blur !== null) {
    if (liteMode || t.blur === 0) {
      cardOnlyDecls.push('  backdrop-filter: none !important;');
      cardOnlyDecls.push('  -webkit-backdrop-filter: none !important;');
    } else {
      cardOnlyDecls.push(`  backdrop-filter: blur(${t.blur}px) saturate(140%) !important;`);
      cardOnlyDecls.push(`  -webkit-backdrop-filter: blur(${t.blur}px) saturate(140%) !important;`);
    }
  }
  if (t.padding !== null) {
    cardOnlyDecls.push(`  padding: ${t.padding}px !important;`);
  }
  if (t.shadow !== null) {
    if (t.shadow === 0) {
      sharedDecls.push('  box-shadow: none !important;');
    } else {
      const ratio = t.shadow / 100;
      const offsetY = Math.round(4 + ratio * 18);
      const blurPx = Math.round(10 + ratio * 42);
      const alpha = (0.14 + ratio * 0.44).toFixed(2);
      sharedDecls.push(`  box-shadow: 0 ${offsetY}px ${blurPx}px rgba(0, 0, 0, ${alpha}) !important;`);
    }
  }

  const blocks = [];
  if (sharedDecls.length > 0) {
    blocks.push(`/* Composer, Queued & Popup Attribute Tweaks */\n${C} {\n${sharedDecls.join('\n')}\n}`);
  }
  if (cardOnlyDecls.length > 0) {
    const padTarget = cardOnly || C;
    blocks.push(`${padTarget} {\n${cardOnlyDecls.join('\n')}\n}`);
  }
  if (popupOnlyDecls.length > 0 && popupOnly) {
    blocks.push(`${popupOnly} {\n${popupOnlyDecls.join('\n')}\n}`);
  }
  return blocks.join('\n');
}

export function buildCustomComposerStarterPrompt({ skillPath = '', lang = 'zh-CN' } = {}) {
  const normalizedPath = typeof skillPath === 'string' ? skillPath.replace(/\\/g, '/').trim() : '';
  const isEn = lang === 'en';
  if (isEn) {
    const skillRef = normalizedPath
      ? `skill \`composer-style-creator\` (${normalizedPath})`
      : 'skill `composer-style-creator`';
    return [
      `Please read and follow ${skillRef} to design and save a brand-new custom composer input style into AGY Console.`,
      '',
      'My desired style (describe colors, material, border, glow, animation, or reference vibe below):',
      '',
    ].join('\n');
  }
  const skillRef = normalizedPath
    ? `技能 \`composer-style-creator\`（路径：${normalizedPath}）`
    : '技能 `composer-style-creator`';
  return [
    `请先阅读并遵循 ${skillRef}，帮我设计一款全新的 Antigravity 原生输入框样式并写入 AGY 控制台自定义样式库且立即启用。`,
    '',
    '我想要的风格描述（可补充配色、材质、边框、光晕、动效或参考风格）：',
    '',
  ].join('\n');
}
