/**
 * references.ts — whole-tree reference scan over the raw SWC output.
 *
 * `oxc.ts` maps SWC's node taxonomy onto a deliberately narrow AST: variable
 * initialisers, arrow functions, class method bodies, object literals and JSX
 * children all collapse to opaque leaves there. That is fine for declarations
 * and complexity, but it hides `require('./x')`, nested `import('./x')` and
 * most name references, which made live files and members look unused. This
 * pass visits every node of the parser's tree and records just those two things.
 *
 * Determinism: imports keep source order; names are sorted and unique.
 */

import type { Range } from '@fugazi/types';
import type { ModuleReference } from '../ast/kinds.js';

type RawNode = Record<string, unknown> & { readonly type?: unknown };

/** Nodes whose `key` / `id` names a definition rather than a reference. */
const DEFINITION_KEYS: Readonly<Record<string, string>> = {
  ClassMethod: 'key',
  PrivateMethod: 'key',
  ClassProperty: 'key',
  PrivateProperty: 'key',
  MethodProperty: 'key',
  GetterProperty: 'key',
  SetterProperty: 'key',
  KeyValueProperty: 'key',
  TsEnumMember: 'id',
  TsMethodSignature: 'key',
  TsPropertySignature: 'key',
};

const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;

export interface References {
  readonly imports: readonly ModuleReference[];
  readonly names: readonly string[];
}

function isNode(value: unknown): value is RawNode {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringLiteral(value: unknown): string | null {
  return isNode(value) && value.type === 'StringLiteral' && typeof value.value === 'string'
    ? value.value
    : null;
}

function argument(node: RawNode, index: number): unknown {
  const args = node.arguments;
  const arg: unknown = Array.isArray(args) ? args[index] : undefined;
  return isNode(arg) ? arg.expression : undefined;
}

function isIdentifier(value: unknown, name: string): boolean {
  return isNode(value) && value.type === 'Identifier' && value.value === name;
}

/** `import.meta.url`, the base that makes `new URL('./x', …)` a module reference. */
function isImportMetaUrl(value: unknown): boolean {
  return (
    isNode(value) &&
    value.type === 'MemberExpression' &&
    isIdentifier(value.property, 'url') &&
    isNode(value.object) &&
    value.object.type === 'MetaProperty'
  );
}

/** Classify a node as a literal module reference, or `null`. */
function moduleReference(node: RawNode): Omit<ModuleReference, 'range'> | null {
  if (node.type === 'CallExpression') {
    const callee = node.callee;
    const source = stringLiteral(argument(node, 0));
    if (source === null || !isNode(callee)) return null;
    if (callee.type === 'Import') return { kind: 'dynamic', source };
    const isRequire =
      isIdentifier(callee, 'require') ||
      (callee.type === 'MemberExpression' &&
        isIdentifier(callee.object, 'require') &&
        isIdentifier(callee.property, 'resolve'));
    return isRequire ? { kind: 'require', source } : null;
  }
  if (node.type === 'NewExpression' && isIdentifier(node.callee, 'URL')) {
    const source = stringLiteral(argument(node, 0));
    return source !== null && isImportMetaUrl(argument(node, 1)) ? { kind: 'asset', source } : null;
  }
  // `import x = require('./x')`
  if (node.type === 'TsExternalModuleReference') {
    const source = stringLiteral(node.expression);
    return source !== null ? { kind: 'require', source } : null;
  }
  return null;
}

/** Visit every node under `root`. `rangeOf` converts an SWC span to a `Range`. */
export function collectReferences(
  root: unknown,
  rangeOf: (span: { readonly start: number; readonly end: number }) => Range,
): References {
  const imports: ModuleReference[] = [];
  const names = new Set<string>();
  // Explicit stack: machine-generated sources nest deeper than the call stack.
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
      continue;
    }
    if (!isNode(value)) continue;

    if (value.type === 'Identifier' && typeof value.value === 'string') names.add(value.value);
    const literal = stringLiteral(value);
    if (literal !== null && IDENTIFIER_RE.test(literal)) names.add(literal);

    const reference = moduleReference(value);
    if (reference !== null) {
      const span = value.span as { readonly start: number; readonly end: number };
      imports.push({ ...reference, range: rangeOf(span) });
    }

    const definition = typeof value.type === 'string' ? DEFINITION_KEYS[value.type] : undefined;
    for (const [slot, child] of Object.entries(value)) {
      if (slot === 'span') continue;
      if (slot === definition && !(isNode(child) && child.type === 'Computed')) continue;
      if (child !== null && typeof child === 'object') stack.push(child);
    }
  }
  imports.sort((a, b) => a.range.start.byteOffset - b.range.start.byteOffset);
  return { imports, names: [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
}
