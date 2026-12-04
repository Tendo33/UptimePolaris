import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const directory = mkdtempSync(resolve('test/.phase1-'));
const outfile = join(directory, 'phase1.mjs');
try {
  await build({ entryPoints: ['test/backend/phase1.test.ts'], outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [{ name: 'worker-socket', setup(builder) {
    builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare-workers-stub', namespace: 'cf-workers-stub' })); builder.onLoad({ filter: /.*/, namespace: 'cf-workers-stub' }, () => ({ contents: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' })); builder.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'socket', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export function connect(){throw new Error("unexpected socket")}' }));
  } }] });
  execFileSync(process.execPath, [outfile], { stdio: 'inherit', windowsHide: true });
} finally {
  unlinkSync(outfile);
  rmdirSync(directory);
}
