/**
 * Zero-dependency local Stdio MCP server for AGY Console custom Composer Styles.
 *
 * Allows Antigravity Agents to inspect, create/update, live-apply, tweak, and delete
 * custom composer input box styles in AGY Console (`themes.json` + live staged host CSS).
 */

import readline from 'node:readline';
import { isSameEntrypoint, resolvePaths } from './paths.mjs';
import { createStorage } from './storage.mjs';
import { buildHostComposerStyleCss, stageLiveHudAssets } from './hud_injector.mjs';
import {
  BUILTIN_COMPOSER_STYLE_IDS,
  defaultComposerTweaks,
  normalizeComposerTweaks,
} from './composer_styles.mjs';

const ERR_PARSE = -32700;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function syncLiveComposerAssets(paths, store, themes) {
  const prefs = await store.getPrefs().catch(() => ({ liteMode: false }));
  const liteMode = Boolean(prefs?.liteMode);
  const themesWithLite = { ...themes, liteMode };
  await stageLiveHudAssets(paths, themesWithLite, { liteMode }).catch(() => {});
  return { liteMode };
}

export const COMPOSER_STYLE_MCP_TOOLS = [
  {
    definition: {
      name: 'composer_style_list',
      description:
        'List built-in composer style presets, user/Agent custom composer styles, currently active style ID, and active attribute tweaks (radius, borderWidth, blur, padding, shadow).',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    async handler(_args, { store }) {
      const themes = await store.getThemes();
      return {
        ok: true,
        activeStyleId: themes.composerStyle || 'default',
        tweaks: normalizeComposerTweaks(themes.composerTweaks),
        builtinStyleIds: [...BUILTIN_COMPOSER_STYLE_IDS],
        customStyles: (themes.customComposerStyles || []).map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description || '',
          preview: s.preview,
          createdAtMs: s.createdAtMs,
          updatedAtMs: s.updatedAtMs,
        })),
      };
    },
  },
  {
    definition: {
      name: 'composer_style_save',
      description:
        'Create or update a custom composer input box style in AGY Console and immediately stage live CSS for Antigravity. Use placeholders {{CARD}}, {{CARD_FOCUS}}, {{WRAP}}, {{FOOTER}}, {{SEND}}. Never use ::before / ::after pseudo-elements or external URLs.',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Optional custom style ID (custom_cs_<slug>). Omit to auto-generate from name.',
          },
          name: {
            type: 'string',
            description: 'Display name shown on the gallery card (1-32 chars, e.g. "暗金流光").',
          },
          description: {
            type: 'string',
            description: 'Short 1-sentence description of the style (optional, <= 100 chars).',
          },
          css: {
            type: 'string',
            description:
              'Dark-mode (default) CSS rules using {{CARD}}, {{CARD_FOCUS}}, {{WRAP}}, {{FOOTER}}, {{SEND}}. Must NOT contain ::before, ::after, @import, or external url().',
          },
          lightCss: {
            type: 'string',
            description:
              'Optional light-theme override CSS rules (selectors are auto-scoped to light mode). Same safety rules apply.',
          },
          preview: {
            type: 'object',
            description: 'Thumbnail preview tokens for the AGY Console style card.',
            properties: {
              bg: { type: 'string', description: 'CSS color or gradient for thumbnail background.' },
              border: { type: 'string', description: 'CSS color for thumbnail border.' },
              accent: { type: 'string', description: 'CSS color or gradient for thumbnail send button.' },
              radius: { type: 'integer', description: 'Thumbnail corner radius in px (2-24).' },
            },
          },
          activate: {
            type: 'boolean',
            description: 'Whether to immediately switch Antigravity to this new style (default true).',
          },
          tweaks: {
            type: 'object',
            description: 'Optional attribute tweaks override (radius 0-36, borderWidth 0-4, blur 0-40, padding 0-20, shadow 0-100; null = auto).',
            properties: {
              radius: { type: ['integer', 'null'] },
              borderWidth: { type: ['integer', 'null'] },
              blur: { type: ['integer', 'null'] },
              padding: { type: ['integer', 'null'] },
              shadow: { type: ['integer', 'null'] },
            },
          },
        },
        required: ['name', 'css'],
      },
    },
    async handler(args, { paths, store }) {
      const activate = args?.activate !== false;
      const saved = await store.saveCustomComposerStyle(
        {
          id: args?.id,
          name: args?.name,
          description: args?.description,
          css: args?.css,
          lightCss: args?.lightCss || '',
          preview: args?.preview,
        },
        {
          activate,
          composerTweaks: isPlainObject(args?.tweaks) ? args.tweaks : undefined,
        },
      );
      const { liteMode } = await syncLiveComposerAssets(paths, store, saved.themes);
      const compiledBytes = Buffer.byteLength(
        buildHostComposerStyleCss(saved.themes.composerStyle, {
          liteMode,
          tweaks: saved.themes.composerTweaks,
          customStyles: saved.themes.customComposerStyles,
        }),
        'utf8',
      );
      return {
        ok: true,
        created: saved.created,
        activated: activate,
        style: {
          id: saved.style.id,
          name: saved.style.name,
          description: saved.style.description,
          preview: saved.style.preview,
        },
        activeStyleId: saved.themes.composerStyle,
        tweaks: saved.themes.composerTweaks,
        totalCustomStyles: saved.themes.customComposerStyles.length,
        compiledCssBytes: compiledBytes,
        sidecarLink: '[AGY 控制台](sidecar://agy-monitor/agy_monitor/)',
      };
    },
  },
  {
    definition: {
      name: 'composer_style_apply',
      description:
        'Switch active composer style (built-in preset or custom style ID) and/or adjust attribute tweaks (radius, borderWidth, blur, padding, shadow) live.',
      inputSchema: {
        type: 'object',
        properties: {
          style_id: {
            type: 'string',
            description: 'Target style ID ("default", built-in preset like "siri", or custom_cs_* ID).',
          },
          tweaks: {
            type: 'object',
            description: 'Partial tweaks patch (radius 0-36, borderWidth 0-4, blur 0-40, padding 0-20, shadow 0-100; pass null to reset an attribute to auto).',
            properties: {
              radius: { type: ['integer', 'null'] },
              borderWidth: { type: ['integer', 'null'] },
              blur: { type: ['integer', 'null'] },
              padding: { type: ['integer', 'null'] },
              shadow: { type: ['integer', 'null'] },
            },
          },
          reset_tweaks: {
            type: 'boolean',
            description: 'If true, reset all attribute tweaks back to auto (preset default).',
          },
        },
      },
    },
    async handler(args, { paths, store }) {
      const current = await store.getThemes();
      const patch = {};
      if (typeof args?.style_id === 'string' && args.style_id.trim()) {
        const target = args.style_id.trim();
        const isBuiltin = BUILTIN_COMPOSER_STYLE_IDS.includes(target);
        const isCustom = (current.customComposerStyles || []).some((s) => s && s.id === target);
        if (!isBuiltin && !isCustom) {
          return { ok: false, error: `未找到样式 ID "${target}"，请先调用 composer_style_list 查看可用样式` };
        }
        patch.composerStyle = target;
      }
      if (args?.reset_tweaks === true) {
        patch.composerTweaks = defaultComposerTweaks();
      } else if (isPlainObject(args?.tweaks)) {
        patch.composerTweaks = { ...current.composerTweaks, ...args.tweaks };
      }
      const next = await store.saveThemes(patch);
      await syncLiveComposerAssets(paths, store, next);
      return {
        ok: true,
        activeStyleId: next.composerStyle,
        tweaks: next.composerTweaks,
        sidecarLink: '[AGY 控制台](sidecar://agy-monitor/agy_monitor/)',
      };
    },
  },
  {
    definition: {
      name: 'composer_style_delete',
      description: 'Delete a custom composer style by ID. Built-in presets cannot be deleted.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Custom style ID (custom_cs_*).' },
        },
        required: ['id'],
      },
    },
    async handler(args, { paths, store }) {
      const res = await store.deleteCustomComposerStyle(args?.id);
      await syncLiveComposerAssets(paths, store, res.themes);
      return {
        ok: true,
        deleted: true,
        id: res.id,
        activeStyleId: res.themes.composerStyle,
        remainingCustomStyles: res.themes.customComposerStyles.length,
      };
    },
  },
];

export function createComposerStyleMcpDispatcher({ corePaths } = {}) {
  const paths = corePaths || resolvePaths();
  const store = createStorage(paths);
  const registry = new Map(COMPOSER_STYLE_MCP_TOOLS.map((item) => [item.definition.name, item]));

  return async function dispatch(req) {
    if (!isPlainObject(req)) return null;
    const id = req.id !== undefined ? req.id : null;
    const method = typeof req.method === 'string' ? req.method : '';
    const params = isPlainObject(req.params) ? req.params : {};

    if (
      req.id === undefined ||
      !method ||
      method === 'notifications/initialized' ||
      method.startsWith('notifications/')
    ) {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'initialize') {
      const clientVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'agy-monitor-composer-style-mcp',
            version: '1.0.0',
          },
        },
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: COMPOSER_STYLE_MCP_TOOLS.map((t) => t.definition),
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      const toolArgs = isPlainObject(params.arguments) ? params.arguments : {};
      const entry = registry.get(toolName);
      if (!entry) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: ERR_INVALID_PARAMS, message: `Unknown tool: ${toolName}` },
        };
      }
      try {
        const res = await entry.handler(toolArgs, { paths, store });
        const isError = Boolean(res && res.ok === false);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
            ...(isError ? { isError: true } : {}),
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2),
              },
            ],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: ERR_METHOD_NOT_FOUND, message: `Method not found: ${method}` },
    };
  };
}

async function runStdioServer() {
  const dispatch = createComposerStyleMcpDispatcher();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  const send = (obj) => {
    if (!obj) return;
    try {
      process.stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {}
  };

  rl.on('line', (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: ERR_PARSE, message: `Parse error: ${err?.message || err}` },
      });
      return;
    }
    Promise.resolve()
      .then(() => dispatch(parsed))
      .then((res) => send(res))
      .catch((err) =>
        send({
          jsonrpc: '2.0',
          id: parsed?.id ?? null,
          error: { code: ERR_INTERNAL, message: err?.message || String(err) },
        }),
      );
  });
}

if (isSameEntrypoint(process.argv[1], import.meta.url)) {
  runStdioServer().catch((err) => {
    process.stderr.write(`[composer_style_mcp] fatal: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
