import assert from 'node:assert/strict';
import { test } from 'node:test';
import { implicitTLS, mailBody, submit, validMailConfig } from '../../backends/worker/src/lib/notification/smtp.ts';

const config = {
  host: 'smtp.example.org', username: 'fixture', password: 'test-only',
  from: 'sender@example.org', to: 'a@example.org, b@example.org',
  cc: 'c@example.org', subject: '[alert] {{title}}',
};

test('validate addresses and reject header injection', () => {
  assert.ok(validMailConfig(config));
  for (const change of [
    {subject:'x\r\nBcc: bad@example.org'}, {to:'a@example.org,'}, {host:'https://smtp.example.org'},
    {cc:'not mail'}, {username:'a\0b'}, {password:''}, {to:Array(21).fill('a@example.org').join(',')},
  ]) assert.equal(validMailConfig({...config,...change}), false);
});

test('fold UTF-8 subjects and preserve message data', () => {
  const raw = mailBody(config,'警告'.repeat(70),'復旧しました\n.\n');
  const [headers, body] = raw.split('\r\n\r\n');
  const decoded = [...headers.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(m=>Buffer.from(m[1],'base64').toString()).join('');
  assert.equal(decoded,'[alert] '+'警告'.repeat(70));
  assert.equal(Buffer.from(body,'base64').toString(),'復旧しました\n.\n');
});

function fixture(reject = false) {
  const transcript = [];
  let controller;
  const reply = text => controller.enqueue(new TextEncoder().encode(text+'\r\n'));
  const readable = new ReadableStream({start(c){controller=c;reply('220 fixture')}});
  const writable = new WritableStream({write(chunk){
    const line = new TextDecoder().decode(chunk);
    transcript.push(line);
    if (line.startsWith('EHLO')) {
      reply('250-fixture');
      reply('250 AUTH PLAIN');
    } else if (line.startsWith('AUTH')) reply(reject?'535 test-only':'235 ok');
    else if (line.startsWith('DATA')) reply('354 go');
    else if (!line.startsWith('QUIT')) reply('250 accepted');
  }});
  return {readable,writable,transcript};
}
test('SMTP conversation includes all envelope recipients and one message', async()=>{
  const wire=fixture();
  await submit(wire,config,'障害','日本語');
  assert.equal(wire.transcript.filter(s=>s.startsWith('RCPT TO:')).length,3);
  assert.equal(wire.transcript.filter(s=>s.endsWith('\r\n.\r\n')).length,1);
});
test('authentication rejection never echoes the reply or transmits DATA', async()=>{
  const wire=fixture(true);
  await assert.rejects(submit(wire,config,'title','body'), {message:'smtp_rejected'});
  assert.equal(wire.transcript.length,2);
});

test('SMTP input limits are measured in UTF-8 bytes', () => {
  for (const [field, limit] of [['username', 256], ['password', 1024], ['subject', 512]]) {
    const value = 'é'.repeat(limit / 2);
    assert.ok(validMailConfig({ ...config, [field]: value }));
    assert.equal(validMailConfig({ ...config, [field]: value + 'x' }), false);
  }
  for (const host of ['127.0.0.1', 'mail.local', 'mail.internal', 'mail.localhost', '::1']) {
    assert.equal(validMailConfig({ ...config, host }), false);
  }
});

test('secrets require a key and are bound to the channel, host and username', async () => {
  const { sealPassword, openPassword, smtpAllowed } = await import('../../backends/worker/src/lib/notification/smtp-credentials.ts');
  const env = { ADMIN_TOKEN: 'fixture-admin-token', SMTP_ALLOWED_HOSTS: config.host };
  assert.ok(smtpAllowed(env, config.host));
  assert.ok(smtpAllowed({}, config.host));
  assert.ok(smtpAllowed({ SMTP_ALLOWED_HOSTS: '  ' }, config.host));
  assert.ok(smtpAllowed({ SMTP_ALLOWED_HOSTS: 'mail.example.org, SMTP.EXAMPLE.ORG' }, config.host));
  assert.equal(smtpAllowed({ SMTP_ALLOWED_HOSTS: '*' }, config.host), false);
  assert.equal(smtpAllowed(env, 'other.' + config.host), false);
  await assert.rejects(sealPassword({}, 'one', config));
  const saved = await sealPassword(env, 'one', config);
  assert.equal(saved.password, undefined);
  assert.equal(await openPassword(env, 'one', saved), config.password);
  await assert.rejects(openPassword(env, 'two', saved));
  await assert.rejects(openPassword({ ADMIN_TOKEN: 'different-fixture-token' }, 'one', saved));
  for (const changes of [{ encryption: 'tls' }, { port: '587' }, { host: 'other.example.org' }, { username: 'other' }, { password_ciphertext: 'v1.bad.bad' }]) {
    await assert.rejects(openPassword(env, 'one', { ...saved, ...changes }));
  }
});

test('port syntax and range validation', () => {
  for (const port of ['465', '587', '2465', '2525', '2587']) assert.ok(validMailConfig({ ...config, port }));
  for (const port of ['25', '0001', '0', '465.0', '65536']) assert.equal(validMailConfig({ ...config, port }), false);
});

test('STARTTLS fails closed before AUTH unless the relay upgrades', async () => {
  const wire = fixture();
  await assert.rejects(submit(wire, config, 'title', 'body', () => assert.fail()), /smtp_tls_required/);
  assert.deepEqual(wire.transcript, ['EHLO [127.0.0.1]\r\n']);
});

test('STARTTLS discards old capabilities and uses LOGIN only after a second EHLO', async () => {
  function stream(responses) {
    const commands = [];
    let input;
    const readable = new ReadableStream({start(c) { input = c; }});
    const reply = () => input.enqueue(new TextEncoder().encode(responses.shift() + '\r\n'));
    const writable = new WritableStream({write(data) {
      const line = new TextDecoder().decode(data).trim();
      commands.push(line);
      if (line !== 'QUIT') reply();
    }});
    return { readable, writable, commands, reply };
  }
  const before = stream(['220 ready', '250-AUTH PLAIN\r\n250 STARTTLS', '220 upgrade']);
  before.reply();
  const after = stream(['250 AUTH LOGIN', '334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6', '235 ok',
    '250 ok', '250 ok', '250 ok', '250 ok', '354 go', '250 accepted']);
  await submit(before, { ...config, port: '587' }, 'title', 'body', () => after);
  assert.deepEqual(before.commands, ['EHLO [127.0.0.1]', 'STARTTLS']);
  assert.deepEqual(after.commands.slice(0, 4), ['EHLO [127.0.0.1]', 'AUTH LOGIN', btoa(config.username), btoa(config.password)]);
});

test('custom ports require exact approval and auto never selects plaintext', async () => {
  const { smtpAllowed } = await import('../../backends/worker/src/lib/notification/smtp-credentials.ts');
  const env = { SMTP_ALLOWED_HOSTS: 'smtp.example.org,relay.example.org:1465' };
  assert.equal(smtpAllowed({}, config.host, '1465'), false);
  assert.equal(smtpAllowed(env, config.host, '1465'), false);
  assert.equal(smtpAllowed(env, 'relay.example.org', '1465'), true);
  assert.equal(smtpAllowed(env, 'relay.example.org', '1466'), false);
  assert.equal(smtpAllowed({ SMTP_ALLOWED_HOSTS: 'relay.example.org:25' }, 'relay.example.org', '25'), false);
  for (const port of ['1', '1465', '65535']) assert.ok(validMailConfig({ ...config, port }));
  assert.equal(validMailConfig({ ...config, encryption: 'none' }), false);
  assert.equal(implicitTLS({}), true);
  assert.equal(implicitTLS({ port: '2465' }), true);
  assert.equal(implicitTLS({ port: '587' }), false);
  assert.equal(implicitTLS({ port: '1465', encryption: 'auto' }), false);
  assert.equal(implicitTLS({ port: '587', encryption: 'tls' }), true);
  assert.equal(implicitTLS({ port: '465', encryption: 'starttls' }), false);
});
