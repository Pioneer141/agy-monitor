/**
 * Centralized cross-platform capability & runtime environment detection
 * for AGY Console (Windows / macOS Apple Silicon & Intel / Linux Desktop & Headless / WSL2).
 */

import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectWindowsHostEnv } from './wsl_bridge.mjs';

const POSIX_SHELL_CANDIDATES = ['/bin/bash', '/usr/bin/bash', '/bin/zsh', '/usr/bin/zsh', '/bin/sh'];

/**
 * Resolve a POSIX-compatible shell executable (preferring user's bash/zsh over Ubuntu's dash,
 * while avoiding non-POSIX shells like fish/nushell for `-c` / `-lc` scripts).
 */
export function resolvePosixShell({ env = process.env, existsSync = fsSync.existsSync } = {}) {
  const userShell = typeof env?.SHELL === 'string' ? env.SHELL.trim() : '';
  if (userShell && path.isAbsolute(userShell)) {
    const base = path.basename(userShell).toLowerCase();
    if ((base === 'bash' || base === 'zsh' || base === 'sh' || base === 'ksh') && existsSync(userShell)) {
      return userShell;
    }
  }
  for (const candidate of POSIX_SHELL_CANDIDATES) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return '/bin/sh';
}

/**
 * Detect whether current environment is a headless Linux host (no X11/Wayland display & not WSL).
 */
export function isHeadlessLinux({ platform = process.platform, env = process.env, isWsl } = {}) {
  if (platform !== 'linux') return false;
  const wsl =
    typeof isWsl === 'boolean'
      ? isWsl
      : Boolean(
          (platform === process.platform && env === process.env
            ? detectWindowsHostEnv()
            : detectWindowsHostEnv({ platform, env, procVersion: '' })
          ).isWsl,
        );
  if (wsl) return false;
  const display = typeof env?.DISPLAY === 'string' ? env.DISPLAY.trim() : '';
  const wayland = typeof env?.WAYLAND_DISPLAY === 'string' ? env.WAYLAND_DISPLAY.trim() : '';
  return !display && !wayland;
}

/**
 * Locate Antigravity desktop application binary / bundle path on macOS & Linux.
 */
export function findPosixAntigravityApp({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  existsSync = fsSync.existsSync,
} = {}) {
  const envExe = typeof env?.ANTIGRAVITY_EXE_PATH === 'string' ? env.ANTIGRAVITY_EXE_PATH.trim() : '';
  if (envExe && existsSync(envExe)) {
    return {
      executablePath: envExe,
      appBundlePath: envExe.includes('.app/') ? envExe.slice(0, envExe.indexOf('.app/') + 4) : '',
    };
  }

  if (platform === 'darwin') {
    const bundleCandidates = [
      '/Applications/Antigravity.app',
      path.join(homeDir, 'Applications', 'Antigravity.app'),
    ];
    for (const bundle of bundleCandidates) {
      const exe = path.join(bundle, 'Contents', 'MacOS', 'Antigravity');
      if (existsSync(exe)) {
        return { executablePath: exe, appBundlePath: bundle };
      }
      if (existsSync(bundle)) {
        return { executablePath: exe, appBundlePath: bundle };
      }
    }
    return { executablePath: '', appBundlePath: '' };
  }

  if (platform === 'linux') {
    const exeCandidates = [
      '/usr/bin/antigravity',
      '/usr/local/bin/antigravity',
      '/usr/share/antigravity/antigravity',
      '/usr/lib/antigravity/antigravity',
      '/opt/Antigravity/antigravity',
      '/opt/antigravity/antigravity',
      path.join(homeDir, '.local', 'bin', 'antigravity'),
      path.join(homeDir, '.local', 'share', 'antigravity', 'antigravity'),
      path.join(homeDir, 'Applications', 'Antigravity.AppImage'),
    ];
    for (const exe of exeCandidates) {
      if (existsSync(exe)) {
        return { executablePath: exe, appBundlePath: '' };
      }
    }
  }

  return { executablePath: '', appBundlePath: '' };
}

/**
 * Locate Antigravity Electron `DevToolsActivePort` candidate paths across Windows / macOS / Linux.
 */
export function getDevToolsActivePortCandidates({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const list = [];
  if (platform === 'win32') {
    if (env?.APPDATA) list.push(path.join(env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
    list.push(path.join(homeDir, 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort'));
  } else if (platform === 'darwin') {
    list.push(path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
  } else {
    const xdgConfig = (env?.XDG_CONFIG_HOME || '').trim() || path.join(homeDir, '.config');
    list.push(path.join(xdgConfig, 'Antigravity', 'DevToolsActivePort'));
    list.push(path.join(xdgConfig, 'antigravity', 'DevToolsActivePort'));
    list.push(path.join(homeDir, '.config', 'Antigravity', 'DevToolsActivePort'));
  }
  return [...new Set(list)];
}

/**
 * Compute authoritative platform capabilities exposed via `GET /api/platform`
 * and embedded into `GET /api/preferences` so frontend & CLI adapt cleanly.
 */
export function getPlatformCapabilities({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  isWsl,
  hasWindowsHost,
} = {}) {
  const hostEnv =
    platform === process.platform && env === process.env
      ? detectWindowsHostEnv()
      : detectWindowsHostEnv({ platform, env, procVersion: '' });
  const wsl = typeof isWsl === 'boolean' ? isWsl : Boolean(hostEnv.isWsl);
  const winHost =
    typeof hasWindowsHost === 'boolean'
      ? hasWindowsHost
      : platform === 'win32' || (wsl && Boolean(hostEnv.hasWindowsHost));
  const isWindows = platform === 'win32';
  const isMacOS = platform === 'darwin';
  const isLinux = platform === 'linux';
  const headless = isHeadlessLinux({ platform, env, isWsl: wsl });
  const displayServer = isWindows
    ? 'win32'
    : isMacOS
      ? 'quartz'
      : wsl
        ? 'wsl'
        : env?.WAYLAND_DISPLAY
          ? 'wayland'
          : env?.DISPLAY
            ? 'x11'
            : 'headless';

  const osFamily = isWindows ? 'windows' : isMacOS ? 'macos' : 'linux';
  const osLabel = isWindows
    ? 'Windows'
    : isMacOS
      ? arch === 'arm64'
        ? 'macOS (Apple Silicon)'
        : 'macOS (Intel)'
      : wsl
        ? 'Linux (WSL2)'
        : headless
          ? 'Linux (Headless / CLI)'
          : `Linux (${displayServer.toUpperCase()})`;

  return {
    platform,
    arch,
    osFamily,
    osLabel,
    isWindows,
    isMacOS,
    isLinux,
    isWsl: wsl,
    hasWindowsHost: winHost,
    isHeadless: headless,
    displayServer,
    // Feature capability flags
    supportsBackdrop: winHost,
    supportsUiaHud: winHost,
    // macOS patching app.asar breaks Apple Code Signature / AMFI; Linux global packages hit EACCES.
    // Keep ASAR patching Windows/WSL-host only; macOS & Linux Desktop use clean CDP runtime injection!
    supportsAsarPatch: winHost,
    supportsCdp: !headless,
    supportsCdpLauncher: !headless,
    supportsDesktopPet: winHost || isMacOS,
    supportsDesktopNotify: isWindows || isMacOS || (isLinux && !headless),
    supportsMemoryScan: true,
    supportsMemoryTrim: winHost,
    supportsGoEnvSlim: true,
    supportsWslBridge: wsl,
    recommendedHudMode: winHost ? 'asar' : headless ? 'sidecar' : 'cdp',
    recommendedThemeMode: winHost ? 'backdrop' : headless ? 'sidecar' : 'cdp',
    launcherExt: winHost ? '.cmd' : isMacOS ? '.command' : '.desktop',
    goEnvHint: isWindows
      ? 'PowerShell 执行后重启 Antigravity 生效'
      : isMacOS
        ? '在终端执行（同时写入 launchctl 以支持从程序坞启动）并重启 Antigravity 生效'
        : '写入 ~/.bashrc 或 ~/.zshrc 后重启 Antigravity / agy 生效',
  };
}
