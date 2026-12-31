import assert from 'node:assert/strict';
import { monitorRoutes } from '../../backends/worker/src/lib/monitor/routes';
import { withDBScope } from '../../backends/worker/src/lib/db/factory';
import type { DBAdapter } from '../../backends/worker/src/lib/db/adapter';
import type { Env } from '../../backends/worker/src/types';
import { WORKER_NATIVE_TYPES } from '../../shared/backend-capabilities';
import { MIDDLEWARE_TYPES } from '../../shared/middleware';

export async function testPostgresMiddleware(db: DBAdapter, url: string) {
  await withDBScope({ DATABASE_TYPE: 'postgres', DATABASE_URL: url } as Env, async env => {
    for (const type of MIDDLEWARE_TYPES) {
      const id = crypto.randomUUID();
      const secret = 'orchid/probe+value';
      const native = WORKER_NATIVE_TYPES.includes(type);
      const credential = !native || type === 'redis' || type === 'mqtt';
      const options = credential ? { password: secret, ...(type === 'mqtt' ? { username: 'monitor' } : {}) } : { starttls: true };
      const input = { name: 'Middleware', type, target: 'example.com:1234', options_json: JSON.stringify(options) };
      await db.execute('INSERT INTO monitors(id,name,type,target,options_json,created_at,updated_at) VALUES($1,$2,$3,$4,$5,1,1)', [id, input.name, type, input.target, input.options_json]);
      try {
        if (native) {
          const response = await monitorRoutes.fetch(new Request('https://fixture.test/api/monitors', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
          }), env);
          assert.equal(response.status, 201, type);
          const created = await response.json() as { id: string };
          try {
            const url = 'https://fixture.test/api/monitors/' + created.id;
            const patch = { name: type + ' saved', options_json: { ...options, password: undefined, maxLatencyMs: 500 } };
            const edit = await monitorRoutes.fetch(new Request(url, {
              method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
            }), env);
            assert.equal(edit.status, 200, type);
            const result = await (await monitorRoutes.fetch(new Request(url), env)).json() as { monitor: { hasPassword: boolean; options_json: string; name: string } };
            assert.equal(result.monitor.name, patch.name);
            assert.equal(JSON.parse(result.monitor.options_json).maxLatencyMs, 500);
            assert.equal(result.monitor.hasPassword, credential);
            assert.ok(!JSON.stringify(result).includes(secret));
          } finally { await db.execute('DELETE FROM monitors WHERE id=$1', [created.id]); }
        } else for (const [method, path, body] of [
          ['POST', '/api/monitors', input], ['PUT', `/api/monitors/${id}`, {}],
          ['POST', '/api/monitors/check', input], ['POST', `/api/monitors/${id}/check`, {}],
        ] as const) {
          const response = await monitorRoutes.fetch(new Request(`https://fixture.test${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env);
          assert.equal(response.status, 400); assert.equal((await response.json() as { error: string }).error, 'monitor_type_unsupported');
        }
        const response = await monitorRoutes.fetch(new Request(`https://fixture.test/api/monitors/${id}`), env);
        assert.equal(response.status, 200);
        const detail = await response.json() as { monitor: { hasPassword: boolean } };
        assert.equal(detail.monitor.hasPassword, credential); assert.ok(!JSON.stringify(detail).includes(secret));
      } finally { await db.execute('DELETE FROM monitors WHERE id=$1', [id]); }
    }
  });
  console.log('PASS PostgreSQL native middleware create/edit, rejection and credential redaction');
}
