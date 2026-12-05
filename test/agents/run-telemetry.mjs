import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const directory = mkdtempSync(resolve('test/.telemetry-'));
const outfile = join(directory, 'telemetry.mjs');
try {
  await build({ entryPoints: ['test/agents/agent-telemetry.test.ts'], outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [{
    name: 'worker-modules',
    setup(builder) {
      builder.onResolve({ filter: /^cloudflare:/ }, args => ({ path: args.path, namespace: 'worker' }));
      builder.onLoad({ filter: /.*/, namespace: 'worker' }, args => ({ contents: args.path === 'cloudflare:workers'
        ? 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }'
        : 'export function connect(){throw new Error("unexpected socket")}' }));
    },
  }] });
  execFileSync(process.execPath, [outfile], { stdio: 'inherit', windowsHide: true });
} finally {
  unlinkSync(outfile);
  rmdirSync(directory);
}
