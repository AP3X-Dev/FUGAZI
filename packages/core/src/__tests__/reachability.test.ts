/**
 * reachability.test.ts — small projects run end to end, checking that files,
 * members and dependencies that ARE used are not reported.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FugaziConfigSchemaPermissive } from '@fugazi/config';
import type { RuleId } from '@fugazi/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAnalysis } from '../run-analysis.js';
import type { RunAnalysisResult } from '../types.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fugazi-reach-')).split('\\').join('/');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(
  files: Readonly<Record<string, string>>,
  entrypoints?: readonly string[],
): Promise<RunAnalysisResult> {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const config = FugaziConfigSchemaPermissive.parse(
    entrypoints !== undefined ? { entrypoints } : {},
  ) as Parameters<typeof runAnalysis>[0]['config'];
  return runAnalysis({ kind: 'dead-code-only', config, projectRoot: root });
}

function messages(result: RunAnalysisResult, rule: RuleId): readonly string[] {
  return result.issues
    .filter((issue) => issue.kind === rule)
    .map((issue) => issue.message.replaceAll(`${root}/`, ''));
}

describe('unused-files', () => {
  it('follows JSX, require() and nested import() in plain .js files', async () => {
    const result = await run(
      {
        'src/index.js': "import App from './App';\nApp();\n",
        'src/App.js': "const Box = require('./Box');\nexport default () => <Box />;\n",
        'src/Box.js': "module.exports = { open: () => import('./lazy.js') };\n",
        'src/lazy.js': 'export const x = 1;\n',
        'src/dead.js': 'export const y = 1;\n',
      },
      ['src/index.js'],
    );
    expect(messages(result, 'unused-files')).toEqual([
      'unused-files: src/dead.js is not reachable from any entry point',
    ]);
  });

  it('starts from the scripts an HTML page loads', async () => {
    const result = await run(
      {
        'src/index.js': 'export {};\n',
        'web/page.html':
          '<script type="module" src="./page.js?v=1"></script>\n' +
          '<script type="module">import { go } from \'./inline.js\'; go();</script>\n',
        'web/page.js': 'export {};\n',
        'web/inline.js': 'export const go = () => {};\n',
        'web/dead.js': 'export {};\n',
      },
      ['src/index.js'],
    );
    expect(messages(result, 'unused-files')).toEqual([
      'unused-files: web/dead.js is not reachable from any entry point',
    ]);
  });
});

describe('declared entry points that match no file', () => {
  const files = {
    'src/index.ts': "import './used.js';\n",
    'src/used.ts': 'export {};\n',
    'src/dead.ts': 'export {};\n',
  };

  it('are listed, and the others still count', async () => {
    const result = await run(files, ['src/index.ts', 'src/main.ts', 'bin/**/*.ts']);
    expect(result.metrics.unmatchedEntrypoints).toEqual(['src/main.ts', 'bin/**/*.ts']);
    expect(messages(result, 'unused-files').length).toBe(1);
  });

  it('do not make every file unused when none matches', async () => {
    const result = await run(files, ['src/main.ts']);
    expect(result.metrics.unmatchedEntrypoints).toEqual(['src/main.ts']);
    expect(messages(result, 'unused-files')).toEqual([
      'unused-files: src/dead.ts is not reachable from any entry point',
    ]);
  });
});

describe('unused-class-members', () => {
  it('knows a framework declared in a nested requirements.txt', async () => {
    const result = await run(
      {
        'svc/requirements.txt': 'pydantic\n',
        'svc/main.py': 'from models import Call\nCall()\n',
        'svc/models.py': [
          'from pydantic import field_validator',
          'class Call:',
          '    @field_validator("name")',
          '    def check_name(cls, value):',
          '        return value',
          '    def never_called(self):',
          '        return 1',
        ].join('\n'),
      },
      ['svc/main.py'],
    );
    expect(messages(result, 'unused-class-members')).toEqual([
      'unused-class-members: Call.never_called in svc/models.py has no consumers',
    ]);
  });
});

describe('dependencies', () => {
  it('counts an installed package and a require() as used', async () => {
    const result = await run(
      {
        'package.json': '{"dependencies":{"installed":"1","required":"1","idle":"1"}}',
        'node_modules/installed/package.json': '{"name":"installed","main":"index.js"}',
        'node_modules/installed/index.js': '',
        'index.js': "import 'installed';\nconst r = require('required');\nr(require('fs'));\n",
      },
      ['index.js'],
    );
    expect(messages(result, 'unused-deps')).toEqual([
      'unused-deps: package idle declared but not imported',
    ]);
    expect(messages(result, 'unlisted-dependencies')).toEqual([]);
  });

  it('tells a missing module of the project from an undeclared package', async () => {
    const result = await run(
      {
        'svc/requirements.txt': 'fastapi\n',
        'svc/src/engine/app.py':
          'from src.engine.gone import x\nimport websockets\nimport fastapi.testclient\n',
      },
      ['svc/src/engine/app.py'],
    );
    expect(messages(result, 'unresolved-imports')).toEqual([
      'unresolved-imports: cannot resolve src.engine.gone from svc/src/engine/app.py',
    ]);
    expect(messages(result, 'unlisted-dependencies')).toEqual([
      'unlisted-dependencies: websockets is not declared in requirements.txt',
    ]);
  });
});
