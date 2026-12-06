import * as fs from 'fs';
import * as path from 'path';
import { Commit, FileChange, GitRunner, LOG_FORMAT, parseLog, parseMergeTree, parseNameStatus, parsePorcelain, remoteOf } from './git';

/**
 * 동기화 비교: 받기(pull) 전에 들어올 변경 · 나갈 변경 · 충돌 예상을 계산한다.
 * fetch 는 따로(fetchTarget) — 비교는 이미 받아 둔 원격 추적 브랜치로만 하고 작업 폴더는 건드리지 않는다.
 * vscode 모듈에 의존하지 않는다 (임시 저장소로 단독 테스트).
 */

/** 진행 중인 작업 — 이 상태에서는 업데이트하지 않는다 */
export type RepoState = 'rebase' | 'merge' | 'cherry-pick' | 'revert';

/** 충돌 예상의 종류 */
export type ConflictKind =
  /** git 이 실제로 병합해 보니 충돌 (merge-tree) */
  | 'conflict'
  /** 양쪽 커밋이 같은 파일을 고쳤지만 자동 병합됨 */
  | 'auto'
  /** 들어올 변경과 커밋 안 한 수정이 같은 파일 */
  | 'dirty';

export interface SyncFile {
  path: string;
  oldPath?: string;
  /** 들어올 쪽 상태 (M · A · D · R …) */
  inStatus?: string;
  /** 내 커밋 쪽 상태 */
  outStatus?: string;
  /** 커밋 안 한 수정 상태 (? 는 추적 안 하는 새 파일) */
  dirtyStatus?: string;
  conflict?: ConflictKind;
}

export interface Snapshot {
  root: string;
  /** 지금 브랜치 (분리된 HEAD 면 undefined) */
  branch?: string;
  /** 비교 대상 (예: origin/develop) */
  target: string;
  /** 비교 대상이 지금 브랜치의 원격(upstream)인가 — 업데이트 방식 기본값이 다르다 */
  sameBranch: boolean;
  incoming: { commits: Commit[]; files: SyncFile[] };
  outgoing: { commits: Commit[]; files: SyncFile[] };
  conflicts: SyncFile[];
  /** 충돌을 실제 병합 시험(merge-tree)으로 판정했는가 (git 2.38 이상) */
  exact: boolean;
  state?: RepoState;
}

export class SyncError extends Error {}

const ok = async (git: GitRunner, args: string[], what: string, timeoutMs?: number) => {
  const r = await git(args, { timeoutMs });
  if (r.code !== 0) throw new SyncError(`${what} 실패: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
  return r.stdout;
};

/** 저장소 최상위 폴더 */
export async function repoRoot(git: GitRunner): Promise<string | undefined> {
  const r = await git(['rev-parse', '--show-toplevel']);
  return r.code === 0 ? path.normalize(r.stdout.trim()) : undefined;
}

export async function currentBranch(git: GitRunner): Promise<string | undefined> {
  const r = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() || undefined : undefined;
}

/** 지금 브랜치의 원격(upstream). 없으면 원격에 같은 이름의 브랜치가 있는지 (origin 먼저) */
export async function defaultTarget(git: GitRunner): Promise<string | undefined> {
  const up = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (up.code === 0 && up.stdout.trim()) return up.stdout.trim();
  const branch = await currentBranch(git);
  if (!branch) return undefined;
  const remotes = await listRemotes(git);
  for (const r of [...remotes].sort((a, b) => (a === 'origin' ? -1 : b === 'origin' ? 1 : 0))) {
    const has = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/${r}/${branch}`]);
    if (has.code === 0) return `${r}/${branch}`;
  }
  return undefined;
}

export async function listRemotes(git: GitRunner): Promise<string[]> {
  const r = await git(['remote']);
  return r.code === 0 ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}

/** 비교 대상으로 고를 브랜치들: 원격 브랜치, 로컬 브랜치 */
export async function listBranches(git: GitRunner): Promise<{ remote: string[]; local: string[] }> {
  const out = await ok(git, ['for-each-ref', '--format=%(refname)', 'refs/remotes', 'refs/heads'], '브랜치 목록');
  const remote: string[] = [];
  const local: string[] = [];
  for (const l of out.split('\n')) {
    if (l.startsWith('refs/remotes/')) {
      const s = l.slice('refs/remotes/'.length);
      if (!s.endsWith('/HEAD')) remote.push(s);
    } else if (l.startsWith('refs/heads/')) local.push(l.slice('refs/heads/'.length));
  }
  return { remote, local };
}

/** 비교 대상의 원격만 받아 온다 (작업 폴더 · 내 브랜치는 그대로). 로컬 브랜치가 대상이면 할 일 없음 */
export async function fetchTarget(git: GitRunner, target: string): Promise<string | undefined> {
  const remote = remoteOf(target, await listRemotes(git));
  if (!remote) return undefined;
  await ok(git, ['fetch', '--no-tags', remote], `fetch ${remote}`, 120_000);
  return remote;
}

/** 진행 중인 rebase · merge 등 */
export async function repoState(git: GitRunner): Promise<RepoState | undefined> {
  const r = await git(['rev-parse', '--absolute-git-dir']);
  if (r.code !== 0) return undefined;
  const dir = r.stdout.trim();
  const at = (p: string) => fs.existsSync(path.join(dir, p));
  if (at('rebase-merge') || at('rebase-apply')) return 'rebase';
  if (at('MERGE_HEAD')) return 'merge';
  if (at('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (at('REVERT_HEAD')) return 'revert';
  return undefined;
}

/** 비교 계산. target 은 원격 추적 브랜치(origin/develop) 또는 로컬 브랜치 */
export async function compare(git: GitRunner, target: string, sameBranch: boolean): Promise<Snapshot> {
  const root = await repoRoot(git);
  if (!root) throw new SyncError('git 저장소가 아닙니다');
  const verify = await git(['rev-parse', '--verify', '--quiet', `${target}^{commit}`]);
  if (verify.code !== 0) throw new SyncError(`비교 대상 ${target} 이(가) 없습니다`);
  const branch = await currentBranch(git);
  const baseR = await git(['merge-base', 'HEAD', target]);
  if (baseR.code !== 0) throw new SyncError(`${target} 와(과) 공통 조상이 없습니다`);
  const base = baseR.stdout.trim();

  const [inLog, outLog, inDiff, outDiff, status, mt, state] = await Promise.all([
    ok(git, ['log', LOG_FORMAT, '--date=format:%Y-%m-%d %H:%M', `HEAD..${target}`], '들어올 커밋'),
    ok(git, ['log', LOG_FORMAT, '--date=format:%Y-%m-%d %H:%M', `${target}..HEAD`], '나갈 커밋'),
    ok(git, ['diff', '--name-status', '-z', '-M', base, target], '들어올 파일'),
    ok(git, ['diff', '--name-status', '-z', '-M', base, 'HEAD'], '나갈 파일'),
    ok(git, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], '작업 폴더 상태'),
    git(['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', target]),
    repoState(git),
  ]);
  // merge-tree: 0 충돌 없음, 1 충돌 있음, 그 밖(옛 git 의 사용법 오류 등)은 판정 못 함
  const exact = mt.code === 0 || mt.code === 1;
  const realConflicts = new Set(mt.code === 1 ? parseMergeTree(mt.stdout) : []);

  return build({ root, branch, target, sameBranch, state, exact, realConflicts }, parseLog(inLog), parseLog(outLog), parseNameStatus(inDiff), parseNameStatus(outDiff), parsePorcelain(status));
}

/** git 출력 → 세 묶음 (계산만, 테스트용으로 따로) */
export function build(
  head: { root: string; branch?: string; target: string; sameBranch: boolean; state?: RepoState; exact: boolean; realConflicts: Set<string> },
  inCommits: Commit[],
  outCommits: Commit[],
  inFiles: FileChange[],
  outFiles: FileChange[],
  dirty: FileChange[]
): Snapshot {
  const keys = (f: FileChange) => [f.path, ...(f.oldPath ? [f.oldPath] : [])];
  const outBy = new Map<string, FileChange>();
  for (const f of outFiles) for (const k of keys(f)) outBy.set(k, f);
  const dirtyBy = new Map<string, FileChange>();
  for (const f of dirty) for (const k of keys(f)) dirtyBy.set(k, f);

  const incoming: SyncFile[] = [];
  const conflicts: SyncFile[] = [];
  const taken = new Set<FileChange>();
  for (const f of inFiles) {
    const o = keys(f).map((k) => outBy.get(k)).find(Boolean);
    const d = keys(f).map((k) => dirtyBy.get(k)).find(Boolean);
    const file: SyncFile = { path: f.path, oldPath: f.oldPath, inStatus: f.status };
    const real = keys(f).some((k) => head.realConflicts.has(k));
    if (o || d || real) {
      if (o) {
        file.outStatus = o.status;
        taken.add(o);
      }
      if (d) {
        file.dirtyStatus = d.status;
        taken.add(d);
      }
      file.conflict = real ? 'conflict' : o ? 'auto' : d ? 'dirty' : 'conflict';
      conflicts.push(file);
    } else incoming.push(file);
  }
  // 들어올 쪽 목록에 없는데 git 이 충돌이라고 한 경로 (이름 바꿈 · 지우기 충돌 등)
  for (const p of head.realConflicts) {
    if (!conflicts.some((c) => c.path === p || c.oldPath === p)) {
      const o = outBy.get(p);
      if (o) taken.add(o);
      conflicts.push({ path: p, outStatus: o?.status, conflict: 'conflict' });
    }
  }

  const outgoing = new Map<string, SyncFile>();
  for (const f of outFiles) if (!taken.has(f)) outgoing.set(f.path, { path: f.path, oldPath: f.oldPath, outStatus: f.status });
  for (const f of dirty) {
    if (taken.has(f)) continue;
    const e = outgoing.get(f.path) ?? { path: f.path, oldPath: f.oldPath };
    e.dirtyStatus = f.status;
    outgoing.set(f.path, e);
  }
  const byPath = (a: SyncFile, b: SyncFile) => a.path.localeCompare(b.path);
  const order: Record<ConflictKind, number> = { conflict: 0, dirty: 1, auto: 2 };
  return {
    root: head.root,
    branch: head.branch,
    target: head.target,
    sameBranch: head.sameBranch,
    state: head.state,
    exact: head.exact,
    incoming: { commits: inCommits, files: incoming.sort(byPath) },
    outgoing: { commits: outCommits, files: [...outgoing.values()].sort(byPath) },
    conflicts: conflicts.sort((a, b) => order[a.conflict!] - order[b.conflict!] || byPath(a, b)),
  };
}

/** 폴더(저장소 기준 경로)로 거르기. 빈 값이면 전체 */
export function filterSnapshot(s: Snapshot, folder: string | undefined): Snapshot {
  if (!folder) return s;
  const pre = folder.replace(/\/+$/, '') + '/';
  const inside = (f: SyncFile) => f.path.startsWith(pre) || (f.oldPath?.startsWith(pre) ?? false);
  return {
    ...s,
    incoming: { ...s.incoming, files: s.incoming.files.filter(inside) },
    outgoing: { ...s.outgoing, files: s.outgoing.files.filter(inside) },
    conflicts: s.conflicts.filter(inside),
  };
}

/** 한 커밋에서 바뀐 파일 */
export async function commitFiles(git: GitRunner, hash: string): Promise<FileChange[]> {
  return parseNameStatus(await ok(git, ['diff-tree', '--root', '--no-commit-id', '-r', '-M', '--name-status', '-z', hash], '커밋 파일'));
}

/** ref 시점의 파일 내용. 그 시점에 없으면 빈 글 */
export async function showFile(git: GitRunner, ref: string, file: string): Promise<string> {
  if (!ref) return '';
  const r = await git(['show', `${ref}:${file}`]);
  return r.code === 0 ? r.stdout : '';
}

export type UpdateMode = 'rebase' | 'merge';

export interface UpdateResult {
  ok: boolean;
  /** 충돌로 멈춰 rebase · merge 가 진행 중으로 남음 */
  stopped?: RepoState;
  message: string;
}

/** 받아 둔 비교 대상으로 업데이트. 커밋 안 한 수정은 잠시 치웠다가 다시 올린다(autostash) */
export async function update(git: GitRunner, target: string, mode: UpdateMode): Promise<UpdateResult> {
  const args = mode === 'rebase' ? ['rebase', '--autostash', target] : ['merge', '--autostash', '--no-edit', target];
  const r = await git(args, { timeoutMs: 300_000 });
  const message = (r.stdout + '\n' + r.stderr).trim();
  if (r.code === 0) {
    // autostash 를 다시 올리다 충돌나면 git 은 성공으로 끝내고 stash 에 남겨 둔다
    if (/stash entry is kept|conflicts in the stash|Applying autostash resulted in conflicts/i.test(message)) {
      return { ok: false, message: '업데이트는 됐지만 커밋 안 한 수정을 다시 올리다 충돌이 났습니다. 충돌을 정리하세요 (수정은 git stash 목록에도 남아 있습니다)' };
    }
    return { ok: true, message };
  }
  return { ok: false, stopped: await repoState(git), message };
}

/** 충돌로 멈춘 rebase · merge 취소 */
export async function abort(git: GitRunner, state: RepoState): Promise<void> {
  await ok(git, [state === 'rebase' ? 'rebase' : state === 'merge' ? 'merge' : state, '--abort'], `${state} 취소`);
}
