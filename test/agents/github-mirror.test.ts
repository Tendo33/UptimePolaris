import assert from 'node:assert/strict';
import {
  GITHUB_MIRROR_MAX_LENGTH,
  isGitHubMirrorTarget,
  normalizeGitHubMirror,
  rewriteGitHubUrl,
  unwrapGitHubMirrorUrl,
} from '../../shared/github-mirror';
import { agentInstallScriptUrl, buildInstallCommand } from '../../shared/agent-install';

assert.equal(normalizeGitHubMirror(''), '');
assert.equal(normalizeGitHubMirror('   '), '');
assert.equal(normalizeGitHubMirror('https://gh.proxy.org'), 'https://gh.proxy.org');
assert.equal(normalizeGitHubMirror('https://GH.PROXY.ORG/'), 'https://gh.proxy.org');
assert.equal(normalizeGitHubMirror('https://gh.proxy.org/v1///'), 'https://gh.proxy.org/v1');

for (const bad of [
  123,
  null,
  'http://gh.proxy.org',
  'https://user:pass@gh.proxy.org',
  'https://gh.proxy.org:8443',
  'https://gh.proxy.org:443',
  'https://gh.proxy.org?a=1',
  'https://gh.proxy.org#hash',
  'https://127.0.0.1',
  'https://10.0.0.1',
  'https://[::1]',
  'https://localhost',
  'https://a.localhost',
  'https://mirror.local',
  'https://mirror.localdomain',
  'https://mirror.internal',
  'https://mirror.home.arpa',
  'https://mirror.example',
  'https://mirror.test',
  'https://mirror.invalid',
  'https://gh.proxy.org/../x',
  'https://gh.proxy.org/a//b',
  'https://gh.proxy.org/%2e%2e',
  'https://gh.proxy.org/%2f',
  'https://gh.proxy.org\\foo',
  'https://gh.proxy.org/' + 'a'.repeat(GITHUB_MIRROR_MAX_LENGTH),
]) {
  assert.equal(normalizeGitHubMirror(bad), null, `expected invalid mirror: ${String(bad)}`);
}

const mirror = 'https://gh.proxy.org/v1/';
for (const target of [
  'https://github.com/XingLingQAQ/UptimePolaris/releases/latest/download/polaris-update.json',
  'https://raw.githubusercontent.com/XingLingQAQ/UptimePolaris-Themes/main/registry.json',
  'https://release-assets.githubusercontent.com/assets/123?sig=ok',
  'https://objects.githubusercontent.com/assets/456',
  'https://api.github.com/repos/XingLingQAQ/UptimePolaris/releases',
]) {
  assert.equal(isGitHubMirrorTarget(target), true);
  const rewritten = rewriteGitHubUrl(target, mirror);
  assert.equal(rewritten, `https://gh.proxy.org/v1/${target}`);
  assert.deepEqual(unwrapGitHubMirrorUrl(rewritten, mirror), { canonical: target, viaMirror: true });
  assert.deepEqual(unwrapGitHubMirrorUrl(target, mirror), { canonical: target, viaMirror: false });
}

const nonGitHub = 'https://cdn.jsdelivr.net/npm/polaris/index.json';
assert.equal(isGitHubMirrorTarget(nonGitHub), false);
assert.equal(rewriteGitHubUrl(nonGitHub, mirror), nonGitHub);
assert.equal(unwrapGitHubMirrorUrl('https://gh.proxy.org/v1/https://evil.org/x', mirror), null);
assert.equal(unwrapGitHubMirrorUrl('https://gh.proxy.org/admin', mirror), null);
assert.equal(unwrapGitHubMirrorUrl('https://evil.github.com/a/b', mirror), null);

const posixScript = agentInstallScriptUrl('posix', mirror);
assert.match(posixScript, /^https:\/\/gh\.proxy\.org\/v1\/https:\/\/raw\.githubusercontent\.com\/.*\/install\.sh$/);
const winScript = agentInstallScriptUrl('windows', mirror);
assert.match(winScript, /^https:\/\/gh\.proxy\.org\/v1\/https:\/\/raw\.githubusercontent\.com\/.*\/install\.ps1$/);

const cmdPosix = buildInstallCommand({
  endpoint: 'https://status.polaris.org',
  token: 'tok-123',
  platformKey: 'linux-x86_64',
  mode: 'system',
  sampleInterval: 5,
  reportInterval: 60,
  githubMirror: mirror,
}, 'posix');
assert.ok(cmdPosix.includes(`'${posixScript}'`), 'POSIX install command should quote mirrored script URL');
assert.ok(!cmdPosix.includes('--mirror'), 'mirror must not be passed as an Agent CLI flag');

console.log('PASS github-mirror tests');
