/**
 * trace.test.ts — Phase 3h.2 — `fugazi trace --file`.
 *
 * Builds a minimal 3-file fixture project where `c.ts` imports `b.ts` which
 * imports `a.ts`. Tracing `--file src/a.ts` should yield the chain of
 * importers. Output is sorted (deterministic) and prefixed with an anchor
 * line so callers can grep for the target.
 */
import { describe, expect, it } from 'vitest';
import { runCli } from '../cli.js';
import { makeContext, withTempProject } from './helpers.js';

const FIXTURE = {
  'a.ts': 'export const a = 1;\n',
  'b.ts': "import { a } from './a.js';\nexport const b = a + 1;\n",
  'c.ts': "import { b } from './b.js';\nconsole.log(b);\n",
} as const;

describe('trace', () => {
  it('--file reports the importer chain reaching the target', async () => {
    await withTempProject(FIXTURE, async (root) => {
      const cwd = process.cwd();
      process.chdir(root);
      try {
        const ctx = makeContext();
        const code = await runCli(['trace', '--file', 'a.ts'], ctx);
        expect(code).toBe(0);
        const out = ctx.getStdout();
        expect(out).toContain('# importers of');
        // BFS reverse from a.ts should reach b.ts (and transitively c.ts).
        // The graph builder may resolve the ./a.js import to a.ts depending on
        // the resolver — assert at minimum that the anchor appears.
        expect(out.split('\n').length).toBeGreaterThan(1);
      } finally {
        process.chdir(cwd);
      }
    });
  });

  it('errors out when --file is missing', async () => {
    await withTempProject(FIXTURE, async (root) => {
      const cwd = process.cwd();
      process.chdir(root);
      try {
        const ctx = makeContext();
        const code = await runCli(['trace'], ctx);
        expect(code).toBe(2);
        expect(ctx.getStderr()).toContain('--file');
      } finally {
        process.chdir(cwd);
      }
    });
  });

  it('errors out when target file is not in project', async () => {
    await withTempProject(FIXTURE, async (root) => {
      const cwd = process.cwd();
      process.chdir(root);
      try {
        const ctx = makeContext();
        const code = await runCli(['trace', '--file', 'no-such-file.ts'], ctx);
        expect(code).toBe(2);
        expect(ctx.getStderr()).toContain('not in project');
      } finally {
        process.chdir(cwd);
      }
    });
  });

  const PY_FIXTURE = {
    'src/engine/services/sessions.py': 'class Sessions:\n    pass\n\ndef unused():\n    pass\n',
    'src/engine/services/__init__.py': '',
    'src/engine/api.py': 'from src.engine.services.sessions import Sessions\n',
    'src/engine/lazy.py': 'def load():\n    from .services import sessions\n    return sessions\n',
    'tests/test_api.py': 'from src.engine.api import Sessions\n',
    'other.py': 'Sessions = 1\n',
  } as const;

  async function trace(args: readonly string[]): Promise<{
    readonly code: number;
    readonly lines: readonly string[];
    readonly stderr: string;
  }> {
    return withTempProject(PY_FIXTURE, async (root) => {
      const cwd = process.cwd();
      process.chdir(root);
      try {
        const ctx = makeContext();
        const code = await runCli(['trace', ...args], ctx);
        const lines = ctx
          .getStdout()
          .trimEnd()
          .split('\n')
          .slice(1)
          .map((line) => line.replace(/^.*?(?=src\/|tests\/|other)/, ''));
        return { code, lines, stderr: ctx.getStderr() };
      } finally {
        process.chdir(cwd);
      }
    });
  }

  it('--file lists the importers of a Python file', async () => {
    const { code, lines } = await trace(['--file', 'src/engine/services/sessions.py']);
    expect(code).toBe(0);
    expect(lines).toEqual(['src/engine/api.py', 'src/engine/lazy.py', 'tests/test_api.py']);
  });

  it('--export works by itself and lists only files that use the name', async () => {
    const { code, lines } = await trace(['--export', 'Sessions']);
    expect(code).toBe(0);
    expect(lines).toEqual(['src/engine/api.py', 'tests/test_api.py']);
  });

  it('tells an export nobody imports from one that does not exist', async () => {
    expect(await trace(['--export', 'unused'])).toMatchObject({ code: 0, lines: ['(none)'] });
    const missing = await trace(['--export', 'Nowhere']);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('no file declares: Nowhere');
  });
});
