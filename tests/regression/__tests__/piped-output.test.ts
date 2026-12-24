/**
 * piped-output.test.ts — reports read through a pipe.
 *
 * The bin used to call `process.exit()` right after writing, which cut every
 * report at the first pipe buffer (64 KiB). Runs the real bin behind a reader
 * that is slower than the writer, for each format, and behind one that leaves.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BIN = resolve(__dirname, '..', '..', '..', 'packages', 'cli', 'bin', 'fugazi.js');
const PIPE_BUFFER = 65_536;

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'fugazi-pipe-'));
  const imports = Array.from({ length: 1500 }, (_, i) => `import './missing-module-${i}.js';`);
  writeFileSync(join(root, 'index.ts'), `${imports.join('\n')}\n`);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Outcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run the bin; `leaveAfter` closes the reading end after that many bytes. */
function runBin(args: readonly string[], leaveAfter = Number.POSITIVE_INFINITY): Promise<Outcome> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: root });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    // Reading starts late, so the pipe is full when the bin finishes.
    child.stdout.pause();
    setTimeout(() => child.stdout.resume(), 3000);
    child.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= leaveAfter) child.stdout.destroy();
    });
    child.on('error', fail);
    child.on('close', (code) =>
      done({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr }),
    );
  });
}

describe('piped output', () => {
  it('delivers a whole JSON report', { timeout: 30_000 }, async () => {
    const { code, stdout } = await runBin(['dead-code', '--format', 'json', '--quiet']);
    expect(stdout.length).toBeGreaterThan(PIPE_BUFFER);
    expect((JSON.parse(stdout) as { issues: unknown[] }).issues.length).toBe(1500);
    expect(code).toBe(1);
  });

  it.each(['human', 'sarif', 'compact', 'markdown', 'codeclimate'])(
    'delivers the last line of a %s report',
    { timeout: 30_000 },
    async (format) => {
      const { stdout } = await runBin(['dead-code', '--format', format, '--quiet']);
      expect(stdout.length).toBeGreaterThan(PIPE_BUFFER);
      expect(stdout).toContain('missing-module-1499');
      expect(stdout.endsWith('\n')).toBe(true);
    },
  );

  it('stops quietly when the reader leaves', { timeout: 30_000 }, async () => {
    const { code, stderr } = await runBin(['dead-code', '--format', 'json', '--quiet'], 10);
    expect(code).toBe(141);
    expect(stderr).toBe('');
  });
});
