import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Real processes sharing one state folder, on the real clock. */

const NET = join(import.meta.dirname, '../src/net');
let root: string;

const WORKER = `
import { acquireSlot } from './net/limiter.js';
const [mode, count] = process.argv.slice(2);
for (let i = 0; i < Number(count); i++) {
  try {
    const slot = await acquireSlot('ebay');
    const start = Date.now();
    if (mode === 'die') process.kill(process.pid, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(JSON.stringify({ start, end: Date.now() }));
    await slot.release();
  } catch (error) {
    console.log(JSON.stringify({ refused: error.message }));
  }
}`;

interface Line {
  start: number;
  end: number;
  refused?: string;
}

function work(state: string, mode: string, count: number, env: Record<string, string> = {}): Promise<Line[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'worker.js'), mode, String(count)], {
      env: { ...process.env, SECONDHAND_STATE_DIR: join(root, state), SECONDHAND_EBAY_MIN_SPACING_SECONDS: '0.5', ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.on('error', reject);
    child.on('close', () => resolve(out.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))));
  });
}

const savedRequests = (state: string) => JSON.parse(readFileSync(join(root, state, 'ebay.json'), 'utf8')).requests;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'limiter-processes-'));
  mkdirSync(join(root, 'net'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'worker.js'), WORKER);
  for (const file of readdirSync(NET).filter((name) => name !== 'outbound.ts')) {
    const { outputText } = ts.transpileModule(readFileSync(join(NET, file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(root, 'net', file.replace('.ts', '.js')), outputText);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('several processes at once', () => {
  it('take turns, keep the spacing between them and count every request', async () => {
    const lines = (await Promise.all([work('turns', 'run', 3), work('turns', 'run', 3), work('turns', 'run', 3)])).flat();

    expect(lines.filter((line) => line.refused)).toEqual([]);
    const byStart = lines.sort((a, b) => a.start - b.start);
    for (let i = 1; i < byStart.length; i++) {
      expect(byStart[i].start).toBeGreaterThanOrEqual(byStart[i - 1].end);
      // The turn is stamped a few milliseconds before the worker reads its clock.
      expect(byStart[i].start - byStart[i - 1].start).toBeGreaterThanOrEqual(450);
    }
    expect(savedRequests('turns')).toHaveLength(9);
  }, 30_000);

  it('share one cap', async () => {
    const env = { SECONDHAND_EBAY_HOURLY_LIMIT: '4' };
    const lines = (await Promise.all([work('cap', 'run', 4, env), work('cap', 'run', 4, env)])).flat();
    expect(lines.filter((line) => !line.refused)).toHaveLength(4);
    expect(lines.filter((line) => line.refused?.includes('an hour is used up'))).toHaveLength(4);
  }, 30_000);

  it('carry on after one is killed mid-request, with its request counted', async () => {
    expect(await work('killed', 'die', 1)).toEqual([]);
    const [line] = await work('killed', 'run', 1);
    expect(line.refused).toBeUndefined();
    expect(savedRequests('killed')).toHaveLength(2);
  }, 30_000);
});
