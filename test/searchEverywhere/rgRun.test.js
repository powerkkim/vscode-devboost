// rg 실행 방식: 스레드 제한 인자, 차례로 돌리기, 몰려드는 변경을 기다리는 예약
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const OUT = path.join(__dirname, '..', '..', 'out', 'features', 'searchEverywhere', 'search');
const { setRgThreads, threadArgs, inTurn } = require(path.join(OUT, 'rgRun.js'));

const { autoThreads, rgThreads } = require(path.join(OUT, 'rgRun.js'));

test('자동(기본): 코어의 1/3, 최소 2', () => {
  assert.deepStrictEqual([64, 32, 16, 12, 8, 6, 4, 2, 1].map((c) => autoThreads(c)), [21, 11, 5, 4, 3, 2, 2, 2, 2]);
});

test('스레드 인자: 0 · 음수 · 없음은 자동, 적은 값 그대로, 배수, 코어 수를 넘지 않음', (t) => {
  t.after(() => setRgThreads(0));
  const cores = os.cpus().length;
  const auto = Math.min(cores, autoThreads(cores));
  for (const v of [undefined, 0, -3, NaN]) {
    setRgThreads(v);
    assert.strictEqual(rgThreads(), auto, String(v));
    assert.deepStrictEqual(threadArgs(), ['--threads', String(auto)]);
  }
  assert.deepStrictEqual(threadArgs(2), ['--threads', String(Math.min(cores, auto * 2))]);
  setRgThreads(1);
  assert.deepStrictEqual(threadArgs(), ['--threads', '1']);
  setRgThreads(1000);
  assert.deepStrictEqual(threadArgs(), ['--threads', String(cores)]);
  // 32코어 PC 기준
  setRgThreads(0);
  assert.strictEqual(rgThreads(32), 11);
  setRgThreads(10);
  assert.strictEqual(rgThreads(32), 10);
  assert.strictEqual(rgThreads(4), 4);
});

test('inTurn: 한 번에 하나씩 차례로, 앞의 것이 실패해도 다음 것이 돈다', async () => {
  const log = [];
  let running = 0;
  let most = 0;
  const job = (name, ms, fail) => () =>
    new Promise((resolve, reject) => {
      running++;
      most = Math.max(most, running);
      log.push('시작 ' + name);
      setTimeout(() => {
        running--;
        log.push('끝 ' + name);
        fail ? reject(new Error(name)) : resolve(name);
      }, ms);
    });
  const a = inTurn(job('a', 30));
  const b = inTurn(job('b', 5, true));
  const c = inTurn(job('c', 1));
  assert.strictEqual(await a, 'a');
  await assert.rejects(b, /b/);
  assert.strictEqual(await c, 'c');
  assert.strictEqual(most, 1);
  assert.deepStrictEqual(log, ['시작 a', '끝 a', '시작 b', '끝 b', '시작 c', '끝 c']);
});

// ── 몰려드는 변경: 잠잠해질 때까지 기다렸다가 한 번만 처리
const { ClassIndex } = require(path.join(OUT, 'classIndex.js'));
const { FileIndex } = require(path.join(OUT, 'fileIndex.js'));
const { findRg } = require('../helpers');
const RG = findRg();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimings(cls, values, t) {
  const keep = { BATCH_MS: cls.BATCH_MS, QUIET_MS: cls.QUIET_MS, MAX_WAIT_MS: cls.MAX_WAIT_MS };
  Object.assign(cls, values);
  t.after(() => Object.assign(cls, keep));
}

test('클래스 색인: 저장 몇 개는 BATCH_MS 뒤 한 번, 몰려드는 변경은 멈춘 뒤 한 번', async (t) => {
  withTimings(ClassIndex, { BATCH_MS: 20, QUIET_MS: 80, MAX_WAIT_MS: 5000 }, t);
  const idx = new ClassIndex('rg');
  let flushed = 0;
  idx.flush = async () => void flushed++;
  // 몇 개: 처음 예약한 시각에서 BATCH_MS 뒤 (뒤따른 변경이 미루지 않는다)
  idx.queueUpdate('/p/A.java');
  await wait(10);
  idx.queueUpdate('/p/B.java');
  await wait(25);
  assert.strictEqual(flushed, 1);
  // 몰려듦: 세 번에 나눠 들어와도(사이 40ms < QUIET 80ms) 끝난 뒤 한 번
  for (let wave = 0; wave < 3; wave++) {
    for (let i = 0; i < 30; i++) idx.queueUpdate(`/p/w${wave}/F${i}.java`);
    await wait(40);
    assert.strictEqual(flushed, 1, `wave ${wave}`);
  }
  await wait(120);
  assert.strictEqual(flushed, 2);
});

test('클래스 색인: 변경이 끊이지 않아도 MAX_WAIT_MS 를 넘기지 않는다', async (t) => {
  withTimings(ClassIndex, { BATCH_MS: 20, QUIET_MS: 60, MAX_WAIT_MS: 150 }, t);
  const idx = new ClassIndex('rg');
  let flushed = 0;
  idx.flush = async () => void flushed++;
  const started = Date.now();
  let n = 0;
  while (Date.now() - started < 400) {
    for (let i = 0; i < 30; i++) idx.queueUpdate(`/p/F${n++}.java`);
    await wait(20);
  }
  assert.ok(flushed >= 1, `flushed ${flushed}`);
});

test('파일별 색인: 몰려드는 변경은 멈춘 뒤 한 번, 200개를 넘으면 전체를 다시 만든다', async (t) => {
  if (!RG) return t.skip('rg 없음');
  withTimings(FileIndex, { BATCH_MS: 20, QUIET_MS: 80, MAX_WAIT_MS: 5000 }, t);
  const root = path.resolve('/p');
  const calls = [];
  const spec = { name: '시험', accepts: (f) => f.endsWith('.java'), args: (paths, ex) => (calls.push(paths.length), ['--version']), parse: () => new Map() };
  const idx = new FileIndex(RG, spec); // rg --version: 바로 끝남
  await idx.ensure([root], []);
  assert.deepStrictEqual(calls, [1]);
  let flushed = 0;
  const real = idx.flush.bind(idx);
  idx.flush = async () => (flushed++, real());
  for (let wave = 0; wave < 3; wave++) {
    for (let i = 0; i < 100; i++) idx.queueUpdate(path.join(root, `w${wave}`, `F${i}.java`));
    await wait(40);
    assert.strictEqual(flushed, 0, `wave ${wave}`);
  }
  await wait(200);
  assert.strictEqual(flushed, 1);
  // 300개 → 파일을 인자로 넘기지 않고 전체(폴더 1곳)를 다시 만든다
  assert.deepStrictEqual(calls, [1, 1]);
  assert.strictEqual(idx.ready, true);
});
