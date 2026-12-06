import * as fs from 'fs';
import * as path from 'path';
import { Commit, FileChange, GitRunner, LOG_FORMAT, parseLog, parseMergeTree, parseNameStatus, parsePorcelain, remoteOf } from './git';

/**
 * 동기화 비교: 받기(pull) 전에 들어올 변경 · 나갈 변경 · 충돌 예상을 계산한다.
 * fetch 는 따로(fetchTarget) — 비교는 이미 받아 둔 원격 추적 브랜치로만 하고 작업 폴더는 건드리지 않는다.
 * 업데이트는 확인한 그 커밋(targetHash)까지만 받는다 — 확인한 뒤 원격이 더 움직여도 안내한 것보다 많이 받지 않게.
 * vscode 모듈에 의존하지 않는다 (임시 저장소로 단독 테스트).
 */

/** 진행 중인 작업 — 이 상태에서는 업데이트하지 않는다 */
export type RepoState = 'rebase' | 'merge' | 'cherry-pick' | 'revert';

/** 충돌 예상의 종류 */
export type ConflictKind =
  /** git 이 실제로 병합해 보니 충돌 (merge-tree) */
  | 'conflict'
  /** 들어올 새 파일과 이름이 같은 내 추적 안 하는 파일 — git 이 덮어쓰지 않으려고 업데이트를 멈춘다 */
  | 'blocked'
  /** 들어올 변경과 커밋 안 한 수정이 같은 파일 */
  | 'dirty'
  /** 양쪽 커밋이 같은 파일을 고쳤지만 자동 병합됨 */
  | 'auto';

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
  /** 확인할 때의 브랜치 (분리된 HEAD 면 undefined) */
  branch?: string;
  /** 확인할 때의 HEAD 커밋 — 업데이트 직전에 그대로인지 본다 */
  headHash: string;
  /** 비교 대상 (보이는 이름, 예: origin/develop) */
  target: string;
  /** 비교 대상의 전체 이름 (refs/remotes/origin/develop) — 같은 이름의 로컬 브랜치와 헷갈리지 않게 */
  targetRef: string;
  /** 확인할 때의 비교 대상 커밋 — 업데이트는 이 커밋까지만 받는다 */
  targetHash: string;
  /** 비교 대상이 지금 브랜치와 같은 이름의 원격 브랜치인가 (업데이트 방식 기본값이 다르다) */
  sameBranch: boolean;
  incoming: { commits: Commit[]; files: SyncFile[] };
  outgoing: {
    commits: Commit[];
    files: SyncFile[];
    /** 나갈 커밋 중 이미 다른 원격 브랜치에 올라간 것 (rebase 하면 다시 쓰여 강제 push 가 필요해진다) */
    pushed: number;
  };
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

/**
 * 보이는 이름 → 전체 이름. 원격 브랜치를 먼저 본다 (로컬에 `origin/main` 이라는 브랜치가 있어도 원격 것으로).
 * 원격 이름으로 시작하지 않으면 로컬 브랜치
 */
export async function resolveTarget(git: GitRunner, target: string): Promise<string | undefined> {
  const remote = remoteOf(target, await listRemotes(git));
  const order = remote ? [`refs/remotes/${target}`, `refs/heads/${target}`] : [`refs/heads/${target}`, `refs/remotes/${target}`];
  for (const ref of order) {
    const r = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (r.code === 0) return ref;
  }
  return undefined;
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

/** 커밋 안 한 변경 (중첩 저장소 · 폴더 항목은 뺀다 — 비교할 파일이 아님) */
export async function dirtyFiles(git: GitRunner): Promise<FileChange[]> {
  const out = await ok(git, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], '작업 폴더 상태');
  return parsePorcelain(out).filter((f) => !f.path.endsWith('/'));
}

/** 비교 계산. target 은 원격 브랜치(origin/develop) 또는 로컬 브랜치의 보이는 이름 */
export async function compare(git: GitRunner, target: string): Promise<Snapshot> {
  const root = await repoRoot(git);
  if (!root) throw new SyncError('git 저장소가 아닙니다');
  const targetRef = await resolveTarget(git, target);
  if (!targetRef) throw new SyncError(`비교 대상 ${target} 이(가) 없습니다`);
  const [branch, remotes, head] = await Promise.all([currentBranch(git), listRemotes(git), git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])]);
  if (head.code !== 0) throw new SyncError('아직 커밋이 없는 저장소입니다');
  const headHash = head.stdout.trim();
  const targetHash = (await ok(git, ['rev-parse', `${targetRef}^{commit}`], '비교 대상')).trim();
  const baseR = await git(['merge-base', headHash, targetHash]);
  if (baseR.code !== 0) throw new SyncError(`${target} 와(과) 공통 조상이 없습니다`);
  const base = baseR.stdout.trim();
  const remote = targetRef.startsWith('refs/remotes/') ? remoteOf(target, remotes) : undefined;
  const sameBranch = !!branch && !!remote && target === `${remote}/${branch}`;

  const range = (a: string, b: string) => `${a}..${b}`;
  const [inLog, outLog, unpushed, inDiff, outDiff, dirty, mt, state] = await Promise.all([
    ok(git, ['log', LOG_FORMAT, '--date=format:%Y-%m-%d %H:%M', range(headHash, targetHash)], '들어올 커밋'),
    ok(git, ['log', LOG_FORMAT, '--date=format:%Y-%m-%d %H:%M', range(targetHash, headHash)], '나갈 커밋'),
    ok(git, ['rev-list', '--count', range(targetHash, headHash), '--not', '--remotes'], '올리지 않은 커밋'),
    ok(git, ['diff', '--name-status', '-z', '-M', base, targetHash], '들어올 파일'),
    ok(git, ['diff', '--name-status', '-z', '-M', base, headHash], '나갈 파일'),
    dirtyFiles(git),
    git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', headHash, targetHash]),
    repoState(git),
  ]);
  // merge-tree: 0 충돌 없음, 1 충돌 있음, 그 밖(옛 git 의 사용법 오류 등)은 판정 못 함
  const exact = mt.code === 0 || mt.code === 1;
  const realConflicts = new Set(mt.code === 1 ? parseMergeTree(mt.stdout).files : []);
  const outCommits = parseLog(outLog);
  const pushed = Math.max(0, outCommits.length - Number(unpushed.trim() || 0));

  return build(
    { root, branch, headHash, target, targetRef, targetHash, sameBranch, state, exact, realConflicts, pushed },
    parseLog(inLog),
    outCommits,
    parseNameStatus(inDiff),
    parseNameStatus(outDiff),
    dirty
  );
}

/** git 출력 → 세 묶음 (계산만, 테스트용으로 따로) */
export function build(
  head: Omit<Snapshot, 'incoming' | 'outgoing' | 'conflicts'> & { realConflicts: Set<string>; pushed: number },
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
      // 들어올 새 파일 자리에 내 추적 안 하는 파일 → 업데이트가 멈춘다 (git 은 이 파일을 치워 주지 않음)
      const blocked = d?.status === '?' && d.path === f.path;
      file.conflict = blocked ? 'blocked' : real ? 'conflict' : d ? 'dirty' : 'auto';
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
  const order: Record<ConflictKind, number> = { blocked: 0, conflict: 1, dirty: 2, auto: 3 };
  const { realConflicts: _r, pushed, ...rest } = head;
  return {
    ...rest,
    incoming: { commits: inCommits, files: incoming.sort(byPath) },
    outgoing: { commits: outCommits, files: [...outgoing.values()].sort(byPath), pushed },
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

/**
 * ref 시점의 파일 바이트. 그 시점에 없으면 빈 값.
 * 작업 파일과 같은 모양으로 (줄 끝 CRLF 변환 · 필터 적용) — 같은 내용이면 바이트도 같게
 */
export async function showBytes(git: GitRunner, ref: string, file: string): Promise<Buffer> {
  if (!ref) return Buffer.alloc(0);
  const r = await git(['cat-file', '--filters', `${ref}:${file}`]);
  if (r.code === 0) return r.bytes;
  // 부모가 없는 커밋(첫 커밋)의 ^ 등 — 없는 것으로
  return Buffer.alloc(0);
}

/** ref 시점의 파일 내용(UTF-8 로 읽음). 그 시점에 없으면 빈 글 */
export async function showFile(git: GitRunner, ref: string, file: string): Promise<string> {
  return (await showBytes(git, ref, file)).toString('utf8');
}

/**
 * rebase 를 커밋 하나씩 시험한다 (작업 폴더 · 브랜치는 그대로, .git 에 임시 개체만 남음).
 * merge-tree 는 양 끝만 병합해 보므로, 중간 커밋에서 멈추는 경우를 여기서 잡는다.
 * 돌려주는 것: 멈출 커밋과 충돌 파일 / 끝까지 되면 null / 시험 못 함(옛 git · merge 커밋 섞임 · 너무 많음) undefined
 */
export async function predictRebase(git: GitRunner, s: Snapshot, max = 50): Promise<{ commit: Commit; files: string[] } | null | undefined> {
  const commits = [...s.outgoing.commits].reverse(); // 오래된 것부터
  if (!commits.length) return null;
  if (commits.length > max || commits.some((c) => c.merge)) return undefined;
  let cur = s.targetHash;
  // 대상에 이미 들어간 커밋(같은 변경)은 rebase 가 건너뛴다
  const cherry = await git(['cherry', s.targetHash, s.headHash]);
  const applied = new Set(cherry.code === 0 ? cherry.stdout.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim()) : []);
  for (const c of commits) {
    if (applied.has(c.hash)) continue;
    const r = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', `--merge-base=${c.hash}^`, cur, c.hash]);
    if (r.code === 1) return { commit: c, files: parseMergeTree(r.stdout).files };
    if (r.code !== 0) return undefined;
    const tree = parseMergeTree(r.stdout).tree;
    const next = await git(['commit-tree', tree, '-p', cur, '-m', 'devboost rebase 시험'], {});
    if (next.code !== 0) return undefined;
    cur = next.stdout.trim();
  }
  return null;
}

/** 지금 상태가 확인할 때와 같은가 (브랜치 · HEAD). 다르면 그 까닭 */
export async function staleReason(git: GitRunner, s: Snapshot): Promise<string | undefined> {
  const [branch, head] = await Promise.all([currentBranch(git), git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])]);
  if (branch !== s.branch) return `확인한 뒤 브랜치가 바뀌었습니다 (${s.branch ?? '분리된 HEAD'} → ${branch ?? '분리된 HEAD'})`;
  if (head.stdout.trim() !== s.headHash) return '확인한 뒤 커밋이 바뀌었습니다';
  return undefined;
}

/** 들어올 새 파일 자리에 있는 내 추적 안 하는 파일 (지금 상태로 다시 봄) */
export async function blockingUntracked(git: GitRunner, s: Snapshot): Promise<string[]> {
  const added = new Set([...s.incoming.files, ...s.conflicts].filter((f) => f.inStatus === 'A' || f.inStatus === 'R' || f.inStatus === 'C').map((f) => f.path));
  if (!added.size) return [];
  return (await dirtyFiles(git)).filter((f) => f.status === '?' && added.has(f.path)).map((f) => f.path);
}

export type UpdateMode = 'rebase' | 'merge';

export interface UpdateResult {
  ok: boolean;
  /** 충돌로 멈춰 rebase · merge 가 진행 중으로 남음 */
  stopped?: RepoState;
  message: string;
}

const stashCount = async (git: GitRunner) => {
  const r = await git(['stash', 'list']);
  return r.code === 0 ? r.stdout.split('\n').filter(Boolean).length : 0;
};
const unmerged = async (git: GitRunner) => {
  const r = await git(['diff', '--name-only', '--diff-filter=U']);
  return r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
};

/**
 * 확인한 비교 대상 커밋(targetHash)으로 업데이트. 커밋 안 한 수정은 잠시 치웠다가 다시 올린다(autostash).
 * 메시지 글로 판정하지 않는다: 끝난 뒤 진행 중 상태 · 충돌 파일 · stash 가 늘었는지로 본다
 */
export async function update(git: GitRunner, s: Snapshot, mode: UpdateMode): Promise<UpdateResult> {
  const before = await stashCount(git);
  const args =
    mode === 'rebase'
      ? ['rebase', '--autostash', s.targetHash]
      : ['merge', '--autostash', '--no-edit', '-m', `Merge ${s.target}${s.branch ? ` into ${s.branch}` : ''}`, s.targetHash];
  const r = await git(args, { timeoutMs: 300_000 });
  const message = (r.stdout + '\n' + r.stderr).trim();
  const stopped = await repoState(git);
  if (stopped) return { ok: false, stopped, message };
  if (r.code !== 0) return { ok: false, message };
  // autostash 를 다시 올리다 충돌나면 git 은 성공으로 끝내고 stash 에 남겨 둔다
  if ((await unmerged(git)).length || (await stashCount(git)) > before) {
    return { ok: false, message: '업데이트는 됐지만 커밋 안 한 수정을 다시 올리다 충돌이 났습니다. 충돌을 정리하세요 (수정은 git stash 목록에도 남아 있습니다)' };
  }
  return { ok: true, message };
}

/** 충돌로 멈춘 rebase · merge 취소 */
export async function abort(git: GitRunner, state: RepoState): Promise<void> {
  await ok(git, [state, '--abort'], `${state} 취소`);
}
