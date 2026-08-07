#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { VramgateClient } from '../src/client.js';

const execFileAsync = promisify(execFile);
const marker = '/run/user/1000/vramgate-comfyui-restart.json';
const resultPath = '/run/vramgate-comfyui-restart-result.json';
const socket = '/run/user/1000/vramgate.sock';
const base = 'http://127.0.0.1:8188';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function queueIdle() {
  const response = await fetch(`${base}/queue`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`queue HTTP ${response.status}`);
  const queue = await response.json();
  return (queue.queue_running?.length ?? 0) === 0 && (queue.queue_pending?.length ?? 0) === 0;
}

async function noComfyDemand() {
  const client = new VramgateClient({ socket, failOpen: false });
  try {
    const status = await client.status();
    return [...status.leases, ...status.queue].every(item => {
      const label = item.label ?? '';
      return item.preemptible !== false || !(label === 'sdxl' || label === 'comfyui' || label.startsWith('comfyui:'));
    });
  } finally {
    client.close();
  }
}

async function main() {
  const stat = await lstat(marker);
  if (!stat.isFile() || stat.uid !== 1000 || (stat.mode & 0o077) !== 0) throw new Error('unsafe restart marker');
  const request = JSON.parse(await readFile(marker, 'utf8'));
  await unlink(marker);
  if (request.version !== 1 || Date.now() - request.requestedAt > 120_000) throw new Error('stale restart marker');
  if (!await queueIdle() || !await noComfyDemand()) throw new Error('ComfyUI became busy');
  await sleep(2000);
  if (!await queueIdle() || !await noComfyDemand()) throw new Error('ComfyUI became busy during confirmation');
  await execFileAsync('systemctl', ['restart', 'comfyui.service']);
  let healthy = false;
  for (let i = 0; i < 90; i++) {
    try {
      const response = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) { healthy = true; break; }
    } catch {}
    await sleep(2000);
  }
  const result = { version: 1, completedAt: Date.now(), healthy, request };
  await writeFile(resultPath, `${JSON.stringify(result)}\n`, { mode: 0o644 });
  console.log('vramgate:audit', JSON.stringify({ event: 'comfyui-host-cache-restart', ...result }));
  if (!healthy) throw new Error('ComfyUI failed health check after restart');
}

main().catch(error => {
  console.error(`vramgate comfyui restart helper: ${error.message}`);
  process.exitCode = 1;
});
