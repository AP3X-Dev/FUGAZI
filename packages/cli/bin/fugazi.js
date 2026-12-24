#!/usr/bin/env node
import { exitWhenFlushed, exitWhenReaderLeaves } from './stdio.js';

exitWhenReaderLeaves();
import('../dist/index.js').then(async (m) => exitWhenFlushed(await m.run(process.argv.slice(2))));
