import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkNodeVersion, parseArgs, parsePort } from '../src/index.mjs';

const INDEX_PATH = fileURLToPath(new URL('../src/index.mjs', import.meta.url));

function runCliToExit(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [INDEX_PATH, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${stdout} ${stderr}`));
    }, 10_000);
    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.once('exit', (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr });
    });
  });
}

test('index CLI argument parsing and Node version checks handle valid and invalid inputs', () => {
  assert.equal(parsePort('0', 3005), 0);
  assert.equal(parsePort('3006', 3005), 3006);
  assert.equal(parsePort(undefined, 3005), 3005);
  assert.throws(() => parsePort('-1', 3005), /Invalid port/);
  assert.throws(() => parsePort('70000', 3005), /Invalid port/);
  assert.throws(() => parsePort('3005abc', 3005), /Invalid port/);
  assert.throws(() => parsePort('abc', 3005), /Invalid port/);

  const parsed = parseArgs(['--port', '0', '--data-dir', '/tmp/custom-data', '--open'], {});
  assert.equal(parsed.port, 0);
  assert.equal(parsed.dataDir, '/tmp/custom-data');
  assert.equal(parsed.openBrowser, true);

  assert.equal(checkNodeVersion('22.13.0').supported, true);
  assert.equal(checkNodeVersion('23.0.0').supported, true);
  assert.equal(checkNodeVersion('22.12.9').supported, false);
  assert.equal(checkNodeVersion('20.18.0').supported, false);
});

test('src/index.mjs CLI starts on ephemeral port 0, handles EADDRINUSE for Companion vs foreign servers, and exits cleanly on SIGTERM', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'immich-companion-cli-'));
  const proc = spawn(process.execPath, [INDEX_PATH, '--port', '0', '--data-dir', tempRoot], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let foreignServer = null;

  try {
    const runningUrl = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timeout = setTimeout(() => reject(new Error(`CLI startup timeout: ${stderr}`)), 10_000);
      proc.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        const match = /running at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
        if (match) {
          clearTimeout(timeout);
          resolve(match[1]);
        }
      });
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      proc.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`CLI exited early (${code}): ${stderr}`));
      });
    });

    const healthRes = await fetch(`${runningUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).ok, true);

    const runningPort = new URL(runningUrl).port;
    const dupRun = await runCliToExit(['--port', runningPort, '--data-dir', tempRoot]);
    assert.equal(dupRun.code, 0);
    assert.match(dupRun.stdout, /already running/);

    foreignServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end('foreign');
    });
    const foreignPort = await new Promise((resolve, reject) => {
      foreignServer.once('error', reject);
      foreignServer.listen(0, '127.0.0.1', () => resolve(foreignServer.address().port));
    });
    const foreignConflict = await runCliToExit(['--port', String(foreignPort), '--data-dir', tempRoot]);
    assert.equal(foreignConflict.code, 1);
    assert.match(foreignConflict.stderr, /--port 3006/);

    const exitCode = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('CLI shutdown timeout')), 5000);
      proc.once('exit', (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
      proc.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  } finally {
    if (foreignServer) {
      await new Promise((resolve) => foreignServer.close(resolve));
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGKILL');
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});
