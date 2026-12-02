import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { requireApiReady } from './verify-public-routing.mjs';

const origin = JSON.parse(readFileSync(new URL('../packages/api/wrangler.jsonc', import.meta.url))).vars.APP_ORIGIN;
await requireApiReady(origin);
execFileSync('npm', ['run', 'build', '--workspace=factorize-app'], { stdio: 'inherit', cwd: new URL('..', import.meta.url) });
