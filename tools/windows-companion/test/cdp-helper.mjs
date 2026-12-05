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
      const handlers = [...(listeners.get(msg.method) || [])];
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
    off(method, handler) {
      const handlers = listeners.get(method);
      if (!handlers) {
        return;
      }
      const index = handlers.indexOf(handler);
      if (index !== -1) {
        handlers.splice(index, 1);
      }
    },
    close() {
      ws.close();
    },
  };
}

function waitForProcessExit(proc, timeoutMs = 3000) {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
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

  let cdp = null;
  const cleanupProcess = async () => {
    try {
      await Promise.race([
        cdp?.send('Browser.close'),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    } catch {}
    try {
      cdp?.close();
    } catch {}
    await waitForProcessExit(proc, 1500);
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGKILL');
      await waitForProcessExit(proc, 2000);
    }
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  };

  try {
    const browserWsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      const timeout = setTimeout(() => reject(new Error(`Browser launch timeout: ${stderr}`)), 15_000);
      proc.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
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
    cdp = createCdpClient(ws);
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
      const diag = await evaluate(
        `JSON.stringify({
          activeTab: document.querySelector('.tab-panel.active')?.id || null,
          toasts: document.querySelector('#toast-container')?.innerText || '',
          pickerError: document.querySelector('#folder-picker-error')?.innerText || '',
          kpiPc: document.querySelector('#kpi-pc-media')?.innerText || null,
          scanBtnDisabled: document.querySelector('#btn-scan-all')?.disabled ?? null,
          scanBannerHidden: document.querySelector('#scan-banner')?.classList.contains('hidden') ?? null,
          isScanning: typeof state !== 'undefined' ? state.isScanning : null,
          scanStarting: typeof state !== 'undefined' ? state.scanStarting : null,
        })`,
      ).catch(() => '{}');
      throw new Error(`Timed out waiting for: ${predicateExpr} | diag=${diag} | errors=${JSON.stringify(errors)}`);
    };

    const navigate = async (url) => {
      let onLoad;
      let timer;
      const loaded = new Promise((resolve) => {
        onLoad = () => {
          clearTimeout(timer);
          cdp.off('Page.loadEventFired', onLoad);
          resolve();
        };
        timer = setTimeout(() => {
          cdp.off('Page.loadEventFired', onLoad);
          resolve();
        }, 5000);
        cdp.on('Page.loadEventFired', onLoad);
      });
      await cdp.send('Page.navigate', { url }, sessionId);
      await loaded;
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

        let totalBytes = 0;
        let totalFuncs = 0;
        let coveredFuncs = 0;
        const allRanges = [];

        for (const fn of entry.functions) {
          const isTopLevelScript = fn.functionName === '' && fn.ranges[0]?.startOffset === 0;
          if (!isTopLevelScript) {
            totalFuncs += 1;
            if (fn.ranges.length > 0 && fn.ranges[0].count > 0) {
              coveredFuncs += 1;
            }
          }
          for (const range of fn.ranges) {
            if (range.endOffset > totalBytes) {
              totalBytes = range.endOffset;
            }
            allRanges.push(range);
          }
        }

        allRanges.sort((a, b) => {
          const spanA = a.endOffset - a.startOffset;
          const spanB = b.endOffset - b.startOffset;
          return spanB - spanA || a.startOffset - b.startOffset;
        });

        const bitmap = new Uint8Array(totalBytes);
        for (const range of allRanges) {
          const value = range.count > 0 ? 1 : 0;
          bitmap.fill(value, range.startOffset, range.endOffset);
        }

        let coveredBytes = 0;
        for (let i = 0; i < bitmap.length; i += 1) {
          if (bitmap[i] === 1) {
            coveredBytes += 1;
          }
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
        await cleanupProcess();
      },
    };
  } catch (error) {
    await cleanupProcess();
    throw error;
  }
}
