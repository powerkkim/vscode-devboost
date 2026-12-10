import * as vscode from 'vscode';
import { LoggedQuery, QueryGroup, consoleText, displaySql, excludeWords, groupInfo, groupTitle, offsetText, queryInfo, queryMapper, queryTitle, repeatKey, repeats, summarize } from './parse';
import { newNonce } from '../../../core/webview';

/**
 * 최근 쿼리를 고르는 창. 보기 둘:
 *  - 요청별(기본): 왼쪽 최근 요청(GET /url · 상태 · 시간 · 쿼리 수 · N+1), 오른쪽에 그 요청의 쿼리를 돈 차례대로(+ms, 반복은 ×n 로 접음)와 고른 쿼리의 SQL.
 *    `묶음째 새 콘솔로` 는 요청의 쿼리를 차례로 한 콘솔에 넣는다 (반복은 처음 것만)
 *  - 쿼리별: 왼쪽 쿼리 목록(종류·쿼리 id·테이블·조건), 오른쪽에 고른 쿼리의 전체 SQL.
 * 창을 여는 순간 터미널에서 읽어 온 목록을 보여 준다 — 그 뒤에 찍힌 로그는 `새로 고침` 으로 다시 읽는다 (고르는 동안 목록이 밀리지 않게).
 * 다른 곳을 누르면 닫힌다.
 * 오른쪽 아래 수집 필터 칸에서 제외 · 포함 낱말을 보고(칩) 더하고(⊕ 고른 쿼리의 id · 테이블, 또는 직접 입력) ✕ 로 뺀다.
 * 화면 나누기: 왼쪽 목록 | 오른쪽, 요청 안 쿼리 | SQL 의 경계선을 끌어 크기를 바꾸고, 수집 필터 칸은 접어 둔다(기본). `SQL 크게` 는 오른쪽을 SQL 로 채운다.
 * 크기 · 접힘은 기억한다(globalState). `새로 고침` 은 터미널을 다시 읽는다 (창은 그대로).
 * 필터를 바꾸면 목록을 다시 받는다 (풀린 쿼리는 돌아오고, 걸린 쿼리는 빠진다). 쿼리가 없으면 왜 없는지를 보인다.
 */

export interface SqlLogFilter {
  include: string[];
  exclude: string[];
  latestOnly: boolean;
}

type Entry = LoggedQuery & { id: number; group: string };

interface Deps {
  /** 지금의 최근 쿼리 (새 것부터) */
  items: () => readonly Entry[];
  /** 지금의 최근 요청 (늦게 시작한 것부터) */
  groups: () => QueryGroup[];
  /** 열 때 아래에 보일 한 줄 (읽은 줄 수 · 요청 수) */
  note?: string;
  /** N+1 로 볼 반복 횟수 */
  nPlusOne: number;
  /** 고른 쿼리를 DB 콘솔로 */
  send: (q: LoggedQuery) => Promise<void>;
  /** 요청 하나를 DB 콘솔로 */
  sendGroup: (g: QueryGroup) => Promise<void>;
  timeText: (ms: number) => string;
  /** 로그에 찍힌 시각(없으면 읽은 시각) */
  whenText: (x: { at?: number; time: number }) => string;
  /** 수집 필터로 빠져 있는 쿼리 수 */
  excluded: () => number;
  /** 지금 수집 필터 */
  filter: () => SqlLogFilter;
  /** 수집 필터를 바꾼다 (목록에서 빠진 수 · 돌아온 수) */
  setFilter: (f: SqlLogFilter) => Promise<{ removed: number; restored: number }>;
  /** 쿼리가 없을 때 까닭 */
  diagnose: () => string[];
  /** 읽은 곳 ("터미널 "Debug: App" 1234줄") */
  source: () => string;
  /** 터미널 보관 줄 수가 모자라 앞쪽 로그가 밀려났을 때의 안내 ('' 이면 없음) */
  scrollbackNote: () => string;
  /** 터미널 보관 줄 수 늘리기 (바꿨으면 true) */
  moreScrollback: () => Promise<boolean>;
  /** 고른 로그에서 읽기 */
  readSelection: () => Promise<void>;
  /** 터미널을 다시 읽는다 (아래에 보일 한 줄) */
  reload: () => Promise<string>;
  /** 창이 닫힘 */
  closed: () => void;
}

let current: vscode.WebviewPanel | undefined;

export function closeSqlLogPicker() {
  current?.dispose();
}

/** 화면 나누기 크기 · 수집 필터 접힘을 기억하는 곳 */
const LAYOUT_KEY = 'devBoost.sqlLog.layout';

export function showSqlLogPicker(context: vscode.ExtensionContext, deps: Deps) {
  current?.dispose(); // 다시 열면 최신 목록으로
  // 연 순간의 목록 (쿼리 객체는 건수·시간이 나중에 채워질 수 있어 값으로 떠 둔다)
  let snapshot: Entry[] = deps.items().map((q) => ({ ...q }));
  let groupSnap: QueryGroup[] = deps.groups().map((g) => ({ ...g, req: g.req && { ...g.req } }));
  /** 터미널을 다시 읽는 동안 (그 사이 포커스가 옮겨 가도 창을 닫지 않는다) */
  let busy = false;
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media', 'dbConsole', 'sqlLog');
  const panel = vscode.window.createWebviewPanel(
    'devBoost.sqlLog',
    'SQL 로그',
    { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
    { enableScripts: true, localResourceRoots: [mediaRoot] }
  );
  current = panel;
  panel.iconPath = new vscode.ThemeIcon('database');
  const subs: vscode.Disposable[] = [];
  let sending = false;

  const post = (note = '') =>
    panel.webview.postMessage({
      type: 'init',
      note,
      openedAt: deps.timeText(Date.now()),
      excluded: deps.excluded(),
      filter: deps.filter(),
      diagnose: deps.diagnose(),
      source: deps.source(),
      scrollback: deps.scrollbackNote(),
      view: context.globalState.get<string>('devBoost.sqlLog.view', 'request'),
      layout: context.globalState.get<unknown>(LAYOUT_KEY, {}),
      groups: groupSnap.map((g) => ({
        key: g.key,
        title: groupTitle(g),
        method: g.req?.method ?? '',
        info: groupInfo(g),
        status: g.req?.status ?? 0,
        time: deps.whenText(g.req ?? g.queries[0] ?? { time: Date.now() }),
        overflow: g.overflow,
        nplus: repeats(g.queries, deps.nPlusOne).map((r) => ({ key: r.key, title: r.title, count: r.count })),
        ids: g.queries.map((q) => q.id),
        offsets: Object.fromEntries(g.queries.map((q) => [q.id, offsetText(g, q)])),
      })),
      items: snapshot.map((q) => ({
        id: q.id,
        group: q.group,
        rk: repeatKey(q),
        title: queryTitle(q),
        mapper: queryMapper(q),
        ...summarize(q.sql),
        info: queryInfo(q),
        time: deps.whenText(q),
        warn: q.warn ?? '',
        sql: displaySql(q),
        excludes: excludeWords(q),
      })),
    });

  panel.webview.onDidReceiveMessage(
    async (m: { type: string; id?: number; key?: string; view?: string; filter?: SqlLogFilter; note?: string; layout?: unknown }) => {
      const q = snapshot.find((x) => x.id === m.id);
      if (m.type === 'ready') {
        void post(deps.note ?? '');
      } else if (m.type === 'close') {
        panel.dispose();
      } else if (m.type === 'copy' && q) {
        await vscode.env.clipboard.writeText(consoleText(q, deps.whenText(q)));
        void panel.webview.postMessage({ type: 'copied' });
      } else if (m.type === 'setFilter' && m.filter) {
        let note = m.note ?? '';
        try {
          const r = await deps.setFilter(m.filter);
          const parts = [r.removed ? `${r.removed}개 빠짐` : '', r.restored ? `${r.restored}개 돌아옴` : ''].filter(Boolean);
          if (parts.length) note += ` · 목록에서 ${parts.join(' · ')}`;
        } catch (e) {
          note = '필터를 저장하지 못했습니다: ' + (e instanceof Error ? e.message : String(e));
        }
        snapshot = deps.items().map((x) => ({ ...x }));
        groupSnap = deps.groups().map((g) => ({ ...g, req: g.req && { ...g.req } }));
        void post(note);
      } else if (m.type === 'reload' && !busy) {
        busy = true;
        let note = '';
        try {
          note = await deps.reload();
        } finally {
          busy = false;
        }
        if (current !== panel) return;
        snapshot = deps.items().map((x) => ({ ...x }));
        groupSnap = deps.groups().map((g) => ({ ...g, req: g.req && { ...g.req } }));
        panel.reveal(undefined, false);
        void post(note || ' ');
      } else if (m.type === 'layout' && m.layout && typeof m.layout === 'object') {
        void context.globalState.update(LAYOUT_KEY, m.layout);
      } else if (m.type === 'view' && m.view) {
        void context.globalState.update('devBoost.sqlLog.view', m.view);
      } else if (m.type === 'sendGroup' && !sending) {
        const g = groupSnap.find((x) => x.key === m.key);
        if (!g) return;
        sending = true;
        panel.dispose();
        await deps.sendGroup(g);
      } else if (m.type === 'moreScrollback') {
        busy = true; // 확인 창이 뜨는 동안 닫히지 않게
        let done = false;
        try {
          done = await deps.moreScrollback();
        } finally {
          busy = false;
        }
        if (current !== panel) return;
        panel.reveal(undefined, false);
        void post(done ? '터미널 보관 줄 수를 늘렸습니다 — 지금부터 찍히는 로그에 적용됩니다' : ' ');
      } else if (m.type === 'readSelection') {
        await deps.readSelection();
      } else if (m.type === 'send' && q && !sending) {
        sending = true; // 콘솔이 열리며 포커스가 옮겨 가도 여기서 닫는다
        panel.dispose();
        await deps.send(q);
      }
    },
    null,
    subs
  );
  panel.onDidChangeViewState((e) => !e.webviewPanel.active && !busy && panel.dispose(), null, subs);
  panel.onDidDispose(
    () => {
      if (current === panel) {
        current = undefined;
        deps.closed();
      }
      subs.forEach((d) => d.dispose());
    },
    null,
    subs
  );

  const css = panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'picker.css'));
  const js = panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'picker.js'));
  const n = newNonce();
  panel.webview.html = `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${n}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${css}" rel="stylesheet">
  <title>SQL 로그</title>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <span class="seg" role="tablist"><button id="vReq" role="tab" title="요청 단위로 (Ctrl+1)">요청별</button><button id="vQuery" role="tab" title="쿼리 단위로 (Ctrl+2)">쿼리별</button></span>
      <input id="filter" type="text" placeholder="URL · 테이블 · 이름 · 값으로 찾기 (띄어 쓰면 모두 포함)" spellcheck="false" autocomplete="off">
      <span class="count" id="count"></span>
      <button id="reload" title="터미널을 다시 읽기 — 화면을 조회한 뒤 누르면 방금 돈 쿼리가 보입니다 (F5)">새로 고침</button>
    </div>
    <div class="main" id="main">
      <div id="list"></div>
      <div class="split col" id="splitCol" title="끌어서 너비 바꾸기 (두 번 누르면 처음 크기)"></div>
      <div class="right" id="right">
        <div id="head"></div>
        <div id="inner"></div>
        <div class="split row" id="splitRow" title="끌어서 높이 바꾸기 (두 번 누르면 처음 크기)"></div>
        <pre id="sql"></pre>
        <div class="acts">
          <button class="primary" id="sendGroup" title="이 요청의 쿼리를 돈 차례대로 한 콘솔에 (반복은 처음 것만, Enter)">묶음째 새 콘솔로</button>
          <button id="send" title="고른 쿼리 하나만 새 콘솔에">새 콘솔로 옮기기</button>
          <button id="copy">복사</button>
          <span class="sp"></span>
          <button id="max" title="쿼리 목록 · 수집 필터를 가리고 SQL 을 크게 (다시 누르면 돌아옴)">SQL 크게</button>
        </div>
        <div class="rulesHead"><button id="rulesToggle" title="가져올 때 거르는 필터 (제외 · 포함) 펴기 · 접기">▸ 수집 필터</button><span id="rulesSum"></span><span class="sp"></span><span id="filtered"></span></div>
        <div class="rules" id="rules" title="가져올 때 거르는 필터 — 쿼리 id · mapper 이름 · SQL 글에서 낱말 단위로 찾음 (대소문자 무시, * 는 이름 글자 여럿)">
          <div class="rule"><span class="lbl">수집 제외</span><span class="words"><span class="chips" id="exChips"></span><span class="sugg" id="exSugg"></span></span><input id="exAdd" type="text" placeholder="+ 낱말 (Enter)" spellcheck="false" autocomplete="off"></div>
          <div class="rule"><span class="lbl">포함만</span><span class="words"><span class="chips" id="inChips"></span><span class="sugg" id="inSugg"></span></span><input id="inAdd" type="text" placeholder="+ 낱말 (비우면 모두)" spellcheck="false" autocomplete="off"></div>
          <div class="rule"><label class="latest"><input type="checkbox" id="latestOnly"> 같은 쿼리는 최근 하나만</label></div>
        </div>
      </div>
    </div>
    <div class="foot">
      <span id="keys1"><kbd>↑</kbd> <kbd>↓</kbd> 요청 · <kbd>Alt</kbd>+<kbd>↑</kbd> <kbd>↓</kbd> 안의 쿼리</span>
      <span id="keys2"><kbd>Enter</kbd> 묶음째 새 콘솔로 · <kbd>Alt</kbd>+<kbd>Enter</kbd> 고른 쿼리만 (실행은 직접)</span>
      <span><kbd>Ctrl+C</kbd> 복사</span>
      <span><kbd>Esc</kbd> 닫기</span>
      <span class="sp"></span>
      <button id="more" class="warn" hidden title="terminal.integrated.scrollback 을 늘려 더 많은 로그가 터미널에 남게 합니다 (무엇을 적을지 보여 주고 확인받음)"></button>
      <span id="note"></span>
      <span id="opened"></span>
    </div>
  </div>
  <script nonce="${n}" src="${js}"></script>
</body>
</html>`;
}
