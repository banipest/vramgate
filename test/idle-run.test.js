import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemon } from '../src/daemon.js';
import { VramgateClient } from '../src/client.js';

const CLI = fileURLToPath(new URL('../bin/vramgate', import.meta.url));
const TRAINER = `
  process.on('SIGTERM', () => { console.log('term'); process.exit(0); });
  setInterval(() => {}, 1000);
  console.log('start');
`;

async function waitFor(condition, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function setup(t, trainer) {
  const socket = join(await mkdtemp(join(tmpdir(), 'vramgate-idle-')), 'gate.sock');
  const context = { socket, daemon: null };
  context.startDaemon = async () => {
    context.daemon = await createDaemon({
      socket, budget: 4096, reserve: 0, safety: 0, poll: 50,
      queryFn: async () => ({ used: 0, total: 4096 }), logger: null
    });
  };
  await context.startDaemon();
  t.after(() => context.daemon.close());

  const cli = spawn(process.execPath, [
    CLI, 'idle-run', '--vram', '1G', '--idle', '0s', '--label', 'train', '--socket', socket,
    '--', process.execPath, '-e', trainer
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  context.exited = new Promise(resolve => cli.once('exit', resolve));
  t.after(async () => { cli.kill('SIGINT'); await context.exited; });
  let output = '';
  cli.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  context.events = () => output.split('\n').filter(Boolean);
  context.trainLeases = () => context.daemon.status().leases.filter(lease => lease.label === 'train');
  return context;
}

test('idle-run keeps its child across a broker restart and stays preemptible', async t => {
  const context = await setup(t, TRAINER);
  const { socket, events, trainLeases } = context;
  await waitFor(() => events().length === 1, 'the first child');
  assert.equal(trainLeases().length, 1);

  await context.daemon.close();
  await new Promise(resolve => setTimeout(resolve, 300));
  await context.startDaemon();
  await waitFor(() => trainLeases().length === 1, 'the lease on the new broker');
  assert.deepEqual(events(), ['start']);

  const foreground = new VramgateClient({ socket, failOpen: false });
  t.after(() => foreground.close());
  const lease = await foreground.acquire(4096, { label: 'foreground', timeoutMs: 5000 });
  await waitFor(() => events().length === 2, 'the child to stop');
  assert.deepEqual(events(), ['start', 'term']);

  await lease.release();
  await waitFor(() => events().length === 3, 'the child to restart after the foreground job');
  assert.deepEqual(events(), ['start', 'term', 'start']);
  assert.equal(trainLeases().length, 1);
});

test('idle-run returns its child exit code when the broker never comes back', async t => {
  const { daemon, events, exited } = await setup(t, `
    setTimeout(() => process.exit(7), 700);
    console.log('start');
  `);
  await waitFor(() => events().length === 1, 'the child');
  await daemon.close();

  assert.equal(await exited, 7);
  assert.deepEqual(events(), ['start']);
});
