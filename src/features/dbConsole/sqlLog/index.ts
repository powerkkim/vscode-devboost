import * as vscode from 'vscode';
import { Feature } from '../../../core/feature';
import { LoggedQuery, QueryFilter, QueryGroup, QueryRing, consoleText, groupConsoleText, parseLog } from './parse';
import { closeSqlLogPicker, showSqlLogPicker } from './picker';

/**
 * SQL 로그: 터미널에 찍힌 서버 로그(MyBatis · log4jdbc · SQL 로 시작하는 로그)에서 쿼리를 골라 값까지 채우고,
 * 고르면 DB 콘솔(그 연결의 로그용 콘솔 하나)에 옮긴다 (실행은 하지 않는다).
 *
 * 서버가 도는 동안에는 아무것도 하지 않는다 — 로그를 엿보거나 쌓아 두지 않는다 (로그가 쏟아져도 부하 0).
 * 터미널 우클릭 `SQL 로그 — 이 터미널에서 가져오기` · `Ctrl+Alt+L` · 상태바 `SQL 로그` 를 누른 그 순간에
 * 터미널에 남아 있는 글을 읽어 파싱하고 목록 창을 연다. 서버를 어떻게 띄웠든(F5 · Run · mvn · gradle · 먼저 떠 있던 서버) 같다.
 *  - 터미널 내용은 VS Code 에 읽는 API 가 없어 `전체 선택 → 복사 → 선택 해제` 명령으로 가져온다 (클립보드는 잠깐 쓰고 원래대로)
 *  - 터미널에 남은 줄만 읽는다 → terminal.integrated.scrollback(기본 1000줄)이 작으면 늘리라고 알린다
 *  - 요청 단위로 묶는다: 요청 시작 · 끝 줄([REQ] · [RES], DispatcherServlet)이 있으면 그 사이 같은 스레드의 쿼리, 없으면 스레드 · 2초.
 *    최근 요청 maxRequests 개, 요청마다 쿼리 50개까지. 한 요청에서 값만 다른 같은 쿼리가 nPlusOne 번 넘게 돌면 N+1 로 표시
 *  - 수집 필터(include · exclude 낱말, 같은 쿼리 id 는 최신 하나만)는 파싱할 때 건다
 *  - `고른 로그에서 읽기`: 터미널 · 편집기에서 드래그한 글이나 클립보드(로그 파일의 일부 등)에서 읽는다
 * 읽은 글과 쿼리는 목록 창이 떠 있는 동안만 메모리에 둔다.
 */


/** 목록을 여는 기본 단축키 (package.json 의 keybindings 와 같게). 사용자가 바꾼 키는 확장에서 읽을 수 없다 */
const PICK_KEY = process.platform === 'darwin' ? 'Cmd+Alt+L' : 'Ctrl+Alt+L';

/** 터미널에 남기는 줄 수가 이보다 적으면 늘리라고 권한다 · 권하는 값 */
const SCROLLBACK_MIN = 10_000;
const SCROLLBACK_WANT = 20_000;

/** 0.35.0 ~ 0.37.x 의 `디버그 콘솔로 전환` 이 java.debug.settings.vmArgs 에 적어 둔 색 옵션 */
const COLOR_ARG = '-Dspring.output.ansi.enabled=ALWAYS';

function cfg() {
  return vscode.workspace.getConfiguration('devBoost.dbConsole.sqlLog');
}

const FILTER_SETTINGS = ['include', 'exclude', 'latestOnly'].map((k) => `devBoost.dbConsole.sqlLog.${k}`);

/** 기억할 최근 요청 수 (1~30) */
const maxRequests = () => Math.min(30, Math.max(1, Math.floor(cfg().get<number>('maxRequests', 10) || 10)));
/** N+1 로 볼 반복 횟수 */
const nPlusOne = () => Math.max(2, Math.floor(cfg().get<number>('nPlusOne', 5) || 5));

function readFilter(): QueryFilter {
  return new QueryFilter(cfg().get<string[]>('include', []), cfg().get<string[]>('exclude', []));
}

const two = (n: number) => String(n).padStart(2, '0');
function timeText(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** 로그 줄에 찍힌 시각이 있으면 그것(그날 0시부터 ms), 없으면 읽은 시각으로 "12:34:56" */
function whenText(x: { at?: number; time: number }): string {
  if (x.at === undefined) return timeText(x.time);
  const sec = Math.floor(x.at / 1000);
  return `${two(Math.floor(sec / 3600) % 24)}:${two(Math.floor(sec / 60) % 60)}:${two(sec % 60)}`;
}

export const sqlLog: Feature = {
  id: 'dbConsole.sqlLog',
  name: 'SQL 로그',
  switches: ['dbConsole.enabled', 'dbConsole.sqlLog.enabled'],
  start(context) {
    /** 마지막으로 읽은 결과 (목록 창이 닫히면 비운다) */
    let ring = new QueryRing(maxRequests(), readFilter(), cfg().get<boolean>('latestOnly', false));
    /** 마지막으로 읽은 글과 읽은 곳 — 수집 필터를 바꾸면 이 글을 다시 파싱한다 */
    let last: { text: string; from: string; lines: number; terminal?: vscode.Terminal } | undefined;
    let disposed = false;

    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
    status.command = 'devBoost.sqlLog.pick';
    status.name = 'DevBoost SQL 로그';
    status.text = '$(database) SQL 로그';
    const tip = new vscode.MarkdownString(undefined, true);
    tip.isTrusted = { enabledCommands: ['devBoost.sqlLog.readSelection', 'devBoost.sqlLog.pick'] };
    tip.appendMarkdown(
      `**SQL 로그** — 터미널에 찍힌 서버 로그에서 쿼리를 가져옵니다\n\n\`${PICK_KEY}\` · 여기 · 터미널 우클릭 → 지금 터미널에 남아 있는 로그를 읽어 목록 창을 엽니다 (서버가 도는 동안에는 아무것도 하지 않습니다)\n\n[$(selection) 고른 로그에서 읽기](command:devBoost.sqlLog.readSelection)`
    );
    status.tooltip = tip;
    status.show();

    const scrollback = () => Math.max(0, Math.floor(vscode.workspace.getConfiguration('terminal.integrated').get<number>('scrollback', 1000) || 0));

    /** 글을 파싱해 결과(ring)를 바꾼다 */
    const parse = (text: string, from: string, terminal?: vscode.Terminal) => {
      const r = parseLog(text, {
        max: maxRequests(),
        filter: readFilter(),
        latestOnly: cfg().get<boolean>('latestOnly', false),
        reader: {
          auto: cfg().get<boolean>('autoDetect', true),
          keywords: cfg().get<string[]>('loggers', []),
          requestStart: cfg().get<string[]>('requestStart', ['[REQ]']),
          requestEnd: cfg().get<string[]>('requestEnd', ['[RES]']),
        },
      });
      ring = r.ring;
      last = { text, from, lines: r.lines, terminal };
      return r;
    };

    /**
     * 터미널 하나에 남아 있는 글을 모두 가져온다. VS Code 에는 터미널 내용을 읽는 API 가 없어
     * 그 터미널을 고른 뒤 `전체 선택 → 복사 → 선택 해제` 명령을 대신 누른다. 클립보드는 원래 내용으로 돌려 둔다.
     * (Java 디버거가 만든 터미널처럼 셸 통합이 없는 터미널도 된다)
     */
    const readTerminal = async (terminal: vscode.Terminal): Promise<string> => {
      const before = await vscode.env.clipboard.readText();
      let text = '';
      try {
        terminal.show(true); // 명령은 "지금 터미널"에 듣는다
        await vscode.env.clipboard.writeText('');
        await vscode.commands.executeCommand('workbench.action.terminal.selectAll');
        await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
        text = await vscode.env.clipboard.readText();
      } catch {
        // 터미널이 방금 닫혔거나 명령이 없는 환경
      } finally {
        try {
          await vscode.commands.executeCommand('workbench.action.terminal.clearSelection');
        } catch {
          // 선택 표시만 남는다
        }
        await vscode.env.clipboard.writeText(before);
      }
      return text;
    };

    /** 쿼리가 없을 때 까닭과 할 일, 그리고 터미널 보관 줄 수가 모자랄 때의 안내 (목록 창에 보인다) */
    const diagnose = (): string[] => {
      const out: string[] = [];
      const n = ring.items().length;
      if (!last) {
        out.push(
          vscode.window.terminals.length
            ? '읽을 터미널을 고르지 못했습니다. 서버 로그가 나오는 터미널을 한 번 누른 뒤 다시 여세요 (터미널 우클릭 → "SQL 로그 — 이 터미널에서 가져오기").'
            : '열린 터미널이 없습니다. 서버를 VS Code 에서 띄운 뒤(F5 · Run · mvn spring-boot:run · gradlew bootRun) 다시 여세요. 로그 파일에서 가져오려면 편집기에서 로그를 드래그하고 "고른 로그에서 읽기".'
        );
        return out;
      }
      if (!n) {
        if (ring.excluded) out.push(`${last.from} ${last.lines}줄에서 찾은 쿼리 ${ring.excluded}개가 모두 수집 필터에 걸렸습니다. 아래 수집 필터를 확인하세요.`);
        else if (!last.lines) out.push(`${last.from}에서 글을 가져오지 못했습니다. 터미널을 한 번 누른 뒤 다시 해 보세요.`);
        else {
          out.push(`${last.from} ${last.lines}줄을 읽었지만 SQL 로그를 찾지 못했습니다.`);
          if (last.terminal && vscode.window.terminals.length > 1) out.push('서버 로그가 나오는 터미널이 맞는지 확인하세요 — 그 터미널을 누르고 "새로 고침", 또는 터미널 우클릭 → "SQL 로그 — 이 터미널에서 가져오기".');
          out.push('화면을 한 번 조회한 뒤 "새로 고침" 해 보고, 그래도 없으면 설정 loggers 에 SQL 로그 줄의 로거 이름을 적어 주세요.');
        }
      }
      return out;
    };

    /** 터미널에 남기는 줄 수가 작아 앞쪽 로그가 밀려났을 때의 한 줄 안내 ('' 이면 넉넉함) */
    const scrollbackNote = (): string => {
      const keep = scrollback();
      if (!last?.terminal || keep >= SCROLLBACK_MIN || last.lines < keep * 0.9) return '';
      return `터미널이 ${keep}줄까지만 남기고 있어 앞쪽 로그는 사라졌습니다`;
    };

    /** terminal.integrated.scrollback 을 늘린다 — 무엇을 적을지 보여 주고 확인받는다. 바꿨으면 true */
    const moreScrollback = async (): Promise<boolean> => {
      const c = vscode.workspace.getConfiguration('terminal.integrated');
      const where = c.inspect('scrollback')?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      const ok = await vscode.window.showInformationMessage(
        '터미널에 남기는 줄 수를 늘립니다.',
        {
          modal: true,
          detail: `설정에 다음을 적습니다:\n\n"terminal.integrated.scrollback": ${SCROLLBACK_WANT}  (${where === vscode.ConfigurationTarget.Workspace ? '작업 영역 설정' : '사용자 설정'}, 지금 ${scrollback()})\n\nSQL 로그는 터미널에 남아 있는 줄에서만 쿼리를 가져옵니다. 줄 수가 많을수록 터미널이 메모리를 더 씁니다. 이미 밀려난 로그는 돌아오지 않고, 지금부터 찍히는 로그에 적용됩니다.`,
        },
        '설정에 적기'
      );
      if (ok !== '설정에 적기') return false;
      try {
        await c.update('scrollback', SCROLLBACK_WANT, where);
        return true;
      } catch (e) {
        void vscode.window.showWarningMessage(`설정을 바꾸지 못했습니다: ${e instanceof Error ? e.message : String(e)}. settings.json 에 직접 넣어 주세요: "terminal.integrated.scrollback": ${SCROLLBACK_WANT}`);
        return false;
      }
    };

    /**
     * 0.35.0 ~ 0.37.x 에서 SQL 을 모으려고 Java 실행을 디버그 콘솔로 바꿔 두었으면 이제 필요 없다 (로그가 많으면 디버그 콘솔이 느리다).
     * 무엇을 지울지 보여 주고 확인받아 되돌린다. 한 번만 묻는다
     */
    const RESTORE_KEY = 'devBoost.sqlLog.askRestoreTerminal';
    const offerRestoreTerminal = async () => {
      if (context.globalState.get<boolean>(RESTORE_KEY) === false) return;
      const c = vscode.workspace.getConfiguration('java.debug.settings');
      const target = (key: string) => (c.inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
      const set = (key: string) => {
        const i = c.inspect<string>(key);
        return i?.workspaceValue ?? i?.globalValue;
      };
      const consoleSet = set('console') === 'internalConsole';
      const vmArgs = set('vmArgs');
      const colorSet = typeof vmArgs === 'string' && vmArgs.includes(COLOR_ARG);
      if (!consoleSet) return;
      const a = await vscode.window.showInformationMessage(
        'SQL 로그가 이제 터미널에서 바로 읽습니다. 전에 바꿔 둔 "Java 실행을 디버그 콘솔로" 설정은 필요 없고, 로그가 많을 때 느려지는 원인이 됩니다. 터미널 실행으로 되돌릴까요?',
        '되돌리기',
        '그대로 두기'
      );
      if (a === '그대로 두기') await context.globalState.update(RESTORE_KEY, false);
      if (a !== '되돌리기') return;
      const lines = ['"java.debug.settings.console": "internalConsole"  → 지움 (Java 기본값인 터미널로)', ...(colorSet ? [`"java.debug.settings.vmArgs" 에서 ${COLOR_ARG}  → 뺌 (터미널에서는 색이 원래 나옴)`] : [])];
      const ok = await vscode.window.showInformationMessage('Java 실행을 터미널로 되돌립니다.', { modal: true, detail: `설정에서 다음을 지웁니다:\n\n${lines.join('\n')}\n\n서버를 다시 실행하면 로그가 터미널에 나옵니다. launch.json 에 console 을 직접 적어 두었으면 그 줄이 이깁니다.` }, '설정에서 지우기');
      if (ok !== '설정에서 지우기') return;
      try {
        await c.update('console', undefined, target('console'));
        if (colorSet) {
          const rest = (vmArgs as string).replace(COLOR_ARG, '').replace(/\s+/g, ' ').trim();
          await c.update('vmArgs', rest || undefined, target('vmArgs'));
        }
        await context.globalState.update(RESTORE_KEY, false);
        void vscode.window.showInformationMessage('되돌렸습니다. 서버를 다시 실행하면 로그가 터미널에 나옵니다.');
      } catch (e) {
        void vscode.window.showWarningMessage(`설정을 바꾸지 못했습니다: ${e instanceof Error ? e.message : String(e)}. settings.json 에서 java.debug.settings.console 줄을 지워 주세요.`);
      }
    };

    /** 고른 쿼리를 로그용 DB 콘솔에 넣는다 (실행은 하지 않는다). DB 콘솔을 꺼 뒀으면 클립보드로 */
    const send = async (q: LoggedQuery | undefined) => {
      if (!q) {
        void vscode.window.showInformationMessage('그 쿼리는 목록에서 밀려났습니다. 목록을 다시 열어 주세요.');
        return;
      }
      await toConsole(consoleText(q, whenText(q)));
    };

    /** 요청 하나의 쿼리를 차례대로 콘솔에 넣는다 (반복은 처음 것만) */
    const sendGroup = async (g: QueryGroup | undefined) => {
      if (!g) {
        void vscode.window.showInformationMessage('그 요청은 목록에서 밀려났습니다. 목록을 다시 열어 주세요.');
        return;
      }
      await toConsole(groupConsoleText(g, whenText, nPlusOne()));
    };

    const toConsole = async (text: string) => {
      const all = await vscode.commands.getCommands(true);
      if (all.includes('devBoost.dbConsole.runSql')) {
        await vscode.commands.executeCommand('devBoost.dbConsole.runSql', text, { run: false, newConsole: true });
      } else {
        await vscode.env.clipboard.writeText(text);
        void vscode.window.showInformationMessage('DB 콘솔이 꺼져 있어 SQL 을 클립보드에 복사했습니다.');
      }
    };

    /** 지금 수집 필터 */
    const currentFilter = () => ({ include: cfg().get<string[]>('include', []), exclude: cfg().get<string[]>('exclude', []), latestOnly: cfg().get<boolean>('latestOnly', false) });

    /** 한 번만 묻는다: 터미널 보관 줄 수가 작으면 늘릴지 */
    const SCROLL_KEY = 'devBoost.sqlLog.askScrollback';
    const offerScrollback = async () => {
      if (scrollback() >= SCROLLBACK_MIN || context.globalState.get<boolean>(SCROLL_KEY) === false) return;
      await context.globalState.update(SCROLL_KEY, false);
      const a = await vscode.window.showInformationMessage(
        `SQL 로그는 터미널에 남아 있는 줄에서 쿼리를 가져옵니다. 지금은 ${scrollback()}줄까지만 남아 로그가 많으면 앞쪽 쿼리가 사라집니다. ${SCROLLBACK_WANT}줄로 늘릴까요?`,
        '늘리기'
      );
      if (a === '늘리기') await moreScrollback();
    };

    /** 목록 창을 연다 (지금 결과로) */
    const open = (note = '') => {
      showSqlLogPicker(context, {
        items: () => ring.items(),
        groups: () => ring.groups(),
        nPlusOne: nPlusOne(),
        note,
        send,
        sendGroup,
        timeText,
        whenText,
        excluded: () => ring.excluded,
        filter: currentFilter,
        setFilter,
        diagnose,
        source: () => (last ? `${last.from} ${last.lines}줄` : ''),
        scrollbackNote,
        moreScrollback,
        readSelection: () => readSelection(),
        reload,
        closed: () => {
          // 읽은 글은 창이 떠 있는 동안만 (필터를 바꿔 다시 파싱하려고) 들고 있는다
          if (last) last.text = '';
        },
      });
    };

    /** 터미널 하나를 읽어 파싱한다. 돌려주는 것: 목록 창 아래에 보일 한 줄 */
    const load = async (terminal: vscode.Terminal | undefined): Promise<string> => {
      if (!terminal) {
        last = undefined;
        ring = new QueryRing(maxRequests(), readFilter(), cfg().get<boolean>('latestOnly', false));
        return '';
      }
      const text = await readTerminal(terminal);
      if (disposed) return '';
      const r = parse(text, `터미널 "${terminal.name}"`, terminal);
      return `${r.lines}줄에서 요청 ${ring.groups().length} · 쿼리 ${ring.items().length}`;
    };

    /**
     * 터미널에서 가져와 목록 창을 연다 — 우클릭한 터미널(= 지금 터미널), 단축키 · 상태바로는 마지막으로 쓴 터미널.
     * 쿼리가 없어도 창을 열어 까닭을 보인다
     */
    const pick = async () => {
      const note = await load(vscode.window.activeTerminal);
      if (disposed) return;
      open(note);
      void offerScrollback();
    };

    /** 목록 창의 `새로 고침`: 같은 터미널(닫혔으면 지금 터미널)을 다시 읽는다. 고른 글에서 읽은 목록이면 터미널로 바꿔 읽는다 */
    const reload = async (): Promise<string> => {
      const t = last?.terminal && vscode.window.terminals.includes(last.terminal) ? last.terminal : vscode.window.activeTerminal;
      const note = await load(t);
      return note ? `새로 고침 — ${note}` : '읽을 터미널이 없습니다';
    };

    /**
     * 수집 필터를 바꾼다: 바뀐 설정만 적어 둔 곳(작업 영역에 적어 뒀으면 그곳, 아니면 사용자)에 쓰고, 읽어 둔 글을 새 필터로 다시 파싱한다.
     * 돌려주는 것: 목록에서 빠진 수 · 돌아온 수
     */
    const setFilter = async (next: { include: string[]; exclude: string[]; latestOnly: boolean }) => {
      const clean = (list: string[]) => [...new Map(list.map((w) => w.trim()).filter(Boolean).map((w) => [w.toLowerCase(), w])).values()];
      const want = { include: clean(next.include), exclude: clean(next.exclude), latestOnly: !!next.latestOnly };
      const now = currentFilter();
      for (const key of ['include', 'exclude', 'latestOnly'] as const) {
        if (JSON.stringify(now[key]) === JSON.stringify(want[key])) continue;
        const where = cfg().inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        await cfg().update(key, want[key], where);
      }
      const before = ring.items().length;
      if (last?.text) {
        const r = parseLog(last.text, {
          max: maxRequests(),
          filter: new QueryFilter(want.include, want.exclude),
          latestOnly: want.latestOnly,
          reader: {
            auto: cfg().get<boolean>('autoDetect', true),
            keywords: cfg().get<string[]>('loggers', []),
            requestStart: cfg().get<string[]>('requestStart', ['[REQ]']),
            requestEnd: cfg().get<string[]>('requestEnd', ['[RES]']),
          },
        });
        ring = r.ring;
      } else ring.setFilter(new QueryFilter(want.include, want.exclude), want.latestOnly);
      const after = ring.items().length;
      return { removed: Math.max(0, before - after), restored: Math.max(0, after - before) };
    };

    /**
     * 고른 로그에서 읽기: 터미널에서 고른 글 → 편집기에서 고른 글 → 클립보드 순으로 찾아 그 글만 파싱해 목록 창을 연다
     * (터미널에서 밀려난 예전 로그를 로그 파일에서 가져올 때, 로그의 한 부분만 볼 때).
     * 터미널의 고른 글은 복사 명령으로만 가져올 수 있어, 잠깐 클립보드를 쓰고 원래 내용으로 돌려 둔다
     */
    const readSelection = async () => {
      const before = await vscode.env.clipboard.readText();
      let text = '';
      let from = '터미널에서 고른 글';
      try {
        await vscode.env.clipboard.writeText('');
        await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
        text = await vscode.env.clipboard.readText();
      } catch {
        // 터미널이 없으면 다음 곳에서 찾는다
      } finally {
        await vscode.env.clipboard.writeText(before);
      }
      const editor = vscode.window.activeTextEditor;
      if (!text.trim() && editor && !editor.selection.isEmpty) {
        text = editor.document.getText(editor.selection);
        from = '편집기에서 고른 글';
      }
      if (!text.trim()) {
        text = before;
        from = '클립보드';
      }
      if (!text.trim()) {
        void vscode.window.showInformationMessage('읽을 로그가 없습니다. 터미널이나 편집기에서 SQL 로그(==> Preparing 줄부터 <== Total 까지)를 드래그해 고른 뒤 다시 실행하세요.');
        return;
      }
      const keep = { ring, last };
      const r = parse(text, from);
      const found = ring.items().length;
      if (!found && !ring.excluded) {
        ring = keep.ring;
        last = keep.last;
        void vscode.window.showInformationMessage(`${from}에서 SQL 로그를 찾지 못했습니다. ==> Preparing 줄이 들어 있게 골라 주세요.`);
        return;
      }
      open(`${from} ${r.lines}줄에서 쿼리 ${found}${ring.excluded ? ` (수집 필터로 ${ring.excluded}개 뺌)` : ''}`);
    };

    const subs: vscode.Disposable[] = [
      { dispose: () => ((disposed = true), closeSqlLogPicker()) },
      status,
      vscode.commands.registerCommand('devBoost.sqlLog.pick', () => pick()),
      vscode.commands.registerCommand('devBoost.sqlLog.readSelection', readSelection),
      vscode.commands.registerCommand('devBoost.sqlLog.send', (id: number) => send(ring.get(Number(id)))),
    ];
    void offerRestoreTerminal();
    return subs;
  },
};
