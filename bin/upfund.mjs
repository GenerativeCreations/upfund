#!/usr/bin/env node
// The `upfund` command (a local bin; not published). TypeScript runs through tsx, resolved from
// this package, so it works from any directory: `upfund init` in the maintainer's own repo.
import { register } from 'tsx/esm/api';

register();
const { main } = await import('../src/cli/main.ts');
process.exitCode = await main(process.argv.slice(2));
