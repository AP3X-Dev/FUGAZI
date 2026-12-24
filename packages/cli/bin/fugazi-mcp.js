#!/usr/bin/env node
import { exitWhenReaderLeaves } from './stdio.js';

exitWhenReaderLeaves();
import('@fugazi/mcp').then((m) => m.start());
