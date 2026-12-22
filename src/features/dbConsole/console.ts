import * as vscode from 'vscode';
import * as fs from 'fs';
import { DbConnectionConfig, kindOf } from './connection/config';
import type { RowCursor, RunResult } from './driver/types';
import type { DbSession } from './driver/session';
import { driverFor } from './driver/registry';
import { ConnectionStore } from './connectionStore';
import { ConsoleStore, ConsoleSaved } from './consoleStore';
import { HistoryStore } from './historyStore';
import { Sessions, connectionOfKey, isConsoleKey, sessionKey } from './sessions';
import { idleAction, roomFor } from './txGuard';
import { Statement, StatementInfo, classify, changesData } from './sql/statements';
import { BindInput, bindValuesFor, toDriverSql } from './sql/binds';
import { MAX_ROWS_LIMIT, ResultData, ResultView } from './ui/resultView';
import { CsvSink, streamCsv } from './csvExport';
import { FormActions, FormDialog, DialogMessage } from './ui/formDialog';
import { newNonce } from '../../core/webview';

/** 콘솔 화면(Webview 패널)의 종류 — package.json 의 단축키 조건(activeWebviewPanelId)과 같아야 한다 */
export const CONSOLE_VIEW_TYPE = 'devBoostDbConsole';

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)}초`;
const firstLine = (sql: string) => {
  const one = sql.replace(/\s+/g, ' ').trim();
  return one.length > 120 ? one.slice(0, 120) + '…' : one;
};

/** 화면이 보내는 문장: 편집기 안의 자리, 시작 줄 번호(1부터), 쿼리 아래 결과를 붙일 표시(key) */
type Target = Statement & { line: number; key: string };
type Params = Record<string, BindInput>;

type FromWebview =
  | { type: 'ready' }
  | { type: 'save'; sql: string; params: Params; confirmEach: boolean }
  | { type: 'run'; statements: Target[]; params: Params }
  | { type: 'explain'; statements: Target[]; params: Params }
  | { type: 'commit' }
  | { type: 'rollback' }
  | { type: 'connect' }
  | { type: 'more'; resultId: number; all?: boolean }
  | { type: 'limits'; pageSize: number; maxRows: number }
  | { type: 'toPanel'; resultId: number; data: ResultData }
  | { type: 'copy'; text: string }
  | { type: 'copyInsert'; data: ResultData }
  | { type: 'csv'; data: ResultData; params?: Params }
  | { type: 'copyIn'; column: ResultData['columns'][number]; values: (string | null)[] }
  | { type: 'serverOutput'; on: boolean }
  | { type: 'needColumns'; name: string }
  | { type: 'history' }
  | { type: 'book' }
  | { type: 'addToBook'; sql: string }
  | { type: 'newConsole' }
  | { type: 'mapperPanel'; seq: number; ns: string; id: string; set?: { path: string; input: { type: string; value: string } } }
  | DialogMessage;

/** 쿼리 아래에 붙는 결과 하나 (화면이 그린다) */
type Inline =
  | { status: 'rows'; sql: string; resultId: number; columns: { name: string; type: string; numeric: boolean }[]; rows: (string | null)[][]; done: boolean; capped: boolean; ms: number; output?: string[]; pending?: boolean }
  // pending: 아직 커밋하지 않은 변경 (커밋·롤백하면 화면이 "커밋됨"·"롤백됨"으로 바꾼다)
  | { status: 'done'; text: string; ms: number; output?: string[]; pending?: boolean }
  | { status: 'error'; text: string; output?: string[] }
  | { status: 'plan'; lines: string[]; ms: number }
  | { status: 'cancel'; text: string }
  | { status: 'skip'; text: string };

export interface ConsoleDeps {
  context: vscode.ExtensionContext;
  store: ConnectionStore;
  consoles: ConsoleStore;
  history: HistoryStore;
  sessions: Sessions;
  results: ResultView;
  formActions: FormActions;
  /** 접속돼 있지 않으면 접속한다 (비밀번호를 묻는 것까지). key 는 접속 키 (기본: 연결의 기본 접속). 실패·취소면 undefined */
  ensureSession(cfg: DbConnectionConfig, key?: string): Promise<DbSession | undefined>;
  /** 연결을 고르게 한다 */
  pickConnection(title: string): Promise<DbConnectionConfig | undefined>;
  /** 그 연결의 테이블 이름들 (자동 완성용). 모르면 [] */
  tableNames(connectionId: string): string[];
  /** 그 테이블(이름 또는 OWNER.이름)의 칸 이름들 (자동 완성용). 모르면 [] */
  columnNames(connectionId: string, name: string): Promise<string[]>;
}

/**
 * 콘솔 탭 하나. 연결 하나에 여러 개 (콘솔 1, 2, 3…). 연결을 아직 정하지 않은 빈 콘솔도 있다 — 연결 추가 팝업을 띄우는 자리.
 *  - 콘솔 1 은 연결의 기본 접속(트리와 같이 씀), 콘솔 2부터는 저마다 접속 (설정으로 모두 기본 접속을 같이 쓰게 할 수 있다)
 *  - 커밋하지 않은 변경·실행 중은 접속(key)마다 센다
 */
interface ConsoleTab {
  panel: vscode.WebviewPanel;
  connectionId: string | undefined;
  /** 콘솔 번호 (1부터. 빈 콘솔은 0) */
  no: number;
  /** 이 콘솔이 쓰는 접속 키 */
  key: string | undefined;
  /** 마지막으로 본 시각 (트리·사전에서 넣을 때 그 연결의 어느 콘솔에 넣을지) */
  seenAt: number;
  /** SQL 로그에서 보낸 쿼리를 받는 콘솔 (보낼 때마다 새로 열지 않고 이것 하나를 다시 쓴다) */
  forLog?: boolean;
  ready: boolean;
  /** 화면이 준비되기 전에 보내려던 메시지 */
  queue: unknown[];
  /** 연결을 붙이고 쓰던 SQL 을 채우는 중 (끝난 뒤에 넣어야 방금 넣은 글이 지워지지 않는다) */
  binding?: Promise<void>;
  dialog?: FormDialog;
  /** 서버 출력을 켜 두었는지 (기억해 둔 값. 접속할 때 맞춘다) */
  serverOutput: boolean;
}

/**
 * 쿼리 콘솔: 실행 도구 줄 · 파라미터 줄 · SQL 편집기를 한 화면(Webview)에 그린다.
 * 결과·실행계획은 실행한 문장 바로 아래(편집기 안)에 낸다. 하단 패널 "DB 결과"에도 쌓아 두지만 열지는 않는다
 * (크게 보거나 기록을 볼 때 사용자가 연다. 쿼리 아래의 "패널" 버튼은 그 결과를 패널에서 보여 준다).
 *  - 연결마다 콘솔 여러 개 (콘솔마다 따로 접속 — ConsoleTab 참고). 쓰던 SQL·파라미터 값은 콘솔 번호별 파일로 기억한다
 *  - Ctrl+Enter: 선택 영역의 문장들, 없으면 커서가 있는 문장. Ctrl+E: 실행계획
 *  - 자동 커밋하지 않는다. 변경한 문장 수를 "커밋 안 한 변경 N건"으로 보여 주고 커밋·롤백으로 확정한다
 *  - 안전장치: 읽기 전용 연결은 조회만, WHERE 없는 UPDATE·DELETE 와 운영 DB 변경은 실행 전에 확인
 *  - 한 DB에만 있는 기능(Oracle 서버 출력)은 그 DB 접속일 때만 화면에 나온다
 */
export class DbConsole implements vscode.Disposable {
  private readonly tabs = new Set<ConsoleTab>();
  /** 접속 키 → 커밋하지 않은 변경 문장 수 */
  private readonly dirty = new Map<string, number>();
  /** 사용자가 실행 중인 접속 키 (실행을 두 번 겹쳐 누르지 않게. 트리 읽기 같은 일은 줄을 서서 기다린다) */
  private readonly running = new Set<string>();
  /** 실행이 끝나기를 기다리는 일 (콘솔을 닫을 때 실행을 멈추고 끝나기를 기다린다) */
  private readonly waiters = new Map<string, (() => void)[]>();
  private disposing = false;
  /** 커밋하지 않은 채 쉬고 있다고 이미 알린 접속 키 */
  private readonly warned = new Set<string>();
  private readonly guardTimer: ReturnType<typeof setInterval>;
  /** 결과 탭 id → 그 결과를 쿼리 아래에 보여 주는 콘솔 */
  private readonly owners = new Map<number, ConsoleTab>();
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly deps: ConsoleDeps) {
    deps.results.fetchMore = (connectionId, cursor, count) => this.fetchMore(connectionId, cursor, count);
    deps.results.setLimits(pageSize(), maxRows());
    deps.sessions.setKeepOpen((key) => this.isDirtyKey(key) || this.running.has(key));
    // 쉬는 접속을 닫기 직전: 서버에 열린 트랜잭션이 있으면(센 것과 달라도) 닫지 않는다
    deps.sessions.setConfirmIdle(async (key) => {
      await this.syncTx(key);
      return !this.isDirtyKey(key) && !this.running.has(key);
    });
    this.subs.push(
      // 접속이 닫히면(끊김 포함) 그 접속의 변경은 롤백된 것이고, 열어 둔 커서도 못 쓴다
      deps.sessions.onDidChange(() => {
        for (const id of [...this.dirty.keys()]) {
          if (deps.sessions.isConnected(id)) continue;
          this.dirty.delete(id);
          this.txEnded(id, 'closed');
        }
        for (const tab of this.tabs) void this.syncServerOutput(tab);
        this.refresh();
      }),
      deps.sessions.onDidLose(({ id }) => deps.results.dropConnection(id)),
      // 오래 안 쓴 콘솔 접속을 닫았으면: 그 결과의 "더 가져오기"는 못 쓴다. 다음에 실행하면 다시 접속한다
      deps.sessions.onDidCloseIdle((key) => {
        deps.results.dropConnection(key);
        for (const tab of this.tabs) if (tab.key === key) this.post(tab, { type: 'hint', message: '한동안 쓰지 않아 접속을 닫았습니다. 실행하면 다시 접속합니다.' });
      }),
      deps.store.onDidChange(() => {
        // 지운 연결의 콘솔은 닫고, 이름이 바뀐 연결은 탭 제목을 맞춘다
        for (const tab of [...this.tabs]) {
          if (!tab.connectionId) continue;
          const cfg = deps.store.get(tab.connectionId);
          if (!cfg) tab.panel.dispose();
          else tab.panel.title = this.titleOf(cfg, tab.no);
        }
        this.refresh();
      }),
      // 패널이나 쿼리 아래 어느 쪽에서 더 가져왔든 양쪽을 맞춘다
      deps.results.onDidAppend((a) => {
        const tab = this.owners.get(a.id);
        if (tab) this.post(tab, { type: 'inlineAppend', ...a });
      }),
      deps.results.onDidDrop((ids) => {
        const byTab = new Map<ConsoleTab, number[]>();
        for (const id of ids) {
          const tab = this.owners.get(id);
          this.owners.delete(id);
          if (tab) byTab.set(tab, [...(byTab.get(tab) ?? []), id]);
        }
        for (const [tab, list] of byTab) this.post(tab, { type: 'inlineDropped', ids: list });
      }),
      // 오래 안 쓴 접속을 닫을 때, 커밋하지 않은 변경이 있거나 실행 중인 접속은 두고
      { dispose: () => (deps.sessions.setKeepOpen(() => false), deps.sessions.setConfirmIdle(undefined)) },
      { dispose: () => clearInterval(this.guardTimer) },
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('devBoost.dbConsole.pageSize') || e.affectsConfiguration('devBoost.dbConsole.maxRows')) this.sendLimits();
      })
    );
    // 커밋하지 않은 채 쉬는 접속을 살핀다 (잠금을 오래 붙들지 않게)
    this.guardTimer = setInterval(() => void this.guardUncommitted().catch(() => undefined), 30_000);
    this.guardTimer.unref?.();
  }

  private readonly changed = new vscode.EventEmitter<void>();
  /** 커밋할 것·실행 중 상태가 바뀔 때 (상태바가 접속 수 · 커밋 안 한 변경을 보이려고) */
  readonly onDidChangeState = this.changed.event;

  /** 접속 키에 붙일 이름: "개발DB" / "개발DB 콘솔 2" */
  labelOfKey(key: string): string {
    const cfg = this.deps.store.get(connectionOfKey(key));
    const no = isConsoleKey(key) ? Number(key.slice(key.indexOf('#') + 1)) : 1;
    return cfg ? this.labelOf(cfg, no) : key;
  }

  /** 열린 접속들의 상태 (상태바 · 접속 목록) */
  sessionStates(): { key: string; label: string; dirty: number; running: boolean; lastUsed: number; consoleOpen: boolean }[] {
    return this.deps.sessions.list().map(({ key, session }) => ({
      key,
      label: this.labelOfKey(key),
      dirty: this.dirty.get(key) ?? 0,
      running: this.running.has(key),
      lastUsed: session.lastUsed,
      consoleOpen: [...this.tabs].some((t) => t.key === key),
    }));
  }

  /** 접속 목록에서 커밋·롤백 */
  async endTransactionOf(key: string, what: 'commit' | 'rollback'): Promise<boolean> {
    const cfg = this.deps.store.get(connectionOfKey(key));
    return cfg ? this.endTransaction(cfg, key, what) : false;
  }

  /** 그 접속을 쓰는 콘솔로 간다 (없으면 false) */
  revealKey(key: string): boolean {
    const tab = [...this.tabs].filter((t) => t.key === key).sort((a, b) => b.seenAt - a.seenAt)[0];
    tab?.panel.reveal(undefined, false);
    return !!tab;
  }

  /**
   * 커밋하지 않은 변경이 있는 접속이 오래 쉬면: 먼저 알리고(커밋·롤백 버튼), 더 지나면 롤백한다.
   * 잊고 둔 변경이 잠금을 붙든 채 남지 않게 (컴퓨터가 꺼지거나 네트워크가 끊기면 서버가 알아챌 때까지 잠금이 남는다)
   */
  private async guardUncommitted(now = Date.now()) {
    for (const key of [...this.warned]) if (!this.isDirtyKey(key)) this.warned.delete(key);
    const rollbackMs = uncommittedRollbackMs();
    for (const [key, count] of [...this.dirty]) {
      const session = this.deps.sessions.get(key);
      const cfg = this.deps.store.get(connectionOfKey(key));
      if (!session || !cfg || count <= 0 || this.running.has(key) || session.busy) continue;
      const idle = now - session.lastUsed;
      if (idleAction(idle, rollbackMs, this.warned.has(key)) === 'none') continue;
      // 알리거나 롤백하기 전에 서버에 실제로 열린 트랜잭션이 있는지 본다 (이미 끝났으면 아무것도 하지 않는다)
      await this.syncTx(key);
      if (!this.isDirtyKey(key)) continue;
      const action = idleAction(idle, rollbackMs, this.warned.has(key));
      const label = this.labelOfKey(key);
      const minutes = Math.round(idle / 60_000);
      if (action === 'rollback') {
        this.warned.delete(key);
        const ok = await this.endTransaction(cfg, key, 'rollback');
        if (!ok) continue;
        const text = `${label}: 커밋하지 않은 변경 ${count}건을 ${minutes}분 동안 그대로 두어 롤백했습니다 (잠금을 풀었습니다).`;
        this.deps.results.addLog({ kind: 'error', text, connectionName: cfg.name });
        for (const tab of this.tabs) if (tab.key === key) this.post(tab, { type: 'hint', message: text });
        void vscode.window.showWarningMessage(text);
        // 콘솔만 쓰던 접속은 닫는다 (다음에 실행하면 다시 접속)
        if (isConsoleKey(key)) {
          this.deps.results.dropConnection(key);
          await this.deps.sessions.disconnect(key);
        }
      } else if (action === 'warn') {
        this.warned.add(key);
        const commit = '커밋';
        const rollback = '롤백';
        const left = rollbackMs > 0 ? ` ${Math.max(1, Math.round((rollbackMs - idle) / 60_000))}분 뒤에는 자동으로 롤백합니다.` : '';
        void vscode.window
          .showWarningMessage(`${label}: 커밋하지 않은 변경 ${count}건이 ${minutes}분째 그대로입니다. 그동안 잠금을 잡고 있습니다.${left}`, commit, rollback)
          .then((b) => {
            if ((b === commit || b === rollback) && this.isDirtyKey(key)) void this.endTransaction(cfg, key, b === commit ? 'commit' : 'rollback');
          });
      }
    }
  }

  /**
   * 커밋할 것이 있는지를 서버의 실제 상태에 맞춘다 (실행한 문장을 센 것이 틀릴 수 있다):
   *  - 센 것은 있는데 서버에는 열린 트랜잭션이 없다 → PL/SQL · 프로시저 안에서 끝났다: 표시를 푼다
   *  - 센 것은 없는데 서버에는 열려 있다 → 조회처럼 보인 문장이 트랜잭션을 열었다(DB 링크 · 함수 안의 변경 등): 커밋 전으로 본다
   * 매번 묻지 않는다 — 커밋 전 표시가 있을 때의 실행 뒤, 그리고 접속을 닫거나 롤백하기 직전에만
   */
  private async syncTx(key: string): Promise<void> {
    const session = this.deps.sessions.get(key);
    if (!session || this.running.has(key)) return;
    const open = await session.openTransaction();
    if (open === undefined || this.deps.sessions.get(key) !== session) return;
    const counted = this.isDirtyKey(key);
    if (!open && counted) {
      this.dirty.delete(key);
      this.txEnded(key, 'ended');
      this.refresh();
    } else if (open && !counted) {
      this.dirty.set(key, 1);
      this.refresh();
    }
  }

  /** 그 연결의 모든 접속을 서버 상태에 맞춘다 (접속 끊기 · 연결 삭제 앞에서 물어볼 것이 있는지 보려고) */
  async syncConnection(connectionId: string): Promise<void> {
    await Promise.all(this.deps.sessions.keysOf(connectionId).map((k) => this.syncTx(k)));
  }

  /** 접속 하나를 서버 상태에 맞춘다 (접속 목록에서 닫기 앞) */
  syncKey(key: string): Promise<void> {
    return this.syncTx(key);
  }

  /** 트랜잭션이 끝났다: 그 접속을 쓰는 콘솔의 "커밋 전" 표시를 커밋됨·롤백됨으로 바꾼다 */
  private txEnded(key: string, what: 'commit' | 'rollback' | 'closed' | 'ended') {
    this.warned.delete(key);
    for (const tab of this.tabs) if (tab.key === key) this.post(tab, { type: 'txEnd', what });
  }

  /**
   * 콘솔 접속을 하나 더 열 자리가 있는가 (연결당 상한). 상한에 닿았으면 가장 오래 쉰 콘솔 접속을 닫을지 묻는다 —
   * 그 콘솔의 화면은 그대로 두고 접속만 닫는다 (다시 실행하면 접속). 닫을 수 있는 접속이 없으면 열지 않는다
   */
  private async makeRoom(cfg: DbConnectionConfig, tab: ConsoleTab): Promise<boolean> {
    const max = maxSessions();
    const state = () =>
      this.deps.sessions.keysOf(cfg.id).map((k) => ({
        key: k,
        consoleOnly: isConsoleKey(k) && this.deps.sessions.isConnected(k),
        dirty: this.isDirtyKey(k),
        running: this.running.has(k) || !!this.deps.sessions.get(k)?.busy,
        lastUsed: this.deps.sessions.get(k)?.lastUsed ?? Date.now(),
      }));
    let room = roomFor(state(), max);
    // 닫을 후보는 서버에 열린 트랜잭션이 없는지 먼저 본다 (있으면 커밋 전으로 바뀌어 후보에서 빠진다)
    for (let i = 0; i < max && !room.ok && room.victim; i++) {
      await this.syncTx(room.victim);
      if (!this.isDirtyKey(room.victim)) break;
      room = roomFor(state(), max);
    }
    if (room.ok) return true;
    const n = this.deps.sessions.keysOf(cfg.id).length;
    if (!room.victim) {
      const text = `${cfg.name} 에 접속이 ${n}개 열려 있고(최대 ${max}개) 모두 실행 중이거나 커밋 전입니다. 커밋·롤백하거나 실행이 끝난 뒤 다시 실행하세요.`;
      this.post(tab, { type: 'hint', message: text });
      void vscode.window.showWarningMessage(text);
      return false;
    }
    const go = '닫고 계속';
    const answer = await vscode.window.showWarningMessage(
      `${cfg.name} 에 접속이 ${n}개 열려 있습니다 (최대 ${max}개).`,
      { modal: true, detail: `가장 오래 쉰 "${this.labelOfKey(room.victim)}" 의 접속을 닫고 계속할까요?\n그 콘솔의 화면과 SQL 은 그대로 두고, 거기서 다시 실행하면 접속합니다.` },
      go
    );
    if (answer !== go) return false;
    // 묻는 사이에 상황이 바뀌었을 수 있다: 다시 고른다
    const again = roomFor(state(), max);
    if (again.ok) return true;
    if (!again.victim) return false;
    await this.syncTx(again.victim);
    if (this.isDirtyKey(again.victim)) return this.makeRoom(cfg, tab);
    this.deps.results.dropConnection(again.victim);
    await this.deps.sessions.disconnect(again.victim);
    for (const t of this.tabs) if (t.key === again.victim) this.post(t, { type: 'hint', message: '다른 콘솔이 접속을 쓰도록 이 콘솔의 접속을 닫았습니다. 실행하면 다시 접속합니다.' });
    return true;
  }

  /** 한 번에 가져올 행 수·최대 행 수를 결과 패널과 모든 콘솔에 알린다 */
  private sendLimits() {
    const limits = { pageSize: pageSize(), maxRows: maxRows() };
    this.deps.results.setLimits(limits.pageSize, limits.maxRows);
    for (const tab of this.tabs) this.post(tab, { type: 'limits', ...limits });
  }

  dispose() {
    // VS Code 를 닫는 중: 묻지 않는다. 접속은 Sessions 가 모두 닫는다 (커밋하지 않은 변경은 서버가 롤백)
    this.disposing = true;
    this.subs.forEach((d) => d.dispose());
    for (const tab of [...this.tabs]) tab.panel.dispose();
  }

  /** 이 연결의 어느 접속에든 커밋하지 않은 변경이 있는가 (끊기 전에 물어보려고) */
  isDirty(connectionId: string): boolean {
    return this.deps.sessions.keysOf(connectionId).some((k) => this.isDirtyKey(k));
  }

  /** 이 연결에서 커밋하지 않은 변경 수 (모든 콘솔) */
  dirtyCount(connectionId: string): number {
    return this.deps.sessions.keysOf(connectionId).reduce((n, k) => n + (this.dirty.get(k) ?? 0), 0);
  }

  private isDirtyKey(key: string): boolean {
    return (this.dirty.get(key) ?? 0) > 0;
  }

  /** 실행 시작·끝 (끝나면 기다리던 일을 깨운다) */
  private startRunning(key: string) {
    this.running.add(key);
    this.refresh();
  }

  private endRunning(key: string) {
    this.running.delete(key);
    for (const w of this.waiters.get(key)?.splice(0) ?? []) w();
    this.waiters.delete(key);
    this.refresh();
  }

  private untilIdle(key: string): Promise<void> {
    if (!this.running.has(key)) return Promise.resolve();
    return new Promise((res) => {
      const list = this.waiters.get(key) ?? [];
      list.push(res);
      this.waiters.set(key, list);
    });
  }

  /** 탭 제목: 콘솔 1 은 "개발DB.sql", 2부터 "개발DB (2).sql" */
  private titleOf(cfg: DbConnectionConfig, no: number) {
    return no > 1 ? `${cfg.name} (${no}).sql` : `${cfg.name}.sql`;
  }

  /** 콘솔 이름 (알림·확인 창에) */
  private labelOf(cfg: DbConnectionConfig, no: number) {
    return no > 1 ? `${cfg.name} 콘솔 ${no}` : cfg.name;
  }

  private activeTab(): ConsoleTab | undefined {
    return [...this.tabs].find((t) => t.panel.active);
  }

  private post(tab: ConsoleTab, msg: unknown) {
    if (!this.tabs.has(tab)) return; // 닫은 콘솔 (실행이 끝나기 전에 닫았을 때)
    if (tab.ready) void tab.panel.webview.postMessage(msg);
    else tab.queue.push(msg);
  }

  /** 모든 콘솔의 도구 줄(연결 상태·커밋 안 한 변경·실행 중)을 지금 상태에 맞춘다 */
  refresh() {
    this.changed.fire();
    for (const tab of this.tabs) this.sendStatus(tab);
  }

  private kindOfTab(tab: ConsoleTab) {
    const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
    return cfg ? kindOf(cfg) : undefined;
  }

  private sendStatus(tab: ConsoleTab) {
    const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
    const key = tab.key;
    const s = cfg && key ? this.deps.sessions.get(key) : undefined;
    this.post(tab, {
      type: 'status',
      name: cfg ? this.labelOf(cfg, tab.no) : undefined,
      kind: cfg ? kindOf(cfg) : undefined,
      product: s?.info.product,
      schema: s?.info.schema,
      connected: !!s,
      // 이 콘솔만 쓰는 접속은 실행할 때 접속한다 ("접속 안 됨" 대신)
      lazy: !!key && isConsoleKey(key),
      connecting: !!cfg && !!key && this.deps.sessions.isConnecting(key),
      busy: !!key && this.running.has(key),
      dirty: key ? (this.dirty.get(key) ?? 0) : 0,
      readOnly: !!cfg?.readOnly,
      production: !!cfg?.production,
      // 그 DB에만 있는 기능: 접속이 내놓을 때만 화면에 보인다
      features: { serverOutput: !!s?.connection.extras.output },
      serverOutput: tab.serverOutput,
    });
  }

  /** 그 연결의 테이블 이름을 콘솔에 알린다 (자동 완성) */
  sendTables(connectionId: string) {
    for (const tab of this.tabs) if (tab.connectionId === connectionId) this.post(tab, { type: 'tables', names: this.deps.tableNames(connectionId) });
  }

  /** 연결의 콘솔을 연다. 이미 열려 있으면 그 연결에서 마지막으로 본 콘솔로 간다 */
  open(cfg: DbConnectionConfig): ConsoleTab {
    const have = [...this.tabs].filter((t) => t.connectionId === cfg.id).sort((a, b) => b.seenAt - a.seenAt)[0];
    if (have) {
      have.panel.reveal(undefined, false);
      return have;
    }
    return this.openNew(cfg);
  }

  /**
   * 그 연결의 콘솔을 하나 더 연다 (비어 있는 가장 작은 번호). 콘솔 2부터는 저마다 접속하는데,
   * 처음 실행할 때 접속한다 (열기만 하고 안 쓰는 콘솔이 서버에 접속을 잡아 두지 않게)
   */
  openNew(cfg: DbConnectionConfig): ConsoleTab {
    const used = new Set([...this.tabs].filter((t) => t.connectionId === cfg.id).map((t) => t.no));
    let no = 1;
    while (used.has(no)) no++;
    // 연결을 아직 정하지 않은 빈 콘솔이 있으면 그것을 쓴다
    const blank = [...this.tabs].find((t) => !t.connectionId);
    const tab = blank ?? this.create();
    tab.binding = this.bind(tab, cfg, no).catch((e) => this.fail(tab, e));
    tab.panel.reveal(undefined, false);
    if (tab.key === cfg.id) void this.deps.ensureSession(cfg); // 기본 접속은 미리 (트리도 쓴다)
    return tab;
  }

  /** 그 연결에 열린 콘솔 수 */
  consoleCount(connectionId: string): number {
    return [...this.tabs].filter((t) => t.connectionId === connectionId).length;
  }

  private create(): ConsoleTab {
    const { context } = this.deps;
    const panel = vscode.window.createWebviewPanel(CONSOLE_VIEW_TYPE, 'DB 콘솔', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media', 'dbConsole')],
    });
    panel.iconPath = new vscode.ThemeIcon('database');
    const tab: ConsoleTab = { panel, connectionId: undefined, no: 0, key: undefined, seenAt: Date.now(), ready: false, queue: [], serverOutput: false };
    this.tabs.add(tab);
    panel.webview.html = this.html(panel.webview);
    panel.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(tab, m).catch((e) => this.fail(tab, e)));
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) tab.seenAt = Date.now();
    });
    panel.onDidDispose(() => {
      tab.dialog?.cancel();
      this.tabs.delete(tab);
      for (const [id, owner] of [...this.owners]) if (owner === tab) this.owners.delete(id);
      void this.closeTab(tab).catch((e) => this.fail(tab, e));
    });
    return tab;
  }

  /**
   * 콘솔을 닫은 뒤: 서버에 접속·잠금이 남지 않게 정리한다.
   *  1) 실행 중이면 멈추고 끝나기를 기다린다
   *  2) 커밋하지 않은 변경이 있으면 커밋·롤백을 고르게 한다 (고르지 않고 닫으면 롤백 — 콘솔이 없으니 나중에 확정할 곳이 없다)
   *  3) 이 콘솔만 쓰던 접속이면 닫는다. 기본 접속(트리와 같이 씀)이나 다른 콘솔도 쓰는 접속이면 둔다
   * VS Code 를 닫는 중이면 묻지 않는다 (접속을 모두 닫으면 서버가 롤백한다)
   */
  private async closeTab(tab: ConsoleTab) {
    const key = tab.key;
    if (!key || !tab.connectionId || this.disposing) return;
    if ([...this.tabs].some((t) => t.key === key)) return; // 다른 콘솔이 같은 접속을 쓴다
    const cfg = this.deps.store.get(tab.connectionId);
    if (this.running.has(key)) {
      void this.deps.sessions.get(key)?.connection.cancel().catch(() => undefined);
      await this.untilIdle(key);
    }
    // 센 것과 달라도 서버에 열린 트랜잭션이 있으면 묻는다 (묻지 않고 롤백하지 않게)
    await this.syncTx(key);
    if (this.disposing) return;
    if (cfg && this.isDirtyKey(key) && this.deps.sessions.isConnected(key)) {
      const commit = '커밋';
      const rollback = '롤백';
      const answer = await vscode.window.showWarningMessage(
        `${this.labelOf(cfg, tab.no)} 에 커밋하지 않은 변경 ${this.dirty.get(key)}건이 있습니다.`,
        { modal: true, detail: '콘솔을 닫았으니 지금 확정합니다. 고르지 않고 닫으면 롤백합니다.' },
        commit,
        rollback
      );
      if (this.disposing) return;
      const ok = await this.endTransaction(cfg, key, answer === commit ? 'commit' : 'rollback');
      if (!ok && answer === commit) {
        // 커밋하지 못했으면 접속을 닫지 않는다 — 변경이 롤백되지 않게. 다시 콘솔을 열어 확정할 수 있다
        if (isConsoleKey(key)) void vscode.window.showWarningMessage(`${this.labelOf(cfg, tab.no)} 의 접속은 커밋하지 못해 열어 두었습니다. 접속 끊기를 하면 롤백됩니다.`);
        return;
      }
    }
    if (isConsoleKey(key)) await this.deps.sessions.disconnect(key);
  }

  /** 콘솔에 연결을 정하고 기억해 둔 SQL·파라미터를 불러온다. no: 콘솔 번호 */
  private async bind(tab: ConsoleTab, cfg: DbConnectionConfig, no = 1) {
    tab.connectionId = cfg.id;
    tab.no = no;
    tab.key = sharedSession() ? cfg.id : sessionKey(cfg.id, no);
    tab.panel.title = this.titleOf(cfg, no);
    const saved = await this.deps.consoles.load(sessionKey(cfg.id, no)); // 쓰던 SQL 은 콘솔 번호마다
    tab.serverOutput = !!saved?.serverOutput;
    this.post(tab, {
      type: 'init',
      kind: kindOf(cfg),
      sql: saved?.sql ?? '',
      params: saved?.params ?? {},
      confirmEach: saved?.confirmEach ?? true,
      limits: { pageSize: pageSize(), maxRows: maxRows() },
    });
    this.post(tab, { type: 'tables', names: this.deps.tableNames(cfg.id) });
    this.sendStatus(tab);
    void this.syncServerOutput(tab);
  }

  /** 기억해 둔 서버 출력 켬·끔을 접속에 맞춘다 (그 기능이 있는 DB일 때만) */
  private async syncServerOutput(tab: ConsoleTab) {
    const s = tab.key ? this.deps.sessions.get(tab.key) : undefined;
    const out = s?.connection.extras.output;
    if (!s || !out || out.enabled === tab.serverOutput) return;
    try {
      await s.use(() => out.setEnabled(tab.serverOutput));
    } catch (e) {
      this.fail(tab, e);
    }
  }

  /** 연결 추가 팝업: 보고 있는 콘솔 위에 띄운다. 콘솔이 없으면 빈 콘솔을 열어 그 위에 */
  showAddDialog() {
    const tab = this.activeTab() ?? [...this.tabs][0] ?? this.create();
    tab.panel.reveal(undefined, false);
    this.openDialog(tab);
  }

  /** 연결 수정 팝업: 그 연결의 콘솔 위에 띄운다 */
  showEditDialog(cfg: DbConnectionConfig, hasSavedPassword: boolean) {
    const tab = this.open(cfg);
    this.openDialog(tab, cfg, hasSavedPassword);
  }

  private openDialog(tab: ConsoleTab, existing?: DbConnectionConfig, hasSavedPassword = false) {
    tab.dialog?.cancel();
    tab.dialog = new FormDialog((m) => this.post(tab, m), this.deps.formActions, existing, hasSavedPassword);
    tab.dialog.open();
  }

  /** 단축키·명령: 보고 있는 콘솔에서 실행 / 실행계획 / 지금 문장 고르기 */
  trigger(what: 'run' | 'explain' | 'selectStatement' | 'format' | 'addToBook' | 'bookPick' | 'selectAll') {
    const tab = this.activeTab();
    if (tab) this.post(tab, { type: 'do', what });
  }

  /**
   * 그 연결의 콘솔에 글을 넣는다.
   *  - 기본: 커서 자리에 (트리에서 테이블 이름을 누를 때)
   *  - asBlock: 글 끝에 새 문단으로 넣고 고른다 (트리에서 만든 SELECT·JOIN). run 이면 이어서 실행
   */
  /** 지금 보고 있는 콘솔의 연결 (사전 등 다른 화면이 대상을 정할 때) */
  activeConnectionId(): string | undefined {
    return this.activeTab()?.connectionId;
  }

  /**
   * 쿼리 사전 항목을 그 연결의 콘솔에 넣는다: 바꿀 자리(${이름:값})는 Tab 으로 옮겨 다니며 바꾸게.
   * values 에 없는 "테이블" 자리는 콘솔이 커서 문장의 테이블로 채운다
   */
  insertSnippet(connectionId: string, query: string, values: Record<string, string>, title: string) {
    const cfg = this.deps.store.get(connectionId);
    if (!cfg) return;
    this.postAfterBind(this.open(cfg), { type: 'snippet', query, values, title });
  }

  /**
   * newConsole: 쓰던 콘솔에 붙이지 않는다 (SQL 로그에서 고른 쿼리). 보낼 때마다 콘솔이 늘지 않게,
   * 그 연결의 로그용 콘솔 하나를 열어 두고 거기에 이어 넣는다 (닫았으면 새로 연다)
   */
  insertText(connectionId: string, text: string, opts: { asBlock?: boolean; run?: boolean; params?: Params; newConsole?: boolean } = {}) {
    const cfg = this.deps.store.get(connectionId);
    if (!cfg) return;
    let tab: ConsoleTab;
    if (opts.newConsole) {
      const have = [...this.tabs].find((t) => t.connectionId === cfg.id && t.forLog);
      tab = have ?? this.openNew(cfg);
      tab.forLog = true;
      if (have) have.panel.reveal(undefined, false);
    } else {
      tab = this.open(cfg);
    }
    this.postAfterBind(tab, { type: 'insert', text, asBlock: !!opts.asBlock, run: !!opts.run, params: opts.params });
  }

  /**
   * 방금 연 콘솔은 쓰던 SQL 을 읽어 와 화면을 통째로 채운다(init). 그보다 먼저 보낸 글은 지워지므로,
   * 넣을 글은 그 뒤에 보낸다
   */
  private postAfterBind(tab: ConsoleTab, msg: unknown) {
    if (tab.binding) void tab.binding.then(() => this.post(tab, msg));
    else this.post(tab, msg);
  }

  private fail(tab: ConsoleTab, e: unknown) {
    const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
    const text = cfg ? driverFor(cfg).errors.explain(e) : String((e as Error)?.message ?? e);
    this.deps.results.addLog({ kind: 'error', text, connectionName: cfg?.name ?? 'DB 콘솔' });
  }

  private async onMessage(tab: ConsoleTab, m: FromWebview) {
    switch (m.type) {
      case 'ready':
        tab.ready = true;
        for (const q of tab.queue.splice(0)) void tab.panel.webview.postMessage(q);
        this.sendStatus(tab);
        return;
      case 'save':
        if (tab.connectionId) {
          const saved: ConsoleSaved = { sql: m.sql, params: m.params, confirmEach: m.confirmEach, serverOutput: tab.serverOutput };
          await this.deps.consoles.save(sessionKey(tab.connectionId, tab.no), saved);
        }
        return;
      case 'connect': {
        const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
        if (cfg) await this.deps.ensureSession(cfg, tab.key);
        return;
      }
      case 'run':
        return this.run(tab, m.statements, m.params);
      case 'explain':
        return this.explain(tab, m.statements[0], m.params);
      case 'commit':
      case 'rollback': {
        const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
        if (cfg && tab.key) await this.endTransaction(cfg, tab.key, m.type, tab);
        return;
      }
      case 'more':
        try {
          await this.deps.results.more(m.resultId, !!m.all);
        } catch (e) {
          this.post(tab, { type: 'inlineMoreFailed', resultId: m.resultId, message: String((e as Error)?.message ?? e).split('\n')[0] });
        }
        return;
      case 'toPanel':
        // 쿼리 아래 화면이 가진 데이터를 쓴다: 패널에서 지워진 앞 결과도 볼 수 있게
        await this.deps.results.showData(m.resultId, { ...m.data, kind: this.kindOfTab(tab) });
        return;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage('복사했습니다', 2000);
        return;
      case 'copyInsert':
        await this.deps.results.copyAsInsert({ ...m.data, kind: this.kindOfTab(tab) });
        return;
      case 'copyIn':
        await this.deps.results.copyAsInList(m.column, m.values, this.kindOfTab(tab));
        return;
      case 'limits': {
        // 도구 줄의 행 수 칸 → 설정 (모든 콘솔·패널에 같이 적용)
        const cfg = vscode.workspace.getConfiguration('devBoost.dbConsole');
        await cfg.update('pageSize', clamp(m.pageSize, 10, 5000, 500), vscode.ConfigurationTarget.Global);
        await cfg.update('maxRows', clamp(m.maxRows, 100, MAX_ROWS_LIMIT, 10_000), vscode.ConfigurationTarget.Global);
        return;
      }
      case 'csv':
        return this.exportCsv(tab, m.data, m.params);
      case 'history': {
        const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
        if (cfg) await this.showHistory(cfg);
        return;
      }
      case 'book':
        if (tab.connectionId) await vscode.commands.executeCommand('devBoost.dbConsole.queryBook', undefined, tab.connectionId);
        return;
      case 'newConsole': {
        const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
        if (cfg) this.openNew(cfg);
        return;
      }
      case 'addToBook':
        if (tab.connectionId) await vscode.commands.executeCommand('devBoost.dbConsole.addToQueryBook', tab.connectionId, m.sql);
        return;
      case 'needColumns': {
        const names = tab.connectionId ? await this.deps.columnNames(tab.connectionId, m.name).catch(() => []) : [];
        this.post(tab, { type: 'columns', name: m.name, columns: names });
        return;
      }
      case 'mapperPanel': {
        // MyBatis mapper 에서 온 문장: 왼쪽 패널의 파라미터·조건 상태와 다시 푼 SQL (MyBatis SQL 실행 기능이 답한다)
        let reply: unknown;
        try {
          reply = await vscode.commands.executeCommand('devBoost.mybatisRunner.consolePanel', m.ns, m.id, m.set);
        } catch {
          reply = undefined;
        }
        this.post(tab, { type: 'mapperPanel', seq: m.seq, reply: reply ?? { ok: false, ns: m.ns, id: m.id, why: 'MyBatis SQL 실행 기능이 꺼져 있습니다' } });
        return;
      }
      case 'serverOutput':
        tab.serverOutput = m.on;
        await this.syncServerOutput(tab);
        this.sendStatus(tab);
        return;
      default: {
        // 연결 팝업
        const r = await tab.dialog?.onMessage(m);
        if (!r) return;
        tab.dialog = undefined;
        if (r.done === 'saved' && !tab.connectionId) await this.bind(tab, r.config, 1); // 빈 콘솔이면 방금 만든 연결의 콘솔이 된다
        else if (r.done === 'cancelled' && !tab.connectionId) tab.panel.dispose(); // 팝업만 띄우려고 연 빈 콘솔은 닫는다
      }
    }
  }

  /** 실행할 준비: 연결·접속·겹침 확인. 안 되면 undefined */
  private async prepare(tab: ConsoleTab): Promise<{ cfg: DbConnectionConfig; session: DbSession; key: string } | undefined> {
    const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
    const key = tab.key;
    if (!cfg || !key) return undefined;
    if (this.running.has(key)) {
      this.post(tab, { type: 'hint', message: '다른 쿼리를 실행하는 중입니다. 끝난 뒤에 다시 실행하세요.' });
      return undefined;
    }
    // 새로 접속해야 하는 콘솔 접속이면 연결당 상한을 먼저 본다
    if (isConsoleKey(key) && !this.deps.sessions.isConnected(key) && !this.deps.sessions.isConnecting(key) && !(await this.makeRoom(cfg, tab))) return undefined;
    const session = await this.deps.ensureSession(cfg, key);
    // 접속하는 사이에 콘솔을 닫았으면 이 콘솔만 쓰는 접속은 바로 닫는다 (남지 않게)
    if (!this.tabs.has(tab)) {
      if (session && isConsoleKey(key) && ![...this.tabs].some((t) => t.key === key)) await this.deps.sessions.disconnect(key);
      return undefined;
    }
    if (!session) return undefined;
    return { cfg, session, key };
  }

  /** 쿼리 아래 결과를 화면에 보낸다 */
  private inline(tab: ConsoleTab, key: string, result: Inline) {
    this.post(tab, { type: 'inline', key, result });
  }

  private async run(tab: ConsoleTab, statements: Target[], params: Params) {
    const cfg0 = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
    if (!cfg0 || !statements.length) return;
    const rules = driverFor(cfg0).rules;
    const infos = statements.map((s) => classify(s.sql, rules));
    const cancelAll = (why: string) => statements.forEach((s) => this.inline(tab, s.key, { status: 'skip', text: why }));
    if (!(await this.confirmSafe(cfg0, statements, infos))) return cancelAll('실행하지 않았습니다');
    const ready = await this.prepare(tab);
    if (!ready) return cancelAll('실행하지 않았습니다');
    const { cfg, session, key } = ready;

    const { results } = this.deps;
    results.setLimits(pageSize(), maxRows());
    results.beginRun();

    this.startRunning(key);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `${cfg.name}: 실행 중…`, cancellable: true },
        async (progress, token) => {
          let cancelled = false;
          token.onCancellationRequested(() => {
            cancelled = true;
            void session.connection.cancel().catch(() => undefined);
          });
          for (let i = 0; i < statements.length; i++) {
            const st = statements[i];
            if (cancelled) {
              this.inline(tab, st.key, { status: 'skip', text: '취소해서 실행하지 않았습니다' });
              continue;
            }
            if (statements.length > 1) progress.report({ message: `${i + 1} / ${statements.length}` });
            const binds = bindValuesFor(st.sql, params, rules);
            if (!binds.ok) {
              const text = `파라미터 값이 맞지 않습니다: ${binds.message}`;
              results.addLog({ kind: 'error', text, sql: firstLine(st.sql), connectionName: cfg.name });
              this.inline(tab, st.key, { status: 'error', text });
              statements.slice(i + 1).forEach((s) => this.inline(tab, s.key, { status: 'skip', text: '앞 문장이 실패해 실행하지 않았습니다' }));
              break;
            }
            try {
              const r = await session.use((c) => c.execute(toDriverSql(st.sql, rules), binds.values, results.pageSize));
              const output = await this.readOutput(session);
              this.afterRun(tab, cfg, key, st, infos[i], r, output);
            } catch (e) {
              const output = await this.readOutput(session).catch(() => undefined);
              this.runFailed(tab, cfg, key, st, e, cancelled, output);
              statements.slice(i + 1).forEach((s) => this.inline(tab, s.key, { status: 'skip', text: '앞 문장이 실패해 실행하지 않았습니다' }));
              break; // 뒤 문장은 실행하지 않는다
            }
          }
        }
      );
    } finally {
      this.endRunning(key);
    }
    // 커밋 전 표시가 있거나 조회가 아닌 문장을 실행했으면 서버 상태와 맞춘다
    // (PL/SQL 안에서 커밋했으면 표시를 풀고, 센 것이 없어도 트랜잭션이 열렸으면 커밋 전으로 본다). 조회만 하는 동안은 묻지 않는다
    if (this.isDirtyKey(key) || infos.some((i) => i.kind !== 'query')) await this.syncTx(key);
  }

  /**
   * CSV 내보내기. 다 받은 결과면 화면 데이터 그대로. 아직 받지 않은 행이 있는 조회면
   * 화면 행만 쓸지, 쿼리를 다시 실행해 끝까지 파일로 쓸지 고르게 한다
   */
  private async exportCsv(tab: ConsoleTab, data: ResultData, params: Params | undefined) {
    const cfg = tab.connectionId ? this.deps.store.get(tab.connectionId) : undefined;
    const info = cfg ? classify(data.sql, driverFor(cfg).rules) : undefined;
    // 다시 실행해도 되는 것은 순수 조회만 (FOR UPDATE 는 잠금을 다시 건다)
    const canRerun = !!cfg && !!params && info?.kind === 'query' && !info.forUpdate;
    if (data.done || !canRerun) return this.deps.results.exportCsv(data);
    const n = data.rows.length.toLocaleString('ko-KR');
    const pick = await vscode.window.showQuickPick(
      [
        { label: '전체 결과', description: '쿼리를 다시 실행해 끝까지 파일로 씁니다', detail: '지금 파라미터 값으로 실행합니다. 화면의 최대 행 수와 관계없고, 긴 글(CLOB·TEXT)도 자르지 않습니다', all: true },
        { label: `화면에 있는 ${n}행만`, description: '가져온 행 그대로 (정렬 순서 포함)', all: false },
      ],
      { title: 'CSV 내보내기', placeHolder: '아직 받지 않은 행이 있습니다' }
    );
    if (!pick) return;
    if (!pick.all) return this.deps.results.exportCsv(data);
    await this.exportAll(tab, data.sql, params!);
  }

  /** 쿼리를 다시 실행해 결과 전체를 CSV 로 흘려 쓴다 (메모리에 다 싣지 않는다) */
  private async exportAll(tab: ConsoleTab, sql: string, params: Params) {
    const ready = await this.prepare(tab);
    if (!ready) return;
    const { cfg, session, key } = ready;
    const rules = driverFor(cfg).rules;
    const binds = bindValuesFor(sql, params, rules);
    if (!binds.ok) return void vscode.window.showErrorMessage(`파라미터 값이 맞지 않습니다: ${binds.message}`);
    const uri = await vscode.window.showSaveDialog({ filters: { CSV: ['csv'] }, saveLabel: '전체 내보내기' });
    if (!uri) return;

    // 로컬 파일이면 흘려 쓴다. 원격 작업 공간 등이면 모아서 한 번에
    const parts: string[] = [];
    const out = uri.scheme === 'file' ? fs.createWriteStream(uri.fsPath, { encoding: 'utf8' }) : undefined;
    const sink: CsvSink = {
      write: (text) => (out ? new Promise((res, rej) => out.write(text, (err) => (err ? rej(err) : res()))) : (parts.push(text), Promise.resolve())),
    };
    const BATCH = 1000;
    this.startRunning(key);
    try {
      const r = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `${cfg.name}: 전체 내보내는 중…`, cancellable: true },
        async (progress, token) => {
          let cancelled = false;
          let streaming = false;
          token.onCancellationRequested(() => {
            cancelled = true;
            // 쿼리가 아직 도는 중이면 서버에서 멈춘다. 행을 받는 중이면 다음 묶음 전에 멈춘다
            if (!streaming) void session.connection.cancel().catch(() => undefined);
          });
          return session.use(async (c) => {
            const res = await c.execute(toDriverSql(sql, rules), binds.values, BATCH, { fullText: true });
            if (res.kind !== 'rows') throw new Error('행을 돌려주는 문장이 아닙니다');
            streaming = true;
            return streamCsv(res.columns, res.page, res.cursor, sink, {
              batch: BATCH,
              progress: (rows) => progress.report({ message: `${rows.toLocaleString('ko-KR')}행` }),
              cancelled: () => cancelled,
            });
          });
        }
      );
      if (out) await new Promise<void>((res) => out.end(res));
      else await vscode.workspace.fs.writeFile(uri, Buffer.from(parts.join(''), 'utf8'));
      const rows = r.rows.toLocaleString('ko-KR');
      if (r.complete) void vscode.window.showInformationMessage(`${rows}행을 모두 내보냈습니다: ${uri.fsPath}`);
      else void vscode.window.showWarningMessage(`멈췄습니다. 그때까지 받은 ${rows}행만 파일에 있습니다: ${uri.fsPath}`);
    } catch (e) {
      if (out) {
        await new Promise<void>((res) => out.end(res));
        await fs.promises.unlink(uri.fsPath).catch(() => undefined);
      }
      this.deps.sessions.reportError(key, e);
      const errors = driverFor(cfg).errors;
      void vscode.window.showErrorMessage(errors.isCancel(e) ? '내보내기를 취소했습니다' : `내보내지 못했습니다: ${errors.explain(e)}`);
    } finally {
      this.endRunning(key);
    }
  }

  /** 서버 출력(켜 두었고 그 DB에 있을 때만). 꺼낸 줄은 메시지 기록에도 남긴다 */
  private async readOutput(session: DbSession): Promise<string[] | undefined> {
    const out = session.connection.extras.output;
    if (!out?.enabled) return undefined;
    const lines = await session.use(() => out.read());
    return lines.length ? lines : undefined;
  }

  /** 실행 오류: 메시지·쿼리 아래에 남기고, 난 자리를 알면 커서를 옮긴다. 접속이 끊겨서 난 오류면 목록에서도 뺀다 (Sessions 가 알림) */
  private runFailed(tab: ConsoleTab, cfg: DbConnectionConfig, key: string, st: Target, e: unknown, cancelled: boolean, output?: string[]) {
    const errors = driverFor(cfg).errors;
    const lost = this.deps.sessions.reportError(key, e);
    const wasCancel = cancelled || errors.isCancel(e);
    const off = errors.offset(e);
    // 드라이버에 보낸 SQL 은 #{name} → :name 으로 길이가 달라질 수 있어, 줄 번호는 원문 기준으로 대략 맞춘다
    const line = st.line + (off !== undefined ? st.sql.slice(0, off).split('\n').length - 1 : 0);
    const text = wasCancel ? '취소했습니다' : `${errors.explain(e)} (${line}번째 줄)`;
    this.deps.results.addLog({ kind: wasCancel ? 'info' : 'error', text, sql: firstLine(st.sql), connectionName: cfg.name });
    void this.deps.history.add(cfg.id, { sql: st.sql, at: Date.now(), summary: text, ok: false });
    this.logOutput(cfg, output);
    this.inline(tab, st.key, wasCancel ? { status: 'cancel', text } : { status: 'error', text, output });
    if (!wasCancel && !lost && off !== undefined) this.post(tab, { type: 'cursor', pos: st.start + off });
  }

  private logOutput(cfg: DbConnectionConfig, output: string[] | undefined) {
    if (output?.length) this.deps.results.addLog({ kind: 'output', text: output.join('\n'), connectionName: cfg.name });
  }

  /** 실행 결과를 패널·쿼리 아래에 넣고, 커밋할 것이 생겼는지 기록한다 */
  private afterRun(tab: ConsoleTab, cfg: DbConnectionConfig, key: string, st: Target, info: StatementInfo, r: RunResult, output: string[] | undefined) {
    const { results } = this.deps;
    const sql = firstLine(st.sql);
    const addDirty = () => this.dirty.set(key, (this.dirty.get(key) ?? 0) + 1);
    this.logOutput(cfg, output);
    if (r.kind === 'rows') {
      // 결과의 "더 가져오기"는 이 접속(key)으로
      const resultId = results.addRows({ sql: st.sql, connectionId: key, kind: kindOf(cfg), columns: r.columns, rows: r.page.rows, done: r.page.done, ms: r.ms, cursor: r.cursor });
      this.owners.set(resultId, tab);
      const n = r.page.rows.length.toLocaleString('ko-KR');
      results.addLog({ kind: 'ok', text: `${n}행${r.page.done ? '' : ' (더 있음)'} · ${seconds(r.ms)}`, sql, connectionName: cfg.name });
      void this.deps.history.add(cfg.id, { sql: st.sql, at: Date.now(), ms: r.ms, summary: `${n}행${r.page.done ? '' : ' 이상'}`, ok: true });
      if (info.forUpdate) addDirty(); // 행을 잠갔다 → 커밋·롤백으로 풀어야 한다
      this.inline(tab, st.key, {
        pending: !!info.forUpdate,
        status: 'rows',
        sql: st.sql,
        resultId,
        columns: r.columns,
        rows: r.page.rows,
        done: r.page.done,
        capped: !r.page.done && r.page.rows.length >= results.maxRows,
        ms: r.ms,
        output,
      });
      return;
    }
    const ddlCommits = driverFor(cfg).ddlCommits;
    // ROLLBACK TO SAVEPOINT 는 그 뒤만 되돌린다: 트랜잭션은 열려 있고 앞의 변경 · 잠금도 그대로다
    const partial = info.kind === 'tx' && /^\s*rollback\s+(work\s+)?to\b/i.test(st.sql);
    if (partial) {
      // 커밋할 것은 그대로 둔다
    } else if ((info.kind === 'tx' && info.verb !== 'SAVEPOINT') || (info.kind === 'ddl' && ddlCommits)) {
      this.dirty.delete(key); // 직접 친 COMMIT·ROLLBACK, 또는 DDL (Oracle·MySQL 은 DDL 을 실행하면서 그 앞의 변경까지 커밋한다)
      this.txEnded(key, info.kind === 'tx' && info.verb === 'ROLLBACK' ? 'rollback' : 'commit');
    } else if (!(r.kind === 'count' && r.rowsAffected === 0)) {
      addDirty(); // DML·PL/SQL·그 밖: 바뀐 것이 있을 수 있다 (0행 변경은 세지 않는다)
    }
    const what =
      r.kind === 'count'
        ? `${r.rowsAffected.toLocaleString('ko-KR')}행 ${info.verb === 'INSERT' ? '추가됨' : info.verb === 'DELETE' ? '삭제됨' : '변경됨'}`
        : info.kind === 'ddl' && ddlCommits
          ? '실행됨 (DDL — 자동으로 커밋됩니다)'
          : '실행됨';
    const pending = this.isDirtyKey(key) && info.kind !== 'tx';
    results.addLog({ kind: 'ok', text: `${what} · ${seconds(r.ms)}${pending ? ' · 커밋 전' : ''}`, sql, connectionName: cfg.name });
    void this.deps.history.add(cfg.id, { sql: st.sql, at: Date.now(), ms: r.ms, summary: what, ok: true });
    // "커밋 전" 은 글에 박지 않고 표시로 보낸다 — 커밋·롤백하면 화면이 바꾼다
    this.inline(tab, st.key, { status: 'done', text: what, ms: r.ms, output, pending });
  }

  /** 실행계획 (문장을 실제로 실행하지는 않는다) */
  private async explain(tab: ConsoleTab, st: Target | undefined, params: Params) {
    if (!st) return;
    const ready = await this.prepare(tab);
    if (!ready) return this.inline(tab, st.key, { status: 'skip', text: '실행하지 않았습니다' });
    const { cfg, session, key } = ready;
    const { results } = this.deps;
    const rules = session.driver.rules;
    const binds = bindValuesFor(st.sql, params, rules);
    if (!binds.ok) {
      const text = `파라미터 값이 맞지 않습니다: ${binds.message}`;
      results.addLog({ kind: 'error', text, sql: firstLine(st.sql), connectionName: cfg.name });
      this.inline(tab, st.key, { status: 'error', text });
      return;
    }
    this.startRunning(key);
    try {
      const started = Date.now();
      const lines = await session.use((c) => c.explain(toDriverSql(st.sql, rules), binds.values));
      const ms = Date.now() - started;
      results.setPlan({ sql: st.sql, lines, ms });
      this.inline(tab, st.key, { status: 'plan', lines, ms });
      results.addLog({ kind: 'ok', text: `실행계획 · ${seconds(ms)}`, sql: firstLine(st.sql), connectionName: cfg.name });
    } catch (e) {
      this.runFailed(tab, cfg, key, st, e, false);
    } finally {
      this.endRunning(key);
    }
  }

  /**
   * 실행 전 확인. 막거나 사용자가 취소하면 false
   *  - 읽기 전용 연결: 조회가 아닌 문장은 실행하지 않는다
   *  - WHERE 없는 UPDATE·DELETE: 테이블 전체가 바뀐다고 알리고 확인
   *  - 운영 DB 에서 조회가 아닌 문장: 확인
   */
  private async confirmSafe(cfg: DbConnectionConfig, statements: Statement[], infos: StatementInfo[]): Promise<boolean> {
    const changing = statements.filter((_, i) => changesData(infos[i]));
    if (cfg.readOnly && changing.length) {
      void vscode.window.showErrorMessage(`${cfg.name} 은 읽기 전용 연결이라 조회만 실행합니다: ${firstLine(changing[0].sql)}`);
      return false;
    }
    const noWhere = statements.filter((_, i) => infos[i].noWhere);
    if (noWhere.length) {
      const go = '전체 행에 실행';
      const answer = await vscode.window.showWarningMessage(
        `WHERE 가 없습니다. 테이블의 모든 행이 바뀝니다.\n\n${noWhere.map((s) => firstLine(s.sql)).join('\n')}`,
        { modal: true },
        go
      );
      if (answer !== go) return false;
    }
    if (cfg.production && changing.length) {
      const go = '운영 DB 에 실행';
      const answer = await vscode.window.showWarningMessage(
        `운영 DB "${cfg.name}" 의 데이터나 구조를 바꾸는 문장입니다.\n\n${changing.map((s) => firstLine(s.sql)).join('\n')}`,
        { modal: true },
        go
      );
      if (answer !== go) return false;
    }
    return true;
  }

  /** "다음 행 가져오기" (패널·쿼리 아래 어느 쪽에서든) */
  /** key: 결과를 만든 접속 키 */
  private async fetchMore(key: string, cursor: RowCursor, count: number) {
    const session = this.deps.sessions.get(key);
    if (!session) throw new Error('접속이 끊겨 더 가져올 수 없습니다. 쿼리를 다시 실행하세요.');
    if (this.running.has(key)) throw new Error('다른 쿼리를 실행하는 중입니다. 끝난 뒤에 다시 누르세요.');
    try {
      return await session.use(() => cursor.next(count));
    } catch (e) {
      this.deps.sessions.reportError(key, e);
      throw new Error(session.driver.errors.explain(e));
    }
  }

  /**
   * 실행 기록: 최근 것부터, 글로 찾기(SQL 전체에서). 고르면 콘솔 끝에 넣고, ▶ 버튼은 넣고 바로 실행
   */
  async showHistory(cfg?: DbConnectionConfig) {
    cfg ??= this.activeConfig() ?? (await this.deps.pickConnection('실행 기록을 볼 DB 연결'));
    if (!cfg) return;
    const list = await this.deps.history.list(cfg.id);
    if (!list.length) {
      void vscode.window.showInformationMessage(`${cfg.name} 에서 실행한 기록이 아직 없습니다.`);
      return;
    }
    const runBtn: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('play'), tooltip: '콘솔에 넣고 바로 실행' };
    const clearBtn: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('clear-all'), tooltip: '기록 지우기' };
    type Item = vscode.QuickPickItem & { sql: string };
    const when = (at: number) => {
      const d = new Date(at);
      const today = new Date().toDateString() === d.toDateString();
      return today ? d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    };
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = `${cfg.name} — 실행 기록 (${list.length.toLocaleString('ko-KR')}개)`;
    qp.placeholder = 'SQL 의 글로 찾기 · Enter = 콘솔에 넣기 · ▶ = 넣고 실행';
    qp.matchOnDetail = true;
    qp.buttons = [clearBtn];
    qp.items = list.map((e) => ({
      label: `${e.ok ? '' : '$(error) '}${firstLine(e.sql)}`,
      description: `${when(e.at)} · ${e.summary}${e.ms !== undefined ? ` · ${seconds(e.ms)}` : ''}`,
      detail: e.sql.length > 400 ? e.sql.replace(/\s+/g, ' ').slice(0, 400) + '…' : e.sql.replace(/\s+/g, ' '),
      sql: e.sql,
      buttons: [runBtn],
    }));
    const target = cfg;
    const put = (sql: string, run: boolean) => {
      qp.hide();
      this.insertText(target.id, sql.trimEnd() + ';', { asBlock: true, run });
    };
    qp.onDidAccept(() => {
      const it = qp.selectedItems[0];
      if (it) put(it.sql, false);
    });
    qp.onDidTriggerItemButton((e) => put(e.item.sql, true));
    qp.onDidTriggerButton(async () => {
      const yes = '지우기';
      if ((await vscode.window.showWarningMessage(`${target.name} 의 실행 기록을 모두 지울까요?`, { modal: true }, yes)) !== yes) return;
      await this.deps.history.clear(target.id);
      qp.hide();
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  /** 명령 팔레트에서 부른 커밋·롤백: 보고 있는 콘솔의 연결 */
  async commit() {
    const cfg = this.activeConfig();
    const tab = this.activeTab();
    if (cfg && tab?.key) await this.endTransaction(cfg, tab.key, 'commit', tab);
  }

  async rollback() {
    const cfg = this.activeConfig();
    const tab = this.activeTab();
    if (cfg && tab?.key) await this.endTransaction(cfg, tab.key, 'rollback', tab);
  }

  private activeConfig(): DbConnectionConfig | undefined {
    const id = this.activeTab()?.connectionId;
    return id ? this.deps.store.get(id) : undefined;
  }

  /** 커밋·롤백 (접속 키 하나). 했으면 true */
  private async endTransaction(cfg: DbConnectionConfig, key: string, what: 'commit' | 'rollback', tab?: ConsoleTab): Promise<boolean> {
    const label = what === 'commit' ? '커밋' : '롤백';
    const hint = (message: string) => (tab ? this.post(tab, { type: 'hint', message }) : void vscode.window.showInformationMessage(message));
    const session = this.deps.sessions.get(key);
    if (!session) {
      hint(`접속돼 있지 않아 ${label}할 것이 없습니다.`);
      return false;
    }
    if (this.running.has(key)) {
      hint(`쿼리를 실행하는 중입니다. 끝난 뒤에 ${label}하세요.`);
      return false;
    }
    let ok = false;
    try {
      const count = this.dirty.get(key) ?? 0;
      await session.use((c) => (what === 'commit' ? c.commit() : c.rollback()));
      this.dirty.delete(key);
      this.txEnded(key, what);
      ok = true;
      const done = count ? `${label}했습니다 — 변경 ${count}건` : `${label}했습니다 (${label}할 변경이 없었습니다)`;
      this.deps.results.addLog({ kind: 'ok', text: done, connectionName: cfg.name });
      for (const t of this.tabs) if (t.key === key) this.post(t, { type: 'hint', message: done, plain: true });
      vscode.window.setStatusBarMessage(`${this.labelOfKey(key)}: ${done}`, 4000);
    } catch (e) {
      const text = session.driver.errors.explain(e);
      this.deps.sessions.reportError(key, e);
      this.deps.results.addLog({ kind: 'error', text: `${label} 실패: ${text}`, connectionName: cfg.name });
      void vscode.window.showErrorMessage(`${cfg.name} ${label} 실패: ${text}`);
    }
    this.refresh();
    return ok;
  }

  private html(wv: vscode.Webview): string {
    const base = vscode.Uri.joinPath(this.deps.context.extensionUri, 'media', 'dbConsole');
    const js = wv.asWebviewUri(vscode.Uri.joinPath(base, 'console.js'));
    const grid = wv.asWebviewUri(vscode.Uri.joinPath(base, 'grid.css'));
    const css = wv.asWebviewUri(vscode.Uri.joinPath(base, 'console.css'));
    const nonce = newNonce();
    // 편집기(CodeMirror)가 실행 중에 <style> 을 넣으므로 스타일에도 nonce 를 허용한다
    // data-vscode-context: 오른쪽 클릭 메뉴(webview/context)에 콘솔 명령을 붙이고, 잘라내기·복사·붙여넣기는 그대로 둔다
    return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${wv.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<link rel="stylesheet" href="${grid}">
<title>DB 콘솔</title></head>
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
<div class="toolbar">
  <button type="button" id="run" class="primary" title="커서가 있는 문장 실행 (선택 영역이 있으면 그 안의 문장들)">
    <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M1 0.5 L9 5 L1 9.5 Z" fill="currentColor"/></svg>실행
  </button>
  <button type="button" id="explain" title="커서가 있는 문장의 실행계획 (실제로 실행하지는 않습니다)">
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 1.5 V10.5 M2 4 H6 M2 8.5 H6"/><rect x="6.5" y="2.5" width="4" height="3"/><rect x="6.5" y="7" width="4" height="3"/></svg>실행계획
  </button>
  <button type="button" id="history" title="이 연결에서 실행한 쿼리 기록 (찾아서 다시 넣기·실행)">기록</button>
  <button type="button" id="book" title="쿼리 사전 — 상황별 쿼리를 설명과 함께 찾아 넣기 (Ctrl+Alt+Q 검색 팝업)">사전</button>
  <button type="button" id="newConsole" title="이 연결의 콘솔을 하나 더 엽니다 (콘솔마다 따로 접속 — 처음 실행할 때 접속하고, 콘솔을 닫으면 접속도 닫습니다)">+ 콘솔</button>
  <span id="hint" class="hint" role="status"></span>
  <span class="spacer"></span>
  <label class="check hidden" id="outputBox" title="DBMS_OUTPUT.PUT_LINE 으로 찍은 줄을 결과와 함께 보여 줍니다"><input type="checkbox" id="serverOutput"> 서버 출력</label>
  <button type="button" id="conn" class="chip hidden"><span class="dot" aria-hidden="true"></span><span id="connText"></span></button>
  <span id="dirty" class="chip dirty hidden"><span class="dot" aria-hidden="true"></span><span id="dirtyText"></span></span>
  <button type="button" id="commit">커밋</button>
  <button type="button" id="rollback">롤백</button>
</div>
<div class="params">
  <span class="title" id="paramTitle">파라미터</span>
  <span id="paramList"></span>
  <button type="button" id="addParam">+ 파라미터</button>
  <span id="mapperNote" class="muted small hidden">MyBatis 쿼리 — 값은 왼쪽 칸에서</span>
  <span class="spacer"></span>
  <label class="check hidden" id="confirmBox" title="파라미터가 있는 문장을 실행하면 먼저 값 칸으로 커서를 옮깁니다. 값을 보고 Enter(또는 실행을 한 번 더)를 누르면 실행합니다"><input type="checkbox" id="confirmEach" checked> 실행 전 값 확인</label>
  <label class="limit" title="조회 결과를 한 번에 가져오는 행 수 (10~5,000)">한 번에 <input type="number" id="pageSize" min="10" max="5000" step="100">행</label>
  <label class="limit" title="한 결과에 가져오는 최대 행 수 (100~200,000). '끝까지'도 여기까지만">최대 <input type="number" id="maxRows" min="100" max="200000" step="1000">행</label>
</div>
<div class="work">
  <aside id="mapperPanel" class="mapper hidden" aria-label="MyBatis 파라미터"></aside>
  <div id="editor" data-vscode-context='{"webviewSection": "editor", "preventDefaultContextMenuItems": false}'></div>
</div>

<div class="overlay hidden" id="overlay">
  <form class="dialog" id="dialog" role="dialog" aria-modal="true" aria-labelledby="d-title" autocomplete="off" novalidate>
    <div class="dialog-head">
      <h1 id="d-title">DB 연결 추가</h1>
      <div class="right">
        <a href="#" id="d-urlToggle">JDBC URL로 입력</a>
        <button type="button" id="d-close" class="icon-btn" aria-label="닫기">
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 2 L12 12 M12 2 L2 12"/></svg>
        </button>
      </div>
    </div>
    <div class="fld hidden" id="d-urlRow">
      <label for="d-url">JDBC URL</label>
      <input id="d-url" type="text" spellcheck="false" placeholder="jdbc:oracle:thin:@//10.0.0.5:1521/ORCLPDB1">
      <div class="error" id="d-urlError"></div>
    </div>
    <div class="cols-db">
      <div class="fld">
        <label for="d-db">DB</label>
        <select id="d-db"></select>
      </div>
      <div class="fld">
      <label for="d-name">이름</label>
      <input id="d-name" type="text" spellcheck="false">
      <div class="error" data-for="name"></div>
      </div>
    </div>
    <div class="cols-host">
      <div class="fld"><label for="d-host">호스트</label><input id="d-host" type="text" spellcheck="false"><div class="error" data-for="host"></div></div>
      <div class="fld"><label for="d-port">포트</label><input id="d-port" type="text" spellcheck="false" inputmode="numeric"><div class="error" data-for="port"></div></div>
    </div>
    <div class="cols-kind">
      <div class="fld">
        <label for="d-kind">접속 방식</label>
        <select id="d-kind"></select>
      </div>
      <div class="fld">
        <label for="d-target" id="d-targetLabel">서비스 이름</label>
        <input id="d-target" type="text" spellcheck="false">
        <textarea id="d-targetRaw" class="hidden" rows="3" spellcheck="false" aria-labelledby="d-targetLabel" placeholder="(DESCRIPTION=(ADDRESS=…)(CONNECT_DATA=(SERVICE_NAME=…)))"></textarea>
        <div class="error" data-for="target"></div>
      </div>
    </div>
    <div class="cols-2">
      <div class="fld"><label for="d-user">사용자</label><input id="d-user" type="text" spellcheck="false"><div class="error" data-for="user"></div></div>
      <div class="fld"><label for="d-password">비밀번호</label><input id="d-password" type="password"><div class="error" data-for="password"></div></div>
    </div>
    <div class="checks">
      <label class="check"><input type="checkbox" id="d-savePassword"> 비밀번호 저장</label>
      <label class="check"><input type="checkbox" id="d-readOnly"> 읽기 전용</label>
      <label class="check"><input type="checkbox" id="d-production"> 운영 DB</label>
    </div>
    <div class="dialog-foot">
      <button type="button" id="d-test">접속 테스트</button>
      <span class="spacer"></span>
      <button type="button" id="d-cancel">취소</button>
      <button type="submit" id="d-save" class="primary">저장</button>
      <span id="d-testResult" class="test-result" role="status"></span>
    </div>
  </form>
</div>
<script nonce="${nonce}" src="${js}"></script>
</body></html>`;
  }
}

/** 연결 하나에 동시에 열어 두는 접속 수 상한 (기본 접속 + 콘솔별 접속). 기본 5 */
function maxSessions(): number {
  const n = vscode.workspace.getConfiguration('devBoost.dbConsole').get<number>('maxSessions', 5);
  return Number.isFinite(n) ? Math.min(20, Math.max(2, Math.floor(n))) : 5;
}

/** 커밋하지 않은 채 이 시간 동안 쉬면 롤백한다 (ms). 0 이면 알리기만 한다. 기본 30분 */
function uncommittedRollbackMs(): number {
  const min = vscode.workspace.getConfiguration('devBoost.dbConsole').get<number>('uncommittedRollbackMinutes', 30);
  return min > 0 ? Math.max(5, min) * 60_000 : 0;
}

/** 콘솔끼리 접속 하나를 같이 쓰는가 (설정 devBoost.dbConsole.sessionPerConsole 을 끈 경우) */
function sharedSession(): boolean {
  return !vscode.workspace.getConfiguration('devBoost.dbConsole').get<boolean>('sessionPerConsole', true);
}

const clamp = (n: unknown, min: number, max: number, fallback: number) => Math.min(max, Math.max(min, Math.floor(Number(n)) || fallback));

/** 한 번에 가져올 행 수 (설정 devBoost.dbConsole.pageSize, 10~5000) */
function pageSize(): number {
  return clamp(vscode.workspace.getConfiguration('devBoost.dbConsole').get<number>('pageSize', 500), 10, 5000, 500);
}

/** 한 결과에 싣는 최대 행 수 (설정 devBoost.dbConsole.maxRows) */
function maxRows(): number {
  return clamp(vscode.workspace.getConfiguration('devBoost.dbConsole').get<number>('maxRows', 10_000), 100, MAX_ROWS_LIMIT, 10_000);
}
