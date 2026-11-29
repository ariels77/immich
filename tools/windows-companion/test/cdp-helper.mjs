import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CANDIDATE_BROWSERS = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);

export function findBrowserBinary() {
  for (const candidate of CANDIDATE_BROWSERS) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function connectWebSocket(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', (err) => reject(err), { once: true });
  });
}

function createCdpClient(ws) {
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }
    if (msg.method) {
      const handlers = listeners.get(msg.method) || [];
      for (const handler of handlers) {
        handler(msg.params);
      }
    }
  });

  return {
    send(method, params = {}, sessionId = undefined) {
      const id = nextId++;
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify(payload));
      });
    },
    on(method, handler) {
      if (!listeners.has(method)) {
        listeners.set(method, []);
      }
      listeners.get(method).push(handler);
    },
    close() {
      ws.close();
    },
  };
}

export async function launchBrowserPage(startUrl) {
  const binary = findBrowserBinary();
  if (!binary) {
    throw new Error('No Chrome/Chromium/Edge binary found');
  }

  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-chrome-'));
  const proc = spawn(
    binary,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const browserWsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timeout = setTimeout(() => reject(new Error(`Browser launch timeout: ${stderr}`)), 15_000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Browser exited early (${code}): ${stderr}`));
    });
  });

  const ws = await connectWebSocket(browserWsUrl);
  const cdp = createCdpClient(ws);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const errors = [];
  const dialogs = [];

  cdp.on('Runtime.exceptionThrown', (params) => {
    const details = params?.exceptionDetails;
    errors.push(details?.exception?.description || details?.text || 'Runtime exception');
  });

  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params?.type === 'error') {
      const text = (params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
      errors.push(`console.error: ${text}`);
    }
  });

  cdp.on('Page.javascriptDialogOpening', (params) => {
    dialogs.push({ type: params.type, message: params.message });
    cdp.send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {});
  });

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Profiler.enable', {}, sessionId);
  await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }, sessionId);

  const evaluate = async (expression) => {
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  const waitFor = async (predicateExpr, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await evaluate(predicateExpr);
      if (result) {
        return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    throw new Error(`Timed out waiting for: ${predicateExpr}`);
  };

  const navigate = async (url) => {
    const loaded = new Promise((resolve) => {
      cdp.on('Page.loadEventFired', () => resolve());
    });
    await cdp.send('Page.navigate', { url }, sessionId);
    await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 5000))]);
  };

  await navigate(startUrl);

  return {
    evaluate,
    waitFor,
    navigate,
    async click(selector) {
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    },
    async setValue(selector, value) {
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
    },
    async getText(selector) {
      await waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      return evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
    },
    async collectScriptCoverage(urlSuffix) {
      const { result } = await cdp.send('Profiler.takePreciseCoverage', {}, sessionId);
      const entry = result.find((item) => item.url && item.url.endsWith(urlSuffix));
      if (!entry) {
        return null;
      }
      let totalFuncs = 0;
      let coveredFuncs = 0;
      let totalBytes = 0;
      const coveredIntervals = [];

      for (const fn of entry.functions) {
        if (fn.functionName) {
          totalFuncs += 1;
          if (fn.ranges.some((range) => range.count > 0)) {
            coveredFuncs += 1;
          }
        }
        for (const range of fn.ranges) {
          if (range.endOffset > totalBytes) {
            totalBytes = range.endOffset;
          }
          if (range.count > 0 && fn.functionName !== '') {
            coveredIntervals.push([range.startOffset, range.endOffset]);
          }
        }
      }

      coveredIntervals.sort((a, b) => a[0] - b[0]);
      let coveredBytes = 0;
      let currentStart = -1;
      let currentEnd = -1;
      for (const [start, end] of coveredIntervals) {
        if (start > currentEnd) {
          if (currentEnd > currentStart) {
            coveredBytes += currentEnd - currentStart;
          }
          currentStart = start;
          currentEnd = end;
        } else if (end > currentEnd) {
          currentEnd = end;
        }
      }
      if (currentEnd > currentStart) {
        coveredBytes += currentEnd - currentStart;
      }

      return {
        url: entry.url,
        totalFuncs,
        coveredFuncs,
        funcPercent: totalFuncs ? Math.round((coveredFuncs / totalFuncs) * 10_000) / 100 : 100,
        totalBytes,
        coveredBytes,
        bytePercent: totalBytes ? Math.round((coveredBytes / totalBytes) * 10_000) / 100 : 100,
      };
    },
    getErrors() {
      return [...errors];
    },
    getDialogs() {
      return [...dialogs];
    },
    async close() {
      cdp.close();
      proc.kill('SIGKILL');
      await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
