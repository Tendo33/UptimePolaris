import assert from 'node:assert/strict';
import { pin, wrongPin, serveSsh } from '../helpers/ssh-server.mjs';
import { readFileSync } from 'node:fs';
import { TLSSocket, createSecureContext } from 'node:tls';
import { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { AUTHENTIC_DATA, TRUNCATED_RESPONSE, decode as decodeDns, encode as encodeDns } from '@dnsquery/dns-packet';
import { migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

async function withServer(mode, use, verify) {
  const sockets = new Set();
  const ended = [];
  const server = createServer(socket => {
    sockets.add(socket);
    serveSsh(mode, socket, result => { sockets.delete(socket); ended.push(result); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await use('127.0.0.1:' + server.address().port);
    for (let i = 0; sockets.size && i < 80; i++) await delay(25);
    assert.equal(sockets.size, 0, 'the probe must close the underlying TCP connection');
    verify(ended);
    for (const connection of ended) assert.deepEqual(connection.errors, []);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

const script = (await build({
  stdin: { resolveDir: process.cwd(), loader: 'ts', contents: `
import worker from './backends/worker/src/index';
import { api } from './backends/worker/src/api';
import { checkService } from './backends/worker/src/lib/check/service';
import { checkWebSocket } from './backends/worker/src/lib/check/websocket';
import { checkSsh } from './backends/worker/src/lib/check/ssh';
import { runTick } from './backends/worker/src/lib/jobs/tick';
import { probeAddonRequest, reuseAgentSsl, parseProbeAddons } from './backends/worker/src/lib/agent/probe-addons';
import { directMonitorProbeStatus } from './shared/agent-monitor-probes';
let registry;
const deliveries = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input.toString());
  if (url.hostname === 'data.iana.org') return Response.json({services: [[['test'], ['https://registry.test/']]]});
  if (url.hostname === 'hook.test') {
    deliveries.push(JSON.parse(init.body));
    return new Response('ok');
  }
  if (url.hostname === 'registry.test') {
    if (registry) return Response.json(registry);
    const name = url.pathname.slice('/domain/'.length);
    const key = name.split('.')[0];
    if (key === 'missing' || key === 'busy') return new Response(null, {status: key === 'missing' ? 404 : 429});
    const days = key === 'near' ? 20 : key === 'expired' ? -1 : 90;
    return Response.json({ldhName: key === 'wrong' ? 'another.test' : name,
      status: [key === 'hold' ? 'server hold' : 'active'],
      entities: [{roles:['registrar'], vcardArray:['vcard',[['fn',{},'text','Example Registrar']]]}],
      events: key === 'unknown' ? [] : [{eventAction:'expiration',eventDate:new Date(Date.now()+days*86400000).toISOString()}]});
  }
  if (url.hostname === 'dns.test') return Response.json({ Status: 0, Answer: [
    {type:5,data:'alias.test.'}, ...(url.searchParams.get('name') === 'empty.test' ? [] : [{type:1,data:'192.0.2.15'}]),
  ] });
  if (url.hostname === 'socket.test') {
    if (new Headers(init.headers).get('upgrade') !== 'websocket' || url.pathname === '/bad') return new Response('ordinary HTTP');
    const [client,server] = Object.values(new WebSocketPair());
    server.accept();
    server.addEventListener('message', e => { if(url.pathname !== '/silent') server.send('echo:' + e.data); });
    server.addEventListener('close', () => server.close());
    return new Response(null, {status:101,webSocket:client});
  }
  return realFetch(input,init);
};
export default { queue: worker.queue, async fetch(req, env, ctx) {
  const path = new URL(req.url).pathname;
  if (path === '/__registry') {
    if (req.method === 'POST') registry = await req.json();
    return Response.json(deliveries);
  }
  if (path === '/__expiry') {
    const monitor = await req.json();
    const now = Math.floor(Date.now()/60000)*60;
    const requested = probeAddonRequest(monitor, 'node', undefined, now);
    const base = {status:1,days_left:20,message:'',observed_at:now};
    const addons = {ssl:{...base,tls_valid:true},domain:base};
    const readings = parseProbeAddons(addons,requested,'node',now,now);
    const cached = reuseAgentSsl({...monitor,options_json:'{"sslWarnDays":25}'},'node',readings.ssl,now);
    const direct = directMonitorProbeStatus({status:1,scheduled_at:now,observed_at:now,addons},
      {...monitor,interval_sec:60,timeout_ms:1000,options:JSON.parse(monitor.options_json)},now);
    return Response.json({requested,readings,cached,direct});
  }
  if (path === '/__transport') {
    const monitor = await req.json();
    return Response.json(await (monitor.type === 'websocket' ? checkWebSocket(monitor) : checkService(monitor)));
  }
  if (path === '/__probe') return Response.json(await checkSsh(await req.json()));
  if (path === '/__tick') { await runTick(env, Math.floor(Date.now() / 1000)); return Response.json({ ok: true }); }
  return api.fetch(req, env, ctx);
} };
` },
  bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['cloudflare:sockets', 'cloudflare:workers'],
  plugins: [{ name: 'no-postgres-in-d1-fixture', setup(builder) {
    builder.onResolve({ filter: /^postgres$/ }, () => ({ path: 'postgres', namespace: 'stub' }));
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default () => { throw new Error("Unexpected PostgreSQL request"); }' }));
  } }],
})).outputFiles[0].text;

const makeWorker = (outboundService) => new Miniflare({
  outboundService,
  modules: true, script, compatibilityDate: '2025-01-01',
  compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'], d1Databases: { DB: 'ssh-fixture' },
  bindings: { ADMIN_TOKEN: 'fixture' },
  queueProducers: { CHECK_QUEUE: 'ssh-checks' },
  queueConsumers: { 'ssh-checks': { maxBatchSize: 1, maxBatchTimeout: 0 } },
});
async function request(mf, path, body, method = body ? 'POST' : 'GET') {
  const response = await mf.dispatchFetch('https://fixture.test' + path, {
    method, headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { code: response.status, data: await response.json() };
}

test('Worker registration, DNS JSON and WebSocket checks: save, manual, schedule and failures', {timeout:30000}, async () => {
  const mf = makeWorker();
  try {
    const db = await mf.getD1Database('DB');
    for (const file of migrationPlan()) await apply(db,file);
    const caps = (await request(mf,'/api/capabilities')).data.monitoring.nativeTypes;
    const dns = {dns:{recordType:'A',resolver:'https://dns.test/query',expected:'192.0.2.15'}};
    const ws = {send:'hello',expect:'echo:hello'};
    const ids = [];
    for (const [type,target,options_json] of [['rdap','Ok.Sub.Test.',{}],['dns','ok.test',dns],['websocket','wss://socket.test/',ws]]) {
      assert.ok(caps.includes(type));
      const created = await request(mf,'/api/monitors',{name:type,type,target,options_json});
      assert.equal(created.code,201,JSON.stringify(created));
      ids.push(created.data.id);
    }
    const row = await db.prepare("SELECT target,warn_days,interval_sec FROM monitors WHERE type='rdap'").first();
    assert.deepEqual(row,{target:'ok.sub.test',warn_days:30,interval_sec:86400});
    assert.equal((await request(mf,'/__tick')).code,200);
    const live = JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json);
    for (const id of ids) {
      assert.equal(live[id]?.st,1,JSON.stringify(live));
      const checked = await request(mf,'/api/monitors/'+id+'/check',{});
      assert.equal(checked.data.primary?.status,1,JSON.stringify(checked));
    }
    assert.ok(live[ids[0]].daysLeft > 89);
    assert.deepEqual(live[ids[1]].records,['192.0.2.15']);
    for (const [key,status,statusCode] of [['near',2,200],['hold',2,200],['expired',0,200],['missing',0,404],['busy',2,429],['unknown',2,200],['wrong',2,200]]) {
      const {data} = await request(mf,'/api/monitors/check',{name:key,type:'rdap',target:key+'.sub.test'});
      assert.deepEqual([data.status,data.statusCode],[status,statusCode],JSON.stringify(data));
      if (key === 'near') assert.match(data.message,/near.sub.test.*Example Registrar/);
    }
    for (const [type,target,options_json] of [['dns','empty.test',{dns:{...dns.dns,expected:''}}],['websocket','ws://socket.test/bad',ws],['websocket','ws://socket.test/',{...ws,expect:'wrong'}],['websocket','ws://socket.test/silent',ws]]) {
      const {data} = await request(mf,'/api/monitors/check',{name:type,type,target,options_json,timeout_ms:1000});
      assert.equal(data.status,0,JSON.stringify(data));
      if (target.endsWith('/silent')) assert.match(data.message,/timed out/);
    }
    const monitor = {name:'expiry',type:'http',target:'https://ok.test',check_ssl:1,check_domain:1,warn_days:14,
      options_json:JSON.stringify({sslWarnDays:7,domainWarnDays:30})};
    assert.equal((await request(mf,'/api/monitors',monitor)).code,201);
    for (const path of ['/api/monitors','/api/monitors/check']) {
      for (const n of [0,366,1.5,'7']) assert.equal((await request(mf,path,{...monitor,options_json:{domainWarnDays:n}})).code,400);
    }
    const {data} = await request(mf,'/__expiry',monitor);
    assert.deepEqual([data.requested.ssl.warn_days,data.requested.domain.warn_days],[7,30]);
    assert.deepEqual([data.readings.ssl.st,data.readings.domain.st,data.cached.st,data.direct],[1,2,2,2]);
  } finally { await mf.dispose(); }
});

test('Worker standalone DNS runs binary DoH through save, scheduled and manual paths', {timeout:30000}, async () => {
  const requests = [];
  const endpoint = 'https://doh.test/dns-query';
  const mf = makeWorker(async req => {
    const url = new URL(req.url);
    const wire = new Uint8Array(await req.arrayBuffer());
    const view = new DataView(wire.buffer);
    const query = decodeDns(wire);
    requests.push({url:url.href, method:req.method, accept:req.headers.get('accept'), contentType:req.headers.get('content-type'),
      flags:view.getUint16(2), id:view.getUint16(0), question:query.questions[0], opt:query.additionals[0]});
    const mode = url.searchParams.get('mode') || 'valid';
    if (mode === 'redirect') return new Response(null, {status:307,headers:{location:endpoint}});
    if (mode === 'slow') await delay(1300);
    const question = query.questions[0];
    const type = question.type;
    const data = {A:'192.0.2.15', AAAA:'2001:db8::1', CNAME:'alias.test', NS:'ns.test', MX:{preference:10,exchange:'mx.test'}, TXT:['One','Two']}[type];
    const answers = mode === 'empty' ? [] : [
      ...(type === 'A' && mode !== 'unrelated' ? [{name:question.name,type:'CNAME',data:'alias.test'}] : []),
      {name:type === 'A' ? 'alias.test' : question.name,type,data},
    ];
    const packet = encodeDns({type:mode === 'query' ? 'query' : 'response', id:mode === 'id' ? 1 : query.id,
      flags:(mode === 'unsigned' ? 0 : AUTHENTIC_DATA) | (mode === 'truncated' ? TRUNCATED_RESPONSE : 0) | (mode === 'nxdomain' ? 3 : 0),
      questions:[mode === 'mismatch' ? {...question,name:'wrong.test'} : question], answers});
    return new Response(mode === 'short' ? packet.subarray(0,packet.length-1) : mode === 'large' ? new Uint8Array(65536) : packet,
      {headers:{'content-type':mode === 'media' ? 'application/json' : 'application/dns-message'}});
  });
  try {
    const db = await mf.getD1Database('DB');
    for (const file of migrationPlan()) await apply(db,file);
    const base = {name:'Binary DNS',type:'dns',target:'example.test',timeout_ms:1000};
    const dns = {recordType:'A',transport:'doh',resolver:endpoint,expected:'192.0.2.15',requireAD:true};
    const options_json = { dns, check_source:{type:'worker'} };
    const created = await request(mf,'/api/monitors',{...base,options_json});
    assert.equal(created.code,201,JSON.stringify(created));
    const id = created.data.id;
    assert.equal((await request(mf,'/__tick')).code,200);
    const live = JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json);
    assert.deepEqual([live[id].st,live[id].records],[1,['192.0.2.15']]);
    const saved = await request(mf,'/api/monitors/'+id+'/check',{});
    assert.equal(saved.data.primary?.status,1,JSON.stringify(saved));
    assert.equal(requests.length,2);
    for (const q of requests) {
      assert.deepEqual([q.url,q.method,q.accept,q.contentType,q.flags,q.id], [endpoint,'POST','application/dns-message','application/dns-message',256,0]);
      assert.deepEqual(q.question,{name:'example.test',type:'A',class:'IN'});
      assert.equal(q.opt.type,'OPT');
      assert.equal(q.opt.flag_do,true);
    }
    for (const [type,record] of [['AAAA','2001:db8::1'],['CNAME','alias.test.'],['NS','ns.test.'],['MX','10 mx.test.'],['TXT','OneTwo']]) {
      const {data} = await request(mf,'/api/monitors/check',{...base,options_json:{dns:{...dns,recordType:type,expected:record}}});
      assert.deepEqual([data.status,data.records],[1,[record]],JSON.stringify(data));
    }
    for (const [mode,message] of [['unsigned',/authenticate/],['query',/mismatch/],['id',/mismatch/],['mismatch',/mismatch/],['truncated',/mismatch/],
       ['unrelated',/no A records/],['empty',/no A records/],['nxdomain',/NXDOMAIN/],['short',/invalid DoH response/],['large',/invalid DoH response/],
       ['media',/content type/],['redirect',/HTTP 307/],['slow',/timed out/]]) {
      const {data} = await request(mf,'/api/monitors/check',{...base,options_json:{dns:{...dns,resolver:endpoint+'?mode='+mode}}});
      assert.equal(data.status,0,JSON.stringify(data));
      assert.match(data.message,message,JSON.stringify(data));
    }
    assert.equal(requests.filter(q => q.url === endpoint).length,7,'DoH must not follow a redirect');
    const noAD = await request(mf,'/api/monitors/check',{...base,options_json:{dns:{...dns,resolver:endpoint+'?mode=unsigned',requireAD:false}}});
    assert.equal(noAD.data.status,1,JSON.stringify(noAD));
    assert.equal(requests.at(-1).opt,undefined);
    for (const options_json of [
      {dns:{...dns,transport:'dot'}}, {dns:{...dns,transport:undefined}}, {dns:{...dns,resolver:''}},
      {dns:{...dns,resolver:'http://doh.test/dns-query'}}, {dns:{...dns,requireAD:'true'}},
      {dns:{...dns,exact:false}}, {dns:{...dns,compareResolver:endpoint}}, {dns:{...dns,expectedSet:['192.0.2.15']}},
      {dns,check_source:{type:'agent',agent_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}},
      {dns,check_sources:[{type:'worker'},{type:'agent',agent_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}]},
    ]) {
      const failed = await request(mf,'/api/monitors/check',{...base,options_json});
      assert.equal(failed.code,400,JSON.stringify(failed));
    }
    assert.equal((await request(mf,'/api/monitors/check',{...base,target:'::1',options_json})).code,400);
    const addon = await request(mf,'/api/monitors',{...base,type:'http',target:'https://example.test',check_dns:1,options_json});
    assert.deepEqual([addon.code,addon.data.error],[400,'dns_options_invalid']);
    const update = await request(mf,'/api/monitors/'+id,{target:'::1'},'PUT');
    assert.deepEqual([update.code,update.data.error],[400,'hostname_invalid']);
  } finally { await mf.dispose(); }
});

test('RDAP changes deliver one webhook without a false outage and survive incomplete responses', {timeout:30000}, async () => {
  const mf = makeWorker();
  try {
    const db = await mf.getD1Database('DB');
    for (const file of migrationPlan()) await apply(db, file);
    await db.prepare("INSERT INTO notifications(id,name,type,config_json,active,created_at,updated_at) VALUES ('rdap','Test','webhook',?,1,1,1)")
      .bind(JSON.stringify({url:'https://hook.test/'})).run();
    const create = await request(mf, '/api/monitors', {name:'Registration',type:'rdap',target:'example.test'});
    assert.equal(create.code,201);
    const id = create.data.id;
    const check = async (name, status, days, event, notified) => {
      await request(mf, '/__registry', {ldhName:'example.test', status,
        entities:name ? [{roles:['registrar'], vcardArray:['vcard',[['fn',{},'text',name]]]}] : [],
        events:[{eventAction:'expiration',eventDate:new Date(Date.now()+days*86400000).toISOString()}]});
      const {code,data} = await request(mf, '/api/monitors/'+id+'/check',{});
      assert.deepEqual([code,data.status,data.event,data.notified],[200,1,event,notified],JSON.stringify(data));
    };
    await check('Acme Registrar',['active','client transfer prohibited'],100,false,false);
    await check(' ACME   registrar ',['Client Transfer Prohibited','active','ACTIVE'],99,false,false);
    await check('', ['active'],98,false,false);
    await check('New Registrar',['active'],97,true,true);
    await check('New Registrar',['active'],96,false,false);
    const sent = (await request(mf,'/__registry')).data;
    assert.equal(sent.length,1,JSON.stringify(sent));
    assert.deepEqual([sent[0].eventKey,sent[0].status,sent[0].prevStatus,sent[0].recovered],['rdap-change',1,1,false]);
    assert.match(sent[0].message,/acme registrar → new registrar.*removed: client transfer prohibited/);
    assert.equal((await request(mf,'/api/monitors/'+id,{options_json:{notificationEnabled:false}},'PUT')).code,200);
    // Changing the probe options clears live state. Establish a fresh baseline first.
    await check('New Registrar',['active'],96,false,false);
    await check('New Registrar',['active','client update prohibited'],95,true,false);
    const events = (await db.prepare('SELECT status,message FROM events WHERE monitor_id=?').bind(id).all()).results;
    assert.equal(events.length,2);
    assert.ok(events.every(e=>e.status===1 && e.message.startsWith('RDAP changed')));
    assert.equal((await request(mf,'/__registry')).data.length,1);
  } finally { await mf.dispose(); }
});

test('native Worker middleware checks require a protocol reply and close each connection', {timeout:60000}, async () => {
  const mf = makeWorker();
  const sockets = new Set();
  const secret = 'local-credential';
  let mode;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const {type,ok} = mode;
    if (type === 'ftp') socket.write('220-Welcome\r\nhello\r\n220 Ready\r\n');
    if (type === 'pop3') socket.write('+OK Ready\r\n');
    if (type === 'smtp') socket.write('220 ready\r\n');
    if (type === 'imap') socket.write('* OK ready\r\n');
    let pending = '';
    let binary = Buffer.alloc(0);
    socket.on('data', chunk => {
      if (['socks5', 'ldap', 'amqp', 'mongodb', 'mqtt'].includes(type)) {
        binary = Buffer.concat([binary, chunk]);
        if (binary.length < 4) return;
        const length = { socks5: 4, ldap: 14, amqp: 8, mongodb: binary.readUInt32LE(0), mqtt: binary[1] + 2 }[type];
        if (binary.length < length) return;
        chunk = binary;
        binary = Buffer.alloc(0);
      }
      pending += chunk.toString();
      if (type === 'ftp' && pending === 'QUIT\r\n') socket.end(ok ? '221 Bye\r\n' : '500 Error\r\n');
      if (type === 'pop3' && pending === 'QUIT\r\n') socket.end(ok ? '+OK Bye\r\n' : '-ERR\r\n');
      if (type === 'memcached' && pending === 'version\r\n') socket.end(ok ? 'VERSION 1.6\r\n' : 'ERROR\r\n');
      if (type === 'http_proxy' && pending.endsWith('\r\n\r\n')) {
        assert.match(pending,/^OPTIONS \* HTTP\/1\.1\r\nHost: 127\.0\.0\.1:\d+\r\nMax-Forwards: 0/);
        socket.end(ok ? 'HTTP/1.1 407 Auth\r\nProxy-Authenticate: Basic\r\n\r\n' : 'HTTP/1.1 200 OK\r\n\r\n');
      }
      if (type === 'socks5') {
        assert.deepEqual([...chunk],[5,2,0,2]);
        socket.write(Buffer.from([5])); socket.end(Buffer.from([ok ? 2 : 255]));
      }
      if (type === 'ldap') {
        assert.deepEqual([...chunk],[48,12,2,1,1,96,7,2,1,3,4,0,128,0]);
        socket.end(Buffer.from([48,12,2,1,1,97,7,10,1,ok ? 0 : 49,4,0,4,0]));
      }
      if (type === 'amqp') {
        assert.equal(chunk.toString('hex'),'414d515000000901');
        const frame = Buffer.from('0100000000001c000a000a00090000000000000005504c41494e00000005656e5f5553ce','hex');
        if (!ok) frame[frame.length-1]=0;
        socket.write(frame.subarray(0,6)); socket.end(frame.subarray(6));
      }
      if (type === 'mongodb') {
        assert.equal(chunk.readUInt32LE(0),chunk.length);
        assert.equal(chunk.readUInt32LE(21),chunk.length-21);
        assert.equal(chunk.readUInt32LE(12),2013);
        assert.ok(chunk.includes('hello\0'));
        const frame = Buffer.alloc(34);
        frame.writeUInt32LE(frame.length); chunk.copy(frame,8,4,8);
        frame.writeUInt32LE(2013,12);
        frame.writeUInt32LE(13,21); frame.write('\x10ok\0',25); frame.writeUInt32LE(ok ? 1 : 0,29);
        socket.end(frame);
      }
      if (type === 'redis' && pending.endsWith(secret+'\r\n')) {
        assert.match(pending,/^\*3\r\n\$4\r\nAUTH/);
        socket.write(ok ? '+OK\r\n' : '-ERR '+secret+'\r\n');
      }
      if (type === 'redis' && pending.endsWith('PING\r\n')) { socket.write('+PO'); socket.write('NG\r\n'); }
      if (type === 'smtp' && pending.startsWith('EHLO ') && pending.endsWith('invalid\r\n')) socket.write(ok ? '250-test\r\n250 OK\r\n' : '550 failed\r\n');
      if (type === 'imap' && pending.endsWith('NOOP\r\n')) socket.write(ok ? '* 0 EXISTS\r\nA001 OK noop\r\n' : 'A001 NO refused\r\n');
      if (type === 'mqtt' && chunk[0] === 16) {
        assert.ok(chunk.includes('MQTT'));
        assert.ok(chunk.includes(secret));
        socket.write(Buffer.from([32,2,0,ok ? 0 : 5]));
      }
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const db = await mf.getD1Database('DB');
    for (const file of migrationPlan()) await apply(db,file);
    for (const type of ['redis','smtp','imap','mqtt','socks5','http_proxy','ftp','pop3','amqp','ldap','memcached','mongodb']) {
      const options_json = ['redis','mqtt'].includes(type) ? {username:'fixture',password:secret} : {};
      const body = {name:type,type,target:'127.0.0.1:'+server.address().port,options_json:{...options_json,check_source:{type:'worker'}}};
      const created = await request(mf,'/api/monitors',body);
      assert.equal(created.code,201,JSON.stringify(created));
      const path = '/api/monitors/'+created.data.id;
      const detail = await request(mf,path);
      assert.ok(!JSON.stringify(detail).includes(secret));
      mode = {type,ok:true};
      const saved = await request(mf,path+'/check',{});
      assert.equal(saved.data.primary?.status,1,JSON.stringify(saved));
      if (type === 'smtp') {
        const tls = await request(mf,'/api/monitors/check',{...body,options_json:{starttls:true}});
        assert.equal(tls.data.status,0,JSON.stringify(tls));
        assert.match(tls.data.message,/STARTTLS/);
      }
      mode = {type,ok:false};
      const failure = await request(mf,'/api/monitors/check',body);
      assert.equal(failure.data.status,0,JSON.stringify(failure));
      assert.ok(!JSON.stringify(failure).includes(secret));
    }
    const blocked = await request(mf,'/api/monitors',{name:'blocked',type:'smtp',target:'mail.example.test'});
    assert.equal(blocked.data.error,'middleware_source_unsupported');
    for (let i=0; sockets.size && i<50; i++) await delay(20);
    assert.equal(sockets.size,0);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await mf.dispose();
  }
});

test('Worker WebSocket performs a real upgrade and reads the remote reply', {timeout:30000}, async () => {
  const mf = makeWorker({network:{allow:['local']}});
  const server = new WebSocketServer({host:'127.0.0.1',port:0});
  const received = [];
  server.on('connection', socket => {
    socket.on('message', value => { received.push(value.toString()); socket.send('echo:'+value); });
  });
  await once(server,'listening');
  try {
    const target = 'ws://127.0.0.1:'+server.address().port+'/echo';
    const result = await request(mf, '/__transport', {type:'websocket',target,options_json:JSON.stringify({send:'probe',expect:'echo:probe'}),timeout_ms:5000});
    assert.deepEqual([result.data.status,result.data.statusCode],[1,101],JSON.stringify(result));
    assert.deepEqual(received,['probe']);
  } finally {
    for (const client of server.clients) client.terminate();
    await new Promise(resolve=>server.close(resolve));
    await mf.dispose();
  }
});

test('Worker mail negotiates TLS and STARTTLS before the protocol check', {timeout:60000}, async () => {
  // Test-only identity for mail.test. Its public test key and trust root must never be used outside this fixture.
  const cert = readFileSync(new URL('../fixtures/worker-mail-cert.pem', import.meta.url));
  const key = readFileSync(new URL('../fixtures/worker-mail-key.pem', import.meta.url));
  const secureContext = createSecureContext({key, cert});
  const mf = makeWorker({network:{allow:['local'],tlsOptions:{trustedCertificates:[cert.toString('utf8')]}}});
  let mode;
  const sockets = new Set();
  const checked = [];
  const server = createServer(socket => {
    const {type, starttls} = mode;
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
    socket.on('error',()=>{});
    const smtp = type==='smtp';
    const greeting = type === 'ftps' ? '220 Ready\r\n' : smtp ? '220 ready\r\n' : '* OK ready\r\n';
    const upgrade = () => {
      const tls = new TLSSocket(socket,{isServer:true,secureContext});
      tls.on('error',()=>{});
      if (!starttls) tls.write(greeting);
      let data = '';
      tls.on('data', chunk => {
        data += chunk;
        if (data === (smtp ? 'EHLO polaris.invalid\r\n' : 'A001 NOOP\r\n')) {
          checked.push(type);
          tls.write(smtp ? '250 OK\r\n' : 'A001 OK done\r\n');
        }
        if (type==='ftps' && data==='QUIT\r\n') {checked.push(type); tls.end('221 Bye\r\n');}
        else if (/QUIT|LOGOUT/.test(data)) tls.end();
      });
    };
    if (!starttls) return upgrade();
    socket.write(greeting);
    let data = '';
    const onData = chunk => {
      data += chunk;
      if (data === 'EHLO polaris.invalid\r\n') socket.write('250-mail.test\r\n250 STARTTLS\r\n');
      if (data.endsWith('STARTTLS\r\n')) {
        socket.off('data',onData);
        socket.write(smtp ? '220 upgrade\r\n' : 'A000 OK upgrade\r\n');
        upgrade();
      }
    };
    socket.on('data',onData);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const target = '127.0.0.1:'+server.address().port;
    for (const type of ['smtp','imap']) for (const starttls of [false,true]) {
      mode = {type,starttls};
      for (const serverName of ['mail.test','wrong.test']) {
        const result = await request(mf,'/__transport',{type,target,timeout_ms:4000,options_json:JSON.stringify({starttls,tls:!starttls,serverName})});
        assert.equal(result.data.status,serverName==='mail.test'?1:0,JSON.stringify({mode,serverName,result}));
      }
    }
    mode = {type:'ftps',starttls:false};
    for (const serverName of ['mail.test','wrong.test']) {
      const result = await request(mf,'/__transport',{type:'ftps',target,timeout_ms:4000,options_json:JSON.stringify({serverName})});
      assert.equal(result.data.status,serverName==='mail.test'?1:0,JSON.stringify(result));
    }
    assert.deepEqual(checked,['smtp','smtp','imap','imap','ftps']);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve=>server.close(resolve));
    await mf.dispose();
  }
});

const cases = [
  ['valid', undefined, 1, ''],
  ['valid', pin, 1, ''],
  ['valid', wrongPin, 0, 'SSH host key fingerprint mismatch'],
  ['invalid signature', pin, 0, 'Invalid SSH host signature'],
  ['banner only', undefined, 0, 'SSH handshake ended early'],
  ['unsupported', undefined, 0, 'No common SSH key exchange'],
  ['invalid length', undefined, 0, 'Invalid SSH packet length or padding'],
  ['silent', undefined, 0, 'SSH handshake timed out'],
  ['stalled exchange', undefined, 0, 'SSH handshake timed out'],
];

test('native Worker transport verifies SSH handshakes and closes before authentication', { timeout: 25000 }, async t => {
  const mf = makeWorker();
  try {
    for (const [mode, fingerprint, expectedStatus, message] of cases) {
      await t.test(mode + (fingerprint === pin ? ' (matching pin)' : fingerprint ? ' (wrong pin)' : ''), async () => {
        await withServer(mode, async target => {
          const { code, data } = await request(mf, '/__probe', {
            target, timeout_ms: mode === 'silent' || mode === 'stalled exchange' ? 300 : 3000,
            options_json: JSON.stringify({ host_key_fingerprint: fingerprint }),
          });
          assert.equal(code, 200);
          assert.equal(data.status, expectedStatus, JSON.stringify(data));
          assert.equal(data.message, message);
        }, ended => {
          assert.equal(ended.length, 1);
          if (mode === 'valid' || mode === 'invalid signature') assert.deepEqual(ended[0].messages, [20, 30]);
          if (mode === 'stalled exchange') assert.deepEqual(ended[0].messages, [20]);
        });
      });
    }
  } finally {
    await mf.dispose();
  }
});

async function apply(db, file) {
  if (file.statements.length) await db.batch(file.statements.map(statement => db.prepare(statement)));
}

test('D1 upgrades existing SSH-independent data, then saves and runs native SSH monitors', { timeout: 25000 }, async () => {
  const mf = makeWorker();
  try {
    const db = await mf.getD1Database('DB');
    const plan = migrationPlan();
    const index = plan.findIndex(file => file.name === '0074_ssh_monitors.sql');
    assert.ok(index > 0);
    for (const file of plan.slice(0, index)) await apply(db, file);
    await db.batch([
      db.prepare("INSERT INTO monitors(id,num_id,name,type,target,active,created_at,updated_at) VALUES('old',83,'Existing TCP','tcp','example.test:22',0,1,2)"),
      db.prepare("INSERT INTO agent_uptime_daily VALUES('old','2026-01-01',12,11,1,10)"),
      db.prepare("INSERT INTO monitor_probe_samples VALUES('old','agent-1',60,'v1',61,1,12,201,'note','[]',42,'[]','{}')"),
      db.prepare("INSERT INTO agent_probe_jobs(run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts) VALUES('run','old','agent-1','example.test:22','tcp','GET','{}','200-299',1250,60,60,'v1','leased','lease',120,2)"),
    ]);
    const tables = ['monitors', 'agent_uptime_daily', 'monitor_probe_samples', 'agent_probe_jobs'];
    const snapshot = async () => Promise.all(tables.map(async table => ({
      rows: (await db.prepare('SELECT * FROM ' + table).all()).results,
      indexes: (await db.prepare('PRAGMA index_list(' + table + ')').all()).results.map(entry => [entry.name.startsWith('sqlite_autoindex') ? entry.origin : entry.name, entry.unique, entry.partial]).sort(),
    })));
    const before = await snapshot();
    for (const file of plan.slice(index)) await apply(db, file);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
    const { data: capability } = await request(mf, '/api/capabilities');
    assert.ok(capability.monitoring.nativeTypes.includes('ssh'));
    for (const path of ['/api/monitors', '/api/monitors/check']) {
      const denied = await request(mf, path, { name: 'Go only', type: 'tcp', target: '127.0.0.1:1', options_json: { outboundProxy: 'edge' } });
      assert.equal(denied.code, 400);
      assert.equal(denied.data.error, 'options_json_invalid');
    }
    await withServer('valid', async target => {
      const body = { name: 'SSH test', type: 'ssh', target, options_json: { host_key_fingerprint: pin, notificationEnabled: false } };
      for (const options_json of [{ host_key_fingerprint: 'wrong' }, { auth: 'password' }]) {
        const denied = await request(mf, '/api/monitors', { ...body, options_json });
        assert.equal(denied.code, 400);
        assert.equal(denied.data.error, 'options_json_invalid');
      }
      const created = await request(mf, '/api/monitors', body);
      assert.equal(created.code, 201, JSON.stringify(created));
      const immediate = await request(mf, '/api/monitors/check', body);
      assert.equal(immediate.data.status, 1, JSON.stringify(immediate));
      const tick = await request(mf, '/__tick');
      assert.equal(tick.code, 200);
      const live = JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json);
      assert.equal(live[created.data.id].st, 1);
      const saved = await request(mf, '/api/monitors/' + created.data.id + '/check', {});
      assert.equal(saved.data.primary.status, 1, JSON.stringify(saved));
    }, ended => {
      assert.equal(ended.length, 3);
      for (const result of ended) assert.deepEqual(result.messages, [20, 30]);
    });
    await db.prepare("DELETE FROM monitors WHERE id='old'").run();
    for (const table of ['agent_uptime_daily', 'monitor_probe_samples']) {
      assert.equal((await db.prepare("SELECT COUNT(*) n FROM " + table + " WHERE monitor_id='old'").first()).n, 0);
    }
  } finally {
    await mf.dispose();
  }
});

test('Worker Queue commits native SSH and Memcached results', { timeout: 25000 }, async () => {
  const mf = makeWorker();
  async function until(check) {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await check()) return;
      await delay(100);
    }
    assert.fail('Worker Queue did not complete');
  }
  const queuePath = '/api/admin/check-queue';
  try {
    const db = await mf.getD1Database('DB');
    for (const file of migrationPlan()) await apply(db, file);
    let { data: state } = await request(mf, queuePath);
    const probe = await request(mf, queuePath + '/probe', { revision: state.revision });
    assert.equal(probe.code, 202, JSON.stringify(probe.data));
    await until(async () => {
      ({ data: state } = await request(mf, queuePath));
      return state.canEnable;
    });
    const enabled = await request(mf, queuePath, { revision: state.revision, enabled: true }, 'PUT');
    assert.equal(enabled.data.enabled, true, JSON.stringify(enabled.data));
    const cache = createServer(socket => {
      let input = '';
      socket.on('data', chunk => {
        input += chunk;
        if (input === 'version\r\n') socket.end('VERSION 1.6\r\n');
      });
    });
    cache.listen(0, '127.0.0.1');
    await once(cache, 'listening');
    try {
      const memcached = await request(mf, '/api/monitors', {
        name: 'Cache Queue', type: 'memcached', target: '127.0.0.1:' + cache.address().port,
        options_json: { check_source: { type: 'worker' } },
      });
      assert.equal(memcached.code, 201, JSON.stringify(memcached));
      await withServer('valid', async target => {
        const created = await request(mf, '/api/monitors', {
          name: 'SSH Queue', type: 'ssh', target, options_json: { host_key_fingerprint: pin, notificationEnabled: false },
        });
        assert.equal(created.code, 201, JSON.stringify(created));
        assert.equal((await request(mf, '/__tick')).code, 200);
        await until(async () => {
          const row = await db.prepare("SELECT json FROM live_state WHERE id='all'").first();
          return row && [created, memcached].every(item => JSON.parse(row.json)[item.data.id]?.st === 1);
        });
        assert.equal((await request(mf, queuePath)).data.pendingTasks, 0);
      }, ended => {
        assert.equal(ended.length, 1);
        assert.deepEqual(ended[0].messages, [20, 30]);
      });
    } finally {
      cache.close();
    }
  } finally {
    await mf.dispose();
  }
});
