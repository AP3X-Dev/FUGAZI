/**
 * references.test.ts — imports and names the narrow AST does not reach.
 */

import { describe, expect, it } from 'vitest';
import { parsePythonAst } from '../parsers-py/adapter.js';
import { parse } from '../parsers/oxc.js';
import type { Language } from '../parsers/types.js';
import { buildPyInventory } from '../visitor-py/index.js';
import { buildInventory } from '../visitor/index.js';
import type { Inventory } from '../visitor/types.js';

async function inventoryOf(source: string, lang: Language = 'js'): Promise<Inventory> {
  const { program } = await parse(source, { filename: `a.${lang}`, lang });
  if (program === null) throw new Error('parse failed');
  return buildInventory(program);
}

async function pyInventoryOf(source: string): Promise<Inventory> {
  const { program } = await parsePythonAst(source, 'a.py');
  return buildPyInventory(program, source, 'a.py');
}

const imports = (inventory: Inventory): readonly string[] =>
  inventory.imports.map((i) => `${i.kind} ${i.source}`);

describe('module references at any depth', () => {
  it('records require() and require.resolve()', async () => {
    const inventory = await inventoryOf(
      "const a = require('./a');\nmodule.exports = { b: () => require('./b').run, c: require.resolve('./c') };",
    );
    expect(imports(inventory)).toEqual(['require ./a', 'require ./b', 'require ./c']);
  });

  it('records import() and asset URLs inside functions, classes and JSX', async () => {
    const inventory = await inventoryOf(
      [
        "const load = () => import('./lazy.js');",
        "class A { go() { return new Worker(new URL('./worker.js', import.meta.url)); } }",
        "const v = <B onClick={() => import('./click.js')} />;",
      ].join('\n'),
    );
    expect(imports(inventory)).toEqual([
      'dynamic ./lazy.js',
      'asset ./worker.js',
      'dynamic ./click.js',
    ]);
  });

  it('records each import once', async () => {
    const inventory = await inventoryOf("import x from './x';\nexport { y } from './y';\nx();");
    expect(imports(inventory)).toEqual(['static ./x', 'reexport ./y']);
  });

  it('ignores computed specifiers and other functions named like require', async () => {
    const inventory = await inventoryOf("require(name); obj.require('./no'); import(`./${name}`);");
    expect(imports(inventory).filter((i) => i.includes('./no'))).toEqual([]);
  });
});

describe('referencedNames', () => {
  it('has names used in nested JavaScript, not the ones being defined', async () => {
    const inventory = await inventoryOf(
      "class A { defined() {} other = () => this.used(); }\nconst o = { key: a['quoted'] };",
    );
    expect(inventory.referencedNames).toEqual(expect.arrayContaining(['used', 'quoted']));
    expect(inventory.referencedNames).not.toContain('defined');
    expect(inventory.referencedNames).not.toContain('key');
  });

  it('has names used in Python asserts and getattr, not the ones being defined', async () => {
    const inventory = await pyInventoryOf(
      [
        'class A:',
        '    constant = 1',
        '    def defined(self, amount):',
        '        assert self.used',
        '        self.amount = amount',
        '        return getattr(self, "by_name")',
      ].join('\n'),
    );
    expect(inventory.referencedNames).toEqual(
      expect.arrayContaining(['used', 'by_name', 'amount']),
    );
    expect(inventory.referencedNames).not.toContain('defined');
    expect(inventory.referencedNames).not.toContain('constant');
  });
});

describe('class bases', () => {
  it('records extends and implements, with an empty name for a computed base', async () => {
    const inventory = await inventoryOf(
      'class A extends React.Component implements P {}\nclass B extends mix(C) {}\nclass D {}',
      'ts',
    );
    expect(inventory.declarations.map((d) => d.bases)).toEqual([
      ['Component', 'P'],
      [''],
      undefined,
    ]);
  });
});

describe('touchesSysPath', () => {
  it('is set only for files that mention sys.path', async () => {
    expect((await pyInventoryOf('import sys\nsys.path.insert(0, "..")')).touchesSysPath).toBe(true);
    expect((await pyInventoryOf('import sys\nprint(sys.argv)')).touchesSysPath).toBeUndefined();
  });
});
