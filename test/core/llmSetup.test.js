// 로컬 LLM 설정: 저장소 설정으로는 켜거나 주소를 바꿀 수 없음 · 바깥 주소는 허락 · 못 찾으면 잠시 기억
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { installVscodeStub } = require('../vscodeStub');

const OUT = path.join(__dirname, '..', '..', 'out', 'core', 'llmSetup.js');

/** devBoost.llm 설정을 사용자(global) · 저장소(workspace) 값으로 나눠 흉내 */
function makeVscode({ global = {}, workspace = {}, answer }) {
  const prompts = [];
  const state = new Map();
  const vscode = {
    workspace: {
      getConfiguration: () => ({
        get: (k, d) => (k in workspace ? workspace[k] : k in global ? global[k] : d),
        inspect: (k) => ({ globalValue: global[k], workspaceValue: workspace[k] }),
        update: async (k, v) => (global[k] = v),
      }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    window: {
      showWarningMessage: async (msg, ...rest) => (prompts.push(msg), answer),
      showInformationMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      withProgress: async (_o, f) => f({}, { onCancellationRequested: () => ({ dispose() {} }) }),
      showQuickPick: async () => undefined,
    },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
  };
  const context = { globalState: { get: (k, d) => state.get(k) ?? d, update: async (k, v) => state.set(k, v) } };
  return { vscode, context, prompts, state };
}

async function server(t, handler) {
  let hits = 0;
  const s = http.createServer((req, res) => {
    hits++;
    handler(req, res);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => s.close(r)));
  return { port: s.address().port, hits: () => hits };
}

const modelsReply = (ids) => (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
};

function load(t, env) {
  const restore = installVscodeStub(env.vscode);
  delete require.cache[require.resolve(OUT)];
  delete require.cache[require.resolve(path.join(__dirname, '..', '..', 'out', 'core', 'log.js'))];
  const mod = require(OUT);
  const subs = mod.startLlm(env.context);
  t.after(() => {
    subs.forEach((d) => d.dispose());
    restore();
    delete require.cache[require.resolve(OUT)];
  });
  return mod;
}

test('저장소(.vscode/settings.json) 설정만으로는 켜지지도, 주소가 바뀌지도 않는다', async (t) => {
  const s = await server(t, modelsReply(['m']));
  const env = makeVscode({ workspace: { enabled: true, server: 'custom', url: `http://127.0.0.1:${s.port}`, model: 'm' } });
  const { getLlm } = load(t, env);
  assert.strictEqual(await getLlm(), undefined);
  assert.strictEqual(s.hits(), 0, '서버를 건드리지도 않음');
});

test('사용자 설정으로 켜면 연결, 모델이 비어 있으면 서버를 찾지도 않는다', async (t) => {
  const s = await server(t, modelsReply(['m']));
  const env = makeVscode({ global: { enabled: true, server: 'custom', url: `http://localhost:${s.port}`, model: '' } });
  const { getLlm } = load(t, env);
  assert.strictEqual(await getLlm(), undefined);
  assert.strictEqual(s.hits(), 0);
  env.vscode.workspace.getConfiguration().update('model', 'm');
  const c = await getLlm();
  assert.strictEqual(c.model, 'm');
  assert.strictEqual(c.server.base, `http://127.0.0.1:${s.port}/v1`, 'localhost → 127.0.0.1');
  assert.deepStrictEqual(env.prompts, [], 'PC 안의 주소는 묻지 않음');
});

test('이 PC 밖의 주소는 처음 한 번 허락을 받고, 허락한 호스트는 기억한다', async (t) => {
  // 바깥 주소를 흉내: 0.0.0.0 으로 열고 이 PC 의 다른 이름(127.0.0.1 이 아닌)으로 — 여기서는 판정만 보므로 연결 실패해도 됨
  const s = await server(t, modelsReply(['m']));
  const host = `localtest-${s.port}.invalid`;
  // 찾기는 성공해야 하므로 fetch 를 가로채 바깥 주소 요청을 로컬 서버로 돌린다
  const realFetch = global.fetch;
  global.fetch = (url, init) => realFetch(String(url).replace(`http://${host}`, `http://127.0.0.1:${s.port}`), init);
  t.after(() => (global.fetch = realFetch));
  const env = makeVscode({ global: { enabled: true, server: 'custom', url: `http://${host}`, model: 'm' }, answer: '허락' });
  const { getLlm } = load(t, env);
  const c = await getLlm();
  assert.strictEqual(env.prompts.length, 1);
  assert.match(env.prompts[0], /이 PC 밖/);
  assert.ok(c, '허락 후 연결');
  assert.deepStrictEqual(env.state.get('devBoost.llm.approvedHosts'), [host]);
  const n = env.prompts.length;
  await getLlm();
  assert.strictEqual(env.prompts.length, n, '허락한 호스트는 다시 묻지 않음');
});

test('서버를 못 찾으면 잠시 기억해 부를 때마다 다시 찾지 않는다, 동시에 불러도 한 번', async (t) => {
  const s = await server(t, (req, res) => res.end('<html>다른 프로그램</html>'));
  const env = makeVscode({ global: { enabled: true, server: 'custom', url: `http://127.0.0.1:${s.port}`, model: 'm' } });
  const { getLlm } = load(t, env);
  const got = await Promise.all([getLlm(), getLlm(), getLlm()]);
  assert.deepStrictEqual(got, [undefined, undefined, undefined]);
  assert.strictEqual(s.hits(), 1, '동시에 불러도 찾기는 한 번');
  await getLlm();
  assert.strictEqual(s.hits(), 1, '실패를 기억');
});

test('바깥 주소 허락 창: 동시에 불려도 하나, 거절은 기억해 다시 묻지 않는다', async (t) => {
  const s = await server(t, modelsReply(['m']));
  const host = `remote-${s.port}.invalid`;
  const realFetch = global.fetch;
  global.fetch = (url, init) => realFetch(String(url).replace(`http://${host}`, `http://127.0.0.1:${s.port}`), init);
  t.after(() => (global.fetch = realFetch));
  const env = makeVscode({ global: { enabled: true, server: 'custom', url: `http://${host}`, model: 'm' } });
  let release;
  env.vscode.window.showWarningMessage = (msg) => (env.prompts.push(msg), new Promise((r) => (release = r)));
  const { getLlm } = load(t, env);
  const calls = [getLlm(), getLlm(), getLlm()];
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(env.prompts.length, 1, '창은 하나');
  release(undefined); // 거절
  assert.deepStrictEqual(await Promise.all(calls), [undefined, undefined, undefined]);
  await getLlm();
  await getLlm();
  assert.strictEqual(env.prompts.length, 1, '거절 후 다시 묻지 않음');
});

test('찾는 도중 설정이 바뀌면 옛 결과로 연결하지 않는다', async (t) => {
  let respond;
  const s = await server(t, (req, res) => (respond = () => modelsReply(['m'])(req, res)));
  const env = makeVscode({ global: { enabled: true, server: 'custom', url: `http://127.0.0.1:${s.port}`, model: 'm' } });
  let onChange;
  env.vscode.workspace.onDidChangeConfiguration = (f) => ((onChange = f), { dispose() {} });
  const { getLlm } = load(t, env);
  const p = getLlm();
  await new Promise((r) => setTimeout(r, 50));
  onChange({ affectsConfiguration: () => true }); // 설정 바뀜
  respond();
  assert.strictEqual(await p, undefined);
});
