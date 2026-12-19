#!/usr/bin/env node
// The build is TypeScript that imports the core's sources; tsx loads it without a compile step.
import { register } from 'tsx/esm/api';

register();
await import('../src/cli.ts');
