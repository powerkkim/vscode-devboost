import { execFile } from 'child_process';

/**
 * git 명령 실행과 출력 읽기. vscode 모듈에 의존하지 않는다 (단독 테스트 가능).
 * 모든 명령은 비동기로 돌린다 — 확장 호스트를 막지 않게.
 */

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: string[], opts?: { timeoutMs?: number }) => Promise<GitResult>;

/** 저장소 폴더(cwd)에서 git 을 돌리는 실행기. 경로는 따옴표 없이, 터미널 암호 질문은 끔(멈춰 기다리지 않게) */
export function gitRunner(gitPath: string, cwd: string): GitRunner {
  return (args, opts) =>
    new Promise((resolve) => {
      execFile(
        gitPath,
        ['-c', 'core.quotePath=false', ...args],
        {
          cwd,
          maxBuffer: 64 * 1024 * 1024,
          timeout: opts?.timeoutMs ?? 30_000,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? Number((err as { code?: unknown }).code) : -1) : 0;
          resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? (err ? err.message : '')) });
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

/** `git log --format=%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e` 출력 */
export const LOG_FORMAT = '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e';
export function parseLog(out: string): Commit[] {
  return out
    .split('\x1e')
    .map((r) => r.replace(/^\n/, ''))
    .filter((r) => r.trim())
    .map((r) => {
      const [hash, short, author, date, subject] = r.split('\x1f');
      return { hash, short, author, date, subject: subject ?? '' };
    });
}

/**
 * `git merge-tree --write-tree --name-only --no-messages A B` 출력 → 충돌 파일.
 * 첫 줄은 트리 OID, 그다음 줄들이 충돌난 경로 (종료 코드 1). 충돌 없으면 트리 OID 한 줄 (종료 코드 0)
 */
export function parseMergeTree(out: string): string[] {
  const lines = out.split('\n');
  const files: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l) break; // 빈 줄 뒤는 안내 글
    files.push(l);
  }
  return [...new Set(files)];
}

/** `origin/develop` → 원격 이름. 원격 목록에서 가장 긴 접두어로 (`team/a` 같은 원격 이름도) */
export function remoteOf(ref: string, remotes: string[]): string | undefined {
  return remotes
    .filter((r) => ref.startsWith(r + '/'))
    .sort((a, b) => b.length - a.length)[0];
}
