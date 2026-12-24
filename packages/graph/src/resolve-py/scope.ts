/**
 * resolve-py/scope.ts — what an absolute import in one Python file can see.
 *
 * One analysis root often holds several Python projects, each with its own
 * manifest and its own idea of the top-level package. So the search path and
 * the declared dependencies are worked out per file, from the directories
 * between it and the analysis root, instead of once for the root.
 */

import type { FsAdapter } from '../resolve/fs-adapter.js';
import type { ResolverContext } from '../resolve/index.js';
import { dirnamePosix, joinPosix } from '../resolve/path-utils.js';
import { type PythonManifest, loadPythonManifest, normalizePackageName } from './manifest.js';
import { buildSysPathRoots } from './sys-path.js';

const MANIFEST_FILES = ['pyproject.toml', 'setup.cfg', 'setup.py', 'requirements.txt'];

/**
 * Import names that differ from the distribution that provides them, beyond the
 * common `pyyaml` / `python-dotenv` prefixes.
 */
const DISTRIBUTIONS: Readonly<Record<string, readonly string[]>> = {
  attr: ['attrs'],
  bs4: ['beautifulsoup4'],
  crypto: ['pycryptodome'],
  cv2: ['opencv-python', 'opencv-python-headless', 'opencv-contrib-python'],
  fitz: ['pymupdf'],
  git: ['gitpython'],
  mysqldb: ['mysqlclient'],
  pil: ['pillow'],
  pkg_resources: ['setuptools'],
  psycopg2: ['psycopg2-binary'],
  skimage: ['scikit-image'],
  sklearn: ['scikit-learn'],
  telegram: ['python-telegram-bot'],
  websocket: ['websocket-client'],
};

/** Import names shared by many distributions (`google-cloud-storage`, …). */
const NAMESPACE_PACKAGES: ReadonlySet<string> = new Set(['azure', 'google', 'opentelemetry']);

export interface PythonScope {
  /** Directories an absolute import is looked up in, in order. */
  readonly roots: readonly string[];
  /** Directories that may hold a virtualenv: the project's and the root. */
  readonly projectDirs: readonly string[];
  /** Normalized names declared by every manifest between the file and the root. */
  readonly declared: ReadonlySet<string>;
  /** Kind of the nearest manifest that declares anything. */
  readonly source: PythonManifest['source'];
}

const scopes = new WeakMap<ResolverContext, Map<string, PythonScope>>();

/** The scope of `fromFile`; computed once per directory and context. */
export function pythonScope(fromFile: string, ctx: ResolverContext, fs: FsAdapter): PythonScope {
  let byDir = scopes.get(ctx);
  if (byDir === undefined) {
    byDir = new Map();
    scopes.set(ctx, byDir);
  }
  const dir = dirnamePosix(fromFile);
  let scope = byDir.get(dir);
  if (scope === undefined) {
    scope = buildScope(dir, ctx, fs);
    byDir.set(dir, scope);
  }
  return scope;
}

function buildScope(fromDir: string, ctx: ResolverContext, fs: FsAdapter): PythonScope {
  const ancestors: string[] = [];
  const inside = fromDir === ctx.projectRoot || fromDir.startsWith(`${ctx.projectRoot}/`);
  for (let dir = fromDir; inside && dir !== ctx.projectRoot; dir = dirnamePosix(dir)) {
    ancestors.push(dir);
  }
  const projectDirs = [
    ...ancestors.filter((dir) => MANIFEST_FILES.some((f) => fs.existsSync(joinPosix(dir, f)))),
    ctx.projectRoot,
  ];

  // Project directories first. The plain ancestors follow because a script
  // sees its own directory, and pytest puts a test's directory on the path.
  const roots = new Set(projectDirs.flatMap((dir) => buildSysPathRoots(dir, fs)));
  for (const dir of ancestors) roots.add(dir);

  const manifests = projectDirs.map((dir) =>
    dir === ctx.projectRoot && ctx.pythonManifest !== undefined
      ? ctx.pythonManifest
      : loadPythonManifest(dir, fs),
  );
  return {
    roots: [...roots],
    projectDirs,
    declared: new Set(manifests.flatMap((manifest) => [...manifest.all])),
    source: manifests.find((manifest) => manifest.source !== 'none')?.source ?? 'none',
  };
}

/** Whether `declared` has a distribution that provides the top-level name `head`. */
export function declaresPythonPackage(declared: ReadonlySet<string>, head: string): boolean {
  const key = head.toLowerCase();
  const name = normalizePackageName(head);
  const candidates = [name, `py${name}`, `python-${name}`, ...(DISTRIBUTIONS[key] ?? [])];
  if (candidates.some((candidate) => declared.has(candidate))) return true;
  return NAMESPACE_PACKAGES.has(key) && [...declared].some((d) => d.startsWith(`${key}-`));
}
