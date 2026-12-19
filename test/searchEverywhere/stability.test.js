// 안정성: 감시 이벤트 모으기 · 색인 rg 의 포커스 대기 · 휴식 · 프로세스 정리 · 쓸모없어진 rg 중단 · 줄 단위 파싱
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const OUT = path.join(__dirname, '..', '..', 'out', 'features', 'searchEverywhere', 'search');
const { EventBuffer, mergeChange } = require(path.join(OUT, 'eventBuffer.js'));
const rgRun = require(path.join(OUT, 'rgRun.js'));
const { ClassIndex, ClassOutputParser, parseClassOutput } = require(path.join(OUT, 'classIndex.js'));
const { FileIndex } = require(path.join(OUT, 'fileIndex.js'));
const { findRg } = require('../helpers');
const RG = findRg();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 휴식 시간을 바꿔 두고 테스트가 끝나면 되돌린다 */
function withRest(t, ratio, maxMs) {
  const keep = { ...rgRun.REST };
  Object.assign(rgRun.REST, { ratio, maxMs });
  t.after(() => Object.assign(rgRun.REST, keep));
}

// ───────────── 감시 이벤트 ─────────────

test('이벤트 합치기: 생김+바뀜=생김, 생김+지워짐=지워짐, 지워짐+생김=생김, 바뀜+지워짐=지워짐', () => {
  assert.strictEqual(mergeChange('create', 'change'), 'create');
  assert.strictEqual(mergeChange('create', 'delete'), 'delete');
  assert.strictEqual(mergeChange('delete', 'create'), 'create');
  assert.strictEqual(mergeChange('change', 'delete'), 'delete');
  assert.strictEqual(mergeChange('change', 'change'), 'change');
});

test('이벤트: 모았다가 같은 경로는 하나로, 정해진 개수씩 쉬어 가며 모두 처리', async () => {
  const batches = [];
  const buf = new EventBuffer((b) => batches.push(b.map((e) => `${e.type} ${e.path}`)), () => assert.fail('넘치면 안 됨'), { delayMs: 20, chunk: 3, restMs: 30, ignoreCase: false });
  buf.push('/a', 'create');
  buf.push('/a', 'change');
  for (let i = 0; i < 6; i++) buf.push(`/f${i}`, 'change');
  buf.push('/f0', 'delete');
  assert.strictEqual(batches.length, 0, '모으는 동안은 처리하지 않음');
  await wait(35);
  assert.deepStrictEqual(batches, [['create /a', 'delete /f0', 'change /f1']], '첫 묶음만, 나머지는 쉰 뒤');
  await wait(120);
  assert.deepStrictEqual(batches.flat(), ['create /a', 'delete /f0', 'change /f1', 'change /f2', 'change /f3', 'change /f4', 'change /f5']);
  assert.ok(batches.every((b) => b.length <= 3));
  buf.dispose();
});

test('이벤트: 같은 경로의 이벤트는 하나로 합친다 (대소문자를 무시하는 파일 시스템)', async () => {
  const seen = [];
  const buf = new EventBuffer((b) => seen.push(...b), () => {}, { delayMs: 5, ignoreCase: true });
  buf.push('C:\\Work\\A.java', 'create');
  buf.push('C:\\Work\\A.java', 'change');
  await wait(30);
  assert.deepStrictEqual(seen, [{ path: 'C:\\Work\\A.java', type: 'create' }]);
  buf.dispose();
});

test('이벤트: 너무 많이 쌓이면 버리고 "전체 다시" 를 한 번 부른다, 그 뒤 새 이벤트는 다시 받는다', async () => {
  const handled = [];
  let overflow = 0;
  const buf = new EventBuffer((b) => handled.push(...b.map((e) => e.path)), () => overflow++, { delayMs: 10, chunk: 100, restMs: 5, maxBuffered: 5 });
  for (let i = 0; i < 50; i++) buf.push(`/f${i}`, 'change');
  await wait(40);
  assert.strictEqual(overflow, 1);
  assert.deepStrictEqual(handled, [], '넘친 이벤트는 하나씩 처리하지 않음');
  buf.push('/new', 'create');
  await wait(40);
  assert.deepStrictEqual(handled, ['/new']);
  assert.strictEqual(overflow, 1);
  buf.dispose();
});

test('이벤트: dispose 뒤에는 처리하지 않는다', async () => {
  let n = 0;
  const buf = new EventBuffer(() => n++, () => n++, { delayMs: 10 });
  buf.push('/a', 'change');
  buf.dispose();
  buf.push('/b', 'change');
  await wait(40);
  assert.strictEqual(n, 0);
});

// ───────────── 색인 rg 차례 · 포커스 · 휴식 ─────────────

test('색인 rg: 창이 포커스가 아니면 포커스가 올 때까지 시작하지 않는다', async (t) => {
  withRest(t, 0, 0);
  let open;
  const opened = new Promise((r) => (open = r));
  rgRun.setBackgroundGate(() => opened);
  t.after(() => rgRun.setBackgroundGate(undefined));
  let started = false;
  const p = rgRun.inTurn(async () => {
    started = true;
    return 1;
  });
  await wait(40);
  assert.strictEqual(started, false);
  open();
  assert.strictEqual(await p, 1);
  assert.strictEqual(started, true);
});

test('색인 rg: 하나가 끝나면 걸린 시간에 비례해 쉬었다가 다음 것을 시작한다 (결과는 바로)', async (t) => {
  withRest(t, 1, 1000);
  const times = [];
  const a = rgRun.inTurn(async () => {
    await wait(60);
    times.push(['a끝', Date.now()]);
    return 'a';
  });
  const b = rgRun.inTurn(async () => {
    times.push(['b시작', Date.now()]);
    return 'b';
  });
  const aDone = await a;
  const aResolvedAt = Date.now();
  assert.strictEqual(aDone, 'a');
  assert.ok(aResolvedAt - times[0][1] < 40, '결과는 쉬는 시간을 기다리지 않음');
  await b;
  const gap = times[1][1] - times[0][1];
  assert.ok(gap >= 45, `쉰 시간 ${gap}ms`);
});

// ───────────── 프로세스 정리 ─────────────

test('띄운 프로세스: 기억해 두었다가 killAll 로 모두 끝낸다', async () => {
  const kids = [0, 1].map(() => rgRun.track(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })));
  assert.strictEqual(rgRun.liveCount(), 2);
  const closed = Promise.all(kids.map((c) => new Promise((r) => c.once('close', r))));
  assert.strictEqual(rgRun.killAll(), 2);
  await closed;
  assert.strictEqual(rgRun.liveCount(), 0);
});

/** 인자를 무시하고 오래 도는 가짜 rg (Windows 는 sh 가 없어 건너뜀) */
function slowRg(t) {
  if (process.platform === 'win32') return undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devboost-slowrg-'));
  const p = path.join(dir, 'rg');
  fs.writeFileSync(p, '#!/bin/sh\nexec sleep 30\n');
  fs.chmodSync(p, 0o755);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return p;
}

test('클래스 색인: 설정이 바뀌어 새로 만들면 돌던 rg 를 끊는다 (끝까지 기다리지 않음)', async (t) => {
  const rg = slowRg(t);
  if (!rg) return t.skip('Windows');
  withRest(t, 0, 0);
  const idx = new ClassIndex(rg);
  const first = idx.ensure(['/a'], []);
  await wait(80);
  assert.strictEqual(rgRun.liveCount(), 1);
  const started = Date.now();
  idx.ensure(['/b'], []);
  await first;
  assert.ok(Date.now() - started < 1000, `앞의 것이 ${Date.now() - started}ms 만에 끝남`);
  assert.strictEqual(idx.ready, false);
  await wait(80);
  assert.strictEqual(rgRun.liveCount(), 1, '새 것 하나만 돈다');
  // 기능을 끄면 남은 것도 끊는다
  idx.dispose();
  await wait(150);
  assert.strictEqual(rgRun.liveCount(), 0);
});

test('파일별 색인: 설정이 바뀌거나 dispose 하면 돌던 rg 를 끊는다', async (t) => {
  const rg = slowRg(t);
  if (!rg) return t.skip('Windows');
  withRest(t, 0, 0);
  const spec = { name: '시험', accepts: () => true, args: (p) => ['x', ...p], parse: () => new Map() };
  const idx = new FileIndex(rg, spec);
  const first = idx.ensure(['/a'], []);
  await wait(80);
  const started = Date.now();
  idx.ensure(['/b'], []);
  await first;
  assert.ok(Date.now() - started < 1000);
  await wait(80);
  idx.dispose();
  await wait(150);
  assert.strictEqual(rgRun.liveCount(), 0);
});

test('파일별 색인: requestRebuild 는 잠잠해진 뒤 전체를 한 번 다시 만든다 (만든 적 없으면 아무 일 없음)', async (t) => {
  if (!RG) return t.skip('rg 없음');
  withRest(t, 0, 0);
  const keep = { QUIET_MS: FileIndex.QUIET_MS };
  FileIndex.QUIET_MS = 40;
  t.after(() => Object.assign(FileIndex, keep));
  const calls = [];
  const spec = { name: '시험', accepts: () => true, args: (p) => (calls.push(p.length), ['--version']), parse: () => new Map() };
  const idx = new FileIndex(RG, spec); // rg --version: 바로 끝남
  idx.requestRebuild();
  await wait(80);
  assert.deepStrictEqual(calls, []);
  await idx.ensure([path.resolve('/p')], []);
  idx.requestRebuild();
  idx.requestRebuild();
  await wait(20);
  assert.deepStrictEqual(calls, [1], '잠잠해지기 전');
  await wait(150);
  assert.deepStrictEqual(calls, [1, 1]);
  assert.strictEqual(idx.ready, true);
  idx.dispose();
});

test('클래스 색인: requestRebuild 는 잠잠해진 뒤 전체를 다시 만든다', async (t) => {
  if (!RG) return t.skip('rg 없음');
  withRest(t, 0, 0);
  const keep = { QUIET_MS: ClassIndex.QUIET_MS };
  ClassIndex.QUIET_MS = 40;
  t.after(() => Object.assign(ClassIndex, keep));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devboost-rebuild-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const idx = new ClassIndex(RG);
  await idx.ensure([dir], []);
  assert.strictEqual(idx.ready, true);
  let rebuilt = 0;
  const real = idx.ensure.bind(idx);
  idx.ensure = (...a) => (rebuilt++, real(...a));
  idx.requestRebuild();
  await wait(150);
  assert.strictEqual(rebuilt, 1);
  idx.dispose();
});

// ───────────── 줄 단위 파싱 ─────────────

test('클래스 색인 출력: 아무 데서나 잘려 들어와도 한 번에 읽은 것과 같다', () => {
  const f = (name) => path.join('/src', name);
  const T = (...cols) => cols.concat(Array(16 - cols.length).fill('')).join('\t');
  const lines = [
    `${f('A.java')}\u00001:${T('com.ex')}`,
    `${f('A.java')}\u00003:${T('', '', 'class', 'Alpha')}`,
    `${f('A.java')}\u00005:${T('', '', '', '', '', '', '', '', '', '', '', '', 'String', 'getName')}`,
    `${f('A.java')}\u00007:${T('', '', '', '', '', '', '', '', '', '', '', '', '', '', 'int', 'count')}`,
    `${f('사용자.ts')}\u00002:${T('', '', 'interface', '사용자')}`,
    `${f('B.vue')}\u00009:${T('', '', '', '', '', 'load')}`,
  ];
  const whole = parseClassOutput(lines.join('\n') + '\r\n');
  assert.ok(whole.size >= 3);
  const text = lines.join('\r\n');
  for (const size of [1, 2, 3, 7, 13, 64]) {
    const p = new ClassOutputParser();
    for (let i = 0; i < text.length; i += size) p.push(text.slice(i, i + size));
    p.endRun();
    assert.deepStrictEqual([...p.byFile], [...whole], `조각 ${size}`);
  }
  // 두 번 나눠 실행해도 한 파서로
  const p = new ClassOutputParser();
  p.push(lines.slice(0, 3).join('\n'));
  p.endRun();
  p.push(lines.slice(3).join('\n'));
  p.endRun();
  assert.deepStrictEqual([...p.byFile], [...whole]);
});

// ───────────── 리뷰 지적 수정 확인 ─────────────

test('색인 스레드: 자동은 코어의 1/4, 1~4 — 글 검색과 따로', (t) => {
  t.after(() => rgRun.setRgThreads(0));
  assert.deepStrictEqual([64, 32, 16, 8, 4, 2, 1].map((c) => rgRun.autoIndexThreads(c)), [4, 4, 4, 2, 1, 1, 1]);
  rgRun.setRgThreads(0);
  assert.strictEqual(rgRun.indexThreads(32), 4);
  assert.strictEqual(rgRun.rgThreads(32), 11, '글 검색 기준은 그대로');
  rgRun.setRgThreads(6);
  assert.strictEqual(rgRun.indexThreads(32), 6, '설정값이 있으면 그 값');
  assert.strictEqual(rgRun.indexThreads(4), 4, '코어 수를 넘지 않음');
});

test('포커스를 기다리던 색인: 조건을 바꾸면(기능 끔) 깨어나 막히지 않는다', async (t) => {
  withRest(t, 0, 0);
  rgRun.setBackgroundGate(() => new Promise(() => {})); // 포커스가 영영 오지 않음
  t.after(() => rgRun.setBackgroundGate(undefined));
  let ran = 0;
  const a = rgRun.inTurn(async () => ++ran);
  await wait(30);
  assert.strictEqual(ran, 0);
  rgRun.setBackgroundGate(undefined); // SearchService.dispose 가 하는 일
  assert.strictEqual(await a, 1);
  assert.strictEqual(await rgRun.inTurn(async () => ++ran), 2, '뒤의 것도 막히지 않음');
});

test('사용자가 기다리면(hurry) 포커스 조건 · 쉬는 시간을 건너뛴다', async (t) => {
  withRest(t, 10, 5000);
  rgRun.setBackgroundGate(() => new Promise(() => {}));
  t.after(() => rgRun.setBackgroundGate(undefined));
  const order = [];
  const a = rgRun.inTurn(async () => {
    await wait(30);
    order.push('a');
  });
  const b = rgRun.inTurn(async () => order.push('b'));
  await wait(20);
  assert.deepStrictEqual(order, [], '포커스 전');
  const release = rgRun.hurry();
  const started = Date.now();
  await a;
  await b;
  release();
  assert.deepStrictEqual(order, ['a', 'b']);
  assert.ok(Date.now() - started < 500, `쉬지 않음 (${Date.now() - started}ms, 쉬었다면 300ms × 10 → 3초 이상)`);
});

test('포커스 확인이 바로 예외를 던져도 작업은 돌고, 다음 것도 3초를 쉬지 않는다', async (t) => {
  withRest(t, 0.5, 3000);
  rgRun.setBackgroundGate(() => {
    throw new Error('구버전 API');
  });
  t.after(() => rgRun.setBackgroundGate(undefined));
  const started = Date.now();
  assert.strictEqual(await rgRun.inTurn(async () => 'a'), 'a');
  assert.strictEqual(await rgRun.inTurn(async () => 'b'), 'b');
  assert.ok(Date.now() - started < 500, `${Date.now() - started}ms`);
});

test('이벤트: 대소문자만 바꾼 이름 변경은 합치지 않고 둘 다 순서대로 남긴다', async () => {
  const seen = [];
  const buf = new EventBuffer((b) => seen.push(...b.map((e) => `${e.type} ${e.path}`)), () => {}, { delayMs: 5, ignoreCase: true });
  buf.push('C:\\p\\Foo.java', 'delete');
  buf.push('C:\\p\\foo.java', 'create');
  buf.push('C:\\p\\foo.java', 'change');
  await wait(30);
  assert.deepStrictEqual(seen, ['delete C:\\p\\Foo.java', 'create C:\\p\\foo.java']);
  buf.dispose();
});

test('색인 rg 가 밖에서 강제로 끝나면 일부 결과를 쓰지 않고 실패로 → 다음에 다시 만든다', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows');
  withRest(t, 0, 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devboost-killrg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rg = path.join(dir, 'rg');
  // 출력을 조금 낸 뒤 스스로 SIGKILL 로 끝남 (백신 · 메모리 부족 흉내)
  fs.writeFileSync(rg, `#!/bin/sh\nprintf 'partial output\\n'\nkill -9 $$\n`);
  fs.chmodSync(rg, 0o755);
  const idx = new ClassIndex(rg);
  await assert.rejects(idx.ensure(['/x'], []), /도중에 끝남/);
  assert.strictEqual(idx.ready, false);
  // 다음 ensure 는 다시 시도한다 (같은 설정이어도)
  let retried = false;
  await idx.ensure(['/x'], []).catch(() => (retried = true));
  assert.ok(retried);
  idx.dispose();
});

// ───────────── 2차 재리뷰 수정 확인 ─────────────

test('포커스 대기: 깨어나도(hurry 후 바로 놓음) 조건을 다시 묻지 않는다 — 조건이 바뀔 때만', async (t) => {
  withRest(t, 0, 0);
  let asked = 0;
  let open;
  const opened = new Promise((r) => (open = r));
  rgRun.setBackgroundGate(() => (asked++, opened));
  t.after(() => rgRun.setBackgroundGate(undefined));
  let ran = false;
  const p = rgRun.inTurn(async () => (ran = true));
  await wait(10);
  for (let i = 0; i < 5; i++) rgRun.hurry()(); // 잡았다 바로 놓기
  await wait(10);
  assert.strictEqual(asked, 1, `조건을 ${asked}번 물음`);
  open();
  await p;
  assert.ok(ran);
});

test('쉬는 시간: 중간에 깨워도(조건 바뀜) 처음부터 다시 세지 않는다', async (t) => {
  withRest(t, 1, 1000);
  t.after(() => rgRun.setBackgroundGate(undefined));
  const t0 = Date.now();
  await rgRun.inTurn(() => wait(200)); // 다음 것은 200ms 쉰 뒤
  const second = rgRun.inTurn(async () => Date.now());
  await wait(120);
  rgRun.setBackgroundGate(undefined); // 깨움
  const startedAt = await second;
  const restMs = startedAt - t0 - 200;
  assert.ok(restMs < 300, `쉰 시간 ${restMs}ms (다시 셌다면 320ms 이상)`);
});

test('사용자가 기다리는 중에는 색인 rg 스레드를 글 검색만큼 (최소 2, 코어 수 이하)', (t) => {
  t.after(() => rgRun.setRgThreads(0));
  rgRun.setRgThreads(0);
  const cores = os.cpus().length;
  const bg = Number(rgRun.indexThreadArgs()[1]);
  assert.strictEqual(bg, rgRun.indexThreads());
  const release = rgRun.hurry();
  const fg = Number(rgRun.indexThreadArgs()[1]);
  release();
  assert.strictEqual(fg, Math.max(bg, Math.min(cores, Math.max(2, rgRun.rgThreads()))));
  assert.strictEqual(Number(rgRun.indexThreadArgs()[1]), bg, '놓으면 원래대로');
});

test('이벤트: 대소문자를 번갈아 바꿔도 쌓아 두는 상한을 넘지 않는다', async () => {
  let overflow = 0;
  const buf = new EventBuffer(() => {}, () => overflow++, { delayMs: 1000, maxBuffered: 100, ignoreCase: true });
  for (let i = 0; i < 5000; i++) buf.push(i % 2 ? '/A.java' : '/a.java', 'change');
  assert.ok(buf.size <= 100, `쌓인 수 ${buf.size}`);
  buf.dispose();
});

test('색인 rg 가 출력을 낸 뒤 1 로 끝나면(Windows 에서 밖에서 끊긴 모양) 실패로 본다', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows');
  withRest(t, 0, 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devboost-code1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rg = path.join(dir, 'rg');
  fs.writeFileSync(rg, `#!/bin/sh\nprintf 'partial output\\n'\nexit 1\n`);
  fs.chmodSync(rg, 0o755);
  const idx = new ClassIndex(rg);
  await assert.rejects(idx.ensure(['/x'], []), /도중에 끝남/);
  idx.dispose();
  // 출력 없이 1 = 찾은 것 없음 → 정상
  fs.writeFileSync(rg, `#!/bin/sh\nexit 1\n`);
  const idx2 = new ClassIndex(rg);
  await idx2.ensure(['/x'], []);
  assert.strictEqual(idx2.ready, true);
  idx2.dispose();
});

test('부분 갱신이 실패하면 처리되지 않은 오류로 남기지 않고 전체를 다시 만든다', async (t) => {
  if (process.platform === 'win32' || !RG) return t.skip('Windows · rg 없음');
  withRest(t, 0, 0);
  const keep = { BATCH_MS: ClassIndex.BATCH_MS, QUIET_MS: ClassIndex.QUIET_MS };
  Object.assign(ClassIndex, { BATCH_MS: 10, QUIET_MS: 30 });
  t.after(() => Object.assign(ClassIndex, keep));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devboost-flushfail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'A.java'), 'class A {}\n');
  const idx = new ClassIndex(RG);
  await idx.ensure([dir], []);
  await idx.whenMembersDone();
  const bad = path.join(dir, 'badrg');
  fs.writeFileSync(bad, `#!/bin/sh\nkill -9 $$\n`);
  fs.chmodSync(bad, 0o755);
  idx.rgPath = bad; // 이후 rg 는 끊김
  let rebuilt = 0;
  const real = idx.ensure.bind(idx);
  idx.ensure = (...a) => (rebuilt++, real(...a));
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  fs.writeFileSync(path.join(dir, 'A.java'), 'class A2 {}\n');
  idx.queueUpdate(path.join(dir, 'A.java'));
  await wait(300);
  assert.deepStrictEqual(unhandled, []);
  assert.ok(rebuilt >= 1, '전체 다시 만들기 요청');
  idx.dispose();
});
