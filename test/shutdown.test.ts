import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { WorkerService } from '../src/jobs/worker.service.js';
import { postWebhook, resetDatabase, sql, startApp, testEnv, waitFor, type TestApp } from './helpers/harness.js';
import { RecordingHooks } from './helpers/recording-hooks.js';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));

describe('graceful shutdown', () => {
  let t: TestApp;

  before(async () => {
    await resetDatabase();
    RecordingHooks.reset();
    t = await startApp({ WORKER_CONCURRENCY: '1' }, { hooks: RecordingHooks });
  });
  after(async () => {
    await t.close();
  });

  it('stopping the worker lets the running job finish and claims nothing new', async () => {
    RecordingHooks.webhookDelayMs = 400;
    await postWebhook(t.url, { id: 1 }, { topic: 'products/update' });
    const worker = t.app.get(WorkerService);
    worker.start();
    await waitFor(() => Promise.resolve(worker.activeJobs === 1));
    await postWebhook(t.url, { id: 2 }, { topic: 'products/update' });
    await worker.stop();
    const rows = await sql<{ status: string }>('SELECT status FROM jobs ORDER BY id');
    assert.deepEqual(rows.map((r) => r.status), ['succeeded', 'pending']);
  });

  it('the process exits 0 on SIGTERM after becoming ready', async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, [MAIN], {
      env: { ...testEnv({ PORT: String(port), RUN_WORKER: 'true' }), PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr.on('data', (d: Buffer) => (output += d.toString()));
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/health/ready`).catch(() => null))?.status === 200, 15_000, 'readiness').catch(
      (error: Error) => {
        child.kill('SIGKILL');
        throw new Error(`${error.message}\n${output}`);
      },
    );
    child.kill('SIGTERM');
    assert.equal(await exited, 0, output);
    assert.match(output, /"msg":"shutdown complete"/);
  });

  it('the process exits 1 with a clear message when settings are missing', async () => {
    const env = testEnv();
    delete env.DATABASE_URL;
    const child = spawn(process.execPath, [MAIN], { env: { ...env, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
    assert.equal(code, 1);
    assert.match(stderr, /Invalid configuration:\n {2}- DATABASE_URL: is required/);
  });
});
