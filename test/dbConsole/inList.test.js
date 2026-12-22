// DB 콘솔: 결과 표의 한 열에서 고른 값 → IN 목록
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { toInList, IN_LIST_LIMIT } = require(path.join(__dirname, '..', '..', 'out', 'features', 'dbConsole', 'sql', 'inList.js'));

const str = { name: 'PART_NO', type: 'VARCHAR2', numeric: false };
const num = { name: 'SEQ', type: 'NUMBER', numeric: true };

test('글자 칸은 따옴표, 숫자 칸은 그대로', () => {
  assert.equal(toInList(['A001', 'A002'], str).text, "('A001', 'A002')");
  assert.equal(toInList(['1', '2.5', '-3'], num).text, '(1, 2.5, -3)');
});

test("값 안의 ' 는 '' 로", () => {
  assert.equal(toInList(["O'Brien"], str).text, "('O''Brien')");
});

test('중복은 처음 것만(고른 순서 그대로), NULL 은 뺀다', () => {
  const r = toInList(['B', null, 'A', 'B', null, 'A', 'C'], str);
  assert.deepEqual(r, { text: "('B', 'A', 'C')", count: 3, duplicates: 2, nulls: 2 });
});

test('모두 NULL 이면 빈 글', () => {
  assert.deepEqual(toInList([null, null], str), { text: '', count: 0, duplicates: 0, nulls: 2 });
});

test('DB 마다 글자 표기: Oracle 날짜는 TO_DATE, MySQL 은 백슬래시를 겹친다', () => {
  const date = { name: 'REG_DT', type: 'DATE', numeric: false };
  assert.equal(toInList(['2026-12-22 10:00:00'], date, 'oracle').text, "(TO_DATE('2026-12-22 10:00:00', 'YYYY-MM-DD HH24:MI:SS'))");
  assert.equal(toInList(['2026-12-22 10:00:00'], date, 'postgres').text, "('2026-12-22 10:00:00')");
  assert.equal(toInList(['a\\b'], str, 'mysql').text, "('a\\\\b')");
});

test('Oracle 한도 1,000개를 넘어도 그대로 만든다 (알림은 화면 쪽에서)', () => {
  const r = toInList(Array.from({ length: 1500 }, (_, i) => String(i)), num);
  assert.equal(IN_LIST_LIMIT, 1000);
  assert.equal(r.count, 1500);
});
