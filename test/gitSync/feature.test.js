// Git 동기화 기능(뷰 · 명령)을 가짜 vscode 로 켜고, 실제 git 저장소로 확인 → 목록 → 비교 → 업데이트를 돌려 본다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createVscodeStub, installVscodeStub } = require('../vscodeStub');

const ROOT = path.join(__dirname, '..', '..');
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_CONFIG_NOSYSTEM: '1' };
const sh = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (dir, f, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), text);
};

function repos(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devboost-gitsync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, 'remote.git');
  sh(dir, 'init', '--bare', remote);
  const me = path.join(dir, 'me');
  const other = path.join(dir, 'other');
  sh(dir, 'clone', remote, other);
  for (const d of [other]) (sh(d, 'config', 'user.name', 't'), sh(d, 'config', 'user.email', 't@x'));
  write(other, 'a.txt', 'a\n');
  write(other, 'src/b.txt', 'b\n');
  write(other, 'src/c.txt', 'c\n');
  sh(other, 'add', '.');
  sh(other, 'commit', '-m', 'init');
  sh(other, 'push', 'origin', 'HEAD:main');
  sh(dir, 'clone', remote, me);
  sh(me, 'config', 'user.name', 't');
  sh(me, 'config', 'user.email', 't@x');
  return { me, other };
}

function start(t, workspaceRoot, answers = {}) {
  const { vscode, state, Uri } = createVscodeStub(ROOT);
  class U extends Uri {
    static from(c) {
      const u = new U(c.path);
      u.scheme = c.scheme;
      u.query = c.query ?? '';
      return u;
    }
    static file(p) {
      return new U(p);
    }
  }
  class TreeItem {
    constructor(a, collapsibleState) {
      if (typeof a === 'string') this.label = a;
      else this.resourceUri = a;
      this.collapsibleState = collapsibleState;
    }
  }
  const ui = { provider: undefined, content: undefined, deco: undefined, executed: [], infos: [], status: {} };
  Object.assign(vscode, {
    Uri: U,
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    FileDecoration: class { constructor(badge, tooltip, color) { Object.assign(this, { badge, tooltip, color }); } },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },
  });
  vscode.workspace.workspaceFolders = [{ uri: U.file(workspaceRoot) }];
  vscode.workspace.registerTextDocumentContentProvider = (_s, p) => ((ui.content = p), { dispose() {} });
  vscode.window.createTreeView = (_id, o) => ((ui.provider = o.treeDataProvider), { dispose() {} });
  vscode.window.registerFileDecorationProvider = (p) => ((ui.deco = p), { dispose() {} });
  vscode.window.createStatusBarItem = () => Object.assign(ui.status, { show() { ui.status.visible = true; }, hide() { ui.status.visible = false; }, dispose() {} });
  vscode.window.showInformationMessage = (m) => (ui.infos.push(String(m)), Promise.resolve(undefined));
  vscode.window.showWarningMessage = (m, ...rest) => (state.warnings.push(String(m)), Promise.resolve(answers[m] ?? (typeof rest[0] === 'object' ? answers.modal : undefined)));
  vscode.commands.executeCommand = async (...a) => (ui.executed.push(a), undefined);
  const restore = installVscodeStub(vscode);
  // 컴파일된 모듈을 새로 읽는다 (가짜 vscode 로)
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}out${path.sep}`)) delete require.cache[k];
  const { gitSync } = require(path.join(ROOT, 'out', 'features', 'gitSync', 'index.js'));
  const memento = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, v) => void m.set(k, v), keys: () => [...m.keys()] }; };
  const subs = gitSync.start({ subscriptions: [], workspaceState: memento(), globalState: memento() });
  t.after(() => (subs.forEach((d) => d.dispose()), restore()));
  const cmd = (id, ...a) => state.commands.get(id)(...a);
  /** 트리를 글로 (펼친 것만, 커밋 노드는 펼치지 않음) */
  const dump = async (n, depth = 0) => {
    const out = [];
    for (const c of await ui.provider.getChildren(n)) {
      const it = ui.provider.getTreeItem(c);
      const badge = it.resourceUri ? ui.deco.provideFileDecoration(it.resourceUri)?.badge + ' ' : '';
      out.push(`${'  '.repeat(depth)}${badge}${it.label}${it.description ? ` [${it.description}]` : ''}`);
      if (it.collapsibleState === 2) out.push(...(await dump(c, depth + 1)));
    }
    return out;
  };
  return { vscode, state, ui, cmd, dump, U };
}

test('확인 → 목록(들어올 · 나갈 · 충돌 예상) → 파일 비교 → 업데이트(rebase)', async (t) => {
  const { me, other } = repos(t);
  write(other, 'a.txt', 'a other\n');
  write(other, 'src/b.txt', 'b other\n');
  write(other, 'src/new.txt', 'new\n');
  sh(other, 'add', '.');
  sh(other, 'commit', '-m', '동료 작업');
  sh(other, 'push', 'origin', 'HEAD:main');
  write(me, 'src/c.txt', 'c mine\n');
  sh(me, 'commit', '-am', '내 작업');
  write(me, 'a.txt', 'a dirty\n');

  const { ui, cmd, dump, state, U } = start(t, me, { modal: 'rebase 로 받기' });
  assert.deepStrictEqual(await ui.provider.getChildren(), [], '확인 전에는 비어 있음 (안내 글이 보임)');
  await cmd('devBoost.gitSync.check');
  assert.deepStrictEqual(state.errors, []);
  assert.deepStrictEqual(await dump(), [
    '들어올 2 · 나갈 1 · 충돌 예상 1',
    '← 들어올 커밋 1개',
    '→ 나갈 커밋 1개',
    'src [↓2 ↑1]',
    '  M b.txt',
    '  M c.txt',
    '  A new.txt',
    '! a.txt [커밋 안 한 수정과 겹침]',
  ]);
  assert.strictEqual(ui.status.text, '$(git-compare) ↓1 ↑1 ⚠1');
  assert.ok(ui.executed.some((a) => a[0] === 'devBoost.gitSync.view.focus'), '목록을 연다');
  assert.strictEqual(sh(me, 'show', 'HEAD:a.txt'), 'a\n', '확인만으로는 받지 않음');

  // 방향 화살표: ← 들어올 · → 나갈 · ⇄ 양쪽
  const top = await ui.provider.getChildren();
  const srcFolder = top.find((n) => n.kind === 'folder');
  const inSrc = await ui.provider.getChildren(srcFolder);
  const icons = [...inSrc, top.at(-1)].map((n) => ui.provider.getTreeItem(n).iconPath.id);
  assert.deepStrictEqual(icons, ['arrow-left', 'arrow-right', 'arrow-left', 'arrow-both']);

  // 보기: 들어올 것 (양쪽에서 고친 파일 포함) · 나갈 것 · 충돌 예상 — git 을 다시 돌리지 않음
  await cmd('devBoost.gitSync.chooseMode', 'in');
  assert.deepStrictEqual(await dump(), ['들어올 2 · 나갈 1 · 충돌 예상 1 [들어올 것만 보는 중]', '← 들어올 커밋 1개', 'src [↓2]', '  M b.txt', '  A new.txt', '! a.txt [커밋 안 한 수정과 겹침]']);
  await cmd('devBoost.gitSync.chooseMode', 'out');
  assert.deepStrictEqual(await dump(), ['들어올 2 · 나갈 1 · 충돌 예상 1 [나갈 것만 보는 중]', '→ 나갈 커밋 1개', 'src [↑1]', '  M c.txt', '! a.txt [커밋 안 한 수정과 겹침]']);
  await cmd('devBoost.gitSync.chooseMode', 'conflict');
  assert.deepStrictEqual(await dump(), ['들어올 2 · 나갈 1 · 충돌 예상 1 [충돌 예상만 보는 중]', '! a.txt [커밋 안 한 수정과 겹침]']);
  await cmd('devBoost.gitSync.chooseMode', 'all');

  // 목록으로 보기: 폴더는 꼬리표로
  await cmd('devBoost.gitSync.viewAsList');
  assert.deepStrictEqual((await dump()).slice(3), ['! a.txt [커밋 안 한 수정과 겹침]', 'M b.txt [src]', 'M c.txt [src]', 'A new.txt [src]']);
  await cmd('devBoost.gitSync.viewAsTree');
  assert.ok(ui.executed.some((a) => a[0] === 'setContext' && a[1] === 'devBoost.gitSync.layout' && a[2] === 'list'), '제목줄 단추가 바뀌게 context 를 맞춤');

  // 커밋 펼치기 → 커밋 파일
  const commits = top.find((n) => n.kind === 'commits' && n.side === 'in');
  assert.strictEqual(ui.provider.getTreeItem(commits).label, '← 들어올 커밋 1개');
  const [commit] = await ui.provider.getChildren(commits);
  assert.strictEqual(ui.provider.getTreeItem(commit).label, '동료 작업');
  assert.strictEqual((await ui.provider.getChildren(commit)).length, 3);

  // 목록에서 파일 누르기 → 내 파일 ↔ origin/main
  const fileNode = inSrc[0];
  const item = ui.provider.getTreeItem(fileNode);
  await cmd(item.command.command, ...item.command.arguments);
  let diff = ui.executed.find((a) => a[0] === 'vscode.diff');
  assert.strictEqual(diff[1].fsPath, path.join(me, 'src', 'b.txt'));
  assert.strictEqual(await ui.content.provideTextDocumentContent(diff[2]), 'b other\n');
  assert.match(diff[3], /b\.txt — 내 파일 ↔ origin\/main/);

  // 우클릭 · Ctrl+Alt+D: 파일 하나 비교. 같으면 열지 않고 알림
  ui.executed.length = 0;
  await cmd('devBoost.gitSync.compareFile', U.file(path.join(me, 'src', 'new.txt')));
  diff = ui.executed.find((a) => a[0] === 'vscode.diff');
  assert.strictEqual(diff[1].scheme, 'devboost-git', '내 쪽에 없는 파일은 빈 글');
  assert.strictEqual(await ui.content.provideTextDocumentContent(diff[1]), '');
  assert.strictEqual(await ui.content.provideTextDocumentContent(diff[2]), 'new\n');
  ui.executed.length = 0;
  await cmd('devBoost.gitSync.compareFile', U.file(path.join(me, 'src', 'b.txt')));
  assert.ok(ui.executed.some((a) => a[0] === 'vscode.diff'));
  write(me, 'src/b.txt', 'b other\n');
  ui.executed.length = 0;
  await cmd('devBoost.gitSync.compareFile', U.file(path.join(me, 'src', 'b.txt')));
  assert.ok(!ui.executed.some((a) => a[0] === 'vscode.diff'));
  assert.match(ui.infos.at(-1), /같습니다/);
  sh(me, 'checkout', 'src/b.txt');

  // 폴더 우클릭: 그 폴더 아래만
  await cmd('devBoost.gitSync.checkFolder', U.file(path.join(me, 'src')));
  const filtered = await dump();
  assert.strictEqual(filtered[0], '폴더 src 만 보는 중');
  assert.strictEqual(filtered[1], '들어올 2 · 나갈 1 · 충돌 예상 0');
  assert.ok(!filtered.some((l) => l.includes('a.txt')));
  await cmd('devBoost.gitSync.clearFilter');
  assert.ok((await dump()).some((l) => l.includes('a.txt')));

  // 업데이트: rebase 로 한 줄, 커밋 안 한 수정은 겹쳐서 다시 올리다 충돌 → 실패로 알림
  await cmd('devBoost.gitSync.update');
  assert.match(state.warnings.find((w) => w.includes('업데이트')) ?? '', /업데이트/);
  assert.strictEqual(sh(me, 'log', '--format=%s', '-2').trim(), '내 작업\n동료 작업');
  assert.match(state.errors.at(-1) ?? '', /커밋 안 한 수정/);
});

test('업데이트할 것이 없으면 묻지 않음, 원격 브랜치가 없으면 비교 대상 고르기 안내', async (t) => {
  const { me } = repos(t);
  const { ui, cmd, dump, state } = start(t, me);
  await cmd('devBoost.gitSync.check');
  assert.deepStrictEqual(await dump(), ['origin/main 과(와) 같습니다 [들어올 것도 나갈 것도 없음]']);
  await cmd('devBoost.gitSync.update');
  assert.match(ui.infos.at(-1), /받을 커밋이 없습니다/);
  assert.ok(!state.warnings.length);

  sh(me, 'checkout', '-b', 'feature/new');
  await cmd('devBoost.gitSync.check');
  const lines = await dump();
  assert.match(lines[0], /feature\/new 의 원격 브랜치가 없습니다/);
});

test('켜기만 해서는 git 을 돌리지 않는다', async (t) => {
  const { me } = repos(t);
  const { ui } = start(t, me);
  assert.deepStrictEqual(await ui.provider.getChildren(), []);
  assert.ok(!ui.status.visible);
});

test('확인한 뒤 브랜치를 바꾸면 업데이트하지 않고 다시 계산한다, 바이너리는 비교 창 대신 안내', async (t) => {
  const { me, other } = repos(t);
  write(other, 'a.txt', 'a other\n');
  fs.writeFileSync(path.join(other, 'img.bin'), Buffer.from([1, 0, 2, 3]));
  sh(other, 'add', '.');
  sh(other, 'commit', '-m', '동료');
  sh(other, 'push', 'origin', 'HEAD:main');
  const { ui, cmd, state } = start(t, me, { modal: 'rebase 로 받기' });
  await cmd('devBoost.gitSync.check');
  sh(me, 'checkout', '-q', '-b', 'topic');
  const head = sh(me, 'rev-parse', 'HEAD');
  await cmd('devBoost.gitSync.update');
  assert.match(state.warnings.at(-1), /브랜치가 바뀌었습니다/);
  assert.strictEqual(sh(me, 'rev-parse', 'HEAD'), head, '받지 않음');

  ui.executed.length = 0;
  await cmd('devBoost.gitSync.openDiff', me, 'img.bin', undefined, 'origin/main');
  assert.ok(!ui.executed.some((a) => a[0] === 'vscode.diff'));
  assert.match(ui.infos.at(-1), /바이너리/);
});
