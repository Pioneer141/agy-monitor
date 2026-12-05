import fs from 'node:fs/promises';
import path from 'node:path';

const COMPONENT_EXPORTS = [
  [
    'ambient_engine.js',
    [
      'AMBIENT_EFFECT_PRESETS',
      'AMBIENT_EFFECT_IDS',
      'AMBIENT_ACTIVE_IDS',
      'normalizeAmbientEffectId',
      'normalizeAmbientConfig',
      'drawComposerAmbientDecor',
      'createAmbientController',
      'renderAmbientPreviewCanvas',
    ],
  ],
  ['context_pie.js', 'createContextPie'],
  ['token_usage.js', 'createTokenUsage'],
  ['quota_cards.js', 'createQuotaCards'],
  ['model_and_prompt.js', 'createModelAndPrompt'],
  ['sessions_hub.js', 'createSessionsHub'],
  ['runtime_bar.js', 'createRuntimeBar'],
  ['mastery_hub.js', 'createMasteryHub'],
  ['accounts_hub.js', 'createAccountsHub'],
  ['boost_hub.js', 'createBoostHub'],
  ['other_hub.js', 'createOtherHub'],
  ['theme_studio.js', 'createThemeStudio'],
  ['changelog_modal.js', 'createChangelogModal'],
  ['memory_modal.js', 'createMemoryModal'],
];

const I18N_EXPORTS = [
  'DEFAULT_LANG',
  'SUPPORTED_LANGS',
  'DICT',
  'TRANSLATIONS',
  'HOST_UI_DICTIONARY',
  'normalizeLang',
  'setLanguage',
  'getLanguage',
  'translateWithLang',
  'createTranslator',
  't',
  'applyDomI18n',
];

function stripTopLevelExports(source) {
  return String(source || '').replace(
    /^export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm,
    '',
  );
}

function stripAppImportsAndExports(source) {
  return stripTopLevelExports(
    String(source || '').replace(
      /^import\s+(?:\{[\s\S]*?\}|\*\s+as\s+\w+|\w+)\s+from\s+["'][^"']+["'];?\r?\n?/gm,
      '',
    ),
  );
}

/**
 * Compile the modular ES frontend sources into a single classic non-module
 * browser script so AUX_PANE iframes work even when type="module" is blocked
 * by host sandbox, CSP, or proxy gateway constraints.
 */
export async function buildFrontendBundle(frontendDir) {
  const [i18nSrc, appSrc, ...componentSources] = await Promise.all([
    fs.readFile(path.join(frontendDir, 'i18n.js'), 'utf8'),
    fs.readFile(path.join(frontendDir, 'app.js'), 'utf8'),
    ...COMPONENT_EXPORTS.map(([file]) =>
      fs.readFile(path.join(frontendDir, 'components', file), 'utf8'),
    ),
  ]);

  const chunks = [
    '(function () {',
    '  "use strict";',
    '  if (typeof window !== "undefined") { window.__agyBundleExecuted = true; }',
    '  const __mods = {};',
    `  __mods.i18n = (function () {\n${stripTopLevelExports(i18nSrc)}\n    return { ${I18N_EXPORTS.join(', ')} };\n  })();`,
  ];

  COMPONENT_EXPORTS.forEach(([file, exportSpec], idx) => {
    const key = file.replace(/\.js$/, '');
    const rawSrc = componentSources[idx];
    const body = stripTopLevelExports(
      String(rawSrc || '').replace(
        /^import\s+\{([\s\S]*?)\}\s+from\s+["']\.\/([a-zA-Z0-9_-]+)\.js["'];?\r?\n?/gm,
        (_, names, modKey) => `const {${names}} = __mods[${JSON.stringify(modKey)}];\n`,
      ),
    );
    const returnList = Array.isArray(exportSpec) ? exportSpec.join(', ') : exportSpec;
    chunks.push(
      `  __mods[${JSON.stringify(key)}] = (function () {\n${body}\n    return { ${returnList} };\n  })();`,
    );
  });

  const appBody = stripAppImportsAndExports(appSrc);

  // Optional pluggable extensions (gracefully skipped when extensions/ is absent or disabled)
  let extChunk = '';
  try {
    const extLoader = await import('../extensions/loader.mjs');
    extChunk = (await extLoader.buildFrontendExtensionsChunk?.()) || '';
  } catch {
    extChunk = '';
  }
  if (extChunk) {
    chunks.push(extChunk);
  }

  chunks.push(
    `  const {\n` +
      `    applyDomI18n,\n` +
      `    createTranslator,\n` +
      `    normalizeLang,\n` +
      `    setLanguage: setGlobalLanguage,\n` +
      `  } = __mods.i18n;\n` +
      `  const { createContextPie } = __mods.context_pie;\n` +
      `  const { createTokenUsage } = __mods.token_usage;\n` +
      `  const { createQuotaCards } = __mods.quota_cards;\n` +
      `  const { createModelAndPrompt } = __mods.model_and_prompt;\n` +
      `  const { createSessionsHub } = __mods.sessions_hub;\n` +
      `  const { createRuntimeBar } = __mods.runtime_bar;\n` +
      `  const { createMasteryHub } = __mods.mastery_hub;\n` +
      `  const { createAccountsHub } = __mods.accounts_hub;\n` +
      `  const { createBoostHub } = __mods.boost_hub;\n` +
      `  const { createOtherHub } = __mods.other_hub;\n` +
      `  const { createThemeStudio } = __mods.theme_studio;\n` +
      `  const { createChangelogModal } = __mods.changelog_modal;\n` +
      `  const { createMemoryModal } = __mods.memory_modal;\n` +
      `${appBody}\n` +
      `  if (typeof window !== "undefined") { window.__agyMonitorMount = mountMonitorApp; }\n` +
      `})();`,
  );

  return chunks.join('\n\n');
}
