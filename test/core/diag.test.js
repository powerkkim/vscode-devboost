// 진단 기록(core/diag): 세기 · 구간 넘기기 · 보고서. vscode 없이 돈다.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { Diag, BUCKET_MS } = require(path.join(__dirname, '..', '..', 'out', 'core', 'diag.js'));

function make() {
  const d = new Diag();
  let t = 1_700_000_000_000 - (1_700_000_000_000 % BUCKET_MS);
  d.now = () => t;
  return { d, tick: (ms) => (t += ms) };
}

test('꺼져 있어도 횟수 · 시간을 세고, 보고서의 합계 · 구간에 나온다', () => {
  const { d, tick } = make();
  d.count('파일 바뀜', 3);
  d.count('파일 생김');
  d.time('rg 실행 (클래스 색인)', 120);
  d.time('rg 실행 (클래스 색인)', 80);
  tick(BUCKET_MS);
  d.count('파일 바뀜');
  const r = d.report(['DevBoost 0.0.0']);
  assert.match(r, /- DevBoost 0\.0\.0/);
  assert.match(r, /진단 기록: 꺼짐/);
  assert.match(r, /\| rg 실행 \(클래스 색인\) \| 2 \| 200 \| 120 \|/);
  assert.match(r, /\| 파일 바뀜 \| 4 \| 0 \| 0 \|/);
  // 구간 둘: 첫 구간은 파일 이벤트 4 + rg, 둘째는 1
  const rows = r.split('\n').filter((l) => /^\| \d\d:\d\d:\d\d \|/.test(l));
  assert.strictEqual(rows.length, 2);
  assert.match(rows[0], /\| 4 \| rg 실행 \(클래스 색인\) 2회 200ms \|/);
  assert.match(rows[1], /\| 1 \|  \|/);
});

test('start() 는 끝낼 때까지의 시간을 한 번만 센다', () => {
  const { d, tick } = make();
  const end = d.start('git 실행');
  tick(40);
  end();
  end();
  assert.match(d.report(), /\| git 실행 \| 1 \| 40 \| 40 \|/);
});

test('꺼져 있으면 내보내지 않고, 켜면 기록(note)과 일이 있던 구간을 한 줄씩 내보낸다', (t) => {
  const { d, tick } = make();
  const lines = [];
  d.setSink((l) => lines.push(l));
  d.note('꺼져 있을 때');
  d.count('파일 바뀜');
  tick(BUCKET_MS);
  d.count('파일 바뀜');
  assert.deepStrictEqual(lines, []);
  d.setEnabled(true);
  t.after(() => d.reset());
  assert.strictEqual(d.enabled, true);
  d.count('파일 바뀜', 250);
  d.note('클래스 색인 전체 다시 만듦');
  tick(BUCKET_MS);
  d.count('파일 바뀜'); // 구간이 넘어가며 앞 구간을 내보낸다
  assert.ok(lines.some((l) => /진단 기록 켬/.test(l)));
  assert.ok(lines.some((l) => /클래스 색인 전체 다시 만듦/.test(l)));
  assert.ok(lines.some((l) => /파일 이벤트 251/.test(l)), lines.join('\n'));
  const r = d.report();
  assert.match(r, /진단 기록: 켜짐/);
  assert.match(r, /- \d\d:\d\d:\d\d 꺼져 있을 때/);
  d.setEnabled(false);
  assert.strictEqual(d.enabled, false);
});

test('구간은 30분치(360개)만 기억한다', () => {
  const { d, tick } = make();
  for (let i = 0; i < 400; i++) {
    d.count('파일 바뀜');
    tick(BUCKET_MS);
  }
  const r = d.report();
  assert.match(r, /\| 파일 바뀜 \| 360 \|/);
  assert.match(r, /최근 240개/);
});
