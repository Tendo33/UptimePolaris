import source from './agent-release-repository.json';
import { rewriteGitHubUrl } from './github-mirror';

export type InstallMode = 'system' | 'user' | 'manual' | 'docker';
export type InstallPlatform = 'linux' | 'darwin' | 'windows';

/** 安装命令生成所需的目标平台、凭据及运行选项。 / Target platform, credentials, and runtime options for the install command. */
export interface InstallCommandOptions {
  operation?: 'install' | 'reinstall';
  detectPlatform?: boolean;
  registerCommand?: boolean;
  platformKey?: string;
  endpoint: string;
  token: string;
  mode: InstallMode;
  sampleInterval: number;
  reportInterval: number;
  includeNics?: string;
  excludeNics?: string;
  includeMounts?: string;
  excludeMounts?: string;
  installDir?: string;
  serviceName?: string;
  autoUpdate?: boolean;
  privacyMinimal?: boolean;
  githubMirror?: string;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function powershellQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, quote => quote + quote)}'`;
}

export function installModesForPlatform(platform: InstallPlatform): InstallMode[] {
  if (platform === 'linux') return ['system', 'user', 'manual', 'docker'];
  return ['system', 'user', 'manual'];
}

export function agentBinaryUrl(downloadBase: string, platformKey: string): string {
  const extension = platformKey.startsWith('windows-') ? '.exe' : '';
  return `${downloadBase}/polaris-agent-${platformKey}${extension}`;
}

export function agentInstallScriptUrl(platform: InstallPlatform | 'posix', githubMirror?: string): string {
  const file = platform === 'windows' ? 'install.ps1' : 'install.sh';
  return rewriteGitHubUrl(`https://raw.githubusercontent.com/${source.repository}/main/${file}`, githubMirror);
}

/** 检查平台与安装模式后生成命令，失败时返回错误文本。 / Validate the platform and install mode, then generate a command or return an error. */
export function safeInstallCommand(
  options: InstallCommandOptions,
  platform: InstallPlatform,
): { command: string | null; error: string | null } {
  try {
    const modes = installModesForPlatform(platform);
    if (!modes.includes(options.mode)) throw new Error(`mode ${options.mode} is unavailable for ${platform}`);
    if (!options.detectPlatform && !options.platformKey?.startsWith(`${platform}-`)) throw new Error(`build ${options.platformKey} does not match ${platform}`);
    if (platform !== 'windows' && options.installDir &&
        (!options.installDir.startsWith('/') || !/^\/[A-Za-z0-9._/ -]+$/.test(options.installDir))) {
      throw new Error('POSIX install path must be absolute and contain only letters, digits, spaces, ".", "_", "-", or "/"');
    }
    if (options.autoUpdate && options.mode === 'docker') throw new Error('Docker updates require rebuilding and replacing the image');
    if (platform === 'linux' && options.mode === 'system' && options.installDir &&
        /^\/(home|root|run\/user)(\/|$)/.test(options.installDir)) {
      throw new Error('systemd ProtectHome=true hides this install path');
    }
    return { command: buildInstallCommand(options, platform === 'windows' ? 'windows' : 'posix'), error: null };
  } catch (error) {
    return { command: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 按目标 shell 引用参数并生成安装或重装命令。 / Quote arguments for the target shell and generate an install or reinstall command. */
export function buildInstallCommand(options: InstallCommandOptions, platform: 'posix' | 'windows'): string {
  if (!options.endpoint || !options.token || (!options.detectPlatform && !options.platformKey)) throw new Error('platform, endpoint, and an Agent token are required');
  if (!/^[A-Za-z0-9_.@-]+$/.test(options.serviceName ?? 'polaris-agent')) throw new Error('invalid service name');
  if (!Number.isInteger(options.sampleInterval) || options.sampleInterval < 1 ||
      !Number.isInteger(options.reportInterval) || options.reportInterval > 1800 ||
      options.sampleInterval > options.reportInterval) throw new Error('invalid sample/report interval');

  const reinstall = options.operation === 'reinstall';
  const endpoint = new URL(options.endpoint);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('installation requires an HTTP(S) site URL without credentials');
  const scriptUrl = agentInstallScriptUrl(platform, options.githubMirror);
  const prefix = endpoint.pathname.replace(/\/$/, '');
  // Existing Agents accept the origin or the full transport endpoint.
  // Agent 识别站点根地址或完整的上报端点。
  const address = prefix ? `${endpoint.origin}${prefix}/api/public/agent` : endpoint.origin;
  const values: Array<[string, string]> = [
    ['endpoint', address],
    ['token', options.token],
    ['platform', options.detectPlatform ? '' : options.platformKey!],
    ['mode', platform === 'windows' && options.mode === 'system' ? '' : options.mode],
    ['sample-interval', reinstall || options.sampleInterval !== 5 ? String(options.sampleInterval) : ''],
    ['report-interval', reinstall || options.reportInterval !== 60 ? String(options.reportInterval) : ''],
    ['include-nics', options.includeNics ?? ''], ['exclude-nics', options.excludeNics ?? ''],
    ['include-mounts', options.includeMounts ?? ''], ['exclude-mounts', options.excludeMounts ?? ''],
    ['install-dir', options.installDir ?? ''],
    ['service-name', options.serviceName && options.serviceName !== 'polaris-agent' ? options.serviceName : ''],
  ];
  const pairs = values.filter(([, value]) => value !== '');
  const update = options.autoUpdate === true ? true : reinstall && options.autoUpdate === false ? false : undefined;
  if (platform === 'posix') {
    const args = pairs.map(([key, value]) => `--${key} ${shellQuote(value)}`).join(' ');
    const flags = (update === true ? ' --auto-update' : update === false ? ' --disable-auto-update' : '') +
      (options.registerCommand === false ? ' --no-register-command' : '') +
      (options.privacyMinimal ? ' --privacy-minimal' : '');
    return `curl -fsSL ${shellQuote(scriptUrl)} | sh -s -- ${args}${flags}`;
  }
  const args = pairs.map(([key, value]) => `-${key.replace(/(^|-)([a-z])/g, (_, _prefix: string, character: string) => character.toUpperCase())} ${powershellQuote(value)}`).join(' ');
  const flags = (update === true ? ' -AutoUpdate' : update === false ? ' -DisableAutoUpdate' : '') +
    (options.registerCommand === false ? ' -NoRegisterCommand' : '') +
    (options.privacyMinimal ? ' -PrivacyMinimal' : '');
  return `& ([scriptblock]::Create((irm ${powershellQuote(scriptUrl)}))) ${args}${flags}`;
}

export interface AgentBuild { key: string; version: string; }

export function groupAgentBuilds(builds: AgentBuild[]) {
  return (['linux', 'windows', 'darwin'] as const).flatMap((os) => {
    const matches = builds.filter((build) => build.key.startsWith(`${os}-`));
    if (matches.length === 0) return [];
    const name = { linux: 'Linux', windows: 'Windows', darwin: 'macOS' }[os];
    return [{
      os,
      key: os,
      downloadKey: matches[0].key,
      label: `${name} · ${matches.map((build) => build.key.slice(os.length + 1)).join(' / ')}`,
      version: matches[0].version,
      builds: matches,
    }];
  });
}
