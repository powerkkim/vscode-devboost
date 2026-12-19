// DB 콘솔 mapper XML 색인: 비동기로 읽기 · 감시 이벤트를 모아 알림 한 번
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createVscodeStub, installVscodeStub } = require('../../vscodeStub');

const ROOT = path.join(__dirname, '..', '..', '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const xml = (ns) => `<?xml version="1.0"?>\n<mapper namespace="${ns}">\n<select id="a">select 1</select>\n</mapper>\n`;

test('mapper XML 색인: 파일을 비동기로 읽고, 몰려든 변경은 모아서 알림 한 번', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devboost-mapper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = [];
  for (let i = 0; i < 70; i++) {
    const f = path.join(dir, `M${i}.xml`);
    fs.writeFileSync(f, xml(`com.ex.M${i}Mapper`));
    files.push(f);
  }
  fs.writeFileSync(path.join(dir, 'pom.xml'), '<project/>');
  files.push(path.join(dir, 'pom.xml'));

  const { vscode, Uri } = createVscodeStub(ROOT);
  const handlers = {};
  // 가짜 workspace 에 감시자 · 파일 찾기를 넣는다
  const target = vscode.workspace;
  const keep = { createFileSystemWatcher: target.createFileSystemWatcher, findFiles: target.findFiles };
  target.createFileSystemWatcher = () => ({
    onDidCreate: (f) => ((handlers.create = f), { dispose() {} }),
    onDidChange: (f) => ((handlers.change = f), { dispose() {} }),
    onDidDelete: (f) => ((handlers.delete = f), { dispose() {} }),
    dispose() {},
  });
  target.findFiles = async () => files.map((f) => Uri.file(f));
  const restore = installVscodeStub(vscode);
  t.after(() => {
    restore();
    Object.assign(target, keep);
  });
  const { MapperIndex } = require(path.join(ROOT, 'out', 'features', 'dbConsole', 'mybatis', 'mapperIndex.js'));
  const idx = new MapperIndex();
  t.after(() => idx.dispose());
  let fired = 0;
  idx.onDidChange(() => fired++);

  // 만드는 동안 온 변경도 버리지 않는다
  const building = idx.ensureBuilt();
  fs.writeFileSync(files[20], xml('com.ex.DuringBuildMapper'));
  handlers.change(Uri.file(files[20]));
  await building;
  assert.strictEqual(idx.ready, true);
  assert.strictEqual(fired, 1);
  await wait(400);
  assert.strictEqual(fired, 2, '만든 뒤 모아 둔 변경 처리');
  assert.ok(idx.docFor('com.ex.DuringBuildMapper'), '만드는 동안 바뀐 namespace');
  fired = 1;
  assert.ok(idx.docFor('com.ex.M5Mapper'), '찾은 mapper');
  assert.strictEqual(idx.docFor('nope'), undefined);

  // namespace 를 바꾼 파일 여러 개 → 모아서 한 번
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(files[i], xml(`com.ex.New${i}Mapper`));
    handlers.change(Uri.file(files[i]));
    handlers.change(Uri.file(files[i]));
  }
  await wait(100);
  assert.strictEqual(fired, 1, '모으는 동안은 알리지 않음');
  await wait(400);
  assert.strictEqual(fired, 2, '한 번만 알림');
  assert.ok(idx.docFor('com.ex.New3Mapper'));
  assert.strictEqual(idx.docFor('com.ex.M3Mapper'), undefined, '옛 namespace 는 빠짐');

  // 지우면 바로 빠진다
  handlers.delete(Uri.file(files[10]));
  assert.strictEqual(idx.docFor('com.ex.M10Mapper'), undefined);
});
