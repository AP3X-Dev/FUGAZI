/**
 * rules/unused-members.ts — Phase 3f.2 Wave 2 (T144).
 *
 * Two rules share one walker:
 *
 *   - `unused-enum-members`  — enum members that no consumer references.
 *   - `unused-class-members` — class members that no consumer references.
 *
 * HEURISTIC (v1, documented):
 *
 *   The current Inventory does not record per-member byte ranges nor a
 *   distinguished "member access on imported parent" usage channel. We use
 *   a conservative project-wide name match:
 *
 *     A member `M` of an exported declaration `D` (kind `enum` or `class`)
 *     in file `F` is considered USED if ANY file in the project's module
 *     graph reaches the following:
 *
 *       1. The file imports F (graph edge with `to === F.id`), AND
 *       2. The file's inventory contains a Usage with name `M` (kind
 *          `identifier` or `member`), OR a Usage with name `D.M`.
 *
 *     The parent-file's own usages also count as "used" — within-file
 *     references prove the member is wired in.
 *
 *     `Inventory.referencedNames` widens this: an object is routinely used in
 *     files that never import its class (it is passed in, injected, faked in a
 *     test), so a name mentioned ANYWHERE in the project counts as used. Two
 *     classes that share a member name therefore shield each other; a finding
 *     means that nothing in the project mentions the name.
 *
 *   Skipped:
 *
 *     - Non-exported parent declarations (out of scope — internal members
 *       are unrelated to public-surface dead code).
 *     - Empty `members` arrays (the visitor populates this only for `class`
 *       and `enum` kinds; other kinds are silently ignored).
 *     - Classes with a base outside the project, directly or through another
 *       project class: the framework reaches their members (enum values by
 *       lookup, `model_config`, React lifecycle, test cases), and which ones
 *       cannot be told from here.
 *     - JavaScript constructors.
 *
 *   Range emitted: the parent declaration's range. The visitor does not
 *   record per-member ranges; we surface the parent so reporters can guide
 *   the user to the enclosing block. v1 acceptable.
 *
 * Memoization: the registry calls both factories on the same RuleContext;
 * the WeakMap keyed on ctx caches the SEVERITY-FREE candidate list so
 * walking the inventory only happens once per run. Each rule then emits its
 * slice with its own configured severity.
 */

import type { Declaration } from '@fugazi/extract';
import type { Graph } from '@fugazi/graph';
import type {
  DiscriminatedIssue,
  Range,
  Severity,
  UnusedClassMembersIssue,
  UnusedEnumMembersIssue,
} from '@fugazi/types';
import type { RuleContext, RuleHandler } from './types.js';

const ENUM_KIND = 'unused-enum-members' as const;
const CLASS_KIND = 'unused-class-members' as const;

/**
 * Python "dunder" names (`__init__`, `__post_init__`, `__slots__`, …). The
 * language reserves the form for names that the runtime and the standard library
 * look up themselves, so a class member spelled that way is presumed used
 * regardless of intra-project references.
 */
const PY_DUNDER_RE = /^__\w+__$/;

/**
 * Phase 4c T333 + Phase 4d T346. Build the per-class set of member names
 * that should NOT be flagged as unused. Returns null for non-Python classes
 * (caller skips the lookup). Includes:
 *   - All dunder members that the class actually defines.
 *   - All members whose decorators overlap with the active plugins'
 *     `usedDecorators` allowlist (T346 refinement). Bare-form names like
 *     `'fixture'` match both `@fixture` and `@pytest.fixture` — the rule
 *     compares against the dotted decorator name AND its trailing segment.
 *   - When the active-plugin allowlist is EMPTY (no Python plugin loaded),
 *     fall back to the conservative T333 behaviour and exempt every
 *     decorated member regardless of decorator name. This preserves
 *     pre-Phase-4d behaviour on projects where no framework plugin
 *     contributes decorator hints — better to under-flag than over-flag.
 */
function buildPyMemberExemptions(
  decl: Declaration,
  pluginUsedDecorators: ReadonlySet<string>,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const m of decl.members) {
    if (PY_DUNDER_RE.test(m)) out.add(m);
  }
  // Phase 4f T381. AnnAssign-shaped class members (annotated class
  // attributes — `class User(BaseModel): name: str`) are the canonical
  // field idiom across Pydantic, dataclasses, attrs, and SQLAlchemy
  // declarative bases. Their consumption shape (constructor kwargs, ORM
  // binding, model property access) is NOT captured by the literal
  // `.member` usage pass that drives `isMemberUsed`. Hard-coding the
  // exemption here for `lang: 'py'` is the correct v1 trade-off: a few
  // false-negatives on unannotated-class-level constants beats the
  // false-positive volume from every Pydantic / dataclass field. Plugin-
  // driven refinement (per-base-class field tracking) is a v1.x ask.
  if (decl.fieldMembers !== undefined) {
    for (const m of decl.fieldMembers) out.add(m);
  }
  // Active-plugin allowlist refinement (T346): exempt only members whose
  // decorators include at least one allowlisted name. Bare-form match: the
  // trailing segment of a dotted decorator is checked against the bare-form
  // entries in the allowlist (e.g. `'fixture'` matches `@pytest.fixture`).
  if (decl.memberDecorations !== undefined && pluginUsedDecorators.size > 0) {
    for (const md of decl.memberDecorations) {
      let exempted = false;
      for (const dotted of md.decorators) {
        if (pluginUsedDecorators.has(dotted)) {
          exempted = true;
          break;
        }
        const lastDot = dotted.lastIndexOf('.');
        if (lastDot >= 0) {
          const tail = dotted.slice(lastDot + 1);
          if (pluginUsedDecorators.has(tail)) {
            exempted = true;
            break;
          }
        }
      }
      if (exempted) out.add(md.name);
    }
    return out;
  }
  // Fallback (T333 legacy): no active-plugin decorator allowlist — exempt
  // every decorated member.
  if (decl.decoratedMembers !== undefined) {
    for (const m of decl.decoratedMembers) out.add(m);
  }
  return out;
}

/**
 * Severity-free finding shape — the cache stores these and each rule wraps
 * its slice in the final discriminated-issue shape with the configured
 * severity at emit time.
 */
interface MemberCandidate {
  readonly parentKind: 'enum' | 'class';
  readonly file: string;
  readonly range: Range;
  readonly parentName: string;
  readonly memberName: string;
}

const cache = new WeakMap<RuleContext, readonly MemberCandidate[]>();

function collectCandidates(ctx: RuleContext): readonly MemberCandidate[] {
  const hit = cache.get(ctx);
  if (hit !== undefined) return hit;

  // Per-source outgoing target index — answers "does file X import file Y?"
  // in O(1) per pair.
  const outgoing = new Map<number, Set<number>>();
  for (const edge of ctx.graph.edges) {
    if (!edge.resolvable) continue;
    let bucket = outgoing.get(edge.from as unknown as number);
    if (bucket === undefined) {
      bucket = new Set<number>();
      outgoing.set(edge.from as unknown as number, bucket);
    }
    bucket.add(edge.to as unknown as number);
  }

  // Phase 4d T346. Build the union of `usedDecorators` across active
  // plugins. Empty when no plugin contributed — the per-class exemption
  // builder falls back to the T333 legacy "skip-all-decorated" behaviour.
  const pluginUsedDecorators = new Set<string>();
  if (ctx.activePlugins !== undefined) {
    for (const plugin of ctx.activePlugins) {
      for (const dec of plugin.usedDecorators) pluginUsedDecorators.add(dec);
    }
  }

  const mentioned = new Set<string>();
  const basesByName = new Map<string, readonly string[]>();
  for (const node of ctx.graph.files.values()) {
    for (const name of node.inventory.referencedNames ?? []) mentioned.add(name);
    for (const { kind, name, bases } of node.inventory.declarations) {
      // `Base = declarative_base()`: a base class made elsewhere.
      if (kind === 'variable') continue;
      basesByName.set(name, [...(basesByName.get(name) ?? []), ...(bases ?? [])]);
    }
  }

  const candidates: MemberCandidate[] = [];
  for (const node of ctx.graph.files.values()) {
    const isPy = node.path.endsWith('.py') || node.inventory.lang === 'py';
    for (const decl of node.inventory.declarations) {
      if (decl.kind !== 'enum' && decl.kind !== 'class') continue;
      if (!decl.exported) continue;
      if (decl.members.length === 0) continue;
      if (hasOutsideBase(decl, basesByName)) continue;

      // Phase 4c T333 + Phase 4d T346: build the per-class Python exemption
      // set. Members matching the dunder allowlist OR carrying an
      // allowlisted decorator (or any decorator when the allowlist is
      // empty, preserving T333 behaviour) are framework-presumed-used.
      const pyExempt = isPy ? buildPyMemberExemptions(decl, pluginUsedDecorators) : null;

      for (const member of decl.members) {
        if (pyExempt?.has(member) || mentioned.has(member)) continue;
        if (!isPy && member === 'constructor') continue;
        if (isMemberUsed(member, decl.name, node.id as unknown as number, ctx.graph, outgoing)) {
          continue;
        }
        candidates.push({
          parentKind: decl.kind,
          file: node.path,
          range: decl.range,
          parentName: decl.name,
          memberName: member,
        });
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.file < b.file) return -1;
    if (a.file > b.file) return 1;
    if (a.parentName < b.parentName) return -1;
    if (a.parentName > b.parentName) return 1;
    return a.memberName < b.memberName ? -1 : a.memberName > b.memberName ? 1 : 0;
  });

  const frozen = Object.freeze(candidates);
  cache.set(ctx, frozen);
  return frozen;
}

/** Bases that call nothing on their subclasses. */
const INERT_BASES: ReadonlySet<string> = new Set([
  'object',
  'Object',
  'ABC',
  'Generic',
  'Protocol',
]);

/** Whether `decl` inherits, at any distance, from a class the project does not define. */
function hasOutsideBase(
  decl: Declaration,
  basesByName: ReadonlyMap<string, readonly string[]>,
): boolean {
  const seen = new Set<string>();
  const queue = [...(decl.bases ?? [])];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (seen.has(name) || INERT_BASES.has(name)) continue;
    seen.add(name);
    const bases = basesByName.get(name);
    if (bases === undefined) return true;
    queue.push(...bases);
  }
  return false;
}

function isMemberUsed(
  memberName: string,
  parentName: string,
  parentFileId: number,
  graph: Graph,
  outgoing: ReadonlyMap<number, ReadonlySet<number>>,
): boolean {
  const qualified = `${parentName}.${memberName}`;
  for (const node of graph.files.values()) {
    const fromId = node.id as unknown as number;
    if (fromId !== parentFileId) {
      const targets = outgoing.get(fromId);
      if (targets === undefined) continue;
      if (!targets.has(parentFileId)) continue;
    }
    for (const usage of node.inventory.usages) {
      if (usage.kind !== 'identifier' && usage.kind !== 'member') continue;
      if (usage.name === memberName || usage.name === qualified) return true;
    }
  }
  return false;
}

export function createUnusedEnumMembersRule(severity: Severity): RuleHandler {
  return (ctx) => {
    const out: UnusedEnumMembersIssue[] = [];
    for (const c of collectCandidates(ctx)) {
      if (c.parentKind !== 'enum') continue;
      out.push(
        Object.freeze({
          kind: ENUM_KIND,
          severity,
          file: c.file,
          range: c.range,
          enumName: c.parentName,
          memberName: c.memberName,
          message: `unused-enum-members: ${c.parentName}.${c.memberName} in ${c.file} has no consumers`,
        }) satisfies UnusedEnumMembersIssue,
      );
    }
    return out as readonly DiscriminatedIssue[];
  };
}

export function createUnusedClassMembersRule(severity: Severity): RuleHandler {
  return (ctx) => {
    const out: UnusedClassMembersIssue[] = [];
    for (const c of collectCandidates(ctx)) {
      if (c.parentKind !== 'class') continue;
      out.push(
        Object.freeze({
          kind: CLASS_KIND,
          severity,
          file: c.file,
          range: c.range,
          className: c.parentName,
          memberName: c.memberName,
          message: `unused-class-members: ${c.parentName}.${c.memberName} in ${c.file} has no consumers`,
        }) satisfies UnusedClassMembersIssue,
      );
    }
    return out as readonly DiscriminatedIssue[];
  };
}
