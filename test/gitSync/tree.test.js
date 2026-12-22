// 동기화 뷰 모양: 방향을 붙인 한 목록 · 보기로 거르기 · 폴더 트리 (계산만)
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { entries, byMode, count, countText, folderTree } = require(path.join(__dirname, '..', '..', 'out', 'features', 'gitSync', 'tree.js'));

const snap = {
  incoming: { commits: [], files: [{ path: 'src/main/java/com/x/user/UserService.java', inStatus: 'M' }, { path: 'src/main/resources/mapper/UserMapper.xml', inStatus: 'M' }, { path: 'README.md', inStatus: 'M' }] },
  outgoing: { commits: [], files: [{ path: 'src/main/java/com/x/order/OrderService.java', outStatus: 'M' }, { path: 'web/src/views/UserList.vue', dirtyStatus: 'M' }], pushed: 0 },
  conflicts: [{ path: 'src/main/java/com/x/user/UserVO.java', inStatus: 'M', outStatus: 'M', conflict: 'conflict' }],
};

/** 트리를 글로 */
const dump = (at, depth = 0) => [
  ...at.folders.flatMap((f) => [`${'  '.repeat(depth)}${f.label}/ ${countText(f.counts)}`, ...dump(f, depth + 1)]),
  ...at.files.map((e) => `${'  '.repeat(depth)}${e.dir} ${path.posix.basename(e.file.path)}`),
];

test('세 묶음을 방향을 붙여 한 목록으로, 보기로 거른다 (들어올 것 · 나갈 것에는 양쪽 수정도)', () => {
  const all = entries(snap);
  assert.deepStrictEqual(count(all), { in: 3, out: 2, both: 1 });
  assert.strictEqual(countText(count(all)), '↓3 ↑2 ⇄1');
  assert.strictEqual(countText({ in: 0, out: 1, both: 0 }), '↑1');
  assert.strictEqual(byMode(all, 'all').length, 6);
  assert.deepStrictEqual(byMode(all, 'in').map((e) => e.dir).sort(), ['both', 'in', 'in', 'in']);
  assert.deepStrictEqual(byMode(all, 'out').map((e) => e.dir).sort(), ['both', 'out', 'out']);
  assert.deepStrictEqual(byMode(all, 'conflict').map((e) => e.file.path), ['src/main/java/com/x/user/UserVO.java']);
});

test('폴더 트리: 폴더 먼저, 하위 폴더 하나뿐인 폴더는 한 줄로 잇는다', () => {
  assert.deepStrictEqual(dump(folderTree(entries(snap))), [
    'src/main/ ↓2 ↑1 ⇄1',
    '  java/com/x/ ↓1 ↑1 ⇄1',
    '    order/ ↑1',
    '      out OrderService.java',
    '    user/ ↓1 ⇄1',
    '      in UserService.java',
    '      both UserVO.java',
    '  resources/mapper/ ↓1',
    '    in UserMapper.xml',
    'web/src/views/ ↑1',
    '  out UserList.vue',
    'in README.md',
  ]);
  const tree = folderTree(entries(snap));
  assert.strictEqual(tree.folders[0].path, 'src/main');
  assert.strictEqual(tree.folders[0].folders[0].path, 'src/main/java/com/x');
  assert.deepStrictEqual(folderTree([]), { folders: [], files: [] });
});
