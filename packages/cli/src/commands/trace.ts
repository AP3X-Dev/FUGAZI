/**
 * commands/trace.ts — Phase 3h.2 (T188) — `fugazi trace`.
 *
 * Prints who imports a file (`--file`), a name (`--export`), or that name from
 * that file (both), transitively: one path per line, lex-sorted, after anchor
 * lines for context. The work is done by `traceFile()` / `traceExport()` in
 * `@fugazi/node`, which the MCP tools use too.
 *
 * Exits 2 when the target does not exist, so that "(none)" always means
 * "exists, and nobody imports it".
 */
import { type TraceResult, traceExport, traceFile } from '@fugazi/node';
import { Command, Option } from 'clipanion';

export class TraceCommand extends Command {
  static override paths = [['trace']];
  static override usage = {
    description: 'Print the files that import a file or a named export, transitively',
  };

  file = Option.String('--file', {
    description: 'Target file path (relative to cwd or absolute)',
  });

  exportName = Option.String('--export', {
    description: 'Exported name to trace; add --file when several files declare it',
  });

  override async execute(): Promise<number> {
    const { file, exportName } = this;
    const projectRoot = process.cwd();
    let anchor: string;
    let result: TraceResult;
    if (file !== undefined) {
      const byFile = await traceFile({ projectRoot, targetFile: file });
      if (!byFile.found) {
        this.context.stderr.write(`fugazi trace: target file not in project: ${byFile.target}\n`);
        return 2;
      }
      anchor = byFile.target;
      result =
        exportName === undefined
          ? byFile
          : await traceExport({ projectRoot, targetFile: file, exportName });
    } else if (exportName !== undefined) {
      result = await traceExport({ projectRoot, exportName });
      if (!result.found) {
        this.context.stderr.write(`fugazi trace: no file declares: ${exportName}\n`);
        return 2;
      }
      anchor = exportName;
    } else {
      this.context.stderr.write('fugazi trace: --file <path> or --export <name> is required\n');
      return 2;
    }

    const lines = [`# importers of ${anchor}`];
    if (file !== undefined && exportName !== undefined) {
      lines.push(`# filtered by export: ${exportName}`);
    }
    lines.push(...(result.chains.length > 0 ? result.chains.flat() : ['(none)']));
    this.context.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }
}
