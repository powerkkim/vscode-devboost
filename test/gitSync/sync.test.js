// Git 동기화: 임시 원격(bare) · 두 사람의 복제본으로 실제 git 을 돌려 비교 · 업데이트를 확인한다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const OUT = path.join(__dirname, '..', '..', 'out', 'features', 'gitSync');
const { gitRunner, parseNameStatus, parsePorcelain, parseMergeTree, remoteOf, decodeBytes, webEncoding, isBinary } = require(path.join(OUT, 'git.js'));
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
  assert.deepStrictEqual(parseMergeTree('abc123\0both.txt\0both.txt\0q"t\\x.txt\0\0Auto-merging\0'), { tree: 'abc123', files: ['both.txt', 'q"t\\x.txt'] });
  assert.deepStrictEqual(parseMergeTree('abc123\0'), { tree: 'abc123', files: [] });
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
  let s = await sync.compare(g, target);
  assert.strictEqual(s.incoming.commits.length, 0);

  assert.strictEqual(await sync.fetchTarget(g, target), 'origin');
  assert.strictEqual(sh(me, 'rev-parse', 'HEAD'), headBefore, 'fetch 가 내 브랜치를 바꿈');
  assert.strictEqual(fs.readFileSync(path.join(me, 'theirs.txt'), 'utf8'), mineBefore, 'fetch 가 작업 파일을 바꿈');

  s = await sync.compare(g, target);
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
  const r = await sync.update(g, s, 'rebase');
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
  const s = await sync.compare(g, 'origin/main');
  assert.strictEqual(s.conflicts.length, 0);
  const r = await sync.update(g, s, 'rebase');
  assert.ok(r.ok, r.message);
  // 한 줄: 내 커밋의 부모가 원격 커밋, merge 커밋 없음
  assert.strictEqual(sh(me, 'log', '--format=%s', '-2').trim(), 'mine\nother');
  assert.strictEqual(sh(me, 'rev-list', '--merges', '--count', 'HEAD').trim(), '0');
  assert.match(fs.readFileSync(path.join(me, 'auto.txt'), 'utf8'), /dirty 7/);
  const after = await sync.compare(g, 'origin/main');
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

  const s = await sync.compare(g, 'origin/develop');
  assert.strictEqual(s.sameBranch, false);
  assert.deepStrictEqual(s.incoming.files.map((f) => f.path), ['theirs.txt']);
  const r = await sync.update(g, s, 'merge');
  assert.ok(r.ok, r.message);
  assert.strictEqual(sh(me, 'rev-list', '--merges', '--count', 'HEAD').trim(), '1');

  await assert.rejects(sync.compare(g, 'origin/nope'), /없습니다/);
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
    const r = await sync.update(g, await sync.compare(g, 'origin/main'), mode);
    assert.strictEqual(r.ok, false, r.message);
    assert.match(r.message, /커밋 안 한 수정/);
    assert.match(sh(me, 'stash', 'list'), /autostash/i, '수정은 stash 에 남아 있다');
  });
}

// ───────── 검증에서 나온 경우들 (0.37.1) ─────────

test('[1] 확인한 커밋까지만 받는다 — 확인 뒤 원격이 더 움직여도', async (t) => {
  const { me, other, git } = setup(t);
  write(other, 'theirs.txt', lines(10, { 1: 'o1' }));
  sh(other, 'commit', '-am', 'o1');
  sh(other, 'push', 'origin', 'HEAD:main');
  const g = git(me);
  await sync.fetchTarget(g, 'origin/main');
  const s = await sync.compare(g, 'origin/main');
  assert.strictEqual(s.incoming.commits.length, 1);
  // 확인한 뒤 원격에 커밋이 하나 더 (자동 fetch 등)
  write(other, 'theirs.txt', lines(10, { 1: 'o1', 2: 'o2' }));
  sh(other, 'commit', '-am', 'o2');
  sh(other, 'push', 'origin', 'HEAD:main');
  await sync.fetchTarget(g, 'origin/main');
  const r = await sync.update(g, s, 'rebase');
  assert.ok(r.ok, r.message);
  assert.strictEqual(sh(me, 'log', '--format=%s', '-1').trim(), 'o1', '안내한 커밋까지만');
});

test('[1] 확인한 뒤 브랜치를 바꾸거나 커밋하면 알아본다', async (t) => {
  const { me, git } = setup(t);
  const g = git(me);
  const s = await sync.compare(g, 'origin/main');
  assert.strictEqual(await sync.staleReason(g, s), undefined);
  sh(me, 'checkout', '-b', 'topic');
  assert.match(await sync.staleReason(g, s), /브랜치가 바뀌었습니다/);
  sh(me, 'checkout', 'main');
  write(me, 'mine.txt', 'x\n');
  sh(me, 'commit', '-am', 'x');
  assert.match(await sync.staleReason(g, s), /커밋이 바뀌었습니다/);
});

test('[2] origin/main 에서 만든 feature 를 push 했으면: 같은 브랜치 아님, 올린 커밋 수를 센다', async (t) => {
  const { me, other, git } = setup(t);
  write(other, 'theirs.txt', lines(10, { 1: 'o1' }));
  sh(other, 'commit', '-am', 'o1');
  sh(other, 'push', 'origin', 'HEAD:main');
  sh(me, 'checkout', '-b', 'feat', 'origin/main'); // upstream = origin/main
  write(me, 'mine.txt', lines(10, { 1: 'f1' }));
  sh(me, 'commit', '-am', 'f1');
  sh(me, 'push', 'origin', 'feat'); // -u 없이
  write(me, 'mine.txt', lines(10, { 1: 'f1', 2: 'f2' }));
  sh(me, 'commit', '-am', 'f2'); // 아직 안 올린 것
  const g = git(me);
  assert.strictEqual(await sync.defaultTarget(g), 'origin/main');
  await sync.fetchTarget(g, 'origin/main');
  const s = await sync.compare(g, 'origin/main');
  assert.strictEqual(s.sameBranch, false, '이름이 다르면 같은 브랜치가 아님');
  assert.strictEqual(s.outgoing.commits.length, 2);
  assert.strictEqual(s.outgoing.pushed, 1);
  // 같은 이름의 원격이면 같은 브랜치
  sh(me, 'checkout', 'main');
  assert.strictEqual((await sync.compare(g, 'origin/main')).sameBranch, true);
});

test('[3] 따옴표 · 역슬래시가 든 경로도 충돌로 바르게', async (t) => {
  const { me, other, git } = setup(t);
  if (process.platform === 'win32') return t.skip('Windows 파일 이름에 " 를 쓸 수 없음');
  const name = 'q"uo\\te.txt';
  for (const d of [other]) {
    write(d, name, lines(5));
    sh(d, 'add', '.');
    sh(d, 'commit', '-m', 'add');
    sh(d, 'push', 'origin', 'HEAD:main');
  }
  sh(me, 'pull', '-q', 'origin', 'main');
  write(other, name, lines(5, { 2: 'o' }));
  sh(other, 'commit', '-am', 'o');
  sh(other, 'push', 'origin', 'HEAD:main');
  write(me, name, lines(5, { 2: 'm' }));
  sh(me, 'commit', '-am', 'm');
  const g = git(me);
  await sync.fetchTarget(g, 'origin/main');
  const s = await sync.compare(g, 'origin/main');
  assert.deepStrictEqual(s.conflicts.map((c) => `${c.conflict} ${c.path}`), [`conflict ${name}`]);
});

test('[4] rebase 시험: 양 끝은 충돌이 없어도 중간 커밋에서 멈추는 것을 잡는다', async (t) => {
  const { me, other, git } = setup(t);
  write(other, 'both.txt', lines(10, { 5: 'other 5' }));
  sh(other, 'commit', '-am', 'o');
  sh(other, 'push', 'origin', 'HEAD:main');
  write(me, 'both.txt', lines(10, { 5: 'mine 5' }));
  sh(me, 'commit', '-am', '고침');
  write(me, 'both.txt', lines(10));
  sh(me, 'commit', '-am', '되돌림');
  const g = git(me);
  await sync.fetchTarget(g, 'origin/main');
  const s = await sync.compare(g, 'origin/main');
  assert.strictEqual(s.conflicts.filter((c) => c.conflict === 'conflict').length, 0, '양 끝 병합은 충돌 없음');
  const p = await sync.predictRebase(g, s);
  assert.ok(p, 'rebase 는 멈춘다');
  assert.strictEqual(p.commit.subject, '고침');
  assert.deepStrictEqual(p.files, ['both.txt']);
  const r = await sync.update(g, s, 'rebase');
  assert.strictEqual(r.stopped, 'rebase', '실제로도 멈춤');
  await sync.abort(g, 'rebase');
  // 충돌 없는 경우는 null
  const { me: me2, git: git2 } = setup(t);
  write(me2, 'mine.txt', 'x\n');
  sh(me2, 'commit', '-am', 'x');
  const g2 = git2(me2);
  assert.strictEqual(await sync.predictRebase(g2, await sync.compare(g2, 'origin/main')), null);
});

test('[5] 들어올 새 파일과 같은 이름의 내 추적 안 하는 파일: 막힘으로 분류하고 미리 찾는다', async (t) => {
  const { me, other, git } = setup(t);
  write(other, 'new.txt', 'theirs\n');
  sh(other, 'add', '.');
  sh(other, 'commit', '-m', 'new');
  sh(other, 'push', 'origin', 'HEAD:main');
  write(me, 'new.txt', 'mine\n');
  const g = git(me);
  await sync.fetchTarget(g, 'origin/main');
  const s = await sync.compare(g, 'origin/main');
  assert.deepStrictEqual(s.conflicts.map((c) => `${c.conflict} ${c.path}`), ['blocked new.txt']);
  assert.deepStrictEqual(await sync.blockingUntracked(g, s), ['new.txt']);
  fs.renameSync(path.join(me, 'new.txt'), path.join(me, 'new.bak'));
  assert.deepStrictEqual(await sync.blockingUntracked(g, s), []);
});

test('[6] 안내 글은 언어와 상관없이 영어로 나온다 (판정은 상태로)', async (t) => {
  const { me } = setup(t);
  const run = gitRunner('git', me);
  process.env.LANGUAGE = 'ko';
  try {
    const r = await run(['rebase', '--bogus-option']);
    assert.notStrictEqual(r.code, 0);
    assert.match(r.stderr, /unknown option|usage/i);
  } finally {
    delete process.env.LANGUAGE;
  }
});

test('[7] 줄 끝 CRLF: 작업 파일과 같은 바이트로 꺼낸다', async (t) => {
  const { me, other, git } = setup(t);
  write(other, 'crlf.txt', 'a\nb\n');
  sh(other, 'add', '.');
  sh(other, 'commit', '-m', 'crlf');
  sh(other, 'push', 'origin', 'HEAD:main');
  sh(me, 'config', 'core.autocrlf', 'true');
  sh(me, '-c', 'core.autocrlf=true', 'pull', '-q', 'origin', 'main');
  const g = git(me);
  const disk = fs.readFileSync(path.join(me, 'crlf.txt'));
  assert.strictEqual(disk.toString(), 'a\r\nb\r\n');
  assert.ok((await sync.showBytes(g, 'refs/remotes/origin/main', 'crlf.txt')).equals(disk));
});

test('[8] 인코딩: euc-kr · utf-8 BOM · 바이너리', () => {
  const euc = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]); // "한글" euc-kr
  assert.strictEqual(decodeBytes(euc, 'euckr'), '한글');
  assert.strictEqual(decodeBytes(euc, 'utf8', true), '한글', 'utf8 로 안 풀리면 추측');
  assert.notStrictEqual(decodeBytes(euc, 'utf8', false), '한글');
  assert.strictEqual(decodeBytes(Buffer.from('﻿한글', 'utf8'), 'utf8bom'), '한글');
  assert.strictEqual(decodeBytes(Buffer.from('한글', 'utf8'), 'utf8', true), '한글');
  assert.strictEqual(webEncoding('windows1252'), 'windows-1252');
  assert.strictEqual(webEncoding('iso885915'), 'iso-8859-15');
  assert.ok(isBinary(Buffer.from([0x89, 0x50, 0x00, 0x01])));
  assert.ok(!isBinary(Buffer.from('글자')));
});

test('[10] 로컬에 origin/main 이라는 브랜치가 있어도 원격 것을 본다', async (t) => {
  const { me, other, git } = setup(t);
  write(other, 'theirs.txt', lines(10, { 1: 'o' }));
  sh(other, 'commit', '-am', 'o');
  sh(other, 'push', 'origin', 'HEAD:main');
  sh(me, 'branch', 'origin/main'); // 헷갈리는 로컬 브랜치
  const g = git(me);
  await sync.fetchTarget(g, 'origin/main');
  const s = await sync.compare(g, 'origin/main');
  assert.strictEqual(s.targetRef, 'refs/remotes/origin/main');
  assert.strictEqual(s.incoming.commits.length, 1);
});

test('[11] 중첩 저장소는 나갈 변경에 폴더로 나오지 않는다', async (t) => {
  const { me, git } = setup(t);
  sh(me, 'init', '-q', 'sub/nested');
  write(me, 'sub/nested/x.txt', 'x\n');
  write(me, 'sub/plain.txt', 'p\n');
  const s = await sync.compare(git(me), 'origin/main');
  assert.deepStrictEqual(s.outgoing.files.map((f) => f.path), ['sub/plain.txt']);
});
