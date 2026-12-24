#!/usr/bin/env node
import { exitWhenReaderLeaves } from './stdio.js';

exitWhenReaderLeaves();
import('@fugazi/lsp').then((m) => m.start());
