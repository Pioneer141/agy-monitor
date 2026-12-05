import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AMBIENT_ACTIVE_IDS,
  AMBIENT_EFFECT_IDS,
  AMBIENT_EFFECT_PRESETS,
  normalizeAmbientConfig,
  normalizeAmbientEffectId,
} from '../frontend/components/ambient_engine.js';

export {
  AMBIENT_ACTIVE_IDS,
  AMBIENT_EFFECT_IDS,
  AMBIENT_EFFECT_PRESETS,
  normalizeAmbientConfig,
  normalizeAmbientEffectId,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_FILE_PATH = path.resolve(__dirname, '../frontend/components/ambient_engine.js');

let cachedEmbeddedSrc = null;

/**
 * Returns a self-contained, export-stripped JS snippet that defines
 * `createAmbientController` and `drawComposerAmbientDecor` in the caller's closure.
 */
export function getEmbeddedAmbientEngineSource() {
  if (cachedEmbeddedSrc) return cachedEmbeddedSrc;
  const raw = fs.readFileSync(ENGINE_FILE_PATH, 'utf8');
  // Strip top-level ESM `export ` keywords so the engine executes cleanly inside the HUD renderer IIFE.
  const stripped = raw.replace(/^export\s+(?=(?:const|let|var|function)\b)/gm, '');
  cachedEmbeddedSrc = stripped;
  return cachedEmbeddedSrc;
}
