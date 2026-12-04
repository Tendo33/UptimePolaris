import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(import.meta.dirname, '.tmp-'));
try {
  for (const name of process.argv[2] ? [process.argv[2]] : ['descriptor', 'fetch', 'destination', 'runtime', 'pagination', 'cache', 'icon', 'worker', 'public', 'repositories']) {
    const outfile = join(directory, `subscription-${name}.mjs`);
    await build({ entryPoints: [`test/subscriptions/${name}.test.ts`], outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [{ name: 'worker-socket', setup(builder) {
      builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare-workers-stub', namespace: 'cf-workers-stub' })); builder.onLoad({ filter: /.*/, namespace: 'cf-workers-stub' }, () => ({ contents: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' })); builder.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'socket', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export function connect(){throw new Error("unexpected socket")}' }));
    } }] });
    try {
      execFileSync(process.execPath, [outfile], { stdio: 'inherit', windowsHide: true });
    } finally {
      unlinkSync(outfile);
    }
  }
} finally {
  rmdirSync(directory);
}
if (!process.argv[2]) {
  execFileSync(process.execPath, ['test/subscriptions/egress.test.mjs'], { stdio: 'inherit', windowsHide: true });
  execFileSync(process.execPath, ['--test', 'test/ui/subscription-detail.test.mjs', 'test/ui/public-feature-gates.test.mjs'], { stdio: 'inherit', windowsHide: true });
}
