import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildComposerTweaksCss,
  buildCustomComposerStarterPrompt,
  normalizeComposerTweaks,
  validateCustomComposerCss,
} from '../sidecars/agy_monitor/backend/composer_styles.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import {
  buildHostComposerStyleCss,
  buildMainHookScript,
  buildNativeHudRendererScript,
} from '../sidecars/agy_monitor/backend/hud_injector.mjs';
import { createComposerStyleMcpDispatcher } from '../sidecars/agy_monitor/backend/composer_style_mcp.mjs';
import { runComposerStyleCli } from '../sidecars/agy_monitor/backend/composer_style_cli.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempPaths(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-composer-styles-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = resolvePaths({ appDataDir: dir, pluginRoot: REPO_ROOT });
  fs.mkdirSync(paths.pluginDataDir, { recursive: true });
  return { dir, paths };
}

test('composer_styles: tweaks normalization, default+tweaks CSS, custom CSS sanitization, and Lite Mode stripping', () => {
  const norm = normalizeComposerTweaks({
    radius: 99,
    borderWidth: -5,
    blur: '18',
    padding: 'auto',
    shadow: 65,
  });
  assert.deepEqual(norm, {
    radius: 36,
    borderWidth: 0,
    blur: 18,
    padding: null,
    shadow: 65,
  });

  // Default style with no tweaks stays empty; default with tweaks emits safe override CSS
  assert.equal(buildHostComposerStyleCss('default'), '');
  const defTweaked = buildHostComposerStyleCss('default', { tweaks: { radius: 24, blur: 16, padding: 12 } });
  assert.match(defTweaked, /border-radius:\s*24px\s*!important/);
  assert.match(defTweaked, /backdrop-filter:\s*blur\(16px\)/);
  assert.match(defTweaked, /\[role="region"\]\[aria-label="Queued messages"\]/);
  assert.match(defTweaked, /\[role="region"\]\[aria-label="排队消息"\]/);
  assert.match(defTweaked, /\[data-agy-composer-popup="1"\]/);
  assert.match(defTweaked, /\[aria-label="Typeahead menu"\]/);
  assert.match(defTweaked, /\[data-testid="model-selector-panel"\]/);
  assert.match(defTweaked, /padding:\s*12px\s*!important/);
  // Popups cap extreme border-radius tweaks to 20px so top/bottom menu rows never clip
  assert.match(defTweaked, /\[data-agy-composer-popup="1"\][\s\S]*?border-radius:\s*20px\s*!important/);

  // Built-in preset (e.g. swiss) unifies composer card, queued messages card, and attached popups
  // without breaking popup positioning (`position: relative`) or generating invalid `html.light html` selectors
  const swissCss = buildHostComposerStyleCss('swiss');
  assert.match(swissCss, /\.surface-composer-card[\s\S]*?\[role="region"\]\[aria-label="Queued messages"\][\s\S]*?\[data-agy-composer-popup="1"\][\s\S]*?border-radius:\s*10px\s*!important/);
  assert.match(swissCss, /data-agy-composer-queued="1"\]\[data-agy-composer-tone="light"\]/);
  assert.match(swissCss, /data-agy-composer-popup="1"\]\[data-agy-composer-tone="light"\]/);
  assert.doesNotMatch(swissCss, /html\.light\s+html\b|body\.light\s+html\b/);
  assert.doesNotMatch(swissCss, /\[data-agy-composer-popup="1"\][^{]*\{[^}]*position:\s*relative/);

  // Raycast & deck must NOT apply overflow:hidden to scrollable composer popups
  const raycastCss = buildHostComposerStyleCss('raycast');
  assert.doesNotMatch(raycastCss, /\[data-agy-composer-popup="1"\][^{]*\{[^}]*overflow:\s*hidden/);
  const deckCss = buildHostComposerStyleCss('deck');
  assert.doesNotMatch(deckCss, /\[data-agy-composer-popup="1"\][^{]*\{[^}]*overflow:\s*hidden/);

  // Zen & glass presets keep composer popups legible over chat content (without backdrop-filter)
  const zenCss = buildHostComposerStyleCss('zen');
  assert.match(zenCss, /\[data-agy-composer-popup="1"\][\s\S]*?background-color:\s*rgba\(18,\s*22,\s*34,\s*0\.95\)/);

  // Lite mode strips backdrop-filter blur from tweaks too
  const liteTweaked = buildComposerTweaksCss({ radius: 20, blur: 24 }, { C: '.surface-composer-card', liteMode: true });
  assert.match(liteTweaked, /border-radius:\s*20px/);
  assert.doesNotMatch(liteTweaked, /backdrop-filter:\s*blur/);

  // Security & layout guard rejects ::before/::after, @import, external url(), </style>, and inner editor selector
  assert.equal(validateCustomComposerCss('{{CARD}}::before { content: ""; }').ok, false);
  assert.equal(validateCustomComposerCss('{{CARD}}::after { content: ""; }').ok, false);
  assert.equal(validateCustomComposerCss('@import url("https://evil.example/a.css");').ok, false);
  assert.equal(validateCustomComposerCss('{{CARD}} { background: url(https://evil.example/x.png); }').ok, false);
  assert.equal(validateCustomComposerCss('</style><script>alert(1)</script>').ok, false);
  assert.equal(validateCustomComposerCss('#antigravity\\.agentSidePanelInputBox { border: 1px solid red; }').ok, false);
  assert.equal(validateCustomComposerCss('{{CARD}} { border-radius: 20px !important; }').ok, true);

  // Custom style compiles cleanly in std and lite modes with light-mode auto-scoping
  const customStyle = {
    id: 'custom_cs_amber_gold',
    name: '琥珀金霜',
    css: '@keyframes goldFlow { 0% { opacity: 1; } 100% { opacity: 1; } }\n{{CARD}} { border-radius: 18px !important; backdrop-filter: blur(20px) !important; animation: goldFlow 4s ease infinite !important; }',
    lightCss: '{{CARD}} { background-color: rgba(255, 250, 240, 0.96) !important; }',
  };
  const stdCustom = buildHostComposerStyleCss(customStyle.id, {
    customStyles: [customStyle],
    tweaks: { radius: 26 },
    liteMode: false,
  });
  assert.match(stdCustom, /@keyframes goldFlow/);
  assert.match(stdCustom, /data-agy-composer-tone="light"/);
  assert.match(stdCustom, /border-radius:\s*26px\s*!important/);

  const liteCustom = buildHostComposerStyleCss(customStyle.id, {
    customStyles: [customStyle],
    liteMode: true,
  });
  assert.doesNotMatch(liteCustom, /@keyframes/);
  assert.doesNotMatch(liteCustom, /backdrop-filter:\s*blur/);
  assert.doesNotMatch(liteCustom, /::(?:before|after)/);
});

test('composer_style_mcp + CLI fallback + mcp_config + skill manifest work end-to-end', async (t) => {
  const { dir, paths } = makeTempPaths(t);

  // Manifest & skill files exist and are wired properly
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  assert.equal(
    mcpCfg?.mcpServers?.composer_style_mcp?.args?.[0],
    'sidecars/agy_monitor/backend/composer_style_mcp.mjs',
  );
  const skillPath = path.join(REPO_ROOT, 'skills', 'composer-style-creator', 'SKILL.md');
  assert.equal(fs.existsSync(skillPath), true);
  assert.match(fs.readFileSync(skillPath, 'utf8'), /composer_style_save/);

  const dispatch = createComposerStyleMcpDispatcher({ corePaths: paths });

  const listTools = await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const toolNames = listTools.result.tools.map((x) => x.name);
  assert.deepEqual(toolNames, [
    'composer_style_list',
    'composer_style_save',
    'composer_style_apply',
    'composer_style_delete',
  ]);

  // Reject invalid pseudo-element CSS cleanly
  const badSave = await dispatch({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'composer_style_save',
      arguments: {
        name: '非法伪元素',
        css: '{{CARD}}::before { content: ""; }',
      },
    },
  });
  assert.equal(badSave.result.isError, true);

  // Save valid custom style -> persists + activates + stages native_composer_style.css
  const goodSave = await dispatch({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'composer_style_save',
      arguments: {
        name: '暗金流光',
        description: '深色黑金微光描边',
        css: '{{CARD}} { border-radius: 18px !important; border: 1.5px solid rgba(245, 158, 11, 0.72) !important; background-color: rgba(18, 18, 22, 0.92) !important; }',
        lightCss: '{{CARD}} { background-color: rgba(255, 252, 245, 0.96) !important; }',
        preview: { bg: 'rgb(20, 20, 26)', border: 'rgb(245, 158, 11)', accent: 'rgb(245, 158, 11)', radius: 16 },
        tweaks: { radius: 22 },
      },
    },
  });
  assert.equal(goodSave.result.isError, undefined);
  const savedPayload = JSON.parse(goodSave.result.content[0].text);
  assert.equal(savedPayload.ok, true);
  assert.equal(savedPayload.created, true);
  assert.equal(savedPayload.activeStyleId, savedPayload.style.id);
  assert.equal(savedPayload.tweaks.radius, 22);
  assert.equal(fs.existsSync(paths.nativeComposerCssFile), true);
  assert.match(fs.readFileSync(paths.nativeComposerCssFile, 'utf8'), /border-radius:\s*22px\s*!important/);

  // Apply tweaks reset & verify via CLI fallback list
  const applyRes = await dispatch({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'composer_style_apply',
      arguments: { reset_tweaks: true },
    },
  });
  assert.equal(JSON.parse(applyRes.result.content[0].text).tweaks.radius, null);

  const cliList = await runComposerStyleCli(['list'], { corePaths: paths });
  assert.equal(cliList.ok, true);
  assert.equal(cliList.customStyles.length, 1);
  assert.equal(cliList.activeStyleId, savedPayload.style.id);

  // CLI save fallback updates existing style
  const cliPayloadPath = path.join(dir, 'cli_style.json');
  fs.writeFileSync(
    cliPayloadPath,
    JSON.stringify({
      id: savedPayload.style.id,
      name: '暗金流光 Pro',
      css: '{{CARD}} { border-radius: 20px !important; border: 2px solid rgba(251, 191, 36, 0.85) !important; }',
    }),
    'utf8',
  );
  const cliSaved = await runComposerStyleCli(['save', cliPayloadPath], { corePaths: paths });
  assert.equal(cliSaved.ok, true);
  assert.equal(cliSaved.created, false);
  assert.equal(cliSaved.style.name, '暗金流光 Pro');

  // Delete custom style -> falls back to default
  const delRes = await runComposerStyleCli(['delete', savedPayload.style.id], { corePaths: paths });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.activeStyleId, 'default');
  assert.equal(delRes.remainingCustomStyles, 0);
});

test('main.mjs custom composer launch-custom route creates new conversation, stages draft, and renderer/main hook compile cleanly', async (t) => {
  const { paths } = makeTempPaths(t);
  let capturedCreateOpts = null;
  const routes = createMonitorHandlers({
    paths,
    createEmptyConversationFn: async (opts) => {
      capturedCreateOpts = opts;
      return { ok: true, conversationId: 'conv-new-composer-999' };
    },
  });
  const callRoute = (method, routePath, body = {}) => {
    const handler = routes.get(`${method} ${routePath}`);
    assert.equal(typeof handler, 'function', `Route handler missing: ${method} ${routePath}`);
    return handler(body);
  };

  const launchRes = await callRoute('POST', '/api/theme/composer/launch-custom', { lang: 'zh-CN' });
  assert.equal(launchRes.ok, true);
  assert.equal(launchRes.created, true);
  assert.equal(launchRes.conversationId, 'conv-new-composer-999');
  assert.match(launchRes.prompt, /composer-style-creator/);
  assert.match(launchRes.skillPath, /skills\/composer-style-creator\/SKILL\.md$/);
  assert.deepEqual(capturedCreateOpts?.tags, ['agy-composer-style']);

  // Verify pending_composer_draft.json staged cleanly for host auto-prefill
  assert.equal(fs.existsSync(paths.pendingComposerDraftFile), true);
  const draftDoc = JSON.parse(fs.readFileSync(paths.pendingComposerDraftFile, 'utf8'));
  assert.equal(draftDoc.conversationId, 'conv-new-composer-999');
  assert.equal(draftDoc.text, launchRes.prompt);
  assert.ok(draftDoc.createdAtMs > 0);

  // Verify HTTP save & delete routes + backdrop/status composerSync
  const saveRes = await callRoute('POST', '/api/theme/composer/custom/save', {
    name: '冰蓝磨砂',
    css: '{{CARD}} { border-radius: 16px !important; border: 1px solid rgba(125, 211, 252, 0.7) !important; }',
    composerTweaks: { radius: 18, blur: 20 },
  });
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.themeState.composerStyle, saveRes.style.id);
  assert.equal(saveRes.themeState.composerTweaks.radius, 18);

  const statusRes = await callRoute('GET', '/api/theme/backdrop/status', {});
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.composerSync.composerStyle, saveRes.style.id);
  assert.equal(statusRes.composerSync.customComposerStyles.length, 1);

  const delRes = await callRoute('POST', '/api/theme/composer/custom/delete', { styleId: saveRes.style.id });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.themeState.composerStyle, 'default');

  // Verify renderer & main hook compile with new live CSS, popup sync, draft prefill, and renderer hot-reload
  const rendererSrc = buildNativeHudRendererScript();
  assert.doesNotThrow(() => new Function(rendererSrc));
  assert.match(rendererSrc, /applyPendingComposerDraft/);
  assert.match(rendererSrc, /syncComposerAuxNodes/);
  assert.match(rendererSrc, /data-agy-composer-popup/);
  assert.match(rendererSrc, /composerCss/);

  const mainHookSrc = buildMainHookScript();
  assert.doesNotThrow(() => new Function(mainHookSrc));
  assert.match(mainHookSrc, /LIVE_COMPOSER_CSS_FILE/);
  assert.match(mainHookSrc, /PENDING_COMPOSER_DRAFT_FILE/);
  assert.match(mainHookSrc, /wcAppliedRendererTag/);

  // Verify starter prompt helper in English too
  const enPrompt = buildCustomComposerStarterPrompt({ skillPath: '/tmp/SKILL.md', lang: 'en' });
  assert.match(enPrompt, /composer-style-creator/);
});

test('composer_style_mcp and composer_style_cli start cleanly as direct stdio/CLI child processes', async (t) => {
  const { dir, paths } = makeTempPaths(t);
  const env = {
    ...process.env,
    AGY_MONITOR_APP_DATA_DIR: dir,
    AGY_MONITOR_PLUGIN_DATA_DIR: paths.pluginDataDir,
    PLUGIN_DATA: paths.pluginDataDir,
  };

  // 1. Real stdio MCP process must stay alive and respond to initialize + tools/list (no EOF crash)
  const mcpScript = path.join(REPO_ROOT, 'sidecars', 'agy_monitor', 'backend', 'composer_style_mcp.mjs');
  const responses = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpScript], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutBuf = '';
    let stderrBuf = '';
    const msgs = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`composer_style_mcp timed out; stderr=${stderrBuf}`));
    }, 5000);
    child.stderr.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });
    child.stdout.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        msgs.push(JSON.parse(line));
        if (msgs.length >= 2) {
          clearTimeout(timer);
          child.stdin.end();
        }
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (msgs.length < 2) {
        reject(new Error(`composer_style_mcp exited prematurely (code=${code}, msgs=${msgs.length}, stderr=${stderrBuf})`));
      } else {
        resolve(msgs);
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  });

  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result?.serverInfo?.name, 'agy-monitor-composer-style-mcp');
  assert.equal(responses[1].id, 2);
  assert.equal(responses[1].result?.tools?.length, 4);

  // 2. Direct CLI invocation must print JSON result rather than exiting silently
  const cliScript = path.join(REPO_ROOT, 'sidecars', 'agy_monitor', 'backend', 'composer_style_cli.mjs');
  const cliOut = execFileSync(process.execPath, [cliScript, 'list'], { env, encoding: 'utf8' });
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.activeStyleId, 'default');
});
