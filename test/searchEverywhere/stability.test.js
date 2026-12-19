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

test('이벤트: 대소문자를 무시하는 파일 시스템에서는 같은 경로로 합친다', async () => {
  const seen = [];
  const buf = new EventBuffer((b) => seen.push(...b), () => {}, { delayMs: 5, ignoreCase: true });
  buf.push('C:\\Work\\A.java', 'create');
  buf.push('c:\\work\\a.java', 'change');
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
  withRest(t, 0, 0);
  const keep = { QUIET_MS: FileIndex.QUIET_MS };
  FileIndex.QUIET_MS = 40;
  t.after(() => Object.assign(FileIndex, keep));
  const calls = [];
  const spec = { name: '시험', accepts: () => true, args: (p) => (calls.push(p.length), ['--version']), parse: () => new Map() };
  const idx = new FileIndex(process.execPath, spec);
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
  withRest(t, 0, 0);
  const keep = { QUIET_MS: ClassIndex.QUIET_MS };
  ClassIndex.QUIET_MS = 40;
  t.after(() => Object.assign(ClassIndex, keep));
  const idx = new ClassIndex(process.execPath); // node --threads … → 실패해도 빈 결과로 끝남
  await idx.ensure([path.resolve('/p')], []).catch(() => undefined);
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
