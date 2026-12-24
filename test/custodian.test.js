import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VramgateClient } from '../src/client.js';
import { BACKENDS, createCustodian, fetchWithRetry, hasActiveSameBackend } from '../src/custodian.js';
import { VramgateDaemon } from '../src/daemon.js';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'vramgate-custodian-'));
  const socket = join(directory, 'gate.sock');
  const daemon = new VramgateDaemon({
    socket,
    budget: 4096,
    reserve: 0,
    safety: 0,
    idleThreshold: 1536,
    poll: 100000,
    queryFn: async () => ({ used: 0, total: 4096 }),
    logger: null
  });
  await daemon.start();
  t.after(() => daemon.close());

  let resident = 2048;
  let unloads = 0;
  const adapter = {
    sameBackendLabels: new Set(['llm']),
    async queryResidentMib() { return resident; },
    async unload() {
      unloads++;
      resident = 0;
    }
  };
  const custodian = createCustodian({ backend: adapter, socket, minMib: 300 });
  t.after(() => custodian.client.close());
  return {
    adapter,
    custodian,
    daemon,
    socket,
    get unloads() { return unloads; }
  };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('resident memory above minMib is represented by a preemptible lease', async t => {
  const context = await setup(t);
  await context.custodian.ensureLease();

  const status = context.daemon.status();
  assert.equal(status.granted, 2048);
  assert.equal(status.leases.length, 1);
  assert.equal(status.leases[0].preemptible, true);
  assert.equal(status.leases[0].label, 'cache:custom');
});

test('incompatible resident is evicted when same-backend demand exists before cache lease', async t => {
  const context = await setup(t);
  context.adapter.shouldUnload = async () => true;
  const llm = new VramgateClient({ socket: context.socket, failOpen: false });
  t.after(() => llm.close());
  const lease = await llm.acquire(1024, { label: 'llm' });

  await context.custodian.ensureLease();

  assert.equal(context.unloads, 1);
  assert.equal(context.custodian.lease, null);
  await lease.release();
});

test('adopts already-counted external resident memory without requiring headroom', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vramgate-custodian-adopt-'));
  const socket = join(directory, 'gate.sock');
  const resident = 3800;
  const daemon = new VramgateDaemon({
    socket,
    budget: 4096,
    reserve: 0,
    safety: 512,
    idleThreshold: 4096,
    poll: 100000,
    queryFn: async () => ({ used: resident, total: 4096 }),
    logger: null
  });
  await daemon.start();
  t.after(() => daemon.close());
  const adapter = {
    name: 'resident-test',
    sameBackendLabels: new Set(['llm']),
    async queryResidentMib() { return resident; },
    async unload() {}
  };
  const custodian = createCustodian({ backend: adapter, socket, minMib: 300 });
  t.after(() => custodian.client.close());

  await custodian.ensureLease();

  assert.notEqual(custodian.lease, null);
  assert.equal(daemon.status().granted, resident);
  assert.equal(daemon.status().leases[0].label, 'cache:resident-test');
});

test('different-backend demand unloads resident models and releases the cache lease', async t => {
  const context = await setup(t);
  await context.custodian.ensureLease();
  const foreground = new VramgateClient({ socket: context.socket, failOpen: false });
  t.after(() => foreground.close());

  const waiting = foreground.acquire(3072, { label: 'game' });
  await waitFor(() => context.unloads === 1 && context.custodian.lease === null);
  const lease = await waiting;

  assert.equal(context.unloads, 1);
  assert.equal(context.custodian.lease, null);
  await lease.release();
});

test('different-backend demand already queued before the cache lease still unloads models', async t => {
  const context = await setup(t);
  const foreground = new VramgateClient({ socket: context.socket, failOpen: false });
  t.after(() => foreground.close());
  context.daemon.live = { ...context.daemon.live, used: 2048 };
  const waiting = foreground.acquire(3072, { label: 'game' });
  await waitFor(() => context.daemon.status().queue.length === 1);

  await context.custodian.tick();
  await waitFor(() => context.unloads === 1 && context.daemon.status().leases.every(item => item.label === 'game'));
  context.daemon.live = { ...context.daemon.live, used: 0 };
  context.daemon.scanQueue();
  await (await waiting).release();
});

test('a failed release during preemption does not disable the custodian', async t => {
  const context = await setup(t);
  await context.custodian.ensureLease();
  const handleMessage = context.daemon.handleMessage;
  context.daemon.handleMessage = function (connection, message) {
    if (message.type !== 'release') return handleMessage.call(this, connection, message);
    context.daemon.handleMessage = handleMessage;
    connection.socket.destroy();
  };

  await assert.rejects(context.custodian.onPreempt(), /connection closed/);
  assert.equal(context.custodian.evicting, false);

  context.adapter.queryResidentMib = async () => 2048;
  await context.custodian.tick();
  assert.equal(context.daemon.status().leases[0]?.label, 'cache:custom');
});

test('a restarted broker gets the cache lease back without unloading models', async t => {
  const context = await setup(t);
  await context.custodian.ensureLease();
  await context.daemon.close();
  await waitFor(() => context.custodian.lease === null);

  const restarted = new VramgateDaemon({
    socket: context.socket, budget: 4096, reserve: 0, safety: 0, poll: 100000,
    queryFn: async () => ({ used: 0, total: 4096 }), logger: null
  });
  await restarted.start();
  t.after(() => restarted.close());
  await context.custodian.tick();

  assert.equal(restarted.status().leases[0]?.label, 'cache:custom');
  assert.equal(context.unloads, 0);
});

test('same-backend demand yields the cache lease without unloading models', async t => {
  const context = await setup(t);
  await context.custodian.ensureLease();
  const llm = new VramgateClient({ socket: context.socket, failOpen: false });
  t.after(() => llm.close());

  const waiting = llm.acquire(3072, { label: 'llm' });
  await waitFor(() => context.custodian.lease === null);
  const lease = await waiting;

  assert.equal(context.unloads, 0);
  assert.equal(context.custodian.lease, null);
  await lease.release();
});

test('model-specific Ollama demand is treated as the same backend', async t => {
  const context = await setup(t);
  await context.custodian.ensureLease();
  const llm = new VramgateClient({ socket: context.socket, failOpen: false });
  t.after(() => llm.close());

  const waiting = llm.acquire(3072, { label: 'ollama:model:qwen3-opencode:14b' });
  await waitFor(() => context.custodian.lease === null);
  const lease = await waiting;

  assert.equal(context.unloads, 0);
  await lease.release();
});

test('fetchWithRetry succeeds after two transient failures', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    if (attempts < 3) throw new Error('fetch failed');
    return { ok: true };
  };

  const response = await fetchWithRetry('http://example.test', undefined, {
    retries: 3,
    backoffMs: 0,
    logger: null
  });

  assert.equal(response.ok, true);
  assert.equal(attempts, 3);
});

test('fetchWithRetry throws after all attempts fail', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    throw new Error('fetch failed');
  };

  await assert.rejects(fetchWithRetry('http://example.test', undefined, {
    retries: 3,
    backoffMs: 0,
    logger: null
  }), /fetch failed/);
  assert.equal(attempts, 3);
});

test('cache lease release requires consecutive below-minimum confirmations', async t => {
  const context = await setup(t);
  let resident = 2048;
  context.adapter.queryResidentMib = async () => resident;
  await context.custodian.ensureLease();

  resident = 0;
  await context.custodian.tick();
  assert.notEqual(context.custodian.lease, null);

  resident = 2048;
  await context.custodian.tick();
  resident = 0;
  await context.custodian.tick();
  assert.notEqual(context.custodian.lease, null);

  await context.custodian.tick();
  assert.equal(context.custodian.lease, null);
  assert.equal(context.daemon.status().leases.length, 0);
});

test('ollama labels default to llm and vlm and can be replaced from env', t => {
  const previous = process.env.VRAMGATE_OLLAMA_LABELS;
  t.after(() => {
    if (previous === undefined) delete process.env.VRAMGATE_OLLAMA_LABELS;
    else process.env.VRAMGATE_OLLAMA_LABELS = previous;
  });

  delete process.env.VRAMGATE_OLLAMA_LABELS;
  assert.deepEqual(BACKENDS.ollama({ logger: null }).sameBackendLabels, new Set(['llm', 'vlm']));

  process.env.VRAMGATE_OLLAMA_LABELS = ' llm, embed, ,custom ';
  assert.deepEqual(
    BACKENDS.ollama({ logger: null }).sameBackendLabels,
    new Set(['llm', 'embed', 'custom'])
  );
});

test('Ollama model-aware preemption reuses equal weights and unloads different weights', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return { models: [{ name: 'qwen3-opencode:14b', size_vram: 1024 }] };
    }
  });
  const backend = BACKENDS.ollama({ logger: null });
  const statusFor = label => ({
    leases: [],
    queue: [{ label, preemptible: false }]
  });

  assert.equal(
    await backend.shouldUnload(statusFor('ollama:model:qwen3-opencode:14b')),
    false
  );
  assert.equal(
    await backend.shouldUnload(statusFor('ollama:model:another-model:14b')),
    true
  );
});

test('active vlm demand prevents ollama model unload on preemption', async t => {
  const context = await setup(t);
  context.adapter.sameBackendLabels = new Set(['llm', 'vlm']);
  await context.custodian.ensureLease();
  const vlm = new VramgateClient({ socket: context.socket, failOpen: false });
  t.after(() => vlm.close());

  const waiting = vlm.acquire(3072, { label: 'vlm' });
  await waitFor(() => context.custodian.lease === null);
  const lease = await waiting;

  assert.equal(context.unloads, 0);
  await lease.release();
});

test('same-backend labels match namespaced comfyui demand', () => {
  const status = { leases: [{ label: 'comfyui:h3', preemptible: false }], queue: [] };
  assert.equal(hasActiveSameBackend(status, new Set(['sdxl', 'comfyui'])), true);
});

test('custodian unit matches the ComfyUI server but not other jobs in its venv', async t => {
  const unit = await readFile(new URL('../systemd/vramgate-custodian@.service', import.meta.url), 'utf8');
  const [, match] = unit.match(/^Environment="?VRAMGATE_COMFYUI_PROC_MATCH=(.*?)"?$/m);
  const directory = await mkdtemp(join(tmpdir(), 'vramgate-match-'));
  await writeFile(join(directory, 'main.py'), 'setInterval(() => {}, 1000);');
  const start = (...args) => {
    const child = spawn(process.execPath, args, {
      argv0: '/srv/comfyui/venv/bin/python', cwd: directory, stdio: 'ignore'
    });
    t.after(() => child.kill());
    return child.pid;
  };
  const server = start('main.py', '--port', '8188');
  const upscaler = start('-e', 'setInterval(() => {}, 1000)', 'direct-upscale.py');
  await writeFile(
    join(directory, 'nvidia-smi'),
    `#!/bin/sh\necho "${server}, 3000"\necho "${upscaler}, 14062"\n`,
    { mode: 0o755 }
  );
  const previous = { PATH: process.env.PATH, match: process.env.VRAMGATE_COMFYUI_PROC_MATCH };
  t.after(() => {
    process.env.PATH = previous.PATH;
    if (previous.match === undefined) delete process.env.VRAMGATE_COMFYUI_PROC_MATCH;
    else process.env.VRAMGATE_COMFYUI_PROC_MATCH = previous.match;
  });
  process.env.PATH = `${directory}:${previous.PATH}`;
  process.env.VRAMGATE_COMFYUI_PROC_MATCH = match;

  assert.equal(await BACKENDS.comfyui({ logger: null }).queryResidentMib(), 3000);
});

test('host cache restart requires sustained idle, high RSS, and a final idle confirmation', async t => {
  const context = await setup(t);
  let clock = 0;
  let idle = true;
  let rssMib = 12000;
  let restarts = 0;
  context.adapter.queryHostResidentMib = async () => rssMib;
  context.adapter.isIdle = async () => idle;
  context.adapter.requestRestart = async () => { restarts++; };
  const custodian = createCustodian({
    backend: context.adapter, socket: context.socket, minMib: 5000,
    hostIdleMs: 1000, hostRestartMib: 8192, now: () => clock
  });
  t.after(() => custodian.client.close());

  await custodian.tick();
  clock = 999;
  await custodian.tick();
  assert.equal(restarts, 0);
  clock = 1000;
  await custodian.tick();
  assert.equal(context.unloads, 1);
  assert.equal(restarts, 0);
  await custodian.tick();
  await custodian.tick();
  assert.equal(context.unloads, 1);
  assert.equal(restarts, 1);

  idle = false;
  await custodian.tick();
  assert.equal(custodian.hostIdleSince, null);
  rssMib = 1000;
});

test('host cache restart is skipped when unloading already brought RSS down', async t => {
  const context = await setup(t);
  let clock = 0;
  let rssMib = 12000;
  const restarts = [];
  context.adapter.unload = async () => { rssMib = 1500; };
  context.adapter.queryHostResidentMib = async () => rssMib;
  context.adapter.isIdle = async () => true;
  context.adapter.requestRestart = async details => { restarts.push(details); };
  const custodian = createCustodian({
    backend: context.adapter, socket: context.socket, minMib: 5000,
    hostIdleMs: 1000, hostRestartMib: 8192, now: () => clock
  });
  t.after(() => custodian.client.close());

  await custodian.tick();
  clock = 1000;
  await custodian.tick();
  assert.equal(rssMib, 1500);
  await custodian.tick();
  assert.deepEqual(restarts, []);
});
