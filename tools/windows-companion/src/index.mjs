import { execFile } from 'node:child_process';
import { getDefaultDataDir } from './config.mjs';
import { createCompanionApp } from './server.mjs';

function parseArgs(argv) {
  const options = {
    port: Number.parseInt(process.env.PORT || '3005', 10) || 3005,
    host: '127.0.0.1',
    dataDir: getDefaultDataDir(),
    openBrowser: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      options.port = Number.parseInt(argv[i + 1], 10) || options.port;
      i += 1;
    } else if (arg === '--data-dir' && argv[i + 1]) {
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const app = createCompanionApp({ dataDir: options.dataDir });
  const { host, port } = await app.start(options.port, options.host);
  const url = `http://${host}:${port}`;

  console.log(`Immich Windows Companion running at ${url}`);
  console.log(`Data directory: ${options.dataDir}`);

  if (options.openBrowser) {
    openUrlInBrowser(url);
  }

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
