import { execFile } from 'child_process';
import { diag } from '../../core/diag';

/**
 * git 명령 실행과 출력 읽기. vscode 모듈에 의존하지 않는다 (단독 테스트 가능).
 * 모든 명령은 비동기로 돌린다 — 확장 호스트를 막지 않게.
 */

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  /** 출력 바이트 그대로 (파일 내용을 그 파일의 인코딩으로 풀 때) */
  bytes: Buffer;
}

export type GitRunner = (args: string[], opts?: { timeoutMs?: number }) => Promise<GitResult>;

/**
 * 저장소 폴더(cwd)에서 git 을 돌리는 실행기.
 * 경로는 따옴표 없이, 터미널 암호 질문은 끔(멈춰 기다리지 않게), 안내 글은 영어로 (번역된 git 이어도 같은 글로 판정하게)
 */
export function gitRunner(gitPath: string, cwd: string): GitRunner {
  return (args, opts) =>
    new Promise((resolve) => {
      const end = diag.start('git 실행 (Git 동기화)');
      execFile(
        gitPath,
        ['-c', 'core.quotePath=false', ...args],
        {
          cwd,
          encoding: 'buffer',
          maxBuffer: 64 * 1024 * 1024,
          timeout: opts?.timeoutMs ?? 30_000,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LANGUAGE: 'C', LC_ALL: 'C' },
        },
        (err, stdout, stderr) => {
          end();
          const c = (err as { code?: unknown } | null)?.code;
          const code = err ? (typeof c === 'number' ? c : -1) : 0;
          const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
          const errText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
          resolve({ code, stdout: bytes.toString('utf8'), stderr: errText || (err ? err.message : ''), bytes });
        }
      );
    });
}

/** 바뀐 파일 하나 (경로는 저장소 기준, `/` 구분) */
export interface FileChange {
  /** M 수정 · A 추가 · D 삭제 · R 이름 바꿈 · C 복사 · T 종류 바뀜 · ? 추적 안 함 */
  status: string;
  path: string;
  /** 이름 바꿈 · 복사의 원래 경로 */
  oldPath?: string;
}

export interface Commit {
  hash: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  /** merge 커밋 (부모가 둘 이상) */
  merge?: boolean;
}

/** `git diff --name-status -z` · `git diff-tree --name-status -z` 출력 */
export function parseNameStatus(out: string): FileChange[] {
  const t = out.split('\0');
  const list: FileChange[] = [];
  for (let i = 0; i < t.length; i++) {
    const s = t[i];
    if (!s) continue;
    const st = s[0];
    if (st === 'R' || st === 'C') {
      const oldPath = t[++i];
      const p = t[++i];
      if (p) list.push({ status: st, path: p, oldPath });
    } else {
      const p = t[++i];
      if (p) list.push({ status: st, path: p });
    }
  }
  return list;
}

/** `git status --porcelain=v1 -z` 출력 → 커밋 안 한 변경 (무시한 파일 제외) */
export function parsePorcelain(out: string): FileChange[] {
  const t = out.split('\0');
  const list: FileChange[] = [];
  for (let i = 0; i < t.length; i++) {
    const e = t[i];
    if (e.length < 4) continue;
    const x = e[0];
    const y = e[1];
    const p = e.slice(3);
    if (x === '!') continue;
    if (x === '?') {
      list.push({ status: '?', path: p });
      continue;
    }
    if (x === 'R' || x === 'C') {
      list.push({ status: x, path: p, oldPath: t[++i] });
      continue;
    }
    // 작업 폴더 쪽이 우선 (스테이지만 한 것은 스테이지 쪽)
    const st = y !== ' ' ? y : x;
    list.push({ status: st === 'U' ? 'M' : st, path: p });
  }
  return list;
}

/** `git log` 형식: 해시 · 짧은 해시 · 작성자 · 날짜 · 부모들 · 제목 */
export const LOG_FORMAT = '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%P%x1f%s%x1e';
export function parseLog(out: string): Commit[] {
  return out
    .split('\x1e')
    .map((r) => r.replace(/^\n/, ''))
    .filter((r) => r.trim())
    .map((r) => {
      const [hash, short, author, date, parents, subject] = r.split('\x1f');
      const c: Commit = { hash, short, author, date, subject: subject ?? '' };
      if ((parents ?? '').trim().split(/\s+/).length > 1) c.merge = true;
      return c;
    });
}

/**
 * `git merge-tree --write-tree --name-only --no-messages -z A B` 출력 → 병합한 트리와 충돌 파일.
 * `트리OID\0경로\0경로\0` (충돌 있으면 종료 코드 1). -z 라 `"` · `\` · 탭이 든 경로도 따옴표 없이 그대로
 */
export function parseMergeTree(out: string): { tree: string; files: string[] } {
  const t = out.split('\0');
  const files: string[] = [];
  for (let i = 1; i < t.length; i++) {
    if (!t[i]) break; // 빈 칸 뒤는 안내 글
    files.push(t[i]);
  }
  return { tree: (t[0] ?? '').trim(), files: [...new Set(files)] };
}

/** 바이너리 파일 (앞 8000 바이트에 NUL — git 과 같은 기준) */
export function isBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

/**
 * 파일 바이트 → 글. VS Code 의 인코딩 이름(utf8 · euckr · utf16le · windows1252 …)을 받는다.
 * utf8 로 풀 수 없는데 guess 가 켜져 있으면 euc-kr 로 (국내 오래된 소스)
 */
export function decodeBytes(bytes: Uint8Array, encoding = 'utf8', guess = false): string {
  const label = webEncoding(encoding);
  if (label === 'utf-8') {
    try {
      return stripBom(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      if (guess) {
        try {
          return new TextDecoder('euc-kr').decode(bytes);
        } catch {
          /* 이 런타임에 euc-kr 이 없으면 아래 */
        }
      }
      return stripBom(new TextDecoder('utf-8').decode(bytes));
    }
  }
  try {
    return stripBom(new TextDecoder(label).decode(bytes));
  } catch {
    return stripBom(new TextDecoder('utf-8').decode(bytes));
  }
}

const stripBom = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/** VS Code 인코딩 이름 → TextDecoder 이름 */
export function webEncoding(id: string): string {
  const k = id.toLowerCase();
  const known: Record<string, string> = {
    utf8: 'utf-8',
    utf8bom: 'utf-8',
    utf16le: 'utf-16le',
    utf16be: 'utf-16be',
    euckr: 'euc-kr',
    cp949: 'euc-kr',
    windows949: 'euc-kr',
    eucjp: 'euc-jp',
    shiftjis: 'shift_jis',
    gbk: 'gbk',
    gb2312: 'gb2312',
    gb18030: 'gb18030',
    big5hkscs: 'big5',
    iso88591: 'iso-8859-1',
  };
  if (known[k]) return known[k];
  const win = /^windows(\d+)$/.exec(k) ?? /^cp(\d+)$/.exec(k);
  if (win) return `windows-${win[1]}`;
  const iso = /^iso8859(\d+)$/.exec(k);
  if (iso) return `iso-8859-${iso[1]}`;
  return k;
}

/** `origin/develop` → 원격 이름. 원격 목록에서 가장 긴 접두어로 (`team/a` 같은 원격 이름도) */
export function remoteOf(ref: string, remotes: string[]): string | undefined {
  return remotes
    .filter((r) => ref.startsWith(r + '/'))
    .sort((a, b) => b.length - a.length)[0];
}
