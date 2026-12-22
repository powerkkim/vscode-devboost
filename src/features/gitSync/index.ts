import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Feature } from '../../core/feature';
import { Commit, FileChange, GitRunner, decodeBytes, gitRunner, isBinary } from './git';
import {
  ConflictKind,
  RepoState,
  Snapshot,
  SyncError,
  SyncFile,
  UpdateMode,
  abort,
  blockingUntracked,
  commitFiles,
  compare,
  currentBranch,
  defaultTarget,
  fetchTarget,
  filterSnapshot,
  listBranches,
  predictRebase,
  repoRoot,
  repoState,
  showBytes,
  staleReason,
  update,
} from './sync';
import { Counts, Dir, Entry, Folder, Layout, MODES, Mode, byMode, count, countText, entries, folderTree } from './tree';

/**
 * Git 동기화: 받기(pull) 전에 원격과 비교한다.
 *  - ↻ 확인: fetch 만 하고 들어올 변경 · 나갈 변경 · 충돌 예상을 소스 제어 사이드바의 "DevBoost 동기화" 에 보여 준다 (작업 폴더는 그대로)
 *    Eclipse Team Synchronize 처럼 파일마다 방향 화살표(← → ⇄)를 붙여 폴더 트리로, 보기(전체 · 들어올 것 · 나갈 것 · 충돌 예상)로 거른다
 *  - 파일을 누르면 내 파일 ↔ 비교 대상을 diff 편집기로
 *  - ⬇ 업데이트: 확인한 내용으로 받는다. 같은 브랜치는 rebase, 다른 브랜치는 merge (설정으로 바꿈). 커밋 안 한 수정은 잠시 치웠다 다시 올림
 * 켜 두기만 해서는 git 을 하나도 돌리지 않는다 — 단추 · 단축키 · 우클릭을 했을 때만.
 */

const VIEW = 'devBoost.gitSync.view';
/** 비교 창에 보여 줄 git 내용 (ref 시점의 파일) */
const CONTENT = 'devboost-git';
/** 동기화 뷰 항목 (상태 글자 · 색을 붙이려고 따로) */
const ITEM = 'devboost-sync';
/** 우클릭 비교에서 이 시간 안에 받은 원격은 다시 받지 않는다 */
const FETCH_REUSE_MS = 60_000;

function cfg() {
  return vscode.workspace.getConfiguration('devBoost.gitSync');
}

const slash = (p: string) => p.replace(/\\/g, '/');
const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const inside = (root: string, file: string) => {
  const rel = path.relative(root, file);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};
const time = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** 저장소 하나의 상태 */
interface Repo {
  root: string;
  git: GitRunner;
  /** 고른 비교 대상 (없으면 같은 브랜치의 원격) */
  chosen?: string;
  snapshot?: Snapshot;
  checkedAt?: Date;
  fetchedAt?: number;
  fetchError?: string;
  error?: string;
  /** 폴더로 거르기 (저장소 기준 경로) */
  folder?: string;
}

/** vscode.git 확장 API 중 여기서 쓰는 부분 */
interface GitApi {
  git: { path: string };
  repositories: { rootUri: vscode.Uri }[];
}

// ───────────────────────── 트리 ─────────────────────────

type Side = 'in' | 'out';

type Node =
  | { kind: 'repo'; repo: Repo }
  | { kind: 'message'; repo: Repo; text: string; description?: string; tip?: string; command?: vscode.Command; icon: string }
  | { kind: 'state'; repo: Repo; state: RepoState }
  | { kind: 'commits'; repo: Repo; side: Side; commits: Commit[]; snap: Snapshot }
  | { kind: 'commit'; repo: Repo; commit: Commit }
  | { kind: 'folder'; repo: Repo; folder: Folder; snap: Snapshot }
  | { kind: 'file'; repo: Repo; dir: Dir; file: SyncFile; snap: Snapshot }
  | { kind: 'commitFile'; repo: Repo; commit: Commit; file: FileChange };

const MODE_NAME: Record<Mode, string> = { all: '전체', in: '들어올 것', out: '나갈 것', conflict: '충돌 예상' };
const MODE_ICON: Record<Mode, string> = { all: 'list-unordered', in: 'arrow-left', out: 'arrow-right', conflict: 'arrow-both' };

function conflictText(f: SyncFile, exact: boolean): string {
  const k: Record<ConflictKind, string> = {
    conflict: '충돌',
    blocked: '업데이트 막힘 — 같은 이름의 내 새 파일(추적 안 함)을 옮기거나 지우세요',
    auto: exact ? '양쪽 수정 · 자동 병합 예상' : '양쪽 수정',
    dirty: '커밋 안 한 수정과 겹침',
  };
  return k[f.conflict!] + (f.dirtyStatus && f.conflict !== 'dirty' && f.conflict !== 'blocked' ? ' · 커밋 안 한 수정도 있음' : '');
}

/** 목록에 보일 상태 글자 */
function letter(dir: Dir, f: SyncFile): string {
  if (dir === 'both') return f.conflict === 'auto' ? 'M' : '!';
  const s = dir === 'in' ? f.inStatus : f.outStatus ?? f.dirtyStatus;
  return s === '?' ? 'U' : s ?? 'M';
}

/** 방향 화살표: ← 들어올 (파랑) · → 나갈 (초록) · ⇄ 양쪽 (충돌이면 빨강, 자동 병합 예상이면 노랑) */
function arrow(dir: Dir, f: SyncFile): vscode.ThemeIcon {
  if (dir === 'in') return new vscode.ThemeIcon('arrow-left', new vscode.ThemeColor('charts.blue'));
  if (dir === 'out') return new vscode.ThemeIcon('arrow-right', new vscode.ThemeColor('charts.green'));
  return new vscode.ThemeIcon('arrow-both', new vscode.ThemeColor(f.conflict === 'auto' ? 'charts.yellow' : 'charts.red'));
}

const STATUS_WORD: Record<string, string> = { M: '수정', A: '추가', D: '삭제', R: '이름 바꿈', C: '복사', T: '종류 바뀜', '?': '새 파일(추적 안 함)' };

class SyncTree implements vscode.TreeDataProvider<Node>, vscode.FileDecorationProvider {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly decoChanged = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.decoChanged.event;
  /** 보기: 전체 · 들어올 것 · 나갈 것 · 충돌 예상 */
  mode: Mode = 'all';
  /** 폴더 트리 · 목록 */
  layout: Layout = 'tree';

  constructor(private readonly repos: () => Repo[]) {}

  refresh() {
    this.changed.fire(undefined);
    this.decoChanged.fire(undefined);
  }

  getChildren(n?: Node): Node[] | Promise<Node[]> {
    if (!n) {
      const list = this.repos().filter((r) => r.snapshot || r.error);
      if (list.length === 1) return this.repoChildren(list[0]);
      return list.map((repo) => ({ kind: 'repo', repo }));
    }
    switch (n.kind) {
      case 'repo':
        return this.repoChildren(n.repo);
      case 'folder':
        return this.level(n.repo, n.snap, n.folder);
      case 'commits':
        return n.commits.map((commit) => ({ kind: 'commit', repo: n.repo, commit }));
      case 'commit':
        return commitFiles(n.repo.git, n.commit.hash)
          .then((files) => files.map((file): Node => ({ kind: 'commitFile', repo: n.repo, commit: n.commit, file })))
          .catch((e) => [{ kind: 'message', repo: n.repo, text: String(e.message ?? e), icon: 'error' }]);
      default:
        return [];
    }
  }

  private level(repo: Repo, snap: Snapshot, at: { folders: Folder[]; files: Entry[] }): Node[] {
    return [
      ...at.folders.map((folder): Node => ({ kind: 'folder', repo, folder, snap })),
      ...at.files.map((e): Node => ({ kind: 'file', repo, dir: e.dir, file: e.file, snap })),
    ];
  }

  private repoChildren(repo: Repo): Node[] {
    const out: Node[] = [];
    if (repo.error) {
      out.push({ kind: 'message', repo, text: repo.error, icon: 'warning', command: { command: 'devBoost.gitSync.chooseTarget', title: '비교 대상 고르기', arguments: [repo.root] } });
      return out;
    }
    const s = filterSnapshot(repo.snapshot!, repo.folder);
    if (repo.fetchError) out.push({ kind: 'message', repo, text: `원격을 받지 못해 전에 받아 둔 것과 비교했습니다`, tip: repo.fetchError, icon: 'cloud-offline' });
    if (repo.folder) out.push({ kind: 'message', repo, text: `폴더 ${repo.folder} 만 보는 중`, icon: 'filter', command: { command: 'devBoost.gitSync.clearFilter', title: '거르기 풀기', arguments: [repo.root] } });
    if (s.state) out.push({ kind: 'state', repo, state: s.state });

    const all = entries(s);
    const c = count(all);
    const commits = s.incoming.commits.length + s.outgoing.commits.length;
    if (!all.length && !commits) {
      out.push({ kind: 'message', repo, text: `${s.target} 과(와) 같습니다`, description: '들어올 것도 나갈 것도 없음', icon: 'check' });
      return out;
    }
    out.push({
      kind: 'message',
      repo,
      text: `들어올 ${c.in} · 나갈 ${c.out} · 충돌 예상 ${c.both}`,
      description: this.mode === 'all' ? '' : `${MODE_NAME[this.mode]}만 보는 중`,
      tip:
        '파일 수 (누르면 보기 고르기: 전체 · 들어올 것 · 나갈 것 · 충돌 예상)\n← 들어올 변경: 원격에만 있음\n→ 나갈 변경: 내 커밋(push 전)과 커밋 안 한 수정\n⇄ 충돌 예상: 양쪽에서 고친 파일' +
        (!s.exact && c.both ? '\n(git 2.38 이상이면 실제로 충돌나는지까지 가림)' : ''),
      icon: this.mode === 'all' ? 'filter' : 'filter-filled',
      command: { command: 'devBoost.gitSync.chooseMode', title: '보기 고르기' },
    });
    if (this.mode !== 'out' && this.mode !== 'conflict' && s.incoming.commits.length) out.push({ kind: 'commits', repo, side: 'in', commits: s.incoming.commits, snap: s });
    if (this.mode !== 'in' && this.mode !== 'conflict' && s.outgoing.commits.length) out.push({ kind: 'commits', repo, side: 'out', commits: s.outgoing.commits, snap: s });

    const shown = byMode(all, this.mode);
    if (!shown.length) {
      if (all.length) out.push({ kind: 'message', repo, text: `${MODE_NAME[this.mode]}에 해당하는 파일이 없습니다`, description: '누르면 전체 보기', icon: 'info', command: { command: 'devBoost.gitSync.chooseMode', title: '전체 보기', arguments: ['all'] } });
      return out;
    }
    if (this.layout === 'list') return out.concat(shown.map((e): Node => ({ kind: 'file', repo, dir: e.dir, file: e.file, snap: s })));
    return out.concat(this.level(repo, s, folderTree(shown)));
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const C = vscode.TreeItemCollapsibleState;
    switch (n.kind) {
      case 'repo': {
        const it = new vscode.TreeItem(path.basename(n.repo.root), C.Expanded);
        it.id = `repo|${n.repo.root}`;
        it.description = describe(n.repo);
        it.iconPath = new vscode.ThemeIcon('repo');
        it.contextValue = 'repo';
        return it;
      }
      case 'message': {
        const it = new vscode.TreeItem(n.text, C.None);
        it.iconPath = new vscode.ThemeIcon(n.icon);
        it.description = n.description;
        it.tooltip = n.tip ?? n.text;
        it.command = n.command;
        return it;
      }
      case 'state': {
        const it = new vscode.TreeItem(`${n.state} 진행 중 — 충돌을 정리하거나 취소하세요`, C.None);
        it.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
        it.contextValue = 'state';
        it.tooltip = '소스 제어의 "병합 변경 사항" 에서 충돌을 정리하고 계속하거나, 오른쪽 단추로 취소(원래대로)';
        it.command = { command: 'workbench.view.scm', title: '소스 제어' };
        return it;
      }
      case 'commits': {
        const it = new vscode.TreeItem(`${n.side === 'in' ? '← 들어올' : '→ 나갈'} 커밋 ${n.commits.length}개`, C.Collapsed);
        it.id = `commits|${n.repo.root}|${n.side}`;
        it.iconPath = new vscode.ThemeIcon('git-commit');
        if (n.side === 'out' && n.snap.outgoing.pushed) {
          it.description = `이미 올린 커밋 ${n.snap.outgoing.pushed}`;
          it.tooltip = `내 커밋 중 ${n.snap.outgoing.pushed}개는 이미 다른 원격 브랜치에 올라가 있습니다 — rebase 하면 다시 쓰여 강제 push 가 필요해집니다`;
        }
        return it;
      }
      case 'commit': {
        const it = new vscode.TreeItem(n.commit.subject, C.Collapsed);
        it.id = `commit|${n.repo.root}|${n.commit.hash}`;
        it.description = `${n.commit.short} · ${n.commit.author} · ${n.commit.date}`;
        it.tooltip = `${n.commit.hash}\n${n.commit.author} · ${n.commit.date}\n\n${n.commit.subject}`;
        it.iconPath = new vscode.ThemeIcon('git-commit');
        return it;
      }
      case 'folder': {
        const it = new vscode.TreeItem(n.folder.label, C.Expanded);
        it.id = `folder|${n.repo.root}|${this.mode}|${n.folder.path}`;
        it.description = countText(n.folder.counts);
        it.iconPath = vscode.ThemeIcon.Folder;
        it.tooltip = `${n.folder.path}\n${countTip(n.folder.counts)}`;
        it.contextValue = 'folder';
        return it;
      }
      case 'file': {
        const f = n.file;
        const it = new vscode.TreeItem(itemUri(n.repo.root, f.path, n.dir, letter(n.dir, f)), C.None);
        it.id = `file|${n.repo.root}|${n.dir}|${f.path}`;
        it.label = path.posix.basename(f.path);
        it.iconPath = arrow(n.dir, f);
        const dir = path.posix.dirname(f.path);
        const extra = n.dir === 'both' ? conflictText(f, n.snap.exact) : n.dir === 'out' && f.dirtyStatus ? (f.outStatus ? '커밋 안 한 수정도 있음' : '커밋 안 함') : '';
        it.description = [this.layout === 'list' && dir !== '.' ? dir : '', extra].filter(Boolean).join(' · ');
        const words = [
          f.inStatus && `← 들어올 변경: ${STATUS_WORD[f.inStatus] ?? f.inStatus}`,
          f.outStatus && `→ 내 커밋 (push 전): ${STATUS_WORD[f.outStatus] ?? f.outStatus}`,
          f.dirtyStatus && `→ 커밋 안 함: ${STATUS_WORD[f.dirtyStatus] ?? f.dirtyStatus}`,
        ].filter(Boolean);
        it.tooltip = `${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}\n${words.join('\n')}${n.dir === 'both' ? `\n⇄ ${conflictText(f, n.snap.exact)}` : ''}\n\n누르면 내 파일 ↔ ${n.snap.target}`;
        it.contextValue = 'file';
        it.command = { command: 'devBoost.gitSync.openDiff', title: '비교', arguments: [n.repo.root, f.path, f.oldPath, n.snap.target] };
        return it;
      }
      case 'commitFile': {
        const f = n.file;
        const it = new vscode.TreeItem(itemUri(n.repo.root, f.path, 'in', f.status), C.None);
        it.label = path.posix.basename(f.path);
        const dir = path.posix.dirname(f.path);
        it.description = dir === '.' ? '' : dir;
        it.tooltip = `${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}\n${STATUS_WORD[f.status] ?? f.status}\n\n누르면 이 커밋에서 바뀐 내용`;
        it.command = { command: 'devBoost.gitSync.openCommitDiff', title: '커밋 비교', arguments: [n.repo.root, n.commit.hash, n.commit.short, f.path, f.oldPath] };
        return it;
      }
    }
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== ITEM) return undefined;
    const ch = new URLSearchParams(uri.query).get('s') ?? 'M';
    const color: Record<string, string> = {
      A: 'gitDecoration.addedResourceForeground',
      D: 'gitDecoration.deletedResourceForeground',
      U: 'gitDecoration.untrackedResourceForeground',
      '!': 'gitDecoration.conflictingResourceForeground',
    };
    return new vscode.FileDecoration(ch, undefined, new vscode.ThemeColor(color[ch] ?? 'gitDecoration.modifiedResourceForeground'));
  }
}

function countTip(c: Counts): string {
  return `들어올 ${c.in} · 나갈 ${c.out} · 충돌 예상 ${c.both}`;
}

/** 목록 항목 주소: 파일 이름으로 아이콘이 붙고, 상태 글자는 FileDecorationProvider 가 붙인다 */
function itemUri(root: string, file: string, group: Dir, status: string): vscode.Uri {
  return vscode.Uri.from({ scheme: ITEM, path: '/' + file, query: new URLSearchParams({ r: root, g: group, s: status }).toString() });
}

/**
 * git 내용 주소: ref 시점의 파일. ref 가 빈 값이면 빈 글 (없는 쪽).
 * v 는 받은 시각 — 다시 확인한 뒤 같은 파일을 열면 VS Code 가 전에 읽은 내용을 쓰지 않게
 */
function contentUri(root: string, ref: string, file: string, v = 0): vscode.Uri {
  return vscode.Uri.from({ scheme: CONTENT, path: '/' + file, query: JSON.stringify({ root, ref, v }) });
}

function describe(repo: Repo): string {
  const s = repo.snapshot;
  if (!s) return '';
  return `${s.branch ?? '(분리된 HEAD)'} ↔ ${s.target}${repo.checkedAt ? ` · ${time(repo.checkedAt)} 확인` : ''}`;
}

// ───────────────────────── 기능 ─────────────────────────

export const gitSync: Feature = {
  id: 'gitSync',
  name: 'Git 동기화',
  switches: ['gitSync.enabled'],
  start(context) {
    const repos = new Map<string, Repo>();
    let gitPath: string | undefined;
    const tree = new SyncTree(() => [...repos.values()]);
    const view = vscode.window.createTreeView(VIEW, { treeDataProvider: tree, showCollapseAll: true });
    const status = vscode.window.createStatusBarItem('devBoost.gitSync.status', vscode.StatusBarAlignment.Left, 9);
    status.name = 'DevBoost Git 동기화';
    status.command = `${VIEW}.focus`;
    const targetKey = (root: string) => `devBoost.gitSync.target:${slash(root).toLowerCase()}`;
    const MODE_KEY = 'devBoost.gitSync.mode';
    const LAYOUT_KEY = 'devBoost.gitSync.layout';
    const savedMode = context.workspaceState.get<Mode>(MODE_KEY, 'all');
    tree.mode = MODES.includes(savedMode) ? savedMode : 'all';
    tree.layout = context.workspaceState.get<Layout>(LAYOUT_KEY, 'tree') === 'list' ? 'list' : 'tree';

    /** 화면 맞추기: 뷰 · 제목 설명 · 상태바 */
    const render = () => {
      tree.refresh();
      const list = [...repos.values()].filter((r) => r.snapshot);
      const one = list.length === 1 ? list[0] : undefined;
      view.description = one ? describe(one) : '';
      void vscode.commands.executeCommand('setContext', 'devBoost.gitSync.filtered', [...repos.values()].some((r) => r.folder));
      void vscode.commands.executeCommand('setContext', 'devBoost.gitSync.mode', tree.mode);
      void vscode.commands.executeCommand('setContext', 'devBoost.gitSync.layout', tree.layout);
      if (!list.length || !cfg().get<boolean>('statusBar', true)) {
        status.hide();
        return;
      }
      const snaps = list.map((r) => filterSnapshot(r.snapshot!, r.folder));
      const sum = (f: (s: Snapshot) => number) => snaps.reduce((a, s) => a + f(s), 0);
      const inc = sum((s) => s.incoming.commits.length);
      const out = sum((s) => s.outgoing.commits.length);
      const cf = sum((s) => s.conflicts.filter((c) => c.conflict !== 'auto').length);
      status.text = `$(git-compare) ↓${inc} ↑${out}${cf ? ` ⚠${cf}` : ''}`;
      const tip = new vscode.MarkdownString(undefined, true);
      tip.appendMarkdown('**DevBoost 동기화** — 누르면 목록 (마지막 확인 기준, 자동으로 다시 받지 않음)\n\n');
      for (const r of list) {
        const s = filterSnapshot(r.snapshot!, r.folder);
        tip.appendMarkdown(`- ${list.length > 1 ? `${path.basename(r.root)}: ` : ''}${describe(r)} — 들어올 커밋 ${s.incoming.commits.length}, 나갈 커밋 ${s.outgoing.commits.length}, 충돌 예상 ${s.conflicts.length}\n`);
      }
      status.tooltip = tip;
      status.show();
    };

    /** 저장소 찾기: vscode.git 이 연 저장소들, 없으면 작업 영역 폴더마다 git 에 묻기 */
    const discover = async (): Promise<Repo[]> => {
      const roots: string[] = [];
      try {
        const ext = vscode.extensions.getExtension<{ getAPI(v: 1): GitApi }>('vscode.git');
        if (ext) {
          const api = (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
          gitPath ??= api.git.path;
          roots.push(...api.repositories.map((r) => r.rootUri.fsPath));
        }
      } catch {
        // git 확장을 꺼 둔 경우 → 아래
      }
      gitPath ??= 'git';
      if (!roots.length) {
        for (const f of vscode.workspace.workspaceFolders ?? []) {
          const root = await repoRoot(gitRunner(gitPath, f.uri.fsPath));
          if (root && !roots.some((r) => same(r, root))) roots.push(root);
        }
      }
      for (const root of roots) addRepo(root);
      return [...repos.values()];
    };

    const addRepo = (root: string): Repo => {
      root = path.normalize(root);
      const found = [...repos.values()].find((r) => same(r.root, root));
      if (found) return found;
      const repo: Repo = { root, git: gitRunner(gitPath ?? 'git', root), chosen: context.workspaceState.get<string>(targetKey(root)) };
      repos.set(root, repo);
      return repo;
    };

    /** 파일이 든 저장소 (가장 안쪽) */
    /** 파일이 든 저장소 — 그 파일 폴더에서 git 에 묻는다 (vscode.git 이 열지 않은 중첩 저장소도 맞게) */
    const repoOf = async (file: string): Promise<Repo | undefined> => {
      await discover();
      const dir = await fs.promises.stat(file).then((st) => (st.isDirectory() ? file : path.dirname(file))).catch(() => path.dirname(file));
      const root = await repoRoot(gitRunner(gitPath ?? 'git', dir));
      return root ? addRepo(root) : undefined;
    };

    /** 비교 대상: 고른 것, 없으면 같은 브랜치의 원격 */
    const targetOf = async (repo: Repo): Promise<{ target?: string }> => ({ target: repo.chosen ?? (await defaultTarget(repo.git)) });

    /** 원격 받기 (실패해도 계속 — 전에 받아 둔 것으로 비교) */
    const fetch = async (repo: Repo, target: string, reuse = false) => {
      if (reuse && repo.fetchedAt && Date.now() - repo.fetchedAt < FETCH_REUSE_MS) return;
      try {
        await fetchTarget(repo.git, target);
        repo.fetchError = undefined;
        repo.fetchedAt = Date.now();
      } catch (e) {
        repo.fetchError = e instanceof Error ? e.message : String(e);
      }
    };

    /** 한 저장소: fetch → 비교 */
    const checkRepo = async (repo: Repo) => {
      repo.error = undefined;
      try {
        const { target } = await targetOf(repo);
        if (!target) {
          const branch = await currentBranch(repo.git);
          repo.snapshot = undefined;
          repo.error = branch ? `${branch} 의 원격 브랜치가 없습니다 (push 전) — 눌러서 비교 대상 고르기` : '분리된 HEAD — 눌러서 비교 대상 고르기';
          return;
        }
        await fetch(repo, target);
        repo.snapshot = await compare(repo.git, target);
        repo.checkedAt = new Date();
      } catch (e) {
        repo.snapshot = undefined;
        repo.error = e instanceof SyncError ? e.message : `확인 실패: ${e}`;
      }
    };

    /** ↻ 확인 — 저장소들을 받아 비교하고 목록을 연다. only: 그 저장소만 */
    const check = async (only?: Repo) => {
      const list = only ? [only] : await discover();
      if (!list.length) {
        void vscode.window.showInformationMessage('DevBoost: 열린 폴더에 git 저장소가 없습니다.');
        return;
      }
      await vscode.window.withProgress({ location: { viewId: VIEW }, title: '원격 확인' }, () =>
        vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: '$(sync~spin) DevBoost: 원격 확인 중' }, () => Promise.all(list.map(checkRepo)))
      );
      render();
      await vscode.commands.executeCommand(`${VIEW}.focus`);
    };

    /** 명령 인자 → 저장소. 없으면 하나일 때 그것, 여럿이면 고르게 */
    const pickRepo = async (arg?: unknown): Promise<Repo | undefined> => {
      if (typeof arg === 'string') return [...repos.values()].find((r) => same(r.root, arg)) ?? addRepo(arg);
      if (arg && typeof arg === 'object' && 'kind' in arg && (arg as Node).kind === 'repo') return (arg as unknown as { repo: Repo }).repo;
      const list = await discover();
      if (list.length <= 1) return list[0];
      const active = vscode.window.activeTextEditor?.document.uri;
      const pick = await vscode.window.showQuickPick(
        list.map((r) => ({ label: path.basename(r.root), description: r.root, picked: !!active && inside(r.root, active.fsPath), repo: r })),
        { title: 'DevBoost: 저장소 고르기' }
      );
      return pick?.repo;
    };

    /** 비교 창 열기: 내 작업 파일 ↔ 비교 대상의 같은 파일 */
    const openDiff = async (root: string, file: string, oldPath: string | undefined, target: string) => {
      const mineFile = [file, oldPath].filter((p): p is string => !!p).map((p) => path.join(root, p)).find((p) => fs.existsSync(p));
      const repo = [...repos.values()].find((r) => same(r.root, root)) ?? addRepo(root);
      const theirs = await showBytes(repo.git, target, file);
      const mine = mineFile ? await fs.promises.readFile(mineFile).catch(() => Buffer.alloc(0)) : Buffer.alloc(0);
      if (isBinary(theirs) || isBinary(mine)) {
        void vscode.window.showInformationMessage(`DevBoost: ${path.posix.basename(file)} 은(는) 바이너리 파일이라 비교 창을 열지 않습니다${mine.equals(theirs) ? ' (원격과 같음)' : ' (원격과 다름)'}.`);
        return;
      }
      const v = [...repos.values()].find((r) => same(r.root, root))?.fetchedAt ?? 0;
      const left = mineFile ? vscode.Uri.file(mineFile) : contentUri(root, '', file);
      const right = contentUri(root, target, file, v);
      const title = `${path.posix.basename(file)} — 내 파일 ↔ ${target}`;
      await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
    };

    /** 우클릭 · Ctrl+Alt+D: 파일 하나를 원격과 비교 */
    const compareFile = async (arg?: unknown) => {
      const uri =
        arg instanceof vscode.Uri ? arg : (arg as { resourceUri?: vscode.Uri } | undefined)?.resourceUri ?? vscode.window.activeTextEditor?.document.uri;
      if (!uri || uri.scheme !== 'file') {
        void vscode.window.showInformationMessage('DevBoost: 비교할 파일을 열거나 골라 주세요.');
        return;
      }
      const repo = await repoOf(uri.fsPath);
      if (!repo) {
        void vscode.window.showInformationMessage('DevBoost: git 저장소 안의 파일이 아닙니다.');
        return;
      }
      const { target } = await targetOf(repo);
      if (!target) {
        const pick = await vscode.window.showWarningMessage('DevBoost: 이 브랜치의 원격 브랜치가 없습니다 (push 전).', '비교 대상 고르기');
        if (pick) await chooseTarget(repo.root);
        return;
      }
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: '$(sync~spin) DevBoost: 원격 확인 중' }, () => fetch(repo, target, true));
      if (repo.fetchError) void vscode.window.showWarningMessage(`DevBoost: 원격을 받지 못해 전에 받아 둔 ${target} 과(와) 비교합니다.`);
      const rel = slash(path.relative(repo.root, uri.fsPath));
      const theirs = await showBytes(repo.git, target, rel);
      const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && same(d.uri.fsPath, uri.fsPath));
      // 저장 안 한 편집이 있으면 화면의 글로, 아니면 바이트로 견준다 (줄 끝 · 인코딩이 같으면 같게)
      const sameAsRemote =
        open?.isDirty
          ? open.getText() === decode(repo.root, rel, theirs)
          : await fs.promises.readFile(uri.fsPath).then((b) => b.equals(theirs)).catch(() => theirs.length === 0);
      if (sameAsRemote) {
        void vscode.window.showInformationMessage(`DevBoost: ${path.basename(uri.fsPath)} 은(는) ${target} 과(와) 같습니다.`);
        return;
      }
      await openDiff(repo.root, rel, undefined, target);
    };

    /** 탐색기 폴더 우클릭: 그 폴더 아래만 보이게 거르고 확인 */
    const checkFolder = async (arg?: unknown) => {
      const uri = arg instanceof vscode.Uri ? arg : undefined;
      if (!uri) return check();
      const repo = await repoOf(uri.fsPath);
      if (!repo) {
        // 저장소 여럿을 담은 폴더 (작업 영역 폴더 등): 그 안의 저장소들을 확인
        const under = [...repos.values()].filter((r) => inside(uri.fsPath, r.root));
        if (!under.length) {
          void vscode.window.showInformationMessage('DevBoost: git 저장소 안의 폴더가 아닙니다.');
          return;
        }
        for (const r of under) r.folder = undefined;
        await vscode.window.withProgress({ location: { viewId: VIEW }, title: '원격 확인' }, () => Promise.all(under.map(checkRepo)));
        render();
        await vscode.commands.executeCommand(`${VIEW}.focus`);
        return;
      }
      const rel = slash(path.relative(repo.root, uri.fsPath));
      repo.folder = rel && rel !== '.' ? rel : undefined;
      await check(repo);
    };

    /** 비교 대상 고르기: 같은 브랜치의 원격(기본) · 원격 브랜치 · 로컬 브랜치 */
    const chooseTarget = async (arg?: unknown) => {
      const repo = await pickRepo(arg);
      if (!repo) return;
      const [def, branches, branch] = await Promise.all([defaultTarget(repo.git), listBranches(repo.git).catch(() => ({ remote: [], local: [] })), currentBranch(repo.git)]);
      type Item = vscode.QuickPickItem & { value?: string | null };
      const items: Item[] = [
        { label: '$(home) 같은 브랜치의 원격', description: def ?? '(없음 — push 전 브랜치)', detail: '기본값', value: null },
        { label: '원격 브랜치', kind: vscode.QuickPickItemKind.Separator },
        ...branches.remote.map((b) => ({ label: `$(cloud) ${b}`, value: b, description: b === repo.chosen ? '지금 비교 중' : undefined })),
        { label: '로컬 브랜치', kind: vscode.QuickPickItemKind.Separator },
        ...branches.local.filter((b) => b !== branch).map((b) => ({ label: `$(git-branch) ${b}`, value: b, description: b === repo.chosen ? '지금 비교 중' : undefined })),
      ];
      const pick = await vscode.window.showQuickPick(items, { title: `DevBoost: 비교 대상 — ${branch ?? 'HEAD'} 와(과) 비교할 브랜치`, matchOnDescription: true });
      if (!pick || pick.value === undefined) return;
      repo.chosen = pick.value ?? undefined;
      await context.workspaceState.update(targetKey(repo.root), repo.chosen);
      await check(repo);
    };

    /** 보기 고르기: 전체 · 들어올 것 · 나갈 것 · 충돌 예상 (git 은 돌리지 않고 확인한 목록만 거른다) */
    const chooseMode = async (arg?: unknown) => {
      let mode = typeof arg === 'string' && MODES.includes(arg as Mode) ? (arg as Mode) : undefined;
      if (!mode) {
        const c: Counts = { in: 0, out: 0, both: 0 };
        for (const r of repos.values()) {
          if (!r.snapshot) continue;
          const n = count(entries(filterSnapshot(r.snapshot, r.folder)));
          c.in += n.in;
          c.out += n.out;
          c.both += n.both;
        }
        const num: Record<Mode, string> = {
          all: `파일 ${c.in + c.out + c.both}`,
          in: `파일 ${c.in + c.both} (충돌 예상 ${c.both} 포함)`,
          out: `파일 ${c.out + c.both} (충돌 예상 ${c.both} 포함)`,
          conflict: `파일 ${c.both}`,
        };
        const detail: Record<Mode, string> = {
          all: '들어올 변경 · 나갈 변경 · 충돌 예상을 모두',
          in: '원격에만 있는 변경 — 받으면 내 파일이 바뀌는 것',
          out: '내 커밋(push 전)과 커밋 안 한 수정',
          conflict: '양쪽에서 고친 파일만',
        };
        const pick = await vscode.window.showQuickPick(
          MODES.map((m) => ({ label: `$(${MODE_ICON[m]}) ${MODE_NAME[m]}`, description: `${num[m]}${m === tree.mode ? ' · 지금 보기' : ''}`, detail: detail[m], mode: m })),
          { title: 'DevBoost 동기화: 보기 고르기' }
        );
        mode = pick?.mode;
      }
      if (!mode || mode === tree.mode) return;
      tree.mode = mode;
      await context.workspaceState.update(MODE_KEY, mode);
      render();
    };

    const setLayout = async (layout: Layout) => {
      if (tree.layout === layout) return;
      tree.layout = layout;
      await context.workspaceState.update(LAYOUT_KEY, layout);
      render();
    };

    /** ⬇ 업데이트 — 확인한 비교 대상 커밋으로 받는다 (두 번 눌러도 한 번만) */
    let updating = false;
    const doUpdate = async (arg?: unknown) => {
      if (updating) {
        void vscode.window.showInformationMessage('DevBoost: 업데이트가 이미 진행 중입니다.');
        return;
      }
      updating = true;
      try {
        await runUpdate(arg);
      } finally {
        updating = false;
      }
    };

    const runUpdate = async (arg?: unknown) => {
      const repo = await pickRepo(arg);
      if (!repo) return;
      if (!repo.snapshot) await check(repo);
      const s = repo.snapshot;
      if (!s) return;
      const state = await repoState(repo.git);
      if (state) {
        void vscode.window.showWarningMessage(`DevBoost: ${state} 이(가) 진행 중입니다. 충돌을 정리해 끝내거나 취소한 뒤 업데이트하세요.`);
        return;
      }
      if (!s.branch) {
        void vscode.window.showWarningMessage('DevBoost: 분리된 HEAD 에서는 업데이트하지 않습니다. 브랜치로 바꾼 뒤 하세요.');
        return;
      }
      // 확인한 뒤 브랜치를 바꾸거나 커밋했으면, 그때의 안내로 받지 않는다
      const stale = await staleReason(repo.git, s);
      if (stale) {
        await recompare(repo);
        void vscode.window.showWarningMessage(`DevBoost: ${stale}. 목록을 다시 계산했으니 확인하고 다시 업데이트하세요.`);
        return;
      }
      if (!s.incoming.commits.length) {
        void vscode.window.showInformationMessage(`DevBoost: ${s.target} 에서 받을 커밋이 없습니다 (${repo.checkedAt ? time(repo.checkedAt) : ''} 확인 기준).`);
        return;
      }
      const blocked = await blockingUntracked(repo.git, s);
      if (blocked.length) {
        void vscode.window.showWarningMessage(
          `DevBoost: 원격에서 새로 들어올 파일과 이름이 같은 내 새 파일(추적 안 함)이 있어 업데이트할 수 없습니다. 옮기거나 지운 뒤 하세요: ${blocked.slice(0, 5).join(', ')}${blocked.length > 5 ? ` 외 ${blocked.length - 5}개` : ''}`
        );
        return;
      }

      const out = s.outgoing.commits.length;
      const merges = s.outgoing.commits.filter((c) => c.merge).length;
      // 이미 다른 원격에 올린 내 커밋이 있으면 rebase 가 그것을 다시 쓰므로 merge 를 기본으로
      let preferred: UpdateMode = s.sameBranch ? cfg().get<UpdateMode>('sameBranchUpdate', 'rebase') ?? 'rebase' : cfg().get<UpdateMode>('otherBranchUpdate', 'merge') ?? 'merge';
      if (s.outgoing.pushed && preferred === 'rebase') preferred = 'merge';
      const other: UpdateMode = preferred === 'rebase' ? 'merge' : 'rebase';
      const dirty = (await repoChanges(repo)).length;
      const rebaseTrial = out ? await predictRebase(repo.git, s).catch(() => undefined) : null;
      const realConflicts = s.conflicts.filter((c) => c.conflict === 'conflict').length;
      const lines = [
        `${s.branch} 에 ${s.target} 의 커밋 ${s.incoming.commits.length}개를 받습니다 (${repo.checkedAt ? time(repo.checkedAt) : ''} 확인한 내용까지만).`,
        out ? `rebase: 내 커밋 ${out}개를 받은 커밋 위로 옮깁니다 (한 줄 이력). merge: 합치는 merge 커밋이 생깁니다.` : '',
        s.outgoing.pushed ? `⚠ 내 커밋 중 ${s.outgoing.pushed}개는 이미 다른 원격 브랜치에 올라가 있습니다 — rebase 하면 다시 쓰여 강제 push 가 필요해지므로 merge 를 권합니다.` : '',
        merges ? `⚠ 내 커밋에 merge 커밋 ${merges}개가 있습니다 — rebase 하면 한 줄로 펴집니다.` : '',
        dirty ? `커밋 안 한 수정 ${dirty}개는 잠시 치웠다가 다시 올립니다.` : '',
        realConflicts ? `⚠ 충돌 예상 ${realConflicts}개 — 멈추면 정리하거나 취소할 수 있습니다.` : '',
        rebaseTrial ? `⚠ rebase 시험: 내 커밋 "${rebaseTrial.commit.subject}" 를 옮길 때 충돌 (${rebaseTrial.files.slice(0, 3).join(', ')}${rebaseTrial.files.length > 3 ? ' …' : ''}).` : '',
        rebaseTrial === null && out && !realConflicts ? 'rebase 시험: 내 커밋을 하나씩 옮겨 봤고 충돌이 없습니다.' : '',
        s.conflicts.some((c) => c.conflict === 'dirty') ? `⚠ 커밋 안 한 수정과 겹치는 파일 ${s.conflicts.filter((c) => c.conflict === 'dirty').length}개 — 다시 올릴 때 충돌날 수 있습니다.` : '',
      ].filter(Boolean);
      const label = (m: UpdateMode) => (m === 'rebase' ? 'rebase 로 받기' : 'merge 로 받기');
      const choice = await vscode.window.showWarningMessage('DevBoost: 업데이트', { modal: true, detail: lines.join('\n') }, label(preferred), label(other));
      if (!choice) return;
      const mode: UpdateMode = choice === label('rebase') ? 'rebase' : 'merge';
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `DevBoost: ${mode} 로 받는 중…` }, () => update(repo.git, s, mode));
      await recompare(repo);
      if (r.ok) {
        void vscode.window.showInformationMessage(`DevBoost: ${s.target} 의 커밋 ${s.incoming.commits.length}개를 ${mode} 로 받았습니다.`);
        return;
      }
      if (r.stopped) {
        const pick = await vscode.window.showErrorMessage(
          `DevBoost: 충돌로 ${r.stopped} 이(가) 멈췄습니다. 소스 제어에서 충돌을 정리해 계속하거나, 취소하면 받기 전으로 돌아갑니다.${dirty ? ' 커밋 안 한 수정은 잠시 치워져 있고, 끝내거나 취소하면 돌아옵니다.' : ''}`,
          '소스 제어 열기',
          '취소(원래대로)'
        );
        if (pick === '소스 제어 열기') await vscode.commands.executeCommand('workbench.view.scm');
        if (pick === '취소(원래대로)') await abortState(repo.root);
        return;
      }
      void vscode.window.showErrorMessage(`DevBoost: 업데이트 실패 — ${r.message.split('\n').slice(-3).join(' ')}`);
    };

    /** 커밋 안 한 변경 (업데이트 안내용) */
    const repoChanges = async (repo: Repo) => {
      const r = await repo.git(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=no']);
      return r.code === 0 ? r.stdout.split('\0').filter((x) => x.length > 3) : [];
    };

    /** 받지 않고 다시 비교 (업데이트 · 취소 뒤) */
    const recompare = async (repo: Repo) => {
      try {
        const { target } = await targetOf(repo);
        if (target) repo.snapshot = await compare(repo.git, target);
        repo.checkedAt = new Date();
      } catch (e) {
        repo.error = e instanceof SyncError ? e.message : String(e);
      }
      render();
    };

    const abortState = async (arg?: unknown) => {
      const repo = await pickRepo(arg && typeof arg === 'object' && 'repo' in arg ? (arg as { repo: Repo }).repo.root : arg);
      if (!repo) return;
      const state = await repoState(repo.git);
      if (!state) {
        await recompare(repo);
        return;
      }
      const ok = await vscode.window.showWarningMessage(`DevBoost: ${state} 을(를) 취소하고 받기 전으로 돌아갈까요? 정리하던 충돌 내용은 사라집니다.`, { modal: true }, '취소하고 돌아가기');
      if (!ok) return;
      try {
        await abort(repo.git, state);
        void vscode.window.showInformationMessage(`DevBoost: ${state} 을(를) 취소했습니다.`);
      } catch (e) {
        void vscode.window.showErrorMessage(`DevBoost: ${e instanceof Error ? e.message : e}`);
      }
      await recompare(repo);
    };

    /** 저장소 파일의 바이트 → 글. 그 파일을 VS Code 가 여는 인코딩으로 (열려 있으면 그 문서의 인코딩, 아니면 files.encoding) */
    const decode = (root: string, file: string, bytes: Uint8Array): string => {
      const uri = vscode.Uri.file(path.join(root, file));
      const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && same(d.uri.fsPath, uri.fsPath)) as (vscode.TextDocument & { encoding?: string }) | undefined;
      const filesCfg = vscode.workspace.getConfiguration('files', uri);
      return decodeBytes(bytes, open?.encoding ?? filesCfg.get<string>('encoding', 'utf8'), filesCfg.get<boolean>('autoGuessEncoding', false));
    };

    const content: vscode.TextDocumentContentProvider = {
      provideTextDocumentContent: async (uri) => {
        const { root, ref } = JSON.parse(uri.query) as { root: string; ref: string };
        const repo = [...repos.values()].find((r) => same(r.root, root)) ?? addRepo(root);
        const file = uri.path.replace(/^\//, '');
        const bytes = await showBytes(repo.git, ref, file);
        return isBinary(bytes) ? '(바이너리 파일)' : decode(root, file, bytes);
      },
    };

    render();
    return [
      view,
      status,
      vscode.window.registerFileDecorationProvider(tree),
      vscode.workspace.registerTextDocumentContentProvider(CONTENT, content),
      vscode.commands.registerCommand('devBoost.gitSync.check', () => check()),
      vscode.commands.registerCommand('devBoost.gitSync.update', doUpdate),
      vscode.commands.registerCommand('devBoost.gitSync.chooseTarget', chooseTarget),
      vscode.commands.registerCommand('devBoost.gitSync.compareFile', compareFile),
      vscode.commands.registerCommand('devBoost.gitSync.checkFolder', checkFolder),
      vscode.commands.registerCommand('devBoost.gitSync.clearFilter', async (root?: string) => {
        for (const r of repos.values()) if (!root || same(r.root, root)) r.folder = undefined;
        render();
      }),
      vscode.commands.registerCommand('devBoost.gitSync.abort', abortState),
      vscode.commands.registerCommand('devBoost.gitSync.chooseMode', chooseMode),
      vscode.commands.registerCommand('devBoost.gitSync.chooseModeActive', chooseMode),
      vscode.commands.registerCommand('devBoost.gitSync.viewAsTree', () => setLayout('tree')),
      vscode.commands.registerCommand('devBoost.gitSync.viewAsList', () => setLayout('list')),
      vscode.commands.registerCommand('devBoost.gitSync.openFile', (n?: Node) => {
        if (n?.kind === 'file') void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(n.repo.root, n.file.path)));
      }),
      vscode.commands.registerCommand('devBoost.gitSync.openDiff', openDiff),
      vscode.commands.registerCommand('devBoost.gitSync.openCommitDiff', async (root: string, hash: string, short: string, file: string, oldPath?: string) => {
        const left = contentUri(root, `${hash}^`, oldPath ?? file);
        const right = contentUri(root, hash, file);
        await vscode.commands.executeCommand('vscode.diff', left, right, `${path.posix.basename(file)} — 커밋 ${short}`, { preview: true });
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('devBoost.gitSync.statusBar')) render();
      }),
    ];
  },
};
