/**
 * Shared zero-dependency, zero-rAF Ambient Effects Engine (`ambient_engine.js`).
 *
 * Ultra-low-CPU architecture (0% idle JS CPU, no full-screen 2D Canvas redraws):
 * - Stage particles run 100% on Chromium's GPU compositor thread via CSS `@keyframes`
 *   animating ONLY `transform: translate3d(...)` and `opacity` inside an isolated Shadow DOM.
 * - Composer roof & corner decorations are crisp vector `<svg>` overlays positioned via
 *   event-driven `ResizeObserver` / `window.resize` (zero per-frame polling or style thrashing).
 * - `frost` composer snow-cap + icicles + frost crystals are 100% static vector SVG (0% CPU).
 * - Typing/send interactions spawn short-lived CSS-animated burst elements only on keypresses
 *   and auto-remove on completion (zero background timers when idle).
 * - Granular 4-scope controls: console, hostWindow, composer, fullscreen (fullscreen checks all 3).
 */

export const AMBIENT_EFFECT_PRESETS = Object.freeze([
  {
    id: 'none',
    icon: '○',
    zh: '关闭',
    en: 'Off',
    descZh: '无额外动态渲染，零开销',
    descEn: 'No ambient effects, zero overhead',
  },
  {
    id: 'frost',
    icon: '❄',
    zh: '初雪霜檐',
    en: 'Winter Frost',
    descZh: '飘雪 + 输入框厚积雪檐、悬冰棱与四角冰霜纹',
    descEn: 'Snowfall + snow-capped composer roof, icicles & frosted corners',
  },
  {
    id: 'sakura',
    icon: '❀',
    zh: '春日落樱',
    en: 'Sakura Drift',
    descZh: '3D 翻滚樱瓣 + 顶檐水墨樱枝与微风轻颤',
    descEn: '3D tumbling sakura petals + roof blossom branch & gentle sway',
  },
  {
    id: 'rain',
    icon: '☔',
    zh: '雨夜窗棂',
    en: 'Rainy Window',
    descZh: '斜织细雨 + 顶檐微水花与顺边滑落水珠',
    descEn: 'Slanted rain + roof splash ripples & gliding glass droplets',
  },
  {
    id: 'firefly',
    icon: '✦',
    zh: '夏夜萤火',
    en: 'Summer Fireflies',
    descZh: '森系呼吸流萤 + 顶边剪影藤草与驻留微光',
    descEn: 'Breathing forest fireflies + vine tips & perched glow',
  },
  {
    id: 'maple',
    icon: '🍁',
    zh: '秋日红枫',
    en: 'Autumn Maple',
    descZh: '枫叶银杏钟摆滑翔 + 顶边搭叶与暖暮顶光',
    descEn: 'Gliding maple & ginkgo leaves + roof leaves & warm glow',
  },
  {
    id: 'meteor',
    icon: '☄',
    zh: '星海流星',
    en: 'Starlight Meteor',
    descZh: '深空繁星流星雨 + 输入框极光星环与发送召流星',
    descEn: 'Starfield meteors + aurora composer rim & send-triggered shooting star',
  },
  {
    id: 'matrix',
    icon: '⌘',
    zh: '赛博数字雨',
    en: 'Cyber Matrix',
    descZh: '低饱和青翠代码雨 + 顶沿扫描脉冲与四角 HUD 框',
    descEn: 'Subtle cyan code rain + composer scanline pulse & HUD brackets',
  },
]);

export const AMBIENT_EFFECT_IDS = Object.freeze(AMBIENT_EFFECT_PRESETS.map((p) => p.id));
export const AMBIENT_ACTIVE_IDS = Object.freeze(
  AMBIENT_EFFECT_PRESETS.filter((p) => p.id !== 'none').map((p) => p.id),
);

export function normalizeAmbientEffectId(raw) {
  var s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return AMBIENT_EFFECT_IDS.indexOf(s) >= 0 ? s : 'none';
}

export function normalizeAmbientConfig(raw) {
  var src = raw && typeof raw === 'object' ? raw : {};
  var effect = normalizeAmbientEffectId(src.ambientEffect !== undefined ? src.ambientEffect : src.effect);
  var rawInt = Number(src.ambientIntensity !== undefined ? src.ambientIntensity : src.intensity);
  var intensity = Number.isFinite(rawInt) ? Math.max(25, Math.min(150, Math.round(rawInt))) : 100;

  var scopeConsole =
    typeof src.ambientScopeConsole === 'boolean'
      ? src.ambientScopeConsole
      : typeof src.ambientSidebarSync === 'boolean'
        ? src.ambientSidebarSync
        : typeof src.sidebarSync === 'boolean'
          ? src.sidebarSync
          : true;

  var scopeHostWindow =
    typeof src.ambientScopeHostWindow === 'boolean' ? src.ambientScopeHostWindow : true;

  var scopeComposer =
    typeof src.ambientScopeComposer === 'boolean'
      ? src.ambientScopeComposer
      : typeof src.ambientComposerDecor === 'boolean'
        ? src.ambientComposerDecor
        : typeof src.composerDecor === 'boolean'
          ? src.composerDecor
          : true;

  var scopeFullscreen;
  if (typeof src.ambientScopeFullscreen === 'boolean') {
    if (src.ambientScopeFullscreen) {
      scopeConsole = true;
      scopeHostWindow = true;
      scopeComposer = true;
      scopeFullscreen = true;
    } else {
      scopeFullscreen = false;
    }
  } else {
    scopeFullscreen = Boolean(scopeConsole && scopeHostWindow && scopeComposer);
  }

  var interactive =
    typeof src.ambientInteractive === 'boolean'
      ? src.ambientInteractive
      : typeof src.interactive === 'boolean'
        ? src.interactive
        : true;

  return {
    ambientEffect: effect,
    ambientIntensity: intensity,
    ambientInteractive: interactive,
    ambientScopeConsole: scopeConsole,
    ambientScopeHostWindow: scopeHostWindow,
    ambientScopeComposer: scopeComposer,
    ambientScopeFullscreen: scopeFullscreen,
    ambientComposerDecor: scopeComposer,
    ambientSidebarSync: scopeConsole,
  };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function seededRand(seed) {
  var s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function traceRoundedRect(ctx, x, y, w, h, r) {
  var rad = clamp(r, 0, Math.min(w, h) * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

// ---------- Pure CSS GPU-Compositor Stage Styles (ZERO var() in @keyframes, ZERO rAF) ----------

var STAGE_CSS = [
  ':host{all:initial;pointer-events:none;display:block;}',
  '.stage{position:fixed;inset:0;overflow:hidden;pointer-events:none;contain:strict;}',
  '.stage.is-paused,.stage.is-paused *{animation-play-state:paused !important;}',
  '.p{position:absolute;top:0;left:0;pointer-events:none;will-change:transform,opacity;backface-visibility:hidden;}',
  // Snowflakes
  '.snow-a{animation-name:agySnowA;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.snow-b{animation-name:agySnowB;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.snow-c{animation-name:agySnowC;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.snow-sway{display:block;will-change:transform;animation-name:agySnowSway;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '.snow-dot{border-radius:50%;background:radial-gradient(circle,rgba(252,254,255,.95) 0%,rgba(220,238,255,.45) 60%,rgba(220,238,255,0) 100%);}',
  '.snow-crys{display:block;will-change:transform;animation-name:agySpin;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '@keyframes agySnowA{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(38px,112vh,0)}}',
  '@keyframes agySnowB{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(-26px,112vh,0)}}',
  '@keyframes agySnowC{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(68px,112vh,0)}}',
  '@keyframes agySnowSway{0%{transform:translate3d(-11px,0,0)}100%{transform:translate3d(11px,0,0)}}',
  '@keyframes agySpin{0%{transform:rotate(0deg)}100%{transform:rotate(360deg)}}',
  // Sakura petals
  '.sak-a{animation-name:agySakA;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.sak-b{animation-name:agySakB;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.sak-flip{display:block;will-change:transform;animation-name:agySakFlip;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '@keyframes agySakA{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(88px,112vh,0)}}',
  '@keyframes agySakB{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(148px,112vh,0)}}',
  '@keyframes agySakFlip{0%{transform:translate3d(-16px,0,0) rotate(-32deg) scaleY(.48)}50%{transform:translate3d(6px,0,0) rotate(22deg) scaleY(1)}100%{transform:translate3d(18px,0,0) rotate(68deg) scaleY(.52)}}',
  // Rain streaks (pure compositor lines, zero canvas smear ever)
  '.rain-drop{width:1.25px;border-radius:999px;background:linear-gradient(to bottom,rgba(182,220,255,0) 0%,rgba(196,230,255,.78) 100%);animation-name:agyRain;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.stage.is-light .rain-drop{background:linear-gradient(to bottom,rgba(90,148,214,0) 0%,rgba(74,132,202,.72) 100%);}',
  '@keyframes agyRain{0%{transform:translate3d(0,0,0) rotate(10deg)}100%{transform:translate3d(-132px,112vh,0) rotate(10deg)}}',
  // Fireflies
  '.ff-a{animation-name:agyFfA;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '.ff-b{animation-name:agyFfB;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '.ff-c{animation-name:agyFfC;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '.ff-orb{display:block;border-radius:50%;will-change:transform,opacity;animation-name:agyFfPulse;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '.ff-warm{background:radial-gradient(circle,rgba(255,252,232,.96) 0%,rgba(255,222,114,.48) 38%,rgba(255,222,114,0) 76%);}',
  '.ff-green{background:radial-gradient(circle,rgba(244,255,248,.96) 0%,rgba(138,255,174,.48) 38%,rgba(138,255,174,0) 76%);}',
  '@keyframes agyFfA{0%{transform:translate3d(0,0,0)}50%{transform:translate3d(38px,-28px,0)}100%{transform:translate3d(-26px,32px,0)}}',
  '@keyframes agyFfB{0%{transform:translate3d(0,0,0)}50%{transform:translate3d(-42px,24px,0)}100%{transform:translate3d(30px,-34px,0)}}',
  '@keyframes agyFfC{0%{transform:translate3d(0,0,0)}50%{transform:translate3d(26px,36px,0)}100%{transform:translate3d(-34px,-22px,0)}}',
  '@keyframes agyFfPulse{0%{opacity:.22;transform:scale(.76)}100%{opacity:.95;transform:scale(1.18)}}',
  // Maple & Ginkgo leaves
  '.map-a{animation-name:agyMapA;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.map-b{animation-name:agyMapB;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.map-glide{display:block;will-change:transform;animation-name:agyMapGlide;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '@keyframes agyMapA{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(68px,112vh,0)}}',
  '@keyframes agyMapB{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(124px,112vh,0)}}',
  '@keyframes agyMapGlide{0%{transform:translate3d(-22px,0,0) rotate(-38deg) scaleX(.55)}50%{transform:translate3d(0,0,0) rotate(8deg) scaleX(1)}100%{transform:translate3d(22px,0,0) rotate(42deg) scaleX(.58)}}',
  // Starfield & Meteors
  '.star-dot{border-radius:50%;animation-name:agyTwinkle;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '@keyframes agyTwinkle{0%{opacity:.18}100%{opacity:.88}}',
  '.meteor-streak{height:1.8px;border-radius:999px;opacity:0;animation-name:agyMeteor;animation-timing-function:cubic-bezier(.22,.61,.36,1);animation-iteration-count:infinite;}',
  '@keyframes agyMeteor{0%{opacity:0;transform:translate3d(0,0,0) rotate(155deg) scaleX(.4)}4%{opacity:.95}16%{opacity:0;transform:translate3d(-360px,170px,0) rotate(155deg) scaleX(1)}100%{opacity:0;transform:translate3d(-360px,170px,0) rotate(155deg) scaleX(1)}}',
  // Cyber matrix rain columns (no mask-image pass, pure text opacity ramp)
  '.mat-col{font:600 11px/1.25 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre;color:rgba(62,224,162,.85);animation-name:agyMatFall;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '.stage.is-light .mat-col{color:rgba(18,136,98,.8);}',
  '.mat-dim{opacity:.25;}.mat-mid{opacity:.58;}.mat-hi{opacity:1;color:rgba(190,255,232,.95);}',
  '.stage.is-light .mat-hi{color:rgba(12,110,78,.95);}',
  '@keyframes agyMatFall{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(0,128vh,0)}}',
  // On-demand typing / send burst particle (auto-removed after 1.12s, zero var() in keyframes)
  '.burst{position:absolute;pointer-events:none;will-change:transform,opacity;animation-duration:1.05s;animation-timing-function:cubic-bezier(.16,.8,.3,1);animation-fill-mode:forwards;}',
  '.burst-l{animation-name:agyBurstL;}.burst-c{animation-name:agyBurstC;}.burst-r{animation-name:agyBurstR;}.burst-up{animation-name:agyBurstUp;}',
  '@keyframes agyBurstL{0%{opacity:.95;transform:translate3d(0,0,0) scale(.9) rotate(0deg)}100%{opacity:0;transform:translate3d(-32px,42px,0) scale(.55) rotate(-80deg)}}',
  '@keyframes agyBurstC{0%{opacity:.95;transform:translate3d(0,0,0) scale(.9) rotate(0deg)}100%{opacity:0;transform:translate3d(6px,48px,0) scale(.55) rotate(55deg)}}',
  '@keyframes agyBurstR{0%{opacity:.95;transform:translate3d(0,0,0) scale(.9) rotate(0deg)}100%{opacity:0;transform:translate3d(34px,40px,0) scale(.55) rotate(95deg)}}',
  '@keyframes agyBurstUp{0%{opacity:.95;transform:translate3d(0,0,0) scale(.85)}100%{opacity:0;transform:translate3d(14px,-46px,0) scale(.65)}}',
  '.burst-meteor{position:fixed;width:140px;height:2px;border-radius:999px;background:linear-gradient(to left,rgba(255,255,255,.98),rgba(154,210,255,.6) 35%,transparent);pointer-events:none;will-change:transform,opacity;animation:agyBurstMeteor .78s cubic-bezier(.18,.68,.32,1) forwards;}',
  '@keyframes agyBurstMeteor{0%{opacity:0;transform:translate3d(0,0,0) rotate(155deg) scaleX(.5)}12%{opacity:1}100%{opacity:0;transform:translate3d(-420px,195px,0) rotate(155deg) scaleX(1)}}',
].join('');

// Static SVG stays 100% animation-free (cached once); animated accents are isolated HTML GPU layers!
var COMPOSER_DECOR_CSS = [
  ':host{all:initial;pointer-events:none;display:block;}',
  '.wrap{position:relative;width:100%;height:100%;pointer-events:none;overflow:visible;}',
  '.wrap.is-paused,.wrap.is-paused *{animation-play-state:paused !important;}',
  '.static-svg{position:absolute;inset:0;display:block;width:100%;height:100%;overflow:visible;pointer-events:none;}',
  '.c-layer{position:absolute;pointer-events:none;will-change:transform,opacity;backface-visibility:hidden;}',
  // Sakura twig (isolated tiny GPU layer, not animated inside main SVG)
  '.c-twig{transform-origin:92% 72%;animation:agyTwig 6.5s ease-in-out infinite alternate;}',
  '@keyframes agyTwig{0%{transform:rotate(-1.3deg)}100%{transform:rotate(1.3deg)}}',
  // Maple bobbing accent leaf
  '.c-leaf{transform-origin:center;animation:agyLeafBob 4.8s ease-in-out infinite alternate;}',
  '@keyframes agyLeafBob{0%{transform:rotate(-5deg)}100%{transform:rotate(5deg)}}',
  // Rain gliding droplet (tiny isolated track + 100% compositor slide)
  '.c-drop-track{position:absolute;width:10px;overflow:hidden;pointer-events:none;}',
  '.c-drop-run{position:absolute;inset:0;will-change:transform,opacity;animation-name:agyDropSlide;animation-timing-function:ease-in;animation-iteration-count:infinite;}',
  '.c-drop-tail{position:absolute;left:4.5px;top:0;width:1px;height:11px;background:linear-gradient(to bottom,rgba(198,232,255,0),rgba(206,236,255,.34));}',
  '.c-drop-bead{position:absolute;left:2px;top:10px;width:5.5px;height:7px;border-radius:50% 50% 50% 50% / 60% 60% 40% 40%;background:radial-gradient(circle at 35% 35%,rgba(255,255,255,.92) 0%,rgba(190,228,255,.52) 45%,rgba(164,212,255,.22) 100%);border:.7px solid rgba(226,244,255,.6);box-sizing:border-box;}',
  '@keyframes agyDropSlide{0%{opacity:0;transform:translate3d(0,-14%,0)}12%{opacity:.88;transform:translate3d(0,0%,0)}84%{opacity:.8;transform:translate3d(0,88%,0)}100%{opacity:0;transform:translate3d(0,104%,0)}}',
  // Rain roof splash (tiny 12x6px GPU layer)
  '.c-splash{width:12px;height:6px;border-top:1px solid rgba(208,236,255,.72);border-left:1px solid rgba(208,236,255,.5);border-right:1px solid rgba(208,236,255,.5);border-radius:12px 12px 0 0;transform-origin:center bottom;animation-name:agySplash;animation-timing-function:ease-out;animation-iteration-count:infinite;}',
  '@keyframes agySplash{0%,64%{opacity:0;transform:scale(.35)}72%{opacity:.78;transform:scale(.92)}88%,100%{opacity:0;transform:scale(1.32)}}',
  // Firefly perched glow
  '.c-ff{width:18px;height:18px;border-radius:50%;animation-name:agyPerch;animation-duration:3.2s;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '.c-ff-warm{background:radial-gradient(circle,rgba(255,252,232,.95) 0%,rgba(255,226,120,.45) 42%,rgba(255,226,120,0) 76%);}',
  '.c-ff-green{background:radial-gradient(circle,rgba(246,255,248,.95) 0%,rgba(146,255,178,.45) 42%,rgba(146,255,178,0) 76%);}',
  '@keyframes agyPerch{0%{opacity:.28;transform:scale(.85)}100%{opacity:.98;transform:scale(1.12)}}',
  // Aurora star runner (100% compositor translate3d across track width, zero var())
  '.c-track-x{position:absolute;height:12px;overflow:visible;pointer-events:none;}',
  '.c-aur-run{position:absolute;inset:0;will-change:transform,opacity;animation-name:agyAurSlide;animation-timing-function:linear;animation-iteration-count:infinite;}',
  '@keyframes agyAurSlide{0%{opacity:0;transform:translate3d(0%,0,0)}14%{opacity:.95}86%{opacity:.95}100%{opacity:0;transform:translate3d(100%,0,0)}}',
  // Matrix top scanline runner & EQ bars
  '.c-scan-run{position:absolute;inset:0;will-change:transform;animation:agyScan 4.2s ease-in-out infinite alternate;}',
  '.c-scan-bar{position:absolute;left:0;top:0;height:2px;border-radius:999px;background:linear-gradient(to right,rgba(64,236,178,0),rgba(134,255,214,.88),rgba(64,236,178,0));}',
  '@keyframes agyScan{0%{transform:translate3d(0%,0,0)}100%{transform:translate3d(100%,0,0)}}',
  '.c-bar{width:2px;background:rgba(78,238,184,.76);transform-origin:center bottom;animation-name:agyEq;animation-timing-function:ease-in-out;animation-iteration-count:infinite;animation-direction:alternate;}',
  '@keyframes agyEq{0%{transform:scaleY(.35)}100%{transform:scaleY(1)}}',
].join('');

function makeSnowCrystalSvg() {
  return '<svg viewBox="-12 -12 24 24" width="100%" height="100%" fill="none" stroke="rgba(238,247,255,0.92)" stroke-width="1.35" stroke-linecap="round">' +
    '<path d="M0-10V10M-8.66-5L8.66 5M8.66-5L-8.66 5M0-6L2.4-8.2M0-6L-2.4-8.2M0 6L2.4 8.2M0 6L-2.4 8.2M5.2-3L7.8-2.2M5.2-3L5.6-5.8M-5.2 3L-7.8 2.2M-5.2 3L-5.6 5.8M-5.2-3L-7.8-2.2M-5.2-3L-5.6-5.8M5.2 3L7.8 2.2M5.2 3L5.6 5.8"/>' +
    '</svg>';
}

function makeSakuraPetalSvg(alt) {
  var c1 = alt ? '#ffd6e6' : '#ffe8f1';
  var c2 = alt ? '#f59ec0' : '#fab6d0';
  var gid = alt ? 'agSp1' : 'agSp0';
  return '<svg viewBox="-10 -10 20 20" width="100%" height="100%">' +
    '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + c1 + '"/><stop offset="100%" stop-color="' + c2 + '"/></linearGradient></defs>' +
    '<path d="M0 8 C-8 3.5,-9 -5,-1.8 -8.4 L0 -5.2 L1.8 -8.4 C9 -5,8 3.5,0 8 Z" fill="url(#' + gid + ')"/>' +
    '</svg>';
}

function makeLeafSvg(kind, palIdx) {
  var fills = ['#e45338', '#ef8b34', '#efb842'];
  var fill = fills[palIdx % fills.length];
  if (kind === 1) {
    return '<svg viewBox="-10 -10 20 20" width="100%" height="100%">' +
      '<path d="M0 7.2 Q-9.2 -0.5,-7.2 -6 Q-3.5 -8.8,-0.6 -5.5 L0 -3.2 L0.6 -5.5 Q3.5 -8.8,7.2 -6 Q9.2 -0.5,0 7.2 Z" fill="' + fill + '"/>' +
      '<path d="M0 6.5 L0 9.6" stroke="rgba(96,38,18,0.65)" stroke-width="1.2" stroke-linecap="round"/>' +
      '</svg>';
  }
  return '<svg viewBox="-10 -10 20 20" width="100%" height="100%">' +
    '<path d="M0 7 L-2 3.4 L-8.2 4.2 L-4.4 0.5 L-9 -2.5 L-3.2 -2.8 L0 -9.4 L3.2 -2.8 L9 -2.5 L4.4 0.5 L8.2 4.2 L2 3.4 Z" fill="' + fill + '"/>' +
    '<path d="M0 6.2 L0 9.6" stroke="rgba(96,38,18,0.65)" stroke-width="1.2" stroke-linecap="round"/>' +
    '</svg>';
}

function buildComposerDecorSvg(effectId, w, h, r, isLight) {
  var padX = 18;
  var padTop = 28;
  var padBot = 14;
  var boxW = Math.round(w + padX * 2);
  var boxH = Math.round(h + padTop + padBot);
  var x = padX;
  var y = padTop;
  var rad = clamp(Number(r) || 14, 6, Math.min(28, h * 0.45));

  if (effectId === 'frost') {
    var capInset = Math.min(rad * 0.72, 16);
    var cl = x + capInset;
    var cr = x + w - capInset;
    var cw = Math.max(20, cr - cl);
    var ch = 11.5;
    var capD =
      'M' + (cl - 6) + ',' + (y + 1.5) +
      ' Q' + (cl + cw * 0.04) + ',' + (y - ch * 0.96) + ' ' + (cl + cw * 0.14) + ',' + (y - ch * 0.92) +
      ' C' + (cl + cw * 0.32) + ',' + (y - ch * 1.12) + ' ' + (cl + cw * 0.46) + ',' + (y - ch * 0.84) + ' ' + (cl + cw * 0.62) + ',' + (y - ch * 0.98) +
      ' C' + (cl + cw * 0.78) + ',' + (y - ch * 1.14) + ' ' + (cl + cw * 0.92) + ',' + (y - ch * 0.88) + ' ' + (cr + 6) + ',' + (y + 1.5) +
      ' C' + (cl + cw * 0.82) + ',' + (y + 3.8) + ' ' + (cl + cw * 0.68) + ',' + (y + 1.2) + ' ' + (cl + cw * 0.5) + ',' + (y + 3.2) +
      ' C' + (cl + cw * 0.3) + ',' + (y + 4.4) + ' ' + (cl + cw * 0.14) + ',' + (y + 1.4) + ' ' + (cl - 6) + ',' + (y + 1.5) + ' Z';
    var iciclePos = [0.14, 0.27, 0.53, 0.76, 0.87];
    var icicles = '';
    for (var ii = 0; ii < iciclePos.length; ii++) {
      var ix = cl + cw * iciclePos[ii];
      var ilen = 4.8 + ((ii * 37) % 5);
      icicles += '<polygon points="' + (ix - 1.8).toFixed(1) + ',' + (y + 1.5) + ' ' + (ix + 1.8).toFixed(1) + ',' + (y + 1.5) + ' ' + ix.toFixed(1) + ',' + (y + 1.5 + ilen).toFixed(1) + '" fill="rgba(216,239,255,0.68)"/>';
    }
    var corners = [
      { cx: x + w, cy: y, sx: -1, sy: 1, span: Math.min(w * 0.24, 136), d: 1.0 },
      { cx: x + w, cy: y + h, sx: -1, sy: -1, span: Math.min(w * 0.22, 124), d: 0.94 },
      { cx: x, cy: y + h, sx: 1, sy: -1, span: Math.min(w * 0.16, 90), d: 0.72 },
    ];
    var frostPath = '';
    var frostDots = '';
    var frostMist = '';
    for (var ci = 0; ci < corners.length; ci++) {
      var fc = corners[ci];
      frostMist += '<circle cx="' + fc.cx + '" cy="' + fc.cy + '" r="' + fc.span.toFixed(1) + '" fill="url(#agFrMist)" opacity="' + (fc.d * (isLight ? 0.9 : 0.8)).toFixed(2) + '"/>';
      var rng = seededRand(9103 + ci * 733);
      var rays = Math.max(5, Math.round(8 * fc.d));
      for (var ri = 0; ri < rays; ri++) {
        var ang = (0.08 + rng() * 0.84) * (Math.PI * 0.5);
        var len = fc.span * (0.34 + rng() * 0.52);
        var ex = fc.cx + Math.cos(ang) * len * fc.sx;
        var ey = fc.cy + Math.sin(ang) * len * fc.sy;
        var mx = fc.cx + (ex - fc.cx) * 0.55;
        var my = fc.cy + (ey - fc.cy) * 0.55;
        var fl = len * 0.26;
        frostPath += 'M' + fc.cx.toFixed(1) + ',' + fc.cy.toFixed(1) + 'L' + ex.toFixed(1) + ',' + ey.toFixed(1) +
          'M' + mx.toFixed(1) + ',' + my.toFixed(1) + 'L' + (mx + Math.cos(ang + 0.48) * fl * fc.sx).toFixed(1) + ',' + (my + Math.sin(ang + 0.48) * fl * fc.sy).toFixed(1) +
          'M' + mx.toFixed(1) + ',' + my.toFixed(1) + 'L' + (mx + Math.cos(ang - 0.48) * fl * fc.sx).toFixed(1) + ',' + (my + Math.sin(ang - 0.48) * fl * fc.sy).toFixed(1);
      }
      var dotsN = Math.max(10, Math.round(20 * fc.d));
      for (var di = 0; di < dotsN; di++) {
        var da = rng() * Math.PI * 0.5;
        var dd = Math.pow(rng(), 0.72) * fc.span * 0.86;
        var dx = fc.cx + Math.cos(da) * dd * fc.sx;
        var dy = fc.cy + Math.sin(da) * dd * fc.sy;
        frostDots += '<circle cx="' + dx.toFixed(1) + '" cy="' + dy.toFixed(1) + '" r="' + (0.6 + rng() * 0.9).toFixed(1) + '" fill="rgba(244,250,255,0.34)"/>';
      }
    }
    return '<svg class="static-svg" viewBox="0 0 ' + boxW + ' ' + boxH + '">' +
      '<defs>' +
      '<clipPath id="agCardClip"><rect x="' + (x + 0.5) + '" y="' + (y + 0.5) + '" width="' + (w - 1) + '" height="' + (h - 1) + '" rx="' + rad + '" ry="' + rad + '"/></clipPath>' +
      '<linearGradient id="agSnowCap" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="rgba(255,255,255,0.98)"/><stop offset="58%" stop-color="rgba(235,246,255,0.95)"/><stop offset="100%" stop-color="rgba(196,222,248,0.88)"/></linearGradient>' +
      '<radialGradient id="agFrMist"><stop offset="0%" stop-color="rgba(225,243,255,0.28)"/><stop offset="55%" stop-color="rgba(196,228,255,0.1)"/><stop offset="100%" stop-color="rgba(196,228,255,0)"/></radialGradient>' +
      '</defs>' +
      '<g clip-path="url(#agCardClip)">' + frostMist + '<path d="' + frostPath + '" fill="none" stroke="rgba(232,246,255,0.26)" stroke-width="0.85" stroke-linecap="round"/>' + frostDots + '</g>' +
      '<path d="' + capD + '" fill="url(#agSnowCap)" stroke="rgba(255,255,255,0.84)" stroke-width="1"/>' +
      icicles +
      '</svg>';
  }

  if (effectId === 'sakura') {
    var tLen = Math.min(w * 0.28, 128);
    var twigW = Math.round(tLen + 26);
    var twigH = 38;
    var twigLeft = Math.round(x + w - Math.min(18, rad) - tLen - 6);
    var twigTop = Math.round(y - 26);
    var twigCol = isLight ? 'rgba(104,68,76,0.86)' : 'rgba(136,92,104,0.9)';
    var mkBloom = function (fx, fy, sz) {
      var pts = '';
      for (var k = 0; k < 5; k++) {
        var a = (k * Math.PI * 2) / 5;
        var px = fx + Math.cos(a) * sz * 0.62;
        var py = fy + Math.sin(a) * sz * 0.62;
        pts += '<ellipse cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" rx="' + (sz * 0.56).toFixed(1) + '" ry="' + (sz * 0.36).toFixed(1) + '" transform="rotate(' + Math.round((a * 180) / Math.PI) + ' ' + px.toFixed(1) + ' ' + py.toFixed(1) + ')" fill="' + (k % 2 ? '#ffd2e4' : '#ffe8f2') + '"/>';
      }
      pts += '<circle cx="' + fx.toFixed(1) + '" cy="' + fy.toFixed(1) + '" r="' + (sz * 0.28).toFixed(1) + '" fill="#ffe082"/>';
      return pts;
    };
    var petals =
      '<ellipse cx="' + (x + w * 0.11).toFixed(1) + '" cy="' + (y - 1.5) + '" rx="5.2" ry="3.1" transform="rotate(-22 ' + (x + w * 0.11).toFixed(1) + ' ' + (y - 1.5) + ')" fill="#ffcadf"/>' +
      '<ellipse cx="' + (x + w * 0.15).toFixed(1) + '" cy="' + (y - 3) + '" rx="5.8" ry="3.4" transform="rotate(16 ' + (x + w * 0.15).toFixed(1) + ' ' + (y - 3) + ')" fill="#ffe3ee"/>' +
      '<ellipse cx="' + (x + w * 0.45).toFixed(1) + '" cy="' + (y - 1.8) + '" rx="4.8" ry="2.9" transform="rotate(-14 ' + (x + w * 0.45).toFixed(1) + ' ' + (y - 1.8) + ')" fill="#ffd4e5"/>';
    var tx0 = twigW - 8;
    var ty0 = 28;
    var twigSvg = '<svg viewBox="0 0 ' + twigW + ' ' + twigH + '" width="' + twigW + '" height="' + twigH + '">' +
      '<path d="M' + tx0 + ',' + (ty0 - 12) + ' Q' + (tx0 - tLen * 0.35).toFixed(1) + ',' + (ty0 - 5) + ' ' + (tx0 - tLen).toFixed(1) + ',' + (ty0 - 9) + '" fill="none" stroke="' + twigCol + '" stroke-width="2.2" stroke-linecap="round"/>' +
      '<path d="M' + (tx0 - tLen * 0.42).toFixed(1) + ',' + (ty0 - 6.5) + ' Q' + (tx0 - tLen * 0.56).toFixed(1) + ',' + (ty0 - 15) + ' ' + (tx0 - tLen * 0.7).toFixed(1) + ',' + (ty0 - 17) + '" fill="none" stroke="' + twigCol + '" stroke-width="1.4" stroke-linecap="round"/>' +
      mkBloom(tx0 - tLen * 0.22, ty0 - 6, 4.8) +
      mkBloom(tx0 - tLen * 0.54, ty0 - 8, 5.8) +
      mkBloom(tx0 - tLen * 0.72, ty0 - 16.5, 4.5) +
      mkBloom(tx0 - tLen * 0.94, ty0 - 9, 5.1) +
      '</svg>';
    return '<svg class="static-svg" viewBox="0 0 ' + boxW + ' ' + boxH + '">' +
      '<defs>' +
      '<clipPath id="agCardClip"><rect x="' + (x + 0.5) + '" y="' + (y + 0.5) + '" width="' + (w - 1) + '" height="' + (h - 1) + '" rx="' + rad + '" ry="' + rad + '"/></clipPath>' +
      '<radialGradient id="agSkMist"><stop offset="0%" stop-color="rgba(255,178,210,0.22)"/><stop offset="100%" stop-color="rgba(255,178,210,0)"/></radialGradient>' +
      '</defs>' +
      '<g clip-path="url(#agCardClip)"><circle cx="' + (x + w) + '" cy="' + y + '" r="' + Math.min(w * 0.28, 130) + '" fill="url(#agSkMist)"/></g>' +
      petals +
      '</svg>' +
      '<div class="c-layer c-twig" style="left:' + twigLeft + 'px;top:' + twigTop + 'px;width:' + twigW + 'px;height:' + twigH + 'px">' + twigSvg + '</div>';
  }

  if (effectId === 'rain') {
    var dropH = Math.max(24, Math.round(h - 12));
    var drops = [
      { rx: 0.035, dd: '5.2s', dl: '0s' },
      { rx: 0.945, dd: '6.1s', dl: '-2.4s' },
      { rx: 0.895, dd: '4.7s', dl: '-3.6s' },
    ];
    var dropLayers = '';
    for (var ri2 = 0; ri2 < drops.length; ri2++) {
      var dr = drops[ri2];
      var dLeft = Math.round(x + w * dr.rx - 5);
      dropLayers += '<div class="c-drop-track" style="left:' + dLeft + 'px;top:' + (y + 4) + 'px;height:' + dropH + 'px">' +
        '<div class="c-drop-run" style="animation-duration:' + dr.dd + ';animation-delay:' + dr.dl + '">' +
        '<span class="c-drop-tail"></span><span class="c-drop-bead"></span>' +
        '</div></div>';
    }
    var sp1 = Math.round(x + w * 0.24 - 6);
    var sp2 = Math.round(x + w * 0.72 - 6);
    var splashLayers =
      '<div class="c-layer c-splash" style="left:' + sp1 + 'px;top:' + (y - 5) + 'px;animation-duration:2.5s;animation-delay:0s"></div>' +
      '<div class="c-layer c-splash" style="left:' + sp2 + 'px;top:' + (y - 5) + 'px;animation-duration:3.1s;animation-delay:-1.4s"></div>';
    return '<svg class="static-svg" viewBox="0 0 ' + boxW + ' ' + boxH + '">' +
      '<defs>' +
      '<clipPath id="agCardClip"><rect x="' + (x + 0.5) + '" y="' + (y + 0.5) + '" width="' + (w - 1) + '" height="' + (h - 1) + '" rx="' + rad + '" ry="' + rad + '"/></clipPath>' +
      '<linearGradient id="agRainRim" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="rgba(154,212,255,0.06)"/><stop offset="30%" stop-color="rgba(204,236,255,0.56)"/><stop offset="70%" stop-color="rgba(218,242,255,0.58)"/><stop offset="100%" stop-color="rgba(154,212,255,0.06)"/></linearGradient>' +
      '<linearGradient id="agRainWash" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="rgba(168,216,255,0.16)"/><stop offset="100%" stop-color="rgba(168,216,255,0)"/></linearGradient>' +
      '</defs>' +
      '<g clip-path="url(#agCardClip)"><rect x="' + x + '" y="' + y + '" width="' + w + '" height="24" fill="url(#agRainWash)"/></g>' +
      '<line x1="' + (x + rad) + '" y1="' + (y + 0.5) + '" x2="' + (x + w - rad) + '" y2="' + (y + 0.5) + '" stroke="url(#agRainRim)" stroke-width="2"/>' +
      '</svg>' +
      dropLayers +
      splashLayers;
  }

  if (effectId === 'firefly') {
    var vCol = isLight ? 'rgba(54,112,68,0.74)' : 'rgba(84,168,106,0.68)';
    return '<svg class="static-svg" viewBox="0 0 ' + boxW + ' ' + boxH + '">' +
      '<g fill="none" stroke="' + vCol + '" stroke-linecap="round">' +
      '<path d="M' + (x + rad + 6) + ',' + (y + 1) + ' Q' + (x + rad + 2) + ',' + (y - 9) + ' ' + (x + rad - 4) + ',' + (y - 16) + '" stroke-width="1.6"/>' +
      '<path d="M' + (x + rad + 14) + ',' + (y + 1) + ' Q' + (x + rad + 17) + ',' + (y - 11) + ' ' + (x + rad + 22) + ',' + (y - 19) + '" stroke-width="1.4"/>' +
      '<path d="M' + (x + w - rad - 8) + ',' + (y + 1) + ' Q' + (x + w - rad - 4) + ',' + (y - 10) + ' ' + (x + w - rad + 3) + ',' + (y - 17) + '" stroke-width="1.5"/>' +
      '<path d="M' + (x + w - rad - 18) + ',' + (y + 1) + ' Q' + (x + w - rad - 21) + ',' + (y - 8) + ' ' + (x + w - rad - 26) + ',' + (y - 13) + '" stroke-width="1.2"/>' +
      '</g></svg>' +
      '<div class="c-layer c-ff c-ff-warm" style="left:' + Math.round(x + rad + 13) + 'px;top:' + Math.round(y - 26) + 'px;animation-delay:0s"></div>' +
      '<div class="c-layer c-ff c-ff-green" style="left:' + Math.round(x + w - rad - 25) + 'px;top:' + Math.round(y - 23) + 'px;animation-delay:-1.6s"></div>';
  }

  if (effectId === 'maple') {
    var staticLeaves = [
      { p: 0.14, dy: -1.4, sz: 0.65, rot: 24, kind: 1, fill: '#efb842' },
      { p: 0.62, dy: -1.8, sz: 0.68, rot: -10, kind: 0, fill: '#ef8b34' },
      { p: 0.92, dy: -1.4, sz: 0.64, rot: -30, kind: 1, fill: '#efb842' },
    ];
    var leafSvg = '';
    for (var li = 0; li < staticLeaves.length; li++) {
      var lf = staticLeaves[li];
      var lx = (x + w * lf.p).toFixed(1);
      var ly = (y + lf.dy).toFixed(1);
      var d = lf.kind === 1
        ? 'M0 7.2 Q-9.2 -0.5,-7.2 -6 Q-3.5 -8.8,-0.6 -5.5 L0 -3.2 L0.6 -5.5 Q3.5 -8.8,7.2 -6 Q9.2 -0.5,0 7.2 Z'
        : 'M0 7 L-2 3.4 L-8.2 4.2 L-4.4 0.5 L-9 -2.5 L-3.2 -2.8 L0 -9.4 L3.2 -2.8 L9 -2.5 L4.4 0.5 L8.2 4.2 L2 3.4 Z';
      leafSvg += '<g transform="translate(' + lx + ',' + ly + ') scale(' + lf.sz + ') rotate(' + lf.rot + ')"><path d="' + d + '" fill="' + lf.fill + '"/></g>';
    }
    var bob1 = '<div class="c-layer c-leaf" style="left:' + Math.round(x + w * 0.09 - 8) + 'px;top:' + Math.round(y - 10) + 'px;width:16px;height:16px">' + makeLeafSvg(0, 0) + '</div>';
    var bob2 = '<div class="c-layer c-leaf" style="left:' + Math.round(x + w * 0.87 - 8) + 'px;top:' + Math.round(y - 11) + 'px;width:16px;height:16px;animation-delay:-2.1s">' + makeLeafSvg(0, 1) + '</div>';
    return '<svg class="static-svg" viewBox="0 0 ' + boxW + ' ' + boxH + '">' +
      '<defs>' +
      '<clipPath id="agCardClip"><rect x="' + (x + 0.5) + '" y="' + (y + 0.5) + '" width="' + (w - 1) + '" height="' + (h - 1) + '" rx="' + rad + '" ry="' + rad + '"/></clipPath>' +
      '<linearGradient id="agAutRim" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="rgba(244,152,62,0.16)"/><stop offset="50%" stop-color="rgba(235,96,52,0.06)"/><stop offset="100%" stop-color="rgba(246,186,72,0.18)"/></linearGradient>' +
      '</defs>' +
      '<g clip-path="url(#agCardClip)"><rect x="' + x + '" y="' + y + '" width="' + w + '" height="28" fill="url(#agAutRim)"/></g>' +
      leafSvg +
      '</svg>' + bob1 + bob2;
  }

  if (effectId === 'meteor') {
    var span = Math.max(40, Math.round(w - rad * 2));
    var starSvg1 = '<svg viewBox="-6 -6 12 12" width="10" height="10"><path d="M0,-5 Q0.8,-0.8 5,0 Q0.8,0.8 0,5 Q-0.8,0.8 -5,0 Q-0.8,-0.8 0,-5 Z" fill="rgba(232,244,255,0.96)"/></svg>';
    var starSvg2 = '<svg viewBox="-6 -6 12 12" width="8" height="8"><path d="M0,-5 Q0.8,-0.8 5,0 Q0.8,0.8 0,5 Q-0.8,0.8 -5,0 Q-0.8,-0.8 0,-5 Z" fill="rgba(255,224,164,0.92)"/></svg>';
    return '<svg class="static-svg" viewBox="0 0 ' + boxW + ' ' + boxH + '">' +
      '<defs>' +
      '<clipPath id="agCardClip"><rect x="' + (x + 0.5) + '" y="' + (y + 0.5) + '" width="' + (w - 1) + '" height="' + (h - 1) + '" rx="' + rad + '" ry="' + rad + '"/></clipPath>' +
      '<linearGradient id="agAurLine" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="rgba(104,168,255,0.06)"/><stop offset="24%" stop-color="rgba(92,232,224,0.68)"/><stop offset="54%" stop-color="rgba(154,134,255,0.78)"/><stop offset="82%" stop-color="rgba(248,206,134,0.64)"/><stop offset="100%" stop-color="rgba(104,168,255,0.06)"/></linearGradient>' +
      '<linearGradient id="agAurHaze" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="rgba(132,168,255,0.16)"/><stop offset="100%" stop-color="rgba(132,168,255,0)"/></linearGradient>' +
      '</defs>' +
      '<g clip-path="url(#agCardClip)"><rect x="' + x + '" y="' + y + '" width="' + w + '" height="24" fill="url(#agAurHaze)"/></g>' +
      '<line x1="' + (x + rad * 0.65) + '" y1="' + (y + 0.5) + '" x2="' + (x + w - rad * 0.65) + '" y2="' + (y + 0.5) + '" stroke="rgba(136,178,255,0.22)" stroke-width="5"/>' +
      '<line x1="' + (x + rad * 0.65) + '" y1="' + (y + 0.5) + '" x2="' + (x + w - rad * 0.65) + '" y2="' + (y + 0.5) + '" stroke="url(#agAurLine)" stroke-width="2.1"/>' +
      '</svg>' +
      '<div class="c-track-x" style="left:' + Math.round(x + rad) + 'px;top:' + (y - 5) + 'px;width:' + span + 'px">' +
      '<div class="c-aur-run" style="animation-duration:7.6s;animation-delay:0s">' + starSvg1 + '</div>' +
      '<div class="c-aur-run" style="animation-duration:9.4s;animation-delay:-4.2s">' + starSvg2 + '</div>' +
      '</div>';
  }

  if (effectId === 'matrix') {
    var brk = Math.min(13, Math.min(w, h) * 0.25);
    var pad = 2.5;
    var scanW = Math.round(Math.min(w * 0.34, 120));
    var scanSpan = Math.max(20, Math.round(w - rad * 2 - scanW));
    var eqBars = '';
    var barN = 5;
    var startX = x + w * 0.5 - ((barN - 1) * 6) * 0.5;
    for (var bi = 0; bi < barN; bi++) {
      var env = 1 - Math.abs(bi - 2) / 3.2;
      var bh = Math.round(5 + env * 5);
      eqBars += '<div class="c-layer c-bar" style="left:' + Math.round(startX + bi * 6 - 1) + 'px;top:' + (y - 2 - bh) + 'px;height:' + bh + 'px;animation-duration:' + (1.2 + (bi % 3) * 0.35).toFixed(2) + 's;animation-delay:-' + (bi * 0.28).toFixed(2) + 's"></div>';
    }
    return '<svg class="static-svg" viewBox="0 0 ' + boxW + ' ' + boxH + '">' +
      '<path d="M' + (x - pad) + ',' + (y + brk) + ' L' + (x - pad) + ',' + (y - pad) + ' L' + (x + brk) + ',' + (y - pad) +
      ' M' + (x + w - brk) + ',' + (y - pad) + ' L' + (x + w + pad) + ',' + (y - pad) + ' L' + (x + w + pad) + ',' + (y + brk) +
      ' M' + (x - pad) + ',' + (y + h - brk) + ' L' + (x - pad) + ',' + (y + h + pad) + ' L' + (x + brk) + ',' + (y + h + pad) +
      ' M' + (x + w - brk) + ',' + (y + h + pad) + ' L' + (x + w + pad) + ',' + (y + h + pad) + ' L' + (x + w + pad) + ',' + (y + h - brk) + '" fill="none" stroke="rgba(66,232,174,0.62)" stroke-width="1.5"/>' +
      '</svg>' +
      '<div class="c-track-x" style="left:' + Math.round(x + rad) + 'px;top:' + (y - 1) + 'px;width:' + scanSpan + 'px;height:3px">' +
      '<div class="c-scan-run"><span class="c-scan-bar" style="width:' + scanW + 'px"></span></div>' +
      '</div>' +
      eqBars;
  }
  return '';
}

function buildStageParticlesMarkup(effectId, intensity, liteMode) {
  var intFactor = clamp((Number(intensity) || 100) / 100, 0.25, 1.5);
  var liteMul = liteMode ? 0.55 : 1;
  var rng = seededRand(effectId.split('').reduce(function (a, c) { return a * 31 + c.charCodeAt(0); }, 109));
  var html = '';

  if (effectId === 'frost') {
    var n = clamp(Math.round(24 * intFactor * liteMul), 8, 36);
    var crysSvg = makeSnowCrystalSvg();
    var snowCls = ['snow-a', 'snow-b', 'snow-c'];
    for (var i = 0; i < n; i++) {
      var x = (rng() * 100).toFixed(1);
      var dur = (8.5 + rng() * 8.5).toFixed(2);
      var delay = (-rng() * 16).toFixed(2);
      var sw = (3.2 + rng() * 3.4).toFixed(2);
      var cls = snowCls[i % 3];
      var isCrys = i % 4 === 0;
      if (isCrys) {
        var szC = (9 + rng() * 6).toFixed(1);
        html += '<div class="p ' + cls + '" style="left:' + x + '%;top:-24px;animation-duration:' + dur + 's;animation-delay:' + delay + 's"><span class="snow-sway" style="animation-duration:' + sw + 's;animation-delay:' + delay + 's"><span class="snow-crys" style="width:' + szC + 'px;height:' + szC + 'px;opacity:' + (0.45 + rng() * 0.4).toFixed(2) + ';animation-duration:' + (8 + rng() * 10).toFixed(1) + 's">' + crysSvg + '</span></span></div>';
      } else {
        var sz = (3.5 + rng() * 5.2).toFixed(1);
        html += '<div class="p ' + cls + '" style="left:' + x + '%;top:-24px;animation-duration:' + dur + 's;animation-delay:' + delay + 's"><span class="snow-sway snow-dot" style="width:' + sz + 'px;height:' + sz + 'px;opacity:' + (0.34 + rng() * 0.52).toFixed(2) + ';animation-duration:' + sw + 's;animation-delay:' + delay + 's"></span></div>';
      }
    }
    return html;
  }

  if (effectId === 'sakura') {
    var ns = clamp(Math.round(18 * intFactor * liteMul), 6, 28);
    var p0 = makeSakuraPetalSvg(false);
    var p1 = makeSakuraPetalSvg(true);
    for (var s = 0; s < ns; s++) {
      var sx = (rng() * 106 - 6).toFixed(1);
      var sd = (9 + rng() * 8).toFixed(2);
      var sdl = (-rng() * 15).toFixed(2);
      var ssw = (3.2 + rng() * 3.2).toFixed(2);
      var ssz = (9 + rng() * 7).toFixed(1);
      html += '<div class="p ' + (s % 2 ? 'sak-b' : 'sak-a') + '" style="left:' + sx + '%;top:-28px;animation-duration:' + sd + 's;animation-delay:' + sdl + 's"><span class="sak-flip" style="width:' + ssz + 'px;height:' + ssz + 'px;opacity:' + (0.48 + rng() * 0.44).toFixed(2) + ';animation-duration:' + ssw + 's;animation-delay:' + sdl + 's">' + (s % 2 ? p1 : p0) + '</span></div>';
    }
    return html;
  }

  if (effectId === 'rain') {
    var nr = clamp(Math.round(22 * intFactor * liteMul), 8, 34);
    for (var r = 0; r < nr; r++) {
      var rx = (rng() * 112 - 2).toFixed(1);
      var rd = (0.95 + rng() * 0.72).toFixed(2);
      var rdl = (-rng() * 1.8).toFixed(2);
      var rlen = (12 + rng() * 16).toFixed(0);
      var rop = (0.28 + rng() * 0.38).toFixed(2);
      html += '<div class="p rain-drop" style="left:' + rx + '%;top:-36px;height:' + rlen + 'px;opacity:' + rop + ';animation-duration:' + rd + 's;animation-delay:' + rdl + 's"></div>';
    }
    return html;
  }

  if (effectId === 'firefly') {
    var nf = clamp(Math.round(14 * intFactor * liteMul), 6, 22);
    var ffCls = ['ff-a', 'ff-b', 'ff-c'];
    for (var f = 0; f < nf; f++) {
      var fx = (5 + rng() * 90).toFixed(1);
      var fy = (8 + rng() * 82).toFixed(1);
      var fd = (11 + rng() * 11).toFixed(1);
      var fdl = (-rng() * 14).toFixed(1);
      var fpl = (2.4 + rng() * 2.6).toFixed(2);
      var fsz = (11 + rng() * 10).toFixed(0);
      html += '<div class="p ' + ffCls[f % 3] + '" style="left:' + fx + '%;top:' + fy + '%;animation-duration:' + fd + 's;animation-delay:' + fdl + 's"><span class="ff-orb ' + (f % 3 === 0 ? 'ff-green' : 'ff-warm') + '" style="width:' + fsz + 'px;height:' + fsz + 'px;animation-duration:' + fpl + 's;animation-delay:' + fdl + 's"></span></div>';
    }
    return html;
  }

  if (effectId === 'maple') {
    var nm = clamp(Math.round(14 * intFactor * liteMul), 6, 22);
    for (var m = 0; m < nm; m++) {
      var mx = (rng() * 104 - 4).toFixed(1);
      var md = (10 + rng() * 8.5).toFixed(2);
      var mdl = (-rng() * 16).toFixed(2);
      var msw = (3.4 + rng() * 3.0).toFixed(2);
      var msz = (12 + rng() * 8).toFixed(1);
      var svgL = makeLeafSvg(m % 3 === 0 ? 1 : 0, m % 3);
      html += '<div class="p ' + (m % 2 ? 'map-b' : 'map-a') + '" style="left:' + mx + '%;top:-32px;animation-duration:' + md + 's;animation-delay:' + mdl + 's"><span class="map-glide" style="width:' + msz + 'px;height:' + msz + 'px;opacity:' + (0.5 + rng() * 0.42).toFixed(2) + ';animation-duration:' + msw + 's;animation-delay:' + mdl + 's">' + svgL + '</span></div>';
    }
    return html;
  }

  if (effectId === 'meteor') {
    var nst = clamp(Math.round(20 * intFactor * liteMul), 8, 30);
    for (var st = 0; st < nst; st++) {
      var stx = (rng() * 98).toFixed(1);
      var sty = (rng() * 92).toFixed(1);
      var stsz = (1.6 + rng() * 2.1).toFixed(1);
      var std = (2.2 + rng() * 3.6).toFixed(2);
      var stdl = (-rng() * 4).toFixed(2);
      var col = st % 4 === 0 ? 'rgba(255,224,168,0.9)' : 'rgba(218,236,255,0.9)';
      html += '<div class="p star-dot" style="left:' + stx + '%;top:' + sty + '%;width:' + stsz + 'px;height:' + stsz + 'px;background:' + col + ';animation-duration:' + std + 's;animation-delay:' + stdl + 's"></div>';
    }
    var nMet = liteMode ? 2 : 3;
    for (var mt = 0; mt < nMet; mt++) {
      var mtx = (42 + rng() * 56).toFixed(1);
      var mty = (4 + rng() * 32).toFixed(1);
      var mtd = (6.5 + mt * 3.1 + rng() * 2).toFixed(2);
      var mtdl = (-rng() * 8).toFixed(2);
      var mbg = mt === 1
        ? 'linear-gradient(to left,rgba(255,255,255,.95) 0%,rgba(255,214,138,.62) 32%,rgba(255,214,138,0) 100%)'
        : 'linear-gradient(to left,rgba(255,255,255,.95) 0%,rgba(154,208,255,.62) 32%,rgba(154,208,255,0) 100%)';
      html += '<div class="p meteor-streak" style="left:' + mtx + '%;top:' + mty + '%;width:' + (95 + mt * 24) + 'px;background:' + mbg + ';animation-duration:' + mtd + 's;animation-delay:' + mtdl + 's"></div>';
    }
    return html;
  }

  if (effectId === 'matrix') {
    var glyphs = '01ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ<>/{}[]';
    var nCol = clamp(Math.round(12 * intFactor * liteMul), 5, 18);
    var gap = 96 / Math.max(1, nCol);
    for (var mc = 0; mc < nCol; mc++) {
      var cx = (2 + mc * gap + rng() * gap * 0.5).toFixed(1);
      var cd = (6.5 + rng() * 6.5).toFixed(2);
      var cdl = (-rng() * 12).toFixed(2);
      var cop = (0.2 + rng() * 0.16).toFixed(2);
      var rows = 6 + Math.floor(rng() * 5);
      var colHtml = '';
      for (var rw = 0; rw < rows; rw++) {
        var ch = glyphs.charAt(Math.floor(rng() * glyphs.length));
        if (ch === '<') ch = '&lt;';
        else if (ch === '>') ch = '&gt;';
        var cCls = rw === rows - 1 ? 'mat-hi' : rw < 2 ? 'mat-dim' : 'mat-mid';
        colHtml += '<span class="' + cCls + '">' + ch + '</span>' + (rw < rows - 1 ? '\n' : '');
      }
      html += '<div class="p mat-col" style="left:' + cx + '%;top:-170px;opacity:' + cop + ';animation-duration:' + cd + 's;animation-delay:' + cdl + 's">' + colHtml + '</div>';
    }
    return html;
  }
  return '';
}

/**
 * Creates a zero-rAF ambient controller powered by pure CSS GPU compositor animations + SVG.
 */
export function createAmbientController(options) {
  var opts = options && typeof options === 'object' ? options : {};
  var mode = opts.mode === 'sidecar' ? 'sidecar' : 'host';
  var getComposerElement = typeof opts.getComposerElement === 'function' ? opts.getComposerElement : null;
  var showCornerPill = Boolean(opts.showCornerPill);

  var cfg = normalizeAmbientConfig({});
  var disposed = false;
  var hiddenByUser = false;
  var userOverrideEffect = '';
  var liteMode = false;
  var isLightTheme = false;
  var lang = 'zh-CN';

  var stageHost = opts.container || opts.canvas || null;
  var ownsStageHost = !stageHost;
  var stageShadow = null;
  var stageWrap = null;

  var composerHost = null;
  var composerShadow = null;
  var composerWrap = null;

  var pillHost = null;
  var pillShadow = null;
  var pillLabelEl = null;
  var pillCycleBtn = null;
  var pillHideBtn = null;

  var activeStageSig = '';
  var activeComposerSig = '';
  var lastComposerGeom = '';
  var lastTypeBurstTs = 0;
  var resizeObs = null;
  var observedComposerEl = null;
  var observedParentEl = null;
  var syncGeomTimer = 0;
  var hideGraceTimer = 0;

  function getEffectiveEffect() {
    if (hiddenByUser) return 'none';
    if (userOverrideEffect && AMBIENT_EFFECT_IDS.indexOf(userOverrideEffect) >= 0) {
      return userOverrideEffect;
    }
    return cfg.ambientEffect;
  }

  function wantsStageParticles() {
    if (getEffectiveEffect() === 'none') return false;
    if (mode === 'sidecar') return Boolean(cfg.ambientScopeConsole || cfg.ambientScopeFullscreen);
    return Boolean(cfg.ambientScopeHostWindow || cfg.ambientScopeFullscreen);
  }

  function wantsComposerDecor() {
    if (mode !== 'host') return false;
    if (getEffectiveEffect() === 'none') return false;
    return Boolean(cfg.ambientScopeComposer || cfg.ambientScopeFullscreen);
  }

  function wantsAnyActive() {
    return wantsStageParticles() || wantsComposerDecor();
  }

  function getPresetMeta(id) {
    for (var i = 0; i < AMBIENT_EFFECT_PRESETS.length; i++) {
      if (AMBIENT_EFFECT_PRESETS[i].id === id) return AMBIENT_EFFECT_PRESETS[i];
    }
    return AMBIENT_EFFECT_PRESETS[0];
  }

  function ensureStageMount() {
    if (stageWrap && stageHost && stageHost.isConnected !== false) return true;
    if (!stageHost) {
      if (typeof document === 'undefined' || !document.body) return false;
      var existing = document.getElementById('agy-monitor-ambient-stage');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      stageHost = document.createElement('div');
      stageHost.id = 'agy-monitor-ambient-stage';
      stageHost.setAttribute('aria-hidden', 'true');
      stageHost.style.cssText =
        'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483490;display:block;contain:strict;';
      document.body.appendChild(stageHost);
    }
    if (!stageShadow) {
      stageShadow = stageHost.shadowRoot || (stageHost.attachShadow ? stageHost.attachShadow({ mode: 'open' }) : stageHost);
      if (stageShadow && typeof document !== 'undefined' && typeof document.createElement === 'function') {
        var st = document.createElement('style');
        st.textContent = STAGE_CSS;
        stageWrap = document.createElement('div');
        stageWrap.className = 'stage';
        stageShadow.textContent = '';
        stageShadow.appendChild(st);
        stageShadow.appendChild(stageWrap);
      }
    }
    return Boolean(stageWrap);
  }

  function clearStageDom() {
    activeStageSig = '';
    if (stageWrap) stageWrap.textContent = '';
    if (stageHost && stageHost.style) stageHost.style.display = 'none';
  }

  function ensureComposerMount() {
    if (composerWrap && composerHost && composerHost.isConnected) return true;
    if (typeof document === 'undefined' || !document.body) return false;
    var existing = document.getElementById('agy-monitor-ambient-composer');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    composerHost = document.createElement('div');
    composerHost.id = 'agy-monitor-ambient-composer';
    composerHost.setAttribute('aria-hidden', 'true');
    composerHost.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483492;display:none;will-change:transform;';
    composerShadow = composerHost.attachShadow ? composerHost.attachShadow({ mode: 'open' }) : composerHost;
    var st = document.createElement('style');
    st.textContent = COMPOSER_DECOR_CSS;
    composerWrap = document.createElement('div');
    composerWrap.className = 'wrap';
    composerShadow.appendChild(st);
    composerShadow.appendChild(composerWrap);
    document.body.appendChild(composerHost);
    return true;
  }

  function clearComposerDom() {
    activeComposerSig = '';
    lastComposerGeom = '';
    if (hideGraceTimer) { clearTimeout(hideGraceTimer); hideGraceTimer = 0; }
    if (composerWrap) composerWrap.textContent = '';
    if (composerHost && composerHost.style) composerHost.style.display = 'none';
    if (resizeObs) {
      if (observedComposerEl) {
        try { resizeObs.unobserve(observedComposerEl); } catch (e) {}
        observedComposerEl = null;
      }
      if (observedParentEl) {
        try { resizeObs.unobserve(observedParentEl); } catch (e) {}
        observedParentEl = null;
      }
    }
  }

  function ensureCornerPill() {
    if (!showCornerPill || mode !== 'host' || typeof document === 'undefined' || !document.body) return;
    if (pillHost && pillHost.isConnected) {
      syncCornerPillUi();
      return;
    }
    var existing = document.getElementById('agy-monitor-ambient-pill');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    pillHost = document.createElement('div');
    pillHost.id = 'agy-monitor-ambient-pill';
    pillHost.style.cssText =
      'position:fixed;top:46px;right:18px;z-index:2147483505;pointer-events:auto;';
    pillShadow = pillHost.attachShadow ? pillHost.attachShadow({ mode: 'open' }) : pillHost;
    var st = document.createElement('style');
    st.textContent =
      '.pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px 4px 8px;border-radius:999px;' +
      'font:500 11.5px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;' +
      'background:rgba(20,23,33,0.68);color:rgba(240,244,252,0.88);border:1px solid rgba(255,255,255,0.14);' +
      'box-shadow:0 4px 14px rgba(0,0,0,0.22);opacity:0.56;transition:opacity .18s ease,transform .18s ease;}' +
      '.pill:hover{opacity:0.98;transform:translateY(-1px);background:rgba(22,26,38,0.88);}' +
      '.pill.is-light{background:rgba(255,255,255,0.78);color:rgba(24,28,38,0.88);border-color:rgba(20,28,45,0.12);}' +
      'button{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 3px;}' +
      '.cyc{font-size:12px;opacity:.85;}' +
      '.cyc:hover{opacity:1;}' +
      '.sep{width:1px;height:11px;background:currentColor;opacity:.22;}' +
      '.hide{display:inline-flex;align-items:center;gap:4px;opacity:.9;}' +
      '.hide:hover{opacity:1;}';
    var wrap = document.createElement('div');
    wrap.className = 'pill';
    pillCycleBtn = document.createElement('button');
    pillCycleBtn.type = 'button';
    pillCycleBtn.className = 'cyc';
    pillCycleBtn.textContent = '✦';
    pillCycleBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var cur = getEffectiveEffect();
      var idx = AMBIENT_ACTIVE_IDS.indexOf(cur);
      var next = AMBIENT_ACTIVE_IDS[(idx + 1) % AMBIENT_ACTIVE_IDS.length];
      userOverrideEffect = next;
      hiddenByUser = false;
      syncAllDom();
      if (typeof opts.onUserCycle === 'function') opts.onUserCycle(next);
    });
    var sep = document.createElement('span');
    sep.className = 'sep';
    pillHideBtn = document.createElement('button');
    pillHideBtn.type = 'button';
    pillHideBtn.className = 'hide';
    pillLabelEl = document.createElement('span');
    var xSpan = document.createElement('span');
    xSpan.textContent = '×';
    pillHideBtn.appendChild(pillLabelEl);
    pillHideBtn.appendChild(xSpan);
    pillHideBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      hiddenByUser = true;
      clearStageDom();
      clearComposerDom();
      syncCornerPillUi();
      if (typeof opts.onUserHide === 'function') opts.onUserHide();
    });
    wrap.appendChild(pillCycleBtn);
    wrap.appendChild(sep);
    wrap.appendChild(pillHideBtn);
    pillShadow.appendChild(st);
    pillShadow.appendChild(wrap);
    document.body.appendChild(pillHost);
    syncCornerPillUi();
  }

  function syncCornerPillUi() {
    if (!pillHost || !pillShadow) return;
    if (!wantsAnyActive()) {
      pillHost.style.display = 'none';
      return;
    }
    pillHost.style.display = '';
    var meta = getPresetMeta(getEffectiveEffect());
    var isEn = lang === 'en';
    if (pillLabelEl) pillLabelEl.textContent = isEn ? 'Hide ' + meta.en : '隐藏' + meta.zh;
    if (pillCycleBtn) pillCycleBtn.title = isEn ? 'Switch ambient effect' : '切换下一个氛围彩蛋';
    var wrap = pillShadow.querySelector ? pillShadow.querySelector('.pill') : null;
    if (wrap) wrap.classList.toggle('is-light', isLightTheme);
  }

  function syncPauseState() {
    var paused = typeof document !== 'undefined' && Boolean(document.hidden);
    if (stageWrap) stageWrap.classList.toggle('is-paused', paused);
    if (composerWrap) composerWrap.classList.toggle('is-paused', paused);
  }

  function syncStageDom() {
    if (!wantsStageParticles()) {
      clearStageDom();
      return;
    }
    if (!ensureStageMount()) {
      if (stageHost && stageHost.style) stageHost.style.display = 'block';
      return;
    }
    var eff = getEffectiveEffect();
    var sig = eff + '|' + cfg.ambientIntensity + '|' + (liteMode ? '1' : '0');
    if (stageHost && stageHost.style) stageHost.style.display = 'block';
    if (stageWrap) stageWrap.classList.toggle('is-light', isLightTheme);
    if (sig !== activeStageSig) {
      activeStageSig = sig;
      stageWrap.innerHTML = buildStageParticlesMarkup(eff, cfg.ambientIntensity, liteMode);
    }
    syncPauseState();
  }

  function syncComposerPositionAndSvg() {
    if (!wantsComposerDecor() || !getComposerElement) {
      clearComposerDom();
      return;
    }
    var el = null;
    try { el = getComposerElement(); } catch (e) {}
    if (!el || !el.isConnected) {
      if (!hideGraceTimer && composerHost && composerHost.style.display !== 'none') {
        hideGraceTimer = setTimeout(function () {
          hideGraceTimer = 0;
          if (!disposed) clearComposerDom();
        }, 420);
      }
      return;
    }
    var r = null;
    try { r = el.getBoundingClientRect(); } catch (e) {}
    if (!r || r.width < 120 || r.height < 36 || r.bottom < 0 || r.top > (window.innerHeight || 1200)) {
      if (!hideGraceTimer && composerHost && composerHost.style.display !== 'none') {
        hideGraceTimer = setTimeout(function () {
          hideGraceTimer = 0;
          if (!disposed) clearComposerDom();
        }, 420);
      }
      return;
    }
    if (hideGraceTimer) { clearTimeout(hideGraceTimer); hideGraceTimer = 0; }
    if (!ensureComposerMount()) return;

    // Attach ResizeObserver to composer & parent container so resize/sidebar collapse is 100% event-driven
    if (typeof ResizeObserver === 'function') {
      if (!resizeObs) {
        resizeObs = new ResizeObserver(function () {
          scheduleComposerGeomSync();
        });
      }
      if (observedComposerEl !== el) {
        if (observedComposerEl) {
          try { resizeObs.unobserve(observedComposerEl); } catch (e) {}
        }
        observedComposerEl = el;
        try { resizeObs.observe(el); } catch (e) {}
      }
      var parentEl = el.parentElement || null;
      if (observedParentEl !== parentEl) {
        if (observedParentEl) {
          try { resizeObs.unobserve(observedParentEl); } catch (e) {}
        }
        observedParentEl = parentEl;
        if (parentEl && parentEl !== el) {
          try { resizeObs.observe(parentEl); } catch (e) {}
        }
      }
    }

    var cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
    var rad = Math.round(cs ? parseFloat(cs.borderTopLeftRadius) || 14 : 14);
    var padX = 18;
    var padTop = 28;
    var padBot = 14;
    var left = Math.round(r.left - padX);
    var top = Math.round(r.top - padTop);
    var cw = Math.round(r.width);
    var ch = Math.round(r.height);
    var boxW = cw + padX * 2;
    var boxH = ch + padTop + padBot;

    var geomKey = left + ',' + top + ',' + boxW + ',' + boxH;
    if (geomKey !== lastComposerGeom) {
      lastComposerGeom = geomKey;
      composerHost.style.display = 'block';
      composerHost.style.width = boxW + 'px';
      composerHost.style.height = boxH + 'px';
      composerHost.style.transform = 'translate3d(' + left + 'px,' + top + 'px,0)';
    } else if (composerHost.style.display !== 'block') {
      composerHost.style.display = 'block';
    }

    var eff = getEffectiveEffect();
    var svgSig = eff + '|' + cw + 'x' + ch + '|' + rad + '|' + (isLightTheme ? 'L' : 'D');
    if (svgSig !== activeComposerSig) {
      activeComposerSig = svgSig;
      composerWrap.innerHTML = buildComposerDecorSvg(eff, cw, ch, rad, isLightTheme);
    }
    syncPauseState();
  }

  function scheduleComposerGeomSync() {
    if (disposed || syncGeomTimer || !wantsComposerDecor()) return;
    syncGeomTimer = setTimeout(function () {
      syncGeomTimer = 0;
      if (!disposed) syncComposerPositionAndSvg();
    }, 60);
  }

  function syncAllDom() {
    if (!wantsAnyActive()) {
      clearStageDom();
      clearComposerDom();
      syncCornerPillUi();
      return;
    }
    syncStageDom();
    syncComposerPositionAndSvg();
    ensureCornerPill();
    syncCornerPillUi();
  }

  function triggerInteractionBurst(kind) {
    if (disposed || !cfg.ambientInteractive || !wantsStageParticles()) return;
    var now = Date.now();
    if (kind !== 'send' && now - lastTypeBurstTs < 380) return;
    lastTypeBurstTs = now;
    if (!stageWrap || typeof document === 'undefined') return;
    var eff = getEffectiveEffect();
    if (eff === 'none') return;

    if (eff === 'meteor' && kind === 'send') {
      var mEl = document.createElement('div');
      mEl.className = 'burst-meteor';
      mEl.style.cssText = 'left:' + (58 + Math.random() * 34).toFixed(0) + '%;top:' + (6 + Math.random() * 24).toFixed(0) + '%;';
      stageWrap.appendChild(mEl);
      setTimeout(function () { if (mEl.parentNode) mEl.parentNode.removeChild(mEl); }, 860);
      return;
    }

    if (mode !== 'host' || !getComposerElement) return;
    var el = null;
    try { el = getComposerElement(); } catch (e) {}
    if (!el || !el.isConnected) return;
    var r = el.getBoundingClientRect();
    if (!r || r.width < 120) return;

    var count = kind === 'send' ? 3 : 1;
    var burstVariants = ['burst-l', 'burst-c', 'burst-r'];
    for (var i = 0; i < count; i++) {
      var b = document.createElement('div');
      b.className = 'burst ' + (eff === 'firefly' ? 'burst-up' : burstVariants[i % 3]);
      var bx = Math.round(r.left + r.width * (0.14 + Math.random() * 0.72));
      var by = Math.round(r.top - 2);
      b.style.cssText = 'left:' + bx + 'px;top:' + by + 'px;';
      if (eff === 'frost') {
        b.innerHTML = '<span class="snow-dot" style="display:block;width:5px;height:5px;opacity:.9"></span>';
      } else if (eff === 'sakura') {
        b.style.width = '11px';
        b.style.height = '11px';
        b.innerHTML = makeSakuraPetalSvg(i % 2 === 0);
      } else if (eff === 'maple') {
        b.style.width = '13px';
        b.style.height = '13px';
        b.innerHTML = makeLeafSvg(i % 2, i % 3);
      } else if (eff === 'firefly') {
        b.innerHTML = '<span class="ff-orb ff-warm" style="display:block;width:12px;height:12px"></span>';
      } else {
        continue;
      }
      stageWrap.appendChild(b);
      (function (node) {
        setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 1120);
      })(b);
    }
  }

  function onKeyDown(ev) {
    if (mode !== 'host' || !cfg.ambientInteractive || !wantsStageParticles()) return;
    if (!ev || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    var target = ev.target;
    var inComposer =
      target &&
      ((target.id && String(target.id).indexOf('InputBox') >= 0) ||
        target.isContentEditable ||
        target.tagName === 'TEXTAREA');
    if (!inComposer) return;
    if (ev.key === 'Enter' && !ev.shiftKey) {
      triggerInteractionBurst('send');
    } else if (ev.key && ev.key.length === 1) {
      triggerInteractionBurst('type');
    }
  }

  function onVisibility() { syncPauseState(); }
  function onResize() { scheduleComposerGeomSync(); }

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', onResize, { passive: true });
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
    if (mode === 'host') {
      document.addEventListener('keydown', onKeyDown, true);
    }
  }

  return {
    update: function (nextOpts) {
      if (disposed) return;
      var src = nextOpts && typeof nextOpts === 'object' ? nextOpts : {};
      var prevEffect = cfg.ambientEffect;

      var merged = {
        ambientEffect: src.ambientEffect !== undefined ? src.ambientEffect : cfg.ambientEffect,
        ambientIntensity: src.ambientIntensity !== undefined ? src.ambientIntensity : cfg.ambientIntensity,
        ambientInteractive: src.ambientInteractive !== undefined ? src.ambientInteractive : cfg.ambientInteractive,
        ambientScopeConsole:
          src.ambientScopeConsole !== undefined
            ? src.ambientScopeConsole
            : src.ambientSidebarSync !== undefined
              ? src.ambientSidebarSync
              : cfg.ambientScopeConsole,
        ambientScopeHostWindow:
          src.ambientScopeHostWindow !== undefined ? src.ambientScopeHostWindow : cfg.ambientScopeHostWindow,
        ambientScopeComposer:
          src.ambientScopeComposer !== undefined
            ? src.ambientScopeComposer
            : src.ambientComposerDecor !== undefined
              ? src.ambientComposerDecor
              : cfg.ambientScopeComposer,
        ambientScopeFullscreen:
          src.ambientScopeFullscreen !== undefined ? src.ambientScopeFullscreen : undefined,
      };
      cfg = normalizeAmbientConfig(merged);

      if (typeof src.liteMode === 'boolean') liteMode = src.liteMode;
      if (typeof src.isLight === 'boolean') isLightTheme = src.isLight;
      if (typeof src.lang === 'string' && src.lang) lang = src.lang;

      if (cfg.ambientEffect !== prevEffect) {
        hiddenByUser = false;
        userOverrideEffect = '';
      }
      syncAllDom();
    },
    pulse: function (kind) {
      triggerInteractionBurst(kind || 'send');
    },
    syncGeometry: function () {
      scheduleComposerGeomSync();
    },
    getState: function () {
      return {
        config: cfg,
        effectiveEffect: getEffectiveEffect(),
        hiddenByUser: hiddenByUser,
        wantsStage: wantsStageParticles(),
        wantsComposer: wantsComposerDecor(),
        runningLoop: false,
      };
    },
    dispose: function () {
      if (disposed) return;
      disposed = true;
      if (syncGeomTimer) { clearTimeout(syncGeomTimer); syncGeomTimer = 0; }
      if (hideGraceTimer) { clearTimeout(hideGraceTimer); hideGraceTimer = 0; }
      clearStageDom();
      clearComposerDom();
      if (resizeObs) {
        try { resizeObs.disconnect(); } catch (e) {}
        resizeObs = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', onResize);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
        if (mode === 'host') {
          document.removeEventListener('keydown', onKeyDown, true);
        }
      }
      if (ownsStageHost && stageHost && stageHost.parentNode) {
        stageHost.parentNode.removeChild(stageHost);
      }
      if (composerHost && composerHost.parentNode) {
        composerHost.parentNode.removeChild(composerHost);
      }
      if (pillHost && pillHost.parentNode) {
        pillHost.parentNode.removeChild(pillHost);
      }
    },
  };
}

// ---------- Static 2D Canvas helpers (used ONLY for one-shot gallery thumbnails!) ----------

function drawSnowflakeCrystal(ctx, x, y, r, rot, alpha) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.strokeStyle = 'rgba(236, 246, 255, ' + alpha.toFixed(3) + ')';
  ctx.lineWidth = Math.max(0.75, r * 0.16);
  ctx.lineCap = 'round';
  ctx.beginPath();
  for (var i = 0; i < 6; i++) {
    var a = (i * Math.PI) / 3;
    var ca = Math.cos(a);
    var sa = Math.sin(a);
    ctx.moveTo(0, 0);
    ctx.lineTo(sa * r, -ca * r);
    var mx = sa * r * 0.55;
    var my = -ca * r * 0.55;
    var br = r * 0.34;
    ctx.moveTo(mx, my);
    ctx.lineTo(mx + Math.sin(a + 0.52) * br, my - Math.cos(a + 0.52) * br);
    ctx.moveTo(mx, my);
    ctx.lineTo(mx + Math.sin(a - 0.52) * br, my - Math.cos(a - 0.52) * br);
  }
  ctx.stroke();
  ctx.restore();
}

function drawSakuraPetal(ctx, x, y, size, rot, flip, hueShift, alpha) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.scale(1, 0.35 + 0.65 * Math.abs(Math.cos(flip)));
  ctx.fillStyle = hueShift > 0.5 ? 'rgba(255, 198, 220, ' + alpha.toFixed(3) + ')' : 'rgba(255, 224, 236, ' + alpha.toFixed(3) + ')';
  ctx.beginPath();
  ctx.moveTo(0, size * 0.78);
  ctx.bezierCurveTo(-size * 0.85, size * 0.35, -size * 0.92, -size * 0.52, -size * 0.18, -size * 0.85);
  ctx.lineTo(0, -size * 0.52);
  ctx.lineTo(size * 0.18, -size * 0.85);
  ctx.bezierCurveTo(size * 0.92, -size * 0.52, size * 0.85, size * 0.35, 0, size * 0.78);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawMapleLeaf(ctx, x, y, size, rot, flip, kind, paletteIdx, alpha) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rot);
  ctx.scale(0.42 + 0.58 * Math.abs(Math.cos(flip)), 1);
  var colors = ['rgba(224, 78, 52, ', 'rgba(238, 134, 48, ', 'rgba(238, 188, 64, '];
  ctx.fillStyle = colors[paletteIdx % colors.length] + alpha.toFixed(3) + ')';
  if (kind === 1) {
    ctx.beginPath();
    ctx.moveTo(0, size * 0.75);
    ctx.quadraticCurveTo(-size * 0.95, -size * 0.05, -size * 0.75, -size * 0.62);
    ctx.quadraticCurveTo(-size * 0.35, -size * 0.9, -size * 0.06, -size * 0.58);
    ctx.lineTo(0, -size * 0.32);
    ctx.lineTo(size * 0.06, -size * 0.58);
    ctx.quadraticCurveTo(size * 0.35, -size * 0.9, size * 0.75, -size * 0.62);
    ctx.quadraticCurveTo(size * 0.95, -size * 0.05, 0, size * 0.75);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(0, size * 0.72);
    ctx.lineTo(-size * 0.2, size * 0.35);
    ctx.lineTo(-size * 0.82, size * 0.44);
    ctx.lineTo(-size * 0.45, size * 0.05);
    ctx.lineTo(-size * 0.92, -size * 0.25);
    ctx.lineTo(-size * 0.32, -size * 0.28);
    ctx.lineTo(0, -size * 0.96);
    ctx.lineTo(size * 0.32, -size * 0.28);
    ctx.lineTo(size * 0.92, -size * 0.25);
    ctx.lineTo(size * 0.45, size * 0.05);
    ctx.lineTo(size * 0.82, size * 0.44);
    ctx.lineTo(size * 0.2, size * 0.35);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawFourPointStar(ctx, x, y, r, alpha, colorRgb) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = 'rgba(' + colorRgb + ', ' + alpha.toFixed(3) + ')';
  ctx.beginPath();
  ctx.moveTo(0, -r);
  ctx.quadraticCurveTo(r * 0.14, -r * 0.14, r, 0);
  ctx.quadraticCurveTo(r * 0.14, r * 0.14, 0, r);
  ctx.quadraticCurveTo(-r * 0.14, r * 0.14, -r, 0);
  ctx.quadraticCurveTo(-r * 0.14, -r * 0.14, 0, -r);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function drawComposerAmbientDecor(ctx, effectId, rect, state) {
  if (!ctx || !rect || rect.w < 48 || rect.h < 20) return;
  var x = rect.x;
  var y = rect.y;
  var w = rect.w;
  var h = rect.h;
  var r = clamp(Number(rect.radius) || 14, 6, Math.min(28, h * 0.45));
  var scale = clamp(Number(state && state.scale) || 1, 0.35, 1.4);

  if (effectId === 'frost') {
    var capInset = Math.min(r * 0.72, 16 * scale);
    var cl = x + capInset;
    var cr = x + w - capInset;
    var cw = Math.max(20, cr - cl);
    var ch = Math.max(5.5, 11.5 * scale);
    ctx.save();
    var snowGrad = ctx.createLinearGradient(0, y - ch, 0, y + 4 * scale);
    snowGrad.addColorStop(0, 'rgba(255,255,255,0.98)');
    snowGrad.addColorStop(1, 'rgba(202,226,250,0.9)');
    ctx.fillStyle = snowGrad;
    ctx.beginPath();
    ctx.moveTo(cl - 5 * scale, y + 1.5 * scale);
    ctx.quadraticCurveTo(cl + cw * 0.08, y - ch, cl + cw * 0.22, y - ch * 0.92);
    ctx.bezierCurveTo(cl + cw * 0.48, y - ch * 1.1, cl + cw * 0.75, y - ch * 0.88, cr + 5 * scale, y + 1.5 * scale);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.save();
    traceRoundedRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, r);
    ctx.clip();
    ctx.strokeStyle = 'rgba(232,246,255,0.28)';
    ctx.lineWidth = 0.7 * scale;
    ctx.beginPath();
    for (var i = 0; i < 6; i++) {
      var ang = (0.12 + i * 0.14) * Math.PI * 0.5;
      var len = Math.min(w * 0.22, 90 * scale) * (0.5 + (i % 3) * 0.2);
      ctx.moveTo(x + w, y + h);
      ctx.lineTo(x + w - Math.cos(ang) * len, y + h - Math.sin(ang) * len);
    }
    ctx.stroke();
    ctx.restore();
    return;
  }
  if (effectId === 'sakura') {
    ctx.save();
    drawSakuraPetal(ctx, x + w * 0.14, y - 2 * scale, 5.2 * scale, -0.3, 0.2, 0, 0.92);
    drawSakuraPetal(ctx, x + w * 0.45, y - 1.5 * scale, 4.6 * scale, 0.4, 0.2, 1, 0.9);
    var bx = x + w - 10 * scale;
    var tLen = Math.min(w * 0.28, 110 * scale);
    ctx.strokeStyle = 'rgba(136,92,104,0.9)';
    ctx.lineWidth = 1.6 * scale;
    ctx.beginPath();
    ctx.moveTo(bx + 8 * scale, y - 8 * scale);
    ctx.quadraticCurveTo(bx - tLen * 0.4, y - 3 * scale, bx - tLen, y - 7 * scale);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,212,230,0.95)';
    ctx.beginPath();
    ctx.arc(bx - tLen * 0.45, y - 6 * scale, 3.6 * scale, 0, Math.PI * 2);
    ctx.arc(bx - tLen * 0.85, y - 7 * scale, 3.2 * scale, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }
  if (effectId === 'rain') {
    ctx.save();
    ctx.strokeStyle = 'rgba(202,234,255,0.58)';
    ctx.lineWidth = 1.6 * scale;
    ctx.beginPath();
    ctx.moveTo(x + r, y + 0.5);
    ctx.lineTo(x + w - r, y + 0.5);
    ctx.stroke();
    ctx.fillStyle = 'rgba(202,234,255,0.55)';
    ctx.beginPath();
    ctx.ellipse(x + w * 0.08, y + h * 0.42, 2 * scale, 2.8 * scale, 0, 0, Math.PI * 2);
    ctx.ellipse(x + w * 0.93, y + h * 0.58, 2.2 * scale, 3 * scale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }
  if (effectId === 'firefly') {
    ctx.save();
    ctx.strokeStyle = 'rgba(84,168,106,0.7)';
    ctx.lineWidth = 1.3 * scale;
    ctx.beginPath();
    ctx.moveTo(x + r + 8 * scale, y + 1);
    ctx.quadraticCurveTo(x + r + 12 * scale, y - 10 * scale, x + r + 18 * scale, y - 15 * scale);
    ctx.moveTo(x + w - r - 8 * scale, y + 1);
    ctx.quadraticCurveTo(x + w - r - 12 * scale, y - 10 * scale, x + w - r - 18 * scale, y - 14 * scale);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,232,128,0.9)';
    ctx.beginPath();
    ctx.arc(x + r + 18 * scale, y - 15 * scale, 2.4 * scale, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }
  if (effectId === 'maple') {
    drawMapleLeaf(ctx, x + w * 0.12, y - 2 * scale, 6.2 * scale, -0.3, 0.1, 0, 0, 0.92);
    drawMapleLeaf(ctx, x + w * 0.86, y - 2.4 * scale, 6.5 * scale, 0.25, 0.1, 0, 1, 0.92);
    return;
  }
  if (effectId === 'meteor') {
    ctx.save();
    var g = ctx.createLinearGradient(x, y, x + w, y);
    g.addColorStop(0, 'rgba(104,168,255,0.1)');
    g.addColorStop(0.5, 'rgba(154,134,255,0.8)');
    g.addColorStop(1, 'rgba(248,206,134,0.2)');
    ctx.strokeStyle = g;
    ctx.lineWidth = 2 * scale;
    ctx.beginPath();
    ctx.moveTo(x + r * 0.6, y + 0.5);
    ctx.lineTo(x + w - r * 0.6, y + 0.5);
    ctx.stroke();
    drawFourPointStar(ctx, x + w * 0.52, y, 3.6 * scale, 0.95, '232,244,255');
    ctx.restore();
    return;
  }
  if (effectId === 'matrix') {
    ctx.save();
    var b = Math.min(10 * scale, h * 0.3);
    ctx.strokeStyle = 'rgba(66,232,174,0.68)';
    ctx.lineWidth = 1.3 * scale;
    ctx.beginPath();
    ctx.moveTo(x - 2, y + b); ctx.lineTo(x - 2, y - 2); ctx.lineTo(x + b, y - 2);
    ctx.moveTo(x + w - b, y - 2); ctx.lineTo(x + w + 2, y - 2); ctx.lineTo(x + w + 2, y + b);
    ctx.moveTo(x - 2, y + h - b); ctx.lineTo(x - 2, y + h + 2); ctx.lineTo(x + b, y + h + 2);
    ctx.moveTo(x + w - b, y + h + 2); ctx.lineTo(x + w + 2, y + h + 2); ctx.lineTo(x + w + 2, y + h - b);
    ctx.stroke();
    ctx.restore();
  }
}

export function renderAmbientPreviewCanvas(canvas, effectId, opts) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  var ctx = canvas.getContext('2d');
  if (!ctx) return;
  var cfg = opts && typeof opts === 'object' ? opts : {};
  var time = Number(cfg.time) || 1.2;
  var isLight = Boolean(cfg.isLight);
  var w = Math.max(120, Math.round(Number(cfg.width) || 180));
  var h = Math.max(54, Math.round(Number(cfg.height) || 74));
  var ratio = clamp(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 1, 1.5);
  var pw = Math.round(w * ratio);
  var ph = Math.round(h * ratio);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);

  var bg = ctx.createLinearGradient(0, 0, w, h);
  if (effectId === 'frost') {
    bg.addColorStop(0, 'rgba(15, 24, 42, 0.96)');
    bg.addColorStop(1, 'rgba(26, 44, 72, 0.96)');
  } else if (effectId === 'sakura') {
    bg.addColorStop(0, 'rgba(34, 21, 36, 0.96)');
    bg.addColorStop(1, 'rgba(66, 36, 58, 0.94)');
  } else if (effectId === 'rain') {
    bg.addColorStop(0, 'rgba(13, 22, 34, 0.96)');
    bg.addColorStop(1, 'rgba(26, 42, 58, 0.96)');
  } else if (effectId === 'firefly') {
    bg.addColorStop(0, 'rgba(12, 24, 22, 0.96)');
    bg.addColorStop(1, 'rgba(24, 44, 34, 0.96)');
  } else if (effectId === 'maple') {
    bg.addColorStop(0, 'rgba(36, 20, 18, 0.96)');
    bg.addColorStop(1, 'rgba(64, 34, 22, 0.96)');
  } else if (effectId === 'meteor') {
    bg.addColorStop(0, 'rgba(10, 14, 30, 0.98)');
    bg.addColorStop(1, 'rgba(28, 24, 56, 0.96)');
  } else if (effectId === 'matrix') {
    bg.addColorStop(0, 'rgba(8, 20, 18, 0.98)');
    bg.addColorStop(1, 'rgba(14, 34, 28, 0.96)');
  } else {
    bg.addColorStop(0, isLight ? 'rgba(232, 236, 244, 0.9)' : 'rgba(24, 28, 38, 0.92)');
    bg.addColorStop(1, isLight ? 'rgba(218, 224, 236, 0.9)' : 'rgba(32, 36, 48, 0.92)');
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  var rng = seededRand(effectId.split('').reduce(function (acc, c) { return acc * 31 + c.charCodeAt(0); }, 17));
  if (effectId === 'frost') {
    for (var i = 0; i < 14; i++) {
      var fx = (rng() * w + time * 4) % w;
      var fy = (rng() * h * 0.72 + time * 5) % (h * 0.72);
      if (i % 5 === 0) drawSnowflakeCrystal(ctx, fx, fy, 3.6, i, 0.8);
      else {
        ctx.fillStyle = 'rgba(240,248,255,0.68)';
        ctx.beginPath();
        ctx.arc(fx, fy, 1 + (i % 3) * 0.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (effectId === 'sakura') {
    for (var s = 0; s < 9; s++) {
      drawSakuraPetal(ctx, (rng() * w) % w, (rng() * h * 0.68) % (h * 0.68), 3.6 + (s % 3) * 0.8, s, s, s % 2, 0.88);
    }
  } else if (effectId === 'rain') {
    ctx.strokeStyle = 'rgba(182,224,255,0.45)';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (var r = 0; r < 16; r++) {
      var rx = rng() * w;
      var ry = rng() * h * 0.68;
      ctx.moveTo(rx, ry);
      ctx.lineTo(rx - 2.4, ry + 8.5);
    }
    ctx.stroke();
  } else if (effectId === 'firefly') {
    for (var f = 0; f < 8; f++) {
      var fpx = rng() * w;
      var fpy = rng() * h * 0.62;
      var rgb = f % 3 === 0 ? '146,255,178' : '255,224,120';
      ctx.fillStyle = 'rgba(' + rgb + ',0.28)';
      ctx.beginPath();
      ctx.arc(fpx, fpy, 5.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,252,232,0.92)';
      ctx.beginPath();
      ctx.arc(fpx, fpy, 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (effectId === 'maple') {
    for (var m = 0; m < 8; m++) {
      drawMapleLeaf(ctx, rng() * w, rng() * h * 0.66, 4.4 + (m % 2) * 1.2, m, m, m % 3 === 0 ? 1 : 0, m % 3, 0.9);
    }
  } else if (effectId === 'meteor') {
    for (var st = 0; st < 16; st++) {
      ctx.fillStyle = 'rgba(222,238,255,0.72)';
      ctx.fillRect(rng() * w, rng() * h * 0.62, 1.4, 1.4);
    }
    ctx.strokeStyle = 'rgba(196,228,255,0.82)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(w * 0.68, 10);
    ctx.lineTo(w * 0.48, 22);
    ctx.stroke();
    drawFourPointStar(ctx, w * 0.48, 22, 3.2, 0.95, '255,255,255');
  } else if (effectId === 'matrix') {
    ctx.font = '600 8px ui-monospace, Menlo, Consolas, monospace';
    var glyphs = '01ｱｶｻﾀﾅﾊﾏﾔﾗﾜ<>';
    for (var c = 0; c < 10; c++) {
      var cx = 10 + c * ((w - 20) / 9);
      var headY = 12 + (c * 13) % 34;
      for (var k = 0; k < 4; k++) {
        ctx.fillStyle = k === 0 ? 'rgba(196,255,232,0.82)' : 'rgba(64,224,162,' + (0.42 - k * 0.1).toFixed(2) + ')';
        ctx.fillText(glyphs.charAt((c * 7 + k) % glyphs.length), cx, headY - k * 8);
      }
    }
  }

  var cw = Math.round(w * 0.78);
  var ch = 26;
  var cxCard = Math.round((w - cw) * 0.5);
  var cyCard = h - ch - 9;
  ctx.save();
  traceRoundedRect(ctx, cxCard, cyCard, cw, ch, 8);
  ctx.fillStyle = effectId === 'none'
    ? (isLight ? 'rgba(255,255,255,0.76)' : 'rgba(16,19,28,0.76)')
    : 'rgba(14,17,26,0.84)';
  ctx.fill();
  ctx.strokeStyle = effectId === 'none'
    ? (isLight ? 'rgba(24,30,44,0.14)' : 'rgba(255,255,255,0.14)')
    : 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = effectId === 'none' && isLight ? 'rgba(24,30,44,0.24)' : 'rgba(255,255,255,0.24)';
  traceRoundedRect(ctx, cxCard + 8, cyCard + 7, cw * 0.44, 3, 1.5);
  ctx.fill();
  ctx.fillStyle = effectId === 'none' && isLight ? 'rgba(24,30,44,0.16)' : 'rgba(255,255,255,0.16)';
  traceRoundedRect(ctx, cxCard + 8, cyCard + 15, cw * 0.22, 4, 2);
  ctx.fill();
  ctx.fillStyle = effectId === 'none' && isLight ? 'rgba(24,30,44,0.35)' : 'rgba(255,255,255,0.72)';
  ctx.beginPath();
  ctx.arc(cxCard + cw - 9, cyCard + 17, 3.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  if (effectId !== 'none') {
    drawComposerAmbientDecor(
      ctx,
      effectId,
      { x: cxCard, y: cyCard, w: cw, h: ch, radius: 8 },
      { scale: 0.62 }
    );
  }
}
