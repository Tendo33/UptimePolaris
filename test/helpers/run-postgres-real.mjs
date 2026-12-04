// 启动独占 PostgreSQL 夹具并执行实际数据库测试。
// Start an owned PostgreSQL fixture and run database tests.

import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const root = mkdtempSync(join(tmpdir(), 'uptime-polaris-pg-real-'));
const dataDir = join(root, 'data');
const owner = randomUUID();
const marker = join(root, '.uptime-polaris-pg-owner');
const bundleDir = mkdtempSync(resolve('test/.postgres-real-'));
const output = join(bundleDir, 'postgres-real.mjs');
let startAttempted = false;
let port;
let pgCtl;

try {
  writeFileSync(marker, owner, { flag: 'wx' });
  const listener = net.createServer();
  await new Promise((resolveListen, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolveListen));
  port = listener.address().port;
  await new Promise((resolveClose, reject) => listener.close((error) => error ? reject(error) : resolveClose()));

  const executable = (name) => process.platform === 'win32' ? `${name}.exe` : name;
  const find = (name) => {
    if (process.env.POLARIS_TEST_POSTGRES_BIN) return join(process.env.POLARIS_TEST_POSTGRES_BIN, executable(name));
    const command = process.platform === 'win32' ? 'where.exe' : 'which';
    return execFileSync(command, [executable(name)], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
  };
  const initdb = find('initdb');
  pgCtl = find('pg_ctl');
  execFileSync(initdb, ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--no-locale', '--encoding=UTF8'], { stdio: 'inherit' });
  startAttempted = true;
  try {
    // 发行版的 initdb 会把 Unix 套接字目录设为 /var/run/postgresql，CI 用户写不了那个目录，
    // postmaster 会立刻退出。把套接字留在本次临时目录里，配合 TCP 只监听回环。
    // Distribution initdb sets unix_socket_directories to /var/run/postgresql, which CI users cannot write,
    // so the postmaster exits immediately. Keep sockets in the temp directory and listen on loopback only.
    execFileSync(pgCtl, [
      '-D', dataDir, '-l', join(root, 'postgres.log'),
      '-o', `-h 127.0.0.1 -p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${root.replaceAll('\\', '/')}`, '-w', 'start',
    ], { stdio: 'inherit', windowsHide: true });
  } catch (error) {
    // 服务端日志只写到临时目录，清理后无法复查，因此失败时立即转出。
    // The server log lands in the temp directory and is deleted on cleanup, so surface it here.
    const log = join(root, 'postgres.log');
    if (existsSync(log)) process.stderr.write(`\n--- postgres.log ---\n${readFileSync(log, 'utf8')}\n--- end postgres.log ---\n`);
    throw error;
  }
  await build({
    entryPoints: ['test/db/postgres-real.test.mjs'],
    outfile: output,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'error',
    plugins: [{ name: 'unused-worker-sockets', setup(builder) {
      builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare-workers-stub', namespace: 'cf-workers-stub' })); builder.onLoad({ filter: /.*/, namespace: 'cf-workers-stub' }, () => ({ contents: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' })); builder.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export function connect(){throw new Error("Unexpected Worker socket in Node fixture")}' }));
    } }],
  });
  execFileSync(process.execPath, [output], {
    stdio: 'inherit',
    env: {
      ...process.env,
      TEST_DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/postgres`,
      UPTIME_PG_OWNER: owner,
      UPTIME_PG_ROOT: root,
      UPTIME_PG_DATA: dataDir,
      UPTIME_PG_PORT: String(port),
    },
  });
} finally {
  if (existsSync(output)) unlinkSync(output);
  rmdirSync(bundleDir);
  const resolvedRoot = realpathSync(root);
  const tempRoot = realpathSync(tmpdir());
  if (!resolvedRoot.startsWith(tempRoot + (process.platform === 'win32' ? '\\' : '/'))) {
    throw new Error('Postgres fixture escaped the OS temp directory');
  }
  if (readFileSync(marker, 'utf8') !== owner) throw new Error('Postgres fixture ownership marker changed');
  if (startAttempted && pgCtl) {
    const status = spawnSync(pgCtl, ['-D', dataDir, 'status'], { encoding: 'utf8', windowsHide: true });
    if (status.error) throw status.error;
    if (status.status === 0) {
      const pidFile = readFileSync(join(dataDir, 'postmaster.pid'), 'utf8').split(/\r?\n/);
      if (resolve(pidFile[1]) !== resolve(dataDir) || Number(pidFile[3]) !== port) {
        throw new Error('Postgres process did not match the owned data directory and port');
      }
      if (readFileSync(marker, 'utf8') !== owner) throw new Error('Postgres ownership marker changed before stop');
      execFileSync(pgCtl, ['-D', dataDir, '-m', 'fast', '-w', 'stop'], { stdio: 'inherit', windowsHide: true });
    } else if (existsSync(join(dataDir, 'postmaster.pid'))) {
      throw new Error('Postgres fixture has an unresolved postmaster.pid; leaving its data directory intact');
    }
  }
  if (realpathSync(root) !== resolvedRoot || readFileSync(marker, 'utf8') !== owner) {
    throw new Error('Postgres fixture changed before cleanup');
  }
  rmSync(resolvedRoot, { recursive: true, force: true });
}
