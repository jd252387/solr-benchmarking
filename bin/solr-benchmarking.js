#!/usr/bin/env node

import { register } from 'tsx/esm/api';

register();
const { runCli } = await import('../src/cli.ts');
await runCli();
