// SQL 로그 기능: 터미널에 남은 글을 그 순간에 읽어 목록 창에 보낸다 (가짜 vscode). 서버가 도는 동안에는 아무것도 듣지 않는다.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { createVscodeStub, installVscodeStub } = require('../../vscodeStub');

const ROOT = path.join(__dirname, '..', '..', '..');
const P = '2026-12-11 00:10:01.123 DEBUG 1234 --- [nio-8080-exec-1] c.e.m.UserMapper.selectUser      : ';
const LOG = (id) => `${P}==>  Preparing: SELECT * FROM TB_USER WHERE ID = ?\n${P}==> Parameters: ${id}(Integer)\n${P}<==      Total: 1\n`;

/** 가짜 VS Code: 터미널(글을 들고 있음) · 클립보드 · 터미널 명령 · 목록 창 */
function setup(settings = {}) {
  const { vscode, state } = createVscodeStub(ROOT);
  Object.assign(state.settings, settings);
  const world = { clipboard: '원래 클립보드', selected: undefined, calls: [], panels: [], listeners: [], asked: [], updates: [], answer: pendingAnswer };
  const terminal = (name, text) => ({ name, text, show: (keep) => ((vscode.window.activeTerminal = world.terminals.find((t) => t.name === name)), world.calls.push(`show:${name}:${keep}`)) });
  world.terminals = [];
  world.addTerminal = (name, text) => {
    const t = terminal(name, text);
    world.terminals.push(t);
    vscode.window.terminals = world.terminals;
    vscode.window.activeTerminal = t;
    return t;
  };
  vscode.window.terminals = world.terminals;
  vscode.window.activeTerminal = undefined;
  vscode.env.clipboard = { readText: async () => world.clipboard, writeText: async (t) => void (world.clipboard = t) };
  vscode.commands.executeCommand = async (id, ...args) => {
    world.calls.push(id);
    const t = vscode.window.activeTerminal;
    if (id === 'workbench.action.terminal.selectAll') world.selected = t?.text;
    else if (id === 'workbench.action.terminal.copySelection') {
      if (world.selected !== undefined) world.clipboard = world.selected;
    } else if (id === 'workbench.action.terminal.clearSelection') world.selected = undefined;
    else if (state.commands.has(id)) return state.commands.get(id)(...args);
    return undefined;
  };
  vscode.window.showInformationMessage = async (m, ...rest) => (world.asked.push(String(m)), world.answer?.(String(m), rest));
  const baseConfig = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = (section) => ({
    ...baseConfig(section),
    inspect: (key) => ({ globalValue: state.settings[`${section}.${key}`] }),
    update: async (key, value) => {
      world.updates.push([`${section}.${key}`, value]);
      if (value === undefined) delete state.settings[`${section}.${key}`];
      else state.settings[`${section}.${key}`] = value;
    },
  });
  // 디버그 출력 · 터미널 출력을 듣는 곳을 등록하면 적어 둔다 (없어야 한다)
  vscode.debug = { registerDebugAdapterTrackerFactory: () => (world.listeners.push('debugTracker'), { dispose() {} }), onDidStartDebugSession: () => (world.listeners.push('debugStart'), { dispose() {} }) };
  vscode.window.onDidStartTerminalShellExecution = () => (world.listeners.push('shellExecution'), { dispose() {} });
  vscode.window.createWebviewPanel = () => {
    const panel = {
      posted: [],
      disposed: false,
      active: true,
      webview: {
        cspSource: 'x',
        html: '',
        asWebviewUri: (u) => u,
        postMessage: (m) => (panel.posted.push(m), Promise.resolve(true)),
        onDidReceiveMessage: (fn) => ((panel.receive = fn), { dispose() {} }),
      },
      onDidChangeViewState: () => ({ dispose() {} }),
      onDidDispose: (fn) => ((panel.onDispose = fn), { dispose() {} }),
      reveal: () => {},
      dispose: () => {
        if (panel.disposed) return;
        panel.disposed = true;
        panel.onDispose?.();
      },
    };
    world.panels.push(panel);
    return panel;
  };
  vscode.ThemeIcon = class {};
  vscode.ViewColumn = { Active: -1 };
  vscode.StatusBarAlignment = { Right: 2 };
  vscode.ConfigurationTarget = { Global: 1, Workspace: 2 };
  const memory = new Map();
  const context = { extensionUri: vscode.Uri.file(ROOT), subscriptions: [], globalState: { get: (k, d) => (memory.has(k) ? memory.get(k) : d), update: async (k, v) => void memory.set(k, v) } };
  const restore = installVscodeStub(vscode);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}out${path.sep}features${path.sep}dbConsole${path.sep}sqlLog${path.sep}`)) delete require.cache[k];
  const { sqlLog } = require(path.join(ROOT, 'out', 'features', 'dbConsole', 'sqlLog', 'index.js'));
  const subs = sqlLog.start(context);
  const run = (id, ...args) => state.commands.get(id)(...args);
  /** 목록 창이 화면에 보낸 마지막 목록 */
  const shown = async () => {
    const panel = world.panels[world.panels.length - 1];
    await panel.receive({ type: 'ready' });
    return panel.posted[panel.posted.length - 1];
  };
  const stop = () => (subs.forEach((d) => d.dispose()), restore());
  return { vscode, state, world, run, shown, stop, memory };
}

test('서버가 도는 동안에는 아무것도 듣지 않는다 (디버그 출력 · 터미널 출력을 읽는 곳을 등록하지 않음)', () => {
  const t = setup();
  try {
    assert.deepStrictEqual(t.world.listeners, []);
    assert.deepStrictEqual([...t.state.commands.keys()].filter((c) => c.startsWith('devBoost.sqlLog.')).sort(), ['devBoost.sqlLog.pick', 'devBoost.sqlLog.readSelection', 'devBoost.sqlLog.send']);
    assert.deepStrictEqual(t.world.calls, [], '켜질 때 터미널을 건드리지 않는다');
  } finally {
    t.stop();
  }
});

test('가져오기: 지금 터미널을 전체 선택 → 복사 → 선택 해제로 읽어 목록 창에, 클립보드는 원래대로', async () => {
  const t = setup({ 'terminal.integrated.scrollback': 20000 });
  try {
    t.world.addTerminal('Debug: App', LOG(10) + LOG(11));
    await t.run('devBoost.sqlLog.pick');
    assert.deepStrictEqual(t.world.calls, ['show:Debug: App:true', 'workbench.action.terminal.selectAll', 'workbench.action.terminal.copySelection', 'workbench.action.terminal.clearSelection']);
    assert.strictEqual(t.world.clipboard, '원래 클립보드');
    assert.strictEqual(t.world.selected, undefined, '선택 표시를 남기지 않는다');
    const m = await t.shown();
    assert.deepStrictEqual(m.items.map((q) => q.sql.replace(/\s+/g, ' ')), ['SELECT * FROM TB_USER WHERE ID = 11', 'SELECT * FROM TB_USER WHERE ID = 10']);
    assert.strictEqual(m.source, '터미널 "Debug: App" 6줄');
    assert.match(m.note, /6줄에서 요청 1 · 쿼리 2/);
    assert.deepStrictEqual(m.diagnose, []);
    assert.strictEqual(m.scrollback, '');
  } finally {
    t.stop();
  }
});

test('새로 고침: 같은 터미널을 다시 읽어 그 뒤에 찍힌 쿼리까지', async () => {
  const t = setup({ 'terminal.integrated.scrollback': 20000 });
  try {
    const server = t.world.addTerminal('Debug: App', LOG(1));
    t.world.addTerminal('pwsh', 'PS C:\\> dir\n'); // 그 뒤 다른 터미널을 눌렀다
    t.vscode.window.activeTerminal = server;
    await t.run('devBoost.sqlLog.pick');
    assert.strictEqual((await t.shown()).items.length, 1);
    server.text += LOG(2);
    t.vscode.window.activeTerminal = t.world.terminals[1];
    const panel = t.world.panels[0];
    await panel.receive({ type: 'reload' });
    const m = panel.posted[panel.posted.length - 1];
    assert.strictEqual(m.items.length, 2);
    assert.match(m.note, /새로 고침 — 6줄에서 요청 1 · 쿼리 2/);
    assert.strictEqual(panel.disposed, false, '읽는 동안 창이 닫히지 않는다');
    assert.strictEqual(t.world.clipboard, '원래 클립보드');
  } finally {
    t.stop();
  }
});

test('수집 필터를 바꾸면 읽어 둔 글을 새 필터로 다시 읽는다 (빠졌던 쿼리가 돌아온다)', async () => {
  const t = setup({ 'terminal.integrated.scrollback': 20000, 'devBoost.dbConsole.sqlLog.exclude': ['TB_USER'] });
  try {
    t.world.addTerminal('Debug: App', LOG(1) + LOG(2) + LOG(3));
    await t.run('devBoost.sqlLog.pick');
    const first = await t.shown();
    assert.strictEqual(first.items.length, 0);
    assert.strictEqual(first.excluded, 3);
    assert.match(first.diagnose[0], /쿼리 3개가 모두 수집 필터에 걸렸습니다/);
    const calls = t.world.calls.length;
    const panel = t.world.panels[0];
    await panel.receive({ type: 'setFilter', filter: { include: [], exclude: [], latestOnly: false }, note: '제외 풂' });
    const m = panel.posted[panel.posted.length - 1];
    assert.strictEqual(m.items.length, 3);
    assert.match(m.note, /3개 돌아옴/);
    assert.deepStrictEqual(t.world.updates, [['devBoost.dbConsole.sqlLog.exclude', []]]);
    assert.strictEqual(t.world.calls.length, calls, '터미널을 다시 읽지 않는다');
  } finally {
    t.stop();
  }
});

test('터미널이 없거나 SQL 로그가 없으면 창을 열어 까닭을 알린다', async () => {
  const t = setup({ 'terminal.integrated.scrollback': 20000 });
  try {
    await t.run('devBoost.sqlLog.pick');
    let m = await t.shown();
    assert.strictEqual(m.items.length, 0);
    assert.match(m.diagnose[0], /열린 터미널이 없습니다/);
    assert.deepStrictEqual(t.world.calls, [], '터미널 명령을 누르지 않는다');
    t.world.addTerminal('pwsh', 'PS C:\\> dir\nfile.txt\n');
    await t.run('devBoost.sqlLog.pick');
    m = await t.shown();
    assert.match(m.diagnose[0], /터미널 "pwsh" 2줄을 읽었지만 SQL 로그를 찾지 못했습니다/);
  } finally {
    t.stop();
  }
});

test('터미널 보관 줄 수가 작으면: 처음 한 번 묻고, 가득 찼으면 목록 창에 알린다', async () => {
  const t = setup({ 'terminal.integrated.scrollback': 1000 });
  try {
    t.world.addTerminal('Debug: App', 'x\n'.repeat(994) + LOG(1) + LOG(2));
    await t.run('devBoost.sqlLog.pick');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(t.world.asked.filter((m) => /늘릴까요/.test(m)).length, 1, '처음 한 번 묻는다');
    const m = await t.shown();
    assert.match(m.scrollback, /1000줄까지만 남기고 있어 앞쪽 로그는 사라졌습니다/);
    assert.strictEqual(m.items.length, 2);
    // 목록 창의 "늘리기": 무엇을 적을지 보여 주고 확인하면 설정에 적는다
    t.world.answer = (msg) => (/터미널에 남기는 줄 수를 늘립니다/.test(msg) ? '설정에 적기' : undefined);
    const panel = t.world.panels[0];
    await panel.receive({ type: 'moreScrollback' });
    assert.deepStrictEqual(t.world.updates, [['terminal.integrated.scrollback', 20000]]);
    assert.strictEqual(panel.posted[panel.posted.length - 1].scrollback, '', '늘린 뒤에는 알리지 않는다');
    await t.run('devBoost.sqlLog.pick');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(t.world.asked.filter((x) => /늘릴까요/.test(x)).length, 1, '다시 묻지 않는다');
  } finally {
    t.stop();
  }
});

test('고른 로그에서 읽기: 터미널에서 고른 글만 파싱해 목록 창에', async () => {
  const t = setup({ 'terminal.integrated.scrollback': 20000 });
  try {
    t.world.addTerminal('Debug: App', LOG(1) + LOG(2) + LOG(3));
    t.world.selected = LOG(2); // 사용자가 드래그해 둔 부분
    await t.run('devBoost.sqlLog.readSelection');
    const m = await t.shown();
    assert.deepStrictEqual(m.items.map((q) => q.sql.replace(/\s+/g, ' ')), ['SELECT * FROM TB_USER WHERE ID = 2']);
    assert.match(m.note, /터미널에서 고른 글 3줄에서 쿼리 1/);
    assert.strictEqual(t.world.clipboard, '원래 클립보드');
  } finally {
    t.stop();
  }
});

test('전에 바꿔 둔 "디버그 콘솔로" 설정: 한 번 묻고, 확인하면 console 과 색 옵션만 지운다', async () => {
  const t0 = setup({ 'terminal.integrated.scrollback': 20000 });
  try {
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(t0.world.asked, [], '설정이 없으면 묻지 않는다');
  } finally {
    t0.stop();
  }
  const t = setupWith({ 'java.debug.settings.console': 'internalConsole', 'java.debug.settings.vmArgs': '-Xmx1g -Dspring.output.ansi.enabled=ALWAYS' }, (m) => (/되돌릴까요/.test(m) ? '되돌리기' : /터미널로 되돌립니다/.test(m) ? '설정에서 지우기' : undefined));
  try {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(t.world.updates, [
      ['java.debug.settings.console', undefined],
      ['java.debug.settings.vmArgs', '-Xmx1g'],
    ]);
    assert.strictEqual(t.memory.get('devBoost.sqlLog.askRestoreTerminal'), false);
  } finally {
    t.stop();
  }
});

/** 켜지는 순간의 물음에 답해야 하는 경우 — 답을 먼저 정해 두고 켠다 */
function setupWith(settings, answer) {
  pendingAnswer = answer;
  try {
    return setup(settings);
  } finally {
    pendingAnswer = undefined;
  }
}
let pendingAnswer;
