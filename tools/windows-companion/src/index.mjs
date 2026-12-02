#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { getDefaultDataDir } from './config.mjs';
import { createCompanionApp } from './server.mjs';

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 13;

export function parsePort(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid port value: ${raw} (expected 0-65535)`);
  }
  const parsed = Number.parseInt(text, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port value: ${raw} (expected 0-65535)`);
  }
  return parsed;
}

export function checkNodeVersion(versionString = process.versions.node) {
  const parts = String(versionString)
    .split('.')
    .map((segment) => Number.parseInt(segment, 10));
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  const supported = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    supported,
    version: versionString,
    required: `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`,
  };
}

export function parseArgs(argv, env = process.env) {
  const options = {
    port: parsePort(env.PORT, 3005),
    host: '127.0.0.1',
    dataDir: getDefaultDataDir(),
    openBrowser: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1] !== undefined) {
      options.port = parsePort(argv[i + 1], options.port);
      i += 1;
    } else if (arg === '--data-dir' && argv[i + 1] !== undefined) {
      options.dataDir = argv[i + 1];
      i += 1;
    } else if (arg === '--open') {
      options.openBrowser = true;
    }
  }
  return options;
}

function openUrlInBrowser(url) {
  if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

async function isCompanionAlreadyRunning(url) {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) {
      return false;
    }
    const data = await response.json();
    return Boolean(data?.ok);
  } catch {
    return false;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const versionCheck = checkNodeVersion();
  if (!versionCheck.supported) {
    throw new Error(
      `Node.js ${versionCheck.required}+ is required (detected v${versionCheck.version}). Download Node.js 22 LTS from https://nodejs.org`,
    );
  }

  const options = parseArgs(argv);
  const app = createCompanionApp({ dataDir: options.dataDir });

  let started;
  try {
    started = await app.start(options.port, options.host);
  } catch (error) {
    await app.close();
    if (error && error.code === 'EADDRINUSE' && options.port > 0) {
      const existingUrl = `http://${options.host}:${options.port}`;
      if (await isCompanionAlreadyRunning(existingUrl)) {
        console.log(`Immich Windows Companion is already running at ${existingUrl}`);
        if (options.openBrowser) {
          openUrlInBrowser(existingUrl);
        }
        return null;
      }
      throw new Error(
        `Port ${options.port} is already in use by another program. Start with a different port: node ./src/index.mjs --port 3006 --open`,
      );
    }
    throw error;
  }

  const url = `http://${started.host}:${started.port}`;
  console.log(`Immich Windows Companion running at ${url}`);
  console.log(`Data directory: ${options.dataDir}`);

  if (options.openBrowser) {
    openUrlInBrowser(url);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { app, url, ...started };
}

function isInvokedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isInvokedDirectly()) {
  main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
  });
}
