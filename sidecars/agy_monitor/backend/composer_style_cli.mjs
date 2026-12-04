/**
 * Zero-restart CLI fallback for AGY Console custom Composer Styles.
 *
 * Uses the exact same validated handlers as `composer_style_mcp.mjs`, so Agents can
 * write/apply/delete custom styles even if Antigravity has not reloaded the MCP server yet.
 *
 * Usage:
 *   node composer_style_cli.mjs list
 *   node composer_style_cli.mjs save <jsonFilePath>
 *   node composer_style_cli.mjs apply <jsonFilePath>
 *   node composer_style_cli.mjs delete <styleId>
 */

import fs from 'node:fs/promises';
import { createComposerStyleMcpDispatcher } from './composer_style_mcp.mjs';
import { isSameEntrypoint } from './paths.mjs';

const TOOL_BY_CMD = {
  list: 'composer_style_list',
  save: 'composer_style_save',
  apply: 'composer_style_apply',
  delete: 'composer_style_delete',
};

export async function runComposerStyleCli(argv = [], { corePaths } = {}) {
  const cmd = String(argv[0] || '').trim().toLowerCase();
  const toolName = TOOL_BY_CMD[cmd];
  if (!toolName) {
    return {
      ok: false,
      error: 'Usage: composer_style_cli.mjs <list|save <jsonFile>|apply <jsonFile>|delete <id>>',
    };
  }
  let toolArgs = {};
  if (cmd === 'delete') {
    toolArgs = { id: String(argv[1] || '').trim() };
  } else if (cmd === 'save' || cmd === 'apply') {
    const filePath = String(argv[1] || '').trim();
    if (!filePath) {
      return { ok: false, error: `Missing JSON payload file path for "${cmd}"` };
    }
    const rawText = await fs.readFile(filePath, 'utf8');
    toolArgs = JSON.parse(rawText);
  }
  const dispatch = createComposerStyleMcpDispatcher({ corePaths });
  const rpc = await dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: toolName, arguments: toolArgs },
  });
  const text = rpc?.result?.content?.[0]?.text || '';
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: rpc?.error?.message || text || 'Unknown error' };
  }
}

if (isSameEntrypoint(process.argv[1], import.meta.url)) {
  runComposerStyleCli(process.argv.slice(2))
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res || res.ok === false) process.exitCode = 1;
    })
    .catch((err) => {
      process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
      process.exitCode = 1;
    });
}
