import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HIGH_RISK_PATTERNS = [
  { id: 'asar_patch', label: '疑似读写 app.asar 宿主包', re: /app\.asar/i, severity: 'high' },
  { id: 'oauth_token', label: '疑似访问 OAuth/Token 凭据', re: /state\.vscdb|oauth|refresh_token|access_token|id_token/i, severity: 'high' },
  { id: 'cloudcode_direct', label: '疑似直连云端接口', re: /cloudcode-pa\.googleapis\.com/i, severity: 'high' },
  { id: 'destructive_shell', label: '包含高危删除/强推命令模式', re: /\b(rm\s+-rf|Remove-Item\s+.*-Recurse|git\s+push\s+--force)\b/i, severity: 'medium' },
  { id: 'cdp_inject', label: '疑似使用 CDP 运行时注入', re: /remote-debugging-port|Page\.addScriptToEvaluateOnNewDocument|Runtime\.evaluate/i, severity: 'medium' },
  { id: 'shell_exec', label: '通过 Hook 执行本地脚本/命令', re: /"type"\s*:\s*"command"/i, severity: 'info' },
];

const HOOK_EVENT_KEYS = ['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'PostInvocation', 'Stop'];

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function estimateTokensFromChars(chars) {
  const n = Math.max(0, Number(chars) || 0);
  if (n <= 0) return 0;
  return Math.max(1, Math.round(n / 3.4));
}

function resolvePluginsRoots(paths = {}) {
  const home = os.homedir();
  const candidates = [];
  if (paths?.pluginsDir) {
    candidates.push(paths.pluginsDir);
  } else {
    candidates.push(path.join(home, '.gemini', 'config', 'plugins'));
    if (paths?.appDataDir) {
      candidates.push(path.join(paths.appDataDir, 'plugins'));
    }
  }
  const unique = [];
  const seen = new Set();
  for (const dir of candidates) {
    if (!dir) continue;
    const norm = path.resolve(dir);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (fs.existsSync(norm) && fs.statSync(norm).isDirectory()) {
        unique.push(norm);
      }
    } catch {
      // ignore
    }
  }
  return unique;
}

function stripCommentsForAudit(text, relPath = '') {
  const src = String(text || '');
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.json') return src;
  if (ext === '.sh' || ext === '.ps1' || ext === '.py') {
    return src.replace(/(^|\s)#[^\r\n]*/g, '$1');
  }
  // JS / TS: strip /* ... */ and line comments (preserving http:// / https:// URLs)
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1');
}

function hasShellExecutionCapability(strippedText, relPath = '') {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.sh' || ext === '.ps1' || ext === '.cmd' || ext === '.bat') return true;
  if (ext === '.py') {
    return /\b(subprocess|os\.system|os\.popen)\b/.test(strippedText);
  }
  return /\b(child_process|execSync|execFileSync|execFile|spawnSync|spawn|exec)\s*\(|from\s+['"]node:child_process['"]|require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/.test(
    strippedText,
  );
}

function extractEagerToolNames(cfg) {
  if (!cfg || typeof cfg !== 'object') return [];
  const names = new Set();
  const arr = Array.isArray(cfg.eagerTools)
    ? cfg.eagerTools
    : Array.isArray(cfg.eager_tools)
      ? cfg.eager_tools
      : null;
  if (arr) {
    for (const item of arr) {
      const name = String(item || '').trim();
      if (name) names.add(name);
    }
  }
  if (cfg.tools && typeof cfg.tools === 'object' && !Array.isArray(cfg.tools)) {
    for (const [toolName, toolCfg] of Object.entries(cfg.tools)) {
      if (!toolCfg || typeof toolCfg !== 'object') continue;
      if (toolCfg.eager === true && toolCfg.disabled !== true && toolCfg.enabled !== false) {
        const name = String(toolName || '').trim();
        if (name) names.add(name);
      }
    }
  }
  return [...names];
}

/**
 * Read Antigravity's cached MCP tool schema directory (<appDataDir>/mcp/<serverName>/*.json)
 * to calculate accurate eager/lazy tool counts and first-turn prompt token cost without spawning servers.
 */
function inspectCachedMcpServerTools(appDataDir, pluginId, serverName) {
  if (!appDataDir || !serverName) return null;
  const candidateNames = [
    `${pluginId}_${serverName}`,
    serverName,
    `${pluginId}-${serverName}`,
  ];
  for (const dirName of candidateNames) {
    const dirPath = path.join(appDataDir, 'mcp', dirName);
    try {
      if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) continue;
      const files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.json'));
      let totalBytes = 0;
      const toolNames = [];
      const toolBytesByName = new Map();
      for (const f of files) {
        const fp = path.join(dirPath, f);
        try {
          const st = fs.statSync(fp);
          if (st.isFile()) {
            const name = f.replace(/\.json$/i, '');
            totalBytes += st.size;
            toolNames.push(name);
            toolBytesByName.set(name, st.size);
          }
        } catch {
          // ignore
        }
      }
      return {
        dirName,
        toolCount: files.length,
        totalBytes,
        toolNames,
        toolBytesByName,
      };
    } catch {
      // ignore
    }
  }
  return null;
}

function collectLightweightCodeSnippets(pluginDir, { maxFiles = 18, maxBytesPerFile = 64 * 1024 } = {}) {
  const results = [];
  const scanDirs = [
    pluginDir,
    path.join(pluginDir, 'hooks'),
    path.join(pluginDir, 'scripts'),
  ];
  const exts = new Set(['.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.ps1', '.json']);
  for (const dir of scanDirs) {
    if (results.length >= maxFiles) break;
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (results.length >= maxFiles) break;
        if (!ent.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!exts.has(ext)) continue;
        const full = path.join(dir, ent.name);
        try {
          const st = fs.statSync(full);
          if (st.size <= 0 || st.size > maxBytesPerFile * 4) continue;
          const fd = fs.openSync(full, 'r');
          try {
            const len = Math.min(st.size, maxBytesPerFile);
            const buf = Buffer.allocUnsafe(len);
            const bytesRead = fs.readSync(fd, buf, 0, len, 0);
            results.push({
              relPath: path.relative(pluginDir, full).replace(/\\/g, '/'),
              text: buf.subarray(0, bytesRead).toString('utf8'),
            });
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return results;
}

function auditSinglePlugin(pluginDir, { appDataDir = '', selfPluginName = 'agy-monitor' } = {}) {
  const folderName = path.basename(pluginDir);
  const manifest = safeReadJson(path.join(pluginDir, 'plugin.json')) || {};
  const id = String(manifest.name || folderName).trim();
  const displayName = String(manifest.displayName || manifest.name || folderName).trim();
  const version = String(manifest.version || '').trim();
  const isSelf = id === selfPluginName || folderName === selfPluginName;

  // 1. Rules token footprint
  let rulesChars = 0;
  const rulesFiles = [];
  const rulesDir = path.join(pluginDir, 'rules');
  try {
    if (fs.existsSync(rulesDir) && fs.statSync(rulesDir).isDirectory()) {
      for (const f of fs.readdirSync(rulesDir)) {
        if (!/\.md$/i.test(f)) continue;
        const fp = path.join(rulesDir, f);
        try {
          const st = fs.statSync(fp);
          if (st.isFile()) {
            rulesChars += st.size;
            rulesFiles.push(f);
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  const rulesTokens = estimateTokensFromChars(rulesChars);

  // 2. Skills count & description token footprint (skills descriptions appear in system prompt)
  let skillsCount = 0;
  let skillsDescChars = 0;
  const skillsDir = path.join(pluginDir, 'skills');
  try {
    if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
      for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const skFile = path.join(skillsDir, ent.name, 'SKILL.md');
        if (!fs.existsSync(skFile)) continue;
        skillsCount += 1;
        try {
          const head = fs.readFileSync(skFile, 'utf8').slice(0, 1200);
          const fmMatch = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
          if (fmMatch) {
            const descMatch = fmMatch[1].match(/description\s*:\s*([\s\S]+)/i);
            skillsDescChars += descMatch ? Math.min(400, descMatch[1].trim().length) : 120;
          } else {
            skillsDescChars += 100;
          }
        } catch {
          skillsDescChars += 100;
        }
      }
    }
  } catch {
    // ignore
  }
  const skillsPromptTokens = estimateTokensFromChars(skillsDescChars);

  // 3. Hooks inspection
  const hooksJson = safeReadJson(path.join(pluginDir, 'hooks.json'));
  const hooks = [];
  let enabledHookCount = 0;
  if (hooksJson && typeof hooksJson === 'object' && !Array.isArray(hooksJson)) {
    for (const [hookName, spec] of Object.entries(hooksJson)) {
      if (!spec || typeof spec !== 'object') continue;
      const enabled = spec.enabled !== false;
      const events = [];
      const commands = [];
      for (const ev of HOOK_EVENT_KEYS) {
        const list = spec[ev];
        if (!Array.isArray(list) || list.length === 0) continue;
        events.push(ev);
        for (const item of list) {
          if (typeof item?.command === 'string') commands.push(item.command);
          if (Array.isArray(item?.hooks)) {
            for (const sub of item.hooks) {
              if (typeof sub?.command === 'string') commands.push(sub.command);
            }
          }
        }
      }
      if (enabled) enabledHookCount += 1;
      hooks.push({
        name: hookName,
        enabled,
        events,
        commands: commands.slice(0, 4),
      });
    }
  }

  // 4. MCP servers & Eager/Lazy Schema token footprint
  const mcpJson =
    safeReadJson(path.join(pluginDir, 'mcp_config.json')) ||
    safeReadJson(path.join(pluginDir, '.mcp.json'));
  const mcpServersMap =
    mcpJson?.mcpServers && typeof mcpJson.mcpServers === 'object'
      ? mcpJson.mcpServers
      : mcpJson && typeof mcpJson === 'object' && !Array.isArray(mcpJson) && !mcpJson.mcpServers
        ? mcpJson
        : {};
  const mcpServers = [];
  let eagerToolCount = 0;
  let lazyToolCount = 0;
  let mcpSchemaTokens = 0;

  for (const [serverName, cfg] of Object.entries(mcpServersMap)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const disabled = cfg.disabled === true;
    const eagerNames = extractEagerToolNames(cfg);
    const cached = inspectCachedMcpServerTools(appDataDir, id, serverName);
    const totalTools = Math.max(cached?.toolCount || 0, eagerNames.length);
    const eagerCnt = disabled ? 0 : Math.min(totalTools, eagerNames.length);
    const lazyCnt = disabled ? 0 : Math.max(0, totalTools - eagerCnt);
    let estServerTokens = 0;
    if (!disabled) {
      if (cached && cached.totalBytes > 0 && cached.toolCount > 0) {
        const avgPerToolBytes = cached.totalBytes / cached.toolCount;
        let eagerBytes = 0;
        for (const tName of eagerNames.slice(0, eagerCnt)) {
          eagerBytes += cached.toolBytesByName?.get(tName) ?? avgPerToolBytes;
        }
        estServerTokens = Math.round(eagerBytes / 3.5) + lazyCnt * 14;
      } else {
        estServerTokens = eagerCnt * 160 + lazyCnt * 14;
      }
    }
    eagerToolCount += eagerCnt;
    lazyToolCount += lazyCnt;
    mcpSchemaTokens += estServerTokens;
    mcpServers.push({
      name: serverName,
      disabled,
      command: String(cfg.command || cfg.url || '').slice(0, 120),
      totalTools,
      eagerCount: eagerCnt,
      lazyCount: lazyCnt,
      estSchemaTokens: estServerTokens,
    });
  }

  // 5. Lightweight static risk findings
  const findings = [];
  const seenFinding = new Set();
  const addFinding = (severity, label, detail = '') => {
    const key = `${severity}:${label}`;
    if (seenFinding.has(key)) return;
    seenFinding.add(key);
    findings.push({ severity, label, detail });
  };

  if (enabledHookCount > 0) {
    const activeEvents = [...new Set(hooks.filter((h) => h.enabled).flatMap((h) => h.events))];
    if (activeEvents.includes('PreToolUse') || activeEvents.includes('PostToolUse')) {
      addFinding('medium', `已启用工具拦截 Hook (${activeEvents.join('/')})`, '可在模型调用工具前后读写或改写行为');
    }
  }

  const snippets = collectLightweightCodeSnippets(pluginDir);
  for (const snip of snippets) {
    const stripped = stripCommentsForAudit(snip.text, snip.relPath);
    const canExecShell = hasShellExecutionCapability(stripped, snip.relPath);
    for (const pat of HIGH_RISK_PATTERNS) {
      if (pat.id === 'shell_exec') continue;
      if (pat.id === 'destructive_shell' && !canExecShell) continue;
      if (pat.re.test(stripped)) {
        addFinding(pat.severity, pat.label, `命中文件：${snip.relPath}`);
      }
    }
  }

  const totalFirstTurnTokens = rulesTokens + skillsPromptTokens + mcpSchemaTokens;
  if (totalFirstTurnTokens >= 15000) {
    addFinding('high', `首轮 Prompt 开销过高（约 ${totalFirstTurnTokens.toLocaleString('en-US')} tok）`, '重型规则或大量常驻 MCP Schema 会明显挤占上下文并拖慢首字，建议精简或关闭');
  } else if (totalFirstTurnTokens >= 6000) {
    addFinding('medium', `首轮 Prompt 开销偏高（约 ${totalFirstTurnTokens.toLocaleString('en-US')} tok）`, '常驻规则或预加载 MCP Schema 较多，建议按需精简');
  }

  let riskLevel = 'low';
  if (findings.some((f) => f.severity === 'high')) {
    riskLevel = 'high';
  } else if (findings.some((f) => f.severity === 'medium')) {
    riskLevel = 'medium';
  }

  return {
    id,
    displayName,
    version,
    isSelf,
    path: pluginDir,
    riskLevel,
    findings,
    hooks,
    enabledHookCount,
    mcpServers,
    eagerToolCount,
    lazyToolCount,
    rulesFiles,
    rulesTokens,
    skillsCount,
    skillsPromptTokens,
    mcpSchemaTokens,
    totalFirstTurnTokens,
  };
}

/**
 * Audit all locally installed Antigravity plugins (read-only) for permissions/risks and first-turn prompt token tax.
 */
export function auditInstalledPlugins(paths = {}) {
  const roots = resolvePluginsRoots(paths);
  const appDataDir = paths?.appDataDir || '';
  const plugins = [];
  const seenIds = new Set();

  for (const rootDir of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const pluginDir = path.join(rootDir, ent.name);
      const hasMarker =
        fs.existsSync(path.join(pluginDir, 'plugin.json')) ||
        fs.existsSync(path.join(pluginDir, 'hooks.json')) ||
        fs.existsSync(path.join(pluginDir, 'mcp_config.json')) ||
        fs.existsSync(path.join(pluginDir, 'rules')) ||
        fs.existsSync(path.join(pluginDir, 'skills'));
      if (!hasMarker) continue;
      const report = auditSinglePlugin(pluginDir, { appDataDir });
      const dedupeKey = `${report.id.toLowerCase()}@${path.resolve(pluginDir).toLowerCase()}`;
      if (seenIds.has(dedupeKey)) continue;
      seenIds.add(dedupeKey);
      plugins.push(report);
    }
  }

  const riskRank = { high: 3, medium: 2, low: 1 };
  plugins.sort((a, b) => {
    const rd = (riskRank[b.riskLevel] || 0) - (riskRank[a.riskLevel] || 0);
    if (rd !== 0) return rd;
    return (b.totalFirstTurnTokens || 0) - (a.totalFirstTurnTokens || 0);
  });

  const summary = {
    pluginCount: plugins.length,
    highRiskCount: plugins.filter((p) => p.riskLevel === 'high').length,
    mediumRiskCount: plugins.filter((p) => p.riskLevel === 'medium').length,
    enabledHookCount: plugins.reduce((acc, p) => acc + p.enabledHookCount, 0),
    totalMcpServers: plugins.reduce((acc, p) => acc + p.mcpServers.length, 0),
    totalEagerTools: plugins.reduce((acc, p) => acc + p.eagerToolCount, 0),
    totalLazyTools: plugins.reduce((acc, p) => acc + p.lazyToolCount, 0),
    totalRulesTokens: plugins.reduce((acc, p) => acc + p.rulesTokens, 0),
    totalSkillsTokens: plugins.reduce((acc, p) => acc + p.skillsPromptTokens, 0),
    totalMcpSchemaTokens: plugins.reduce((acc, p) => acc + p.mcpSchemaTokens, 0),
    totalFirstTurnTokens: plugins.reduce((acc, p) => acc + p.totalFirstTurnTokens, 0),
  };

  return {
    ok: true,
    scannedAtMs: Date.now(),
    scannedRoots: roots,
    summary,
    plugins,
  };
}
