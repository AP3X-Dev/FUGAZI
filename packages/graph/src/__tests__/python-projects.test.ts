/**
 * python-projects.test.ts — absolute Python imports when the analysis root is
 * not the project root: nested projects, namespace packages, moved sys.path.
 */

import type { Import, Inventory } from '@fugazi/extract';
import { ROOT_FILE_ID, assignFileIds } from '@fugazi/types';
import { describe, expect, it } from 'vitest';
import { buildGraph } from '../build.js';
import { createMemoryFsAdapter, resolve } from '../resolve/index.js';
import type { FileNode } from '../types.js';

const RANGE = {
  start: { line: 1, column: 0, byteOffset: 0 },
  end: { line: 1, column: 0, byteOffset: 0 },
};

interface PyFile {
  readonly imports?: readonly (string | readonly [string, ...string[]])[];
  readonly touchesSysPath?: boolean;
}

/** `path → imports` (a name list after the source means `from source import …`). */
function edgesOf(files: Readonly<Record<string, PyFile>>, other: Record<string, string> = {}) {
  const paths = Object.keys(files).sort();
  const ids = assignFileIds(paths);
  const nodes = paths.map((path): FileNode => {
    const file = files[path] ?? {};
    const imports = (file.imports ?? []).map((entry): Import => {
      const [source, ...names] = typeof entry === 'string' ? [entry] : entry;
      return {
        kind: 'static',
        source: source ?? '',
        resolvable: true,
        range: RANGE,
        ...(names.length > 0 ? { names } : {}),
      };
    });
    const inventory: Inventory = {
      lang: 'py',
      declarations: [],
      usages: [],
      imports,
      ...(file.touchesSysPath === true ? { touchesSysPath: true } : {}),
    };
    return { id: ids.get(path) ?? ROOT_FILE_ID, path, inventory };
  });
  const fs = createMemoryFsAdapter({
    ...Object.fromEntries(paths.map((path) => [path, ''])),
    ...other,
  });
  const graph = buildGraph({ files: nodes, resolverContext: { projectRoot: '/repo', fs } });
  return graph.edges
    .filter((edge) => edge.specifier !== '<package-init>')
    .map((edge) => {
      const target = edge.to === ROOT_FILE_ID ? null : graph.files.get(edge.to)?.path;
      return `${edge.specifier} -> ${target ?? (edge.resolvable ? 'outside' : 'missing')}`;
    });
}

describe('Python projects below the analysis root', () => {
  const manifest = { '/repo/svc/requirements.txt': 'fastapi\nPyYAML\n' };

  it("resolves imports from the importing file's own project", () => {
    const edges = edgesOf(
      {
        '/repo/svc/src/engine/api.py': {},
        '/repo/svc/lib.py': {},
        '/repo/svc/tests/test_api.py': { imports: ['src.engine.api', 'engine.api', 'lib'] },
      },
      manifest,
    );
    expect(edges).toEqual([
      'lib -> /repo/svc/lib.py',
      'engine.api -> /repo/svc/src/engine/api.py',
      'src.engine.api -> /repo/svc/src/engine/api.py',
    ]);
  });

  it("knows the nested project's dependencies, submodules and import names", () => {
    const edges = edgesOf(
      { '/repo/svc/app.py': { imports: ['fastapi.testclient', 'yaml', 'websockets'] } },
      manifest,
    );
    expect(edges).toEqual([
      'fastapi.testclient -> outside',
      'websockets -> missing',
      'yaml -> outside',
    ]);
  });

  it('does not lend one project the dependencies of its neighbour', () => {
    expect(edgesOf({ '/repo/other/app.py': { imports: ['fastapi'] } }, manifest)).toEqual([
      'fastapi -> missing',
    ]);
  });

  it('adds requirements.txt to a pyproject.toml that wins', () => {
    const edges = edgesOf(
      { '/repo/app.py': { imports: ['numpy', 'requests'] } },
      {
        '/repo/pyproject.toml': '[project]\nname = "x"\ndependencies = ["numpy"]\n',
        '/repo/requirements.txt': 'requests==2.0\n',
      },
    );
    expect(edges).toEqual(['numpy -> outside', 'requests -> outside']);
  });

  it('finds a module next to a script', () => {
    expect(
      edgesOf({
        '/repo/svc/tools/run.py': { imports: ['helper'] },
        '/repo/svc/tools/helper.py': {},
      }),
    ).toEqual(['helper -> /repo/svc/tools/helper.py']);
  });
});

describe('packages without __init__.py', () => {
  it('accepts a directory of Python files and links the submodules', () => {
    const edges = edgesOf({
      '/repo/tools/replay.py': {},
      '/repo/app.py': { imports: [['tools', 'replay']] },
    });
    expect(edges).toEqual(['tools -> outside', 'tools.replay -> /repo/tools/replay.py']);
  });

  it('does not accept a directory without Python files', () => {
    expect(
      edgesOf({ '/repo/app.py': { imports: ['assets'] } }, { '/repo/assets/a.txt': '' }),
    ).toEqual(['assets -> missing']);
  });

  it('links `from . import x` to the sibling, not to the parent directory', () => {
    const edges = edgesOf({
      '/repo/x.py': {},
      '/repo/pkg/x.py': {},
      '/repo/pkg/app.py': { imports: [['.', 'x']] },
    });
    expect(edges).toEqual(['. -> outside', '.x -> /repo/pkg/x.py']);
  });
});

describe('files that change sys.path', () => {
  const engine = { '/repo/svc/lib/engine/core.py': {} };

  it('links an import that only one project module can satisfy', () => {
    const edges = edgesOf({
      ...engine,
      '/repo/harness/run.py': { imports: ['engine.core'], touchesSysPath: true },
    });
    expect(edges).toEqual(['engine.core -> /repo/svc/lib/engine/core.py']);
  });

  it('treats the rest as unknown, also below a conftest.py that does it', () => {
    const edges = edgesOf({
      '/repo/tests/conftest.py': { touchesSysPath: true },
      '/repo/tests/unit/test_a.py': { imports: ['somewhere_else'] },
      '/repo/app.py': { imports: ['nowhere'] },
    });
    expect(edges).toEqual(['nowhere -> missing', 'somewhere_else -> outside']);
  });
});

describe('Node built-ins', () => {
  it('recognizes the unprefixed spelling in JavaScript only', () => {
    const ctx = { projectRoot: '/repo', fs: createMemoryFsAdapter({ '/repo/events.py': '' }) };
    expect(resolve('fs/promises', '/repo/a.js', ctx).kind).toBe('builtin');
    expect(resolve('events', '/repo/a.py', ctx)).toEqual({
      kind: 'resolved',
      target: '/repo/events.py',
    });
  });
});
