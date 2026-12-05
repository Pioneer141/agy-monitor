import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AMBIENT_ACTIVE_IDS,
  AMBIENT_EFFECT_IDS,
  AMBIENT_EFFECT_PRESETS,
  getEmbeddedAmbientEngineSource,
  normalizeAmbientConfig,
  normalizeAmbientEffectId,
} from '../sidecars/agy_monitor/backend/ambient_effects.mjs';
import {
  createAmbientController,
  drawComposerAmbientDecor,
  renderAmbientPreviewCanvas,
} from '../sidecars/agy_monitor/frontend/components/ambient_engine.js';
import {
  NATIVE_HUD_VERSION,
  buildMainHookScript,
  buildNativeHudRendererScript,
} from '../sidecars/agy_monitor/backend/hud_injector.mjs';
import { buildHudMountExpr } from '../sidecars/agy_monitor/backend/cdp_theme_bridge.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';

function makeMockCanvas2d() {
  const ops = [];
  const mkGrad = () => ({ addColorStop() {} });
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform() {},
    clearRect() { ops.push('clearRect'); },
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    scale() {},
    clip() { ops.push('clip'); },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    bezierCurveTo() {},
    arc() {},
    ellipse() {},
    fill() { ops.push('fill'); },
    stroke() { ops.push('stroke'); },
    fillRect() { ops.push('fillRect'); },
    fillText() { ops.push('fillText'); },
    drawImage() { ops.push('drawImage'); },
    createLinearGradient: mkGrad,
    createRadialGradient: mkGrad,
  };
  const canvas = {
    width: 0,
    height: 0,
    style: { display: '' },
    getContext(kind) {
      return kind === '2d' ? ctx : null;
    },
  };
  return { canvas, ctx, ops };
}

test('ambient_effects presets, config normalization, and 4-scope fullscreen coupling', () => {
  assert.equal(AMBIENT_EFFECT_PRESETS.length, 8);
  assert.deepEqual(AMBIENT_EFFECT_IDS, [
    'none',
    'frost',
    'sakura',
    'rain',
    'firefly',
    'maple',
    'meteor',
    'matrix',
  ]);
  assert.equal(AMBIENT_ACTIVE_IDS.length, 7);
  assert.equal(normalizeAmbientEffectId('SAKURA '), 'sakura');
  assert.equal(normalizeAmbientEffectId('unknown-fx'), 'none');

  const def = normalizeAmbientConfig({});
  assert.deepEqual(def, {
    ambientEffect: 'none',
    ambientIntensity: 100,
    ambientInteractive: true,
    ambientScopeConsole: true,
    ambientScopeHostWindow: true,
    ambientScopeComposer: true,
    ambientScopeFullscreen: true,
    ambientComposerDecor: true,
    ambientSidebarSync: true,
  });

  // Explicit partial scopes auto-uncheck fullscreen
  const partial = normalizeAmbientConfig({
    ambientEffect: 'frost',
    ambientIntensity: 999,
    ambientScopeConsole: true,
    ambientScopeHostWindow: false,
    ambientScopeComposer: true,
    ambientInteractive: false,
  });
  assert.equal(partial.ambientIntensity, 150);
  assert.equal(partial.ambientScopeConsole, true);
  assert.equal(partial.ambientScopeHostWindow, false);
  assert.equal(partial.ambientScopeComposer, true);
  assert.equal(partial.ambientScopeFullscreen, false);
  assert.equal(partial.ambientComposerDecor, true);
  assert.equal(partial.ambientSidebarSync, true);

  // Checking fullscreen forces all three sub-scopes to true
  const forcedFull = normalizeAmbientConfig({
    ambientEffect: 'rain',
    ambientScopeConsole: false,
    ambientScopeHostWindow: false,
    ambientScopeComposer: false,
    ambientScopeFullscreen: true,
  });
  assert.equal(forcedFull.ambientScopeFullscreen, true);
  assert.equal(forcedFull.ambientScopeConsole, true);
  assert.equal(forcedFull.ambientScopeHostWindow, true);
  assert.equal(forcedFull.ambientScopeComposer, true);
  assert.equal(normalizeAmbientConfig({ ambientIntensity: 2 }).ambientIntensity, 25);
});

test('controller enforces granular scopes, preserves effect across partial updates, and runs with zero rAF loop', () => {
  const mockContainer = { style: { display: '' }, isConnected: true };
  const sidecarCtrl = createAmbientController({ mode: 'sidecar', container: mockContainer });
  sidecarCtrl.update({
    ambientEffect: 'rain',
    ambientScopeConsole: true,
    ambientScopeHostWindow: false,
    ambientScopeComposer: false,
    ambientScopeFullscreen: false,
  });
  assert.equal(sidecarCtrl.getState().effectiveEffect, 'rain');
  assert.equal(sidecarCtrl.getState().wantsStage, true);
  assert.equal(sidecarCtrl.getState().runningLoop, false);
  assert.equal(mockContainer.style.display, 'block');

  // Partial update omitting ambientEffect MUST NOT drop the active effect
  sidecarCtrl.update({ running: true, isLight: false });
  assert.equal(sidecarCtrl.getState().effectiveEffect, 'rain');

  // Unchecking Console hides the sidecar stage cleanly
  sidecarCtrl.update({ ambientScopeConsole: false, ambientScopeFullscreen: false });
  assert.equal(sidecarCtrl.getState().wantsStage, false);
  assert.equal(mockContainer.style.display, 'none');
  sidecarCtrl.dispose();

  // Host controller with only Composer scope skips stage particles
  const hostCtrl = createAmbientController({ mode: 'host' });
  hostCtrl.update({
    ambientEffect: 'frost',
    ambientScopeConsole: false,
    ambientScopeHostWindow: false,
    ambientScopeComposer: true,
    ambientScopeFullscreen: false,
  });
  assert.equal(hostCtrl.getState().wantsStage, false);
  assert.equal(hostCtrl.getState().wantsComposer, true);
  assert.equal(hostCtrl.getState().runningLoop, false);
  hostCtrl.dispose();
});

test('embedded ambient engine & HUD renderer/main hook scripts are zero-rAF, zero-var-keyframe, and valid JS', () => {
  const embedded = getEmbeddedAmbientEngineSource();
  assert.doesNotMatch(embedded, /^export\s+/m);
  assert.doesNotMatch(embedded, /requestAnimationFrame/, 'ambient engine must run with zero rAF loops');
  assert.match(embedded, /function createAmbientController/);
  assert.match(embedded, /function buildComposerDecorSvg/);
  assert.match(embedded, /function buildStageParticlesMarkup/);
  assert.match(embedded, /var STAGE_CSS =/);
  assert.match(embedded, /var COMPOSER_DECOR_CSS =/);
  // Verify every @keyframes rule avoids CSS var() so Chromium stays 100% on the GPU compositor thread
  const keyframesMatches = embedded.match(/@keyframes\s+[^{]+\{(?:[^{}]|\{[^{}]*\})*\}/g) || [];
  assert.ok(keyframesMatches.length >= 16, 'expected pure CSS compositor keyframes');
  for (const kf of keyframesMatches) {
    assert.doesNotMatch(kf, /var\(--/, `keyframe must not reference CSS var() to stay compositor-only: ${kf}`);
  }

  const rendererSrc = buildNativeHudRendererScript();
  assert.doesNotThrow(() => new Function(rendererSrc), 'HUD renderer script with ambient engine must be valid JS');
  assert.match(rendererSrc, /__agyAmbientFactory/);
  assert.match(rendererSrc, /agy-monitor-ambient-stage/);
  assert.match(rendererSrc, /agy-monitor-ambient-composer/);
  assert.match(rendererSrc, /agy-monitor-ambient-pill/);
  assert.match(rendererSrc, /ambientScopeFullscreen/);
  for (const id of AMBIENT_ACTIVE_IDS) {
    assert.ok(rendererSrc.includes(`'${id}'`), `HUD renderer must include ambient preset ${id}`);
  }

  const mainHookSrc = buildMainHookScript();
  assert.doesNotThrow(() => new Function('require', 'module', 'exports', mainHookSrc));
  assert.match(mainHookSrc, /ambientEffect/);
  assert.match(mainHookSrc, /ambientScopeHostWindow/);
  assert.match(mainHookSrc, /lastValidThemes/);
  assert.equal(NATIVE_HUD_VERSION, '2.6.2');
});

test('storage persists ambient scopes and CDP mount payload forwards them', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ambient-store-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const paths = resolvePaths({ pluginDataDir: tmpDir });
  const store = createStorage(paths);

  const initial = await store.getThemes();
  assert.equal(initial.ambientEffect, 'none');
  assert.equal(initial.ambientScopeConsole, true);
  assert.equal(initial.ambientScopeHostWindow, true);
  assert.equal(initial.ambientScopeComposer, true);
  assert.equal(initial.ambientScopeFullscreen, true);

  const saved = await store.saveThemes({
    ambientEffect: 'meteor',
    ambientIntensity: 130,
    ambientScopeConsole: true,
    ambientScopeHostWindow: false,
    ambientScopeComposer: true,
    ambientScopeFullscreen: false,
    ambientInteractive: false,
  });
  assert.equal(saved.ambientEffect, 'meteor');
  assert.equal(saved.ambientScopeHostWindow, false);
  assert.equal(saved.ambientScopeFullscreen, false);

  const reloaded = await store.getThemes();
  assert.equal(reloaded.ambientEffect, 'meteor');
  assert.equal(reloaded.ambientScopeHostWindow, false);
  assert.equal(reloaded.ambientScopeFullscreen, false);

  const expr = buildHudMountExpr(
    { activeConvId: 'c1', percent: 42 },
    '#5b8cff',
    null,
    '',
    {
      composerStyle: 'default',
      ambientEffect: 'sakura',
      ambientIntensity: 85,
      ambientScopeConsole: false,
      ambientScopeHostWindow: true,
      ambientScopeComposer: true,
      ambientScopeFullscreen: false,
      ambientInteractive: true,
      hostLanguage: 'en',
    },
  );
  assert.match(expr, /"ambientEffect":"sakura"/);
  assert.match(expr, /"ambientScopeHostWindow":true/);
  assert.match(expr, /"ambientScopeConsole":false/);
  assert.match(expr, /"ambientScopeFullscreen":false/);
  assert.match(expr, /"hostLanguage":"en"/);
});

test('drawComposerAmbientDecor and renderAmbientPreviewCanvas execute cleanly for all 8 presets', () => {
  for (const id of AMBIENT_EFFECT_IDS) {
    const { canvas, ops } = makeMockCanvas2d();
    renderAmbientPreviewCanvas(canvas, id, { time: 1.5, isLight: false, width: 180, height: 74 });
    assert.ok(ops.includes('fillRect'), `${id} preview must paint backdrop`);
    assert.ok(ops.includes('fill'), `${id} preview must draw mini composer / particles`);

    if (id !== 'none') {
      const decorMock = makeMockCanvas2d();
      drawComposerAmbientDecor(
        decorMock.ctx,
        id,
        { x: 18, y: 28, w: 460, h: 86, radius: 16 },
        { time: 2.1, energy: 0.6, running: true, isLight: false, scale: 1 },
      );
      assert.ok(
        decorMock.ops.includes('fill') || decorMock.ops.includes('stroke'),
        `${id} composer decor must render visible strokes or fills`,
      );
    }
  }
});
