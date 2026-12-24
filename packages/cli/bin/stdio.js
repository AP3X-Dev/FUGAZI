/**
 * Stdout handling shared by the three bins.
 *
 * Writes to a pipe are asynchronous, so a bare `process.exit()` drops whatever
 * the reader has not taken yet: reports were cut at the first pipe buffer
 * (64 KiB). And a reader that leaves early (`| head`) surfaces as an EPIPE
 * error, which kills the process with a stack trace unless it is handled.
 */

/** Exit quietly, as SIGPIPE would, once nobody reads stdout any more. */
export function exitWhenReaderLeaves() {
  process.stdout.on('error', (error) => {
    if (error.code !== 'EPIPE') throw error;
    process.exit(141);
  });
  // Diagnostics nobody reads are no reason to stop.
  process.stderr.on('error', () => {});
}

/** Exit with `code` once everything written so far has been handed over. */
export function exitWhenFlushed(code) {
  process.stdout.write('', (error) => {
    // A failed write reaches the handler above, which decides the exit code.
    if (error) return;
    process.stderr.write('', () => process.exit(code));
  });
}
