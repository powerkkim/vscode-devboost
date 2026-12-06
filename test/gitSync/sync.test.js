// Git 동기화: 임시 원격(bare) · 두 사람의 복제본으로 실제 git 을 돌려 비교 · 업데이트를 확인한다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const OUT = path.join(__dirname, '..', '..', 'out', 'features', 'gitSync');
const { gitRunner, parseNameStatus, parsePorcelain, parseMergeTree, remoteOf } = require(path.join(OUT, 'git.js'));
const sync = require(path.join(OUT, 'sync.js'));

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
const sh = (cwd, ...args) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (dir, f, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), text);
};
const lines = (n, change = {}) => Array.from({ length: n }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';

/** 원격 하나, 나(me) · 동료(other) 복제본. 처음 커밋에 파일 몇 개 */
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devboost-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, 'remote.git');
  sh(dir, 'init', '--bare', remote);
  const seed = path.join(dir, 'seed');
  sh(dir, 'clone', remote, seed);
  for (const f of ['both.txt', 'auto.txt', 'dirty.txt', 'mine.txt', 'theirs.txt', 'src/a/x.txt']) write(seed, f, lines(10));
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-m', 'init');
  sh(seed, 'push', 'origin', 'HEAD:main');
  const me = path.join(dir, 'me');
  const other = path.join(dir, 'other');
  sh(dir, 'clone', remote, me);
  sh(dir, 'clone', remote, other);
  for (const d of [me, other]) {
    sh(d, 'config', 'user.name', 't');
    sh(d, 'config', 'user.email', 't@x');
  }
  // git 실행기도 같은 환경(이름 · 메일)으로
  const git = (cwd) => {
    const run = gitRunner('git', cwd);
    return (args, o) => run(args, o);
  };
  return { dir, remote, me, other, git };
}

test('출력 읽기: name-status · porcelain · merge-tree · 원격 이름', () => {
  assert.deepStrictEqual(parseNameStatus('M\0a.txt\0R100\0old.txt\0new.txt\0A\0한글 파일.txt\0'), [
    { status: 'M', path: 'a.txt' },
    { status: 'R', path: 'new.txt', oldPath: 'old.txt' },
    { status: 'A', path: '한글 파일.txt' },
  ]);
  assert.deepStrictEqual(parsePorcelain(' M a.txt\0?? new.txt\0R  b.txt\0a2.txt\0MM c.txt\0!! ign.txt\0'), [
    { status: 'M', path: 'a.txt' },
    { status: '?', path: 'new.txt' },
    { status: 'R', path: 'b.txt', oldPath: 'a2.txt' },
    { status: 'M', path: 'c.txt' },
  ]);
  assert.deepStrictEqual(parseMergeTree('abc123\nboth.txt\nboth.txt\nx/y.txt\n\nAuto-merging\n'), ['both.txt', 'x/y.txt']);
  assert.deepStrictEqual(parseMergeTree('abc123\n'), []);
  assert.strictEqual(remoteOf('origin/feature/a', ['origin', 'up']), 'origin');
  assert.strictEqual(remoteOf('team/a/develop', ['team', 'team/a']), 'team/a');
  assert.strictEqual(remoteOf('develop', ['origin']), undefined);
});

test('비교: 들어올 · 나갈 · 충돌 예상(충돌 · 자동 병합 · 커밋 안 한 수정) — fetch 는 작업 폴더를 건드리지 않는다', async (t) => {
  const { me, other, git } = setup(t);
  // 동료: 올림
  write(other, 'both.txt', lines(10, { 2: 'other 2' }));
  write(other, 'auto.txt', lines(10, { 1: 'other 1' }));
  write(other, 'dirty.txt', lines(10, { 3: 'other 3' }));
  write(other, 'theirs.txt', lines(10, { 4: 'other 4' }));
  write(other, 'new.txt', 'new\n');
  sh(other, 'add', '.');
  sh(other, 'commit', '-m', 'other work');
  sh(other, 'push', 'origin', 'HEAD:main');
  // 나: 커밋 (push 전) + 커밋 안 한 수정
  write(me, 'both.txt', lines(10, { 2: 'me 2' }));
  write(me, 'auto.txt', lines(10, { 9: 'me 9' }));
  write(me, 'mine.txt', lines(10, { 5: 'me 5' }));
  sh(me, 'add', '.');
  sh(me, 'commit', '-m', 'my work');
  write(me, 'dirty.txt', lines(10, { 8: 'me 8' }));
  write(me, 'src/a/untracked.txt', 'u\n');

  const g = git(me);
  const target = await sync.defaultTarget(g);
  assert.strictEqual(target, 'origin/main');
  const headBefore = sh(me, 'rev-parse', 'HEAD');
  const mineBefore = fs.readFileSync(path.join(me, 'theirs.txt'), 'utf8');

  // fetch 전: 받아 둔 것이 없어 들어올 것이 없다
  let s = await sync.compare(g, target, true);
  assert.strictEqual(s.incoming.commits.length, 0);

  assert.strictEqual(await sync.fetchTarget(g, target), 'origin');
  assert.strictEqual(sh(me, 'rev-parse', 'HEAD'), headBefore, 'fetch 가 내 브랜치를 바꿈');
  assert.strictEqual(fs.readFileSync(path.join(me, 'theirs.txt'), 'utf8'), mineBefore, 'fetch 가 작업 파일을 바꿈');

  s = await sync.compare(g, target, true);
  assert.strictEqual(s.branch, 'main');
  assert.deepStrictEqual(s.incoming.commits.map((c) => c.subject), ['other work']);
  assert.deepStrictEqual(s.outgoing.commits.map((c) => c.subject), ['my work']);
  assert.deepStrictEqual(s.incoming.files.map((f) => `${f.inStatus} ${f.path}`), ['A new.txt', 'M theirs.txt']);
  assert.deepStrictEqual(
    s.outgoing.files.map((f) => `${f.outStatus ?? '-'}${f.dirtyStatus ?? '-'} ${f.path}`),
    ['M- mine.txt', '-? src/a/untracked.txt']
  );
  assert.ok(s.exact, 'git 2.38 이상이면 merge-tree 로 판정');
  assert.deepStrictEqual(
    s.conflicts.map((f) => `${f.conflict} ${f.path}`),
    ['conflict both.txt', 'dirty dirty.txt', 'auto auto.txt']
  );

  // 폴더로 거르기
  const f = sync.filterSnapshot(s, 'src/a');
  assert.deepStrictEqual(f.outgoing.files.map((x) => x.path), ['src/a/untracked.txt']);
  assert.strictEqual(f.incoming.files.length + f.conflicts.length, 0);

  // 비교 창에 쓸 내용
  assert.match(await sync.showFile(g, target, 'theirs.txt'), /other 4/);
  assert.strictEqual(await sync.showFile(g, 'HEAD', 'new.txt'), '', '없는 파일은 빈 글');
  const cf = await sync.commitFiles(g, s.incoming.commits[0].hash);
  assert.deepStrictEqual(cf.map((x) => x.path).sort(), ['auto.txt', 'both.txt', 'dirty.txt', 'new.txt', 'theirs.txt']);

  // 업데이트(rebase): both.txt 충돌로 멈춘다 → 취소하면 원래대로
  const r = await sync.update(g, target, 'rebase');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.stopped, 'rebase');
  assert.strictEqual(await sync.repoState(g), 'rebase');
  await sync.abort(g, 'rebase');
  assert.strictEqual(await sync.repoState(g), undefined);
  assert.strictEqual(sh(me, 'rev-parse', 'HEAD'), headBefore);
  assert.match(fs.readFileSync(path.join(me, 'dirty.txt'), 'utf8'), /me 8/, '커밋 안 한 수정이 돌아옴');
});

test('업데이트: 같은 브랜치는 rebase 로 한 줄, 커밋 안 한 수정은 지켜진다', async (t) => {
  const { me, other, git } = setup(t);
  write(other, 'theirs.txt', lines(10, { 1: 'other 1' }));
  sh(other, 'commit', '-am', 'other');
  sh(other, 'push', 'origin', 'HEAD:main');
  write(me, 'mine.txt', lines(10, { 1: 'me 1' }));
  sh(me, 'commit', '-am', 'mine');
  write(me, 'auto.txt', lines(10, { 7: 'dirty 7' }));

  const g = git(me);
  await sync.fetchTarget(g, 'origin/main');
  const s = await sync.compare(g, 'origin/main', true);
  assert.strictEqual(s.conflicts.length, 0);
  const r = await sync.update(g, 'origin/main', 'rebase');
  assert.ok(r.ok, r.message);
  // 한 줄: 내 커밋의 부모가 원격 커밋, merge 커밋 없음
  assert.strictEqual(sh(me, 'log', '--format=%s', '-2').trim(), 'mine\nother');
  assert.strictEqual(sh(me, 'rev-list', '--merges', '--count', 'HEAD').trim(), '0');
  assert.match(fs.readFileSync(path.join(me, 'auto.txt'), 'utf8'), /dirty 7/);
  const after = await sync.compare(g, 'origin/main', true);
  assert.strictEqual(after.incoming.commits.length, 0);
  assert.strictEqual(after.outgoing.commits.length, 1);
});

test('다른 브랜치와 비교 · merge 로 가져오기, 진행 중 상태 알아보기', async (t) => {
  const { me, other, git } = setup(t);
  sh(other, 'checkout', '-b', 'develop');
  write(other, 'theirs.txt', lines(10, { 2: 'dev 2' }));
  sh(other, 'commit', '-am', 'dev work');
  sh(other, 'push', 'origin', 'develop');
  sh(me, 'checkout', '-b', 'feature/x');
  write(me, 'mine.txt', lines(10, { 2: 'feat 2' }));
  sh(me, 'commit', '-am', 'feat work');

  const g = git(me);
  // upstream 없는 브랜치: 원격에 같은 이름이 없으면 기본 대상 없음
  assert.strictEqual(await sync.defaultTarget(g), undefined);
  await sync.fetchTarget(g, 'origin/develop');
  const br = await sync.listBranches(g);
  assert.ok(br.remote.includes('origin/develop') && br.remote.includes('origin/main'));
  assert.ok(!br.remote.some((b) => b.endsWith('/HEAD')));
  assert.deepStrictEqual(br.local.sort(), ['feature/x', 'main']);

  const s = await sync.compare(g, 'origin/develop', false);
  assert.strictEqual(s.sameBranch, false);
  assert.deepStrictEqual(s.incoming.files.map((f) => f.path), ['theirs.txt']);
  const r = await sync.update(g, 'origin/develop', 'merge');
  assert.ok(r.ok, r.message);
  assert.strictEqual(sh(me, 'rev-list', '--merges', '--count', 'HEAD').trim(), '1');

  await assert.rejects(sync.compare(g, 'origin/nope', false), /없습니다/);
});

for (const mode of ['rebase', 'merge']) {
  test(`업데이트(${mode}): 커밋 안 한 수정을 다시 올리다 충돌하면 성공으로 보지 않는다`, async (t) => {
    const { me, other, git } = setup(t);
    write(other, 'dirty.txt', lines(10, { 3: 'other 3' }));
    sh(other, 'commit', '-am', 'other');
    sh(other, 'push', 'origin', 'HEAD:main');
    write(me, 'dirty.txt', lines(10, { 3: 'me 3' }));
    const g = git(me);
    await sync.fetchTarget(g, 'origin/main');
    const r = await sync.update(g, 'origin/main', mode);
    assert.strictEqual(r.ok, false, r.message);
    assert.match(r.message, /커밋 안 한 수정/);
    assert.match(sh(me, 'stash', 'list'), /autostash/i, '수정은 stash 에 남아 있다');
  });
}
