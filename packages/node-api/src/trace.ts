/**
 * trace.ts — Phase 3h.5 (T201) — programmatic `traceFile()` + `traceExport()`.
 *
 * BFS over the reverse-import index of the project graph (the one
 * `runAnalysis` builds, so Python, `exclude` and the resolver behave alike),
 * returning the path-sorted importer set. The CLI's `trace` command and the MCP
 * `trace_*` tools both sit on these functions.
 *
 * For 3h.5 the surface is the flat reachable-set wrapped as length-1 chains
 * (consistent with the CLI output). A future expansion may emit full BFS
 * path-lists; the chain-of-chains shape was chosen so the surface doesn't
 * have to change at that point.
 */

import { resolve, sep } from 'node:path';
import { buildProjectGraph } from '@fugazi/core';
import { type Edge, type FileNode, type Graph, buildReverseIndices } from '@fugazi/graph';
import { loadConfig } from './load-config.js';
import type { TraceExportOptions, TraceFileOptions, TraceResult } from './types.js';

/** Files that import `targetFile`, directly or through other files. */
export async function traceFile(opts: TraceFileOptions): Promise<TraceResult> {
  const graph = await loadGraph(opts);
  const target = toPosix(resolve(opts.projectRoot, opts.targetFile));
  return result(graph, target, nodesAt(graph, target), () => true);
}

/**
 * Files that import a file declaring `exportName` and mention that name,
 * directly or through files that pass it on.
 */
export async function traceExport(opts: TraceExportOptions): Promise<TraceResult> {
  const { exportName, targetFile } = opts;
  const graph = await loadGraph(opts);
  // With a file given its own word is enough: `module.exports = { name }` and
  // the like are exports the inventory does not list as declarations.
  const seeds =
    targetFile !== undefined
      ? nodesAt(graph, toPosix(resolve(opts.projectRoot, targetFile)))
      : [...graph.files.values()].filter((node) =>
          node.inventory.declarations.some((declaration) => declaration.name === exportName),
        );
  return result(graph, exportName, seeds, (source, edge) => passesOn(source, edge, exportName));
}

async function loadGraph(opts: TraceFileOptions | TraceExportOptions): Promise<Graph> {
  const { projectRoot, abortSignal } = opts;
  const config = opts.config ?? (await loadConfig(projectRoot));
  return buildProjectGraph({ projectRoot, config, abortSignal });
}

function nodesAt(graph: Graph, path: string): readonly FileNode[] {
  return [...graph.files.values()].filter((node) => node.path === path);
}

/** The importing file names `exportName`, or re-exports the module wholesale. */
function passesOn(source: FileNode, edge: Edge, exportName: string): boolean {
  const { imports, referencedNames = [] } = source.inventory;
  return (
    referencedNames.includes(exportName) ||
    imports.some((record) => record.kind === 'reexport' && record.source === edge.specifier)
  );
}

function result(
  graph: Graph,
  target: string,
  seeds: readonly FileNode[],
  follow: (source: FileNode, edge: Edge) => boolean,
): TraceResult {
  const { edgesByTarget } = buildReverseIndices(graph);
  const importers = new Set<string>();
  const queue = [...seeds];
  for (let node = queue.shift(); node !== undefined; node = queue.shift()) {
    for (const edge of edgesByTarget.get(node.id) ?? []) {
      // Added by the graph for every file of a package; not an import.
      if (edge.specifier === '<package-init>') continue;
      const source = graph.files.get(edge.from);
      if (source === undefined || importers.has(source.path) || !follow(source, edge)) continue;
      importers.add(source.path);
      queue.push(source);
    }
  }
  const paths = [...importers].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.freeze({
    chains: Object.freeze(paths.map((path) => Object.freeze([path]))),
    target,
    found: seeds.length > 0,
  }) satisfies TraceResult;
}

function toPosix(p: string): string {
  return sep === '\\' ? p.replaceAll('\\', '/') : p;
}
