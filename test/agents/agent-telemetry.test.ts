import { Miniflare } from 'miniflare';
import type { Env } from '../../backends/worker/src/types';
import { bootstrapSchema } from '../../backends/worker/src/lib/db/bootstrap';
import { getDB, withDBScope } from '../../backends/worker/src/lib/db/factory';
import { testAgentTelemetry } from '../backend/agent-telemetry';

const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', compatibilityDate: '2025-01-01', d1Databases: ['DB'], kvNamespaces: ['CONFIG'] });
try {
  const env = { DB: await mf.getD1Database('DB'), CONFIG: await mf.getKVNamespace('CONFIG'), UPTIME: { writeDataPoint() {} } } as unknown as Env;
  await bootstrapSchema(env);
  await withDBScope(env, scoped => testAgentTelemetry(getDB(scoped), scoped));
} finally { await mf.dispose(); }
