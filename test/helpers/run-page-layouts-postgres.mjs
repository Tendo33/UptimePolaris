import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';
import net from 'node:net';
import { build } from 'esbuild';

const base = resolve('.tools/page-layout-tests');
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, 'owned-'));
const data = join(root, 'data'), marker = join(root, 'owner'), owner = randomUUID();
writeFileSync(marker, owner, { flag: 'wx' });
const executable = name => process.env.POLARIS_TEST_POSTGRES_BIN
  ? join(process.env.POLARIS_TEST_POSTGRES_BIN, process.platform === 'win32' ? name + '.exe' : name)
  : name;
const listener = net.createServer();
await new Promise((ok, fail) => listener.once('error', fail).listen(0, '127.0.0.1', ok));
const port = listener.address().port;
await new Promise((ok, fail) => listener.close(error => error ? fail(error) : ok()));
let attempted = false;
try {
  execFileSync(executable('initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '--no-locale', '--encoding=UTF8'], { stdio: 'inherit', windowsHide: true });
  attempted = true;
  execFileSync(executable('pg_ctl'), ['-D', data, '-l', join(root, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, '-w', 'start'], { stdio: 'inherit', windowsHide: true, timeout: 20000 });
  const outfile = join(root, 'worker.mjs');
  await build({ entryPoints: ['test/api/page-layouts-postgres.ts'], outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [{ name: 'worker-sockets', setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare-workers-stub', namespace: 'cf-workers-stub' })); b.onLoad({ filter: /.*/, namespace: 'cf-workers-stub' }, () => ({ contents: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' })); b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export function connect(){throw new Error("unexpected Worker socket")}' }));
    } }],
  });
  const env = { ...process.env, POLARIS_TEST_POSTGRES_URL: `postgres://postgres@127.0.0.1:${port}/postgres?sslmode=disable` };
  execFileSync(process.execPath, [outfile], { stdio: 'inherit', windowsHide: true, env, timeout: 180000 });
  execFileSync(process.env.POLARIS_TEST_GO || 'go', ['-C', 'backends/go', 'test', './internal/polaris', '-run', '^TestPanelLayoutsPostgres$', '-count=1', '-v'], { stdio: 'inherit', windowsHide: true, env, timeout: 180000 });
} finally {
  const absolute = realpathSync(root);
  assert.ok(absolute.startsWith(realpathSync(base) + sep));
  assert.equal(readFileSync(marker, 'utf8'), owner);
  if (attempted) {
    const status = spawnSync(executable('pg_ctl'), ['-D', data, 'status'], { encoding: 'utf8', windowsHide: true });
    if (status.error) throw status.error;
    if (status.status === 0) {
      const pid = readFileSync(join(data, 'postmaster.pid'), 'utf8').split(/\r?\n/);
      assert.equal(resolve(pid[1]), resolve(data)); assert.equal(Number(pid[3]), port);
      execFileSync(executable('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], { stdio: 'inherit', windowsHide: true, timeout: 20000 });
    } else if (existsSync(join(data, 'postmaster.pid'))) throw new Error('Unresolved owned PostgreSQL process; fixture retained');
  }
  assert.equal(realpathSync(root), absolute);
  assert.equal(readFileSync(marker, 'utf8'), owner);
  rmSync(absolute, { recursive: true, force: true });
}
