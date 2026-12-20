/**
 * 프로젝트의 Vite 로 설정을 실제로 읽는다 (alias · server.proxy · base).
 * 정규식으로 vite.config 를 긁는 대신, 그 프로젝트의 vite 가 설정 파일을 실행한 결과를 받는다.
 * 프로젝트 코드를 실행하는 일이므로 확장 프로세스가 아니라 자식 node 프로세스에서 한다 (resources/viteProbe.mjs).
 * node 나 vite 가 없거나 실패하면 null → 호출 쪽은 정적 해석으로 폴백.
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';

export interface ViteAlias {
  find: string;
  regex?: boolean;
  replacement: string;
}
export interface ViteProxy {
  /** 프론트가 부르는 접두어: '/api' */
  prefix: string;
  /** 'http://localhost:8080' */
  target: string;
  /** rewrite 를 거친 뒤의 접두어 ('' 이면 접두어 제거) */
  rewritten: string;
}
export interface ViteInfo {
  configFile: string;
  base: string;
  aliases: ViteAlias[];
  proxies: ViteProxy[];
}

export interface ProbeOptions {
  /** 테스트용: vite 진입 파일을 직접 지정 */
  viteEntry?: string;
  /** 테스트용: 프로브 스크립트 위치 */
  script?: string;
  timeoutMs?: number;
}

const CONFIG_NAMES = ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cts', 'vite.config.cjs'];

const cache = new Map<string, { mtime: number; info: ViteInfo | null }>();
export function clearViteProbeCache() {
  cache.clear();
}

export function findViteConfig(projectDir: string): string | null {
  for (const n of CONFIG_NAMES) {
    const f = path.join(projectDir, n);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/** node_modules/vite 의 ESM 진입 파일 (projectDir 에서 위로 올라가며 찾는다) */
export function findViteEntry(projectDir: string): string | null {
  let dir = projectDir;
  for (let i = 0; i < 8; i++) {
    const pkg = path.join(dir, 'node_modules', 'vite', 'package.json');
    if (fs.existsSync(pkg)) {
      try {
        const j = JSON.parse(fs.readFileSync(pkg, 'utf8'));
        const exp = j.exports?.['.'];
        const rel: string | undefined =
          typeof exp === 'string' ? exp
          : exp?.import?.default ?? exp?.import ?? exp?.default ?? j.module ?? j.main;
        if (rel) return path.join(dir, 'node_modules', 'vite', rel);
      } catch {
        return null;
      }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

function findScript(): string | null {
  const candidates = [
    path.resolve(__dirname, '..', 'resources', 'viteProbe.mjs'), // dist/extension.js 기준
    path.resolve(__dirname, '..', '..', '..', '..', 'resources', 'viteProbe.mjs'), // out/features/sourceAtlas/analyzer 기준
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

/** 프로브 실행 결과(stdout) → ViteInfo. 플러그인이 stdout 에 로그를 찍어도 마지막 줄의 마커 뒤 JSON 만 읽는다 */
function parseProbe(configFile: string, stdout: string): ViteInfo | null {
  try {
    const line = stdout.split('\n').reverse().find((l) => l.startsWith('__DEVBOOST_VITE__')) ?? '';
    const j = JSON.parse(line.slice('__DEVBOOST_VITE__'.length));
    return { configFile, base: j.base ?? '/', aliases: j.aliases ?? [], proxies: j.proxies ?? [] };
  } catch {
    return null;
  }
}

/** 프로브할 대상. 캐시에 있으면 hit, 실행할 수 없으면 run 없음 */
function prepareProbe(projectDir: string, opts: ProbeOptions) {
  const configFile = findViteConfig(projectDir);
  if (!configFile) return null;
  let mtime = 0;
  try {
    mtime = fs.statSync(configFile).mtimeMs;
  } catch {
    return null;
  }
  const hit = cache.get(configFile);
  if (hit && hit.mtime === mtime) return { configFile, mtime, hit };
  const entry = opts.viteEntry ?? findViteEntry(projectDir);
  const script = opts.script ?? findScript();
  const args = entry && script ? [script, projectDir, configFile, entry] : undefined;
  return { configFile, mtime, hit: undefined, args };
}

const probeEnv = () => ({ ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' });

export function probeVite(projectDir: string, opts: ProbeOptions = {}): ViteInfo | null {
  const pre = prepareProbe(projectDir, opts);
  if (!pre) return null;
  if (pre.hit) return pre.hit.info;
  let info: ViteInfo | null = null;
  if (pre.args) {
    const args = pre.args;
    // PATH 의 node 를 먼저, 없으면(ENOENT) VS Code 자신의 Node(ELECTRON_RUN_AS_NODE) 로
    const run = (cmd: string) => spawnSync(cmd, args, {
      cwd: projectDir, encoding: 'utf8', timeout: opts.timeoutMs ?? 15000, maxBuffer: 16 * 1024 * 1024,
      env: probeEnv(), windowsHide: true,
    });
    let r = run(process.env.DEVBOOST_NODE ?? 'node');
    if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT' && process.execPath && !process.env.DEVBOOST_NODE) {
      r = run(process.execPath);
    }
    if (r.status === 0 && r.stdout) info = parseProbe(pre.configFile, r.stdout);
  }
  cache.set(pre.configFile, { mtime: pre.mtime, info });
  return info;
}

/** 돌고 있는 비동기 프로브 (기능을 끄거나 확장 호스트가 끝날 때 남기지 않게) */
const liveProbes = new Set<ReturnType<typeof spawn>>();

/** 돌고 있는 프로브를 모두 끝낸다 */
export function killViteProbes(): void {
  for (const c of liveProbes) {
    try {
      c.kill();
    } catch {
      /* 이미 끝남 */
    }
  }
  liveProbes.clear();
}

// 확장 호스트가 끝날 때 남은 프로브를 정리한다 (Windows 에서는 부모가 끝나도 자식이 남는다)
process.once('exit', killViteProbes);

/** 자식 프로세스를 기다리는 동안 확장 호스트를 막지 않는 실행. 결과는 stdout (실패 · 시간 초과면 undefined, 명령이 없으면 'ENOENT') */
function runAsync(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<string | undefined | 'ENOENT'> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (v: string | undefined | 'ENOENT') => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { cwd, env: probeEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      // Windows 에서 .cmd · .bat 를 바로 실행하는 경우 등 spawn 자체가 예외 → 정적 해석으로 (ENOENT 면 VS Code 의 Node 로 다시)
      finish((e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'ENOENT' : undefined);
      return;
    }
    liveProbes.add(child);
    timer = setTimeout(() => {
      child.kill();
      finish(undefined);
    }, timeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (c: string) => {
      if (out.length < 16 * 1024 * 1024) out += c;
    });
    child.on('error', (e) => {
      liveProbes.delete(child);
      finish((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'ENOENT' : undefined);
    });
    child.on('close', (code) => {
      liveProbes.delete(child);
      finish(code === 0 ? out : undefined);
    });
  });
}

/**
 * probeVite 와 같은 일을 확장 호스트를 막지 않고 한다 (자식 node 가 vite 설정을 읽는 수 초 동안).
 * 결과는 같은 캐시에 넣으므로 이어서 부르는 probeVite 는 바로 캐시를 돌려준다
 */
export async function probeViteAsync(projectDir: string, opts: ProbeOptions = {}): Promise<ViteInfo | null> {
  const pre = prepareProbe(projectDir, opts);
  if (!pre) return null;
  if (pre.hit) return pre.hit.info;
  let info: ViteInfo | null = null;
  if (pre.args) {
    const timeout = opts.timeoutMs ?? 15000;
    let r = await runAsync(process.env.DEVBOOST_NODE ?? 'node', pre.args, projectDir, timeout);
    if (r === 'ENOENT' && process.execPath && !process.env.DEVBOOST_NODE) r = await runAsync(process.execPath, pre.args, projectDir, timeout);
    if (r && r !== 'ENOENT') info = parseProbe(pre.configFile, r);
  }
  cache.set(pre.configFile, { mtime: pre.mtime, info });
  return info;
}

/** 프록시 규칙을 적용했을 때 서버에 도착하는 경로. 해당 없으면 null */
export function applyProxy(url: string, proxies: ViteProxy[]): { path: string; target: string } | null {
  const p = url.replace(/^[a-z]+:\/\/[^/]+/i, '').replace(/[?#].*$/, '');
  // 긴 접두어 우선 (Vite 도 선언 순서대로 보지만, 긴 것이 더 구체적)
  const sorted = [...proxies].sort((a, b) => b.prefix.length - a.prefix.length);
  for (const rule of sorted) {
    const isRegex = rule.prefix.startsWith('^');
    if (isRegex) {
      // 정규식 키: rewrite 는 접두어 방식으로 알 수 없으므로 경로는 그대로 (대상 서버만)
      try {
        if (new RegExp(rule.prefix).test(p)) return { path: p, target: rule.target };
      } catch {
        /* 잘못된 정규식 */
      }
      continue;
    }
    if (p === rule.prefix || p.startsWith(rule.prefix.endsWith('/') ? rule.prefix : rule.prefix + '/') || (!rule.prefix.startsWith('/') && p.startsWith(rule.prefix))) {
      return { path: (rule.rewritten + p.slice(rule.prefix.length)) || '/', target: rule.target };
    }
  }
  return null;
}
