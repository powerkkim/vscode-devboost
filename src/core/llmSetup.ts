import * as vscode from 'vscode';
import { LlmClient, LlmError, LlmServer, KNOWN_SERVERS, SERVER_LABEL, normalizeBase, isLocalBase } from './llm';
import { devBoostLog } from './log';

/**
 * 로컬 LLM 의 VS Code 쪽: 설정 `devBoost.llm.*`, 명령 "로컬 LLM 연결 확인 · 모델 고르기".
 * 기능 스위치와 관계없이 등록하되, 꺼져 있으면(기본) 아무 요청도 하지 않는다 — 서버를 찾는 것도 이 명령을 누르거나 기능이 처음 쓸 때 한 번.
 * 다른 기능은 getLlm() 으로 연결을 얻어 쓴다.
 */

const conf = () => vscode.workspace.getConfiguration('devBoost.llm');

/**
 * 코드가 어디로 나갈지 정하는 설정(켜기 · 서버 · 주소)은 사용자 설정에서만 읽는다.
 * 저장소의 .vscode/settings.json 이 몰래 켜거나 바깥 주소를 넣어 코드를 보내게 하지 못하게 (package.json 에서도 scope: application)
 */
function userSetting<T>(key: 'enabled' | 'server' | 'url' | 'model', fallback: T): T {
  const found = conf().inspect<T>(key);
  const v = found?.globalValue ?? found?.defaultValue;
  return v === undefined ? fallback : v;
}

let context: vscode.ExtensionContext | undefined;
let client: LlmClient | undefined;
/** 찾아 둔 서버 (설정이 바뀌거나 연결이 끊기면 버림) */
let found: LlmServer | undefined;
/** 서버를 못 찾은 때 — 잠시 다시 찾지 않는다 (부를 때마다 몇 초씩 기다리지 않게) */
let missAt = 0;
const MISS_MEMO_MS = 30_000;
/** 동시에 여러 기능이 부르면 찾기를 한 번만 */
let finding: Promise<LlmServer | undefined> | undefined;
/** 바깥 주소를 쓰도록 사용자가 허락한 호스트 */
const APPROVED_KEY = 'devBoost.llm.approvedHosts';
/** 진행 중인 허락 묻기 (동시에 불려도 창은 하나) */
const asking = new Map<string, Promise<boolean>>();
/** 이번 세션에서 거절한 호스트 — 기능이 부를 때마다 다시 묻지 않는다 (연결 확인 명령에서만 다시 물음) */
const denied = new Set<string>();
/** 설정이 바뀐 횟수 — 찾는 도중 설정이 바뀌면 옛 결과를 쓰지 않게 */
let gen = 0;

function getClient(): LlmClient {
  client ??= new LlmClient({
    onUnreachable: (server) => {
      if (found && found.base === server.base) found = undefined; // 꺼진 서버를 계속 쓰지 않게 → 다음에 다시 찾음
    },
  });
  return client;
}

/** 설정이 가리키는 서버 후보 */
function candidates(): LlmServer[] {
  const kind = userSetting<string>('server', 'auto');
  const url = userSetting<string>('url', '').trim();
  if (kind === 'custom') return url ? [{ kind: 'custom', base: normalizeBase(url) }] : [];
  const known = KNOWN_SERVERS.filter((s) => kind === 'auto' || s.kind === kind);
  // 주소를 적었으면 그 주소로 (포트를 바꾼 Ollama · LM Studio)
  return url && kind !== 'auto' ? known.map((s) => ({ ...s, base: normalizeBase(url) })) : known;
}

export interface LlmConnection {
  client: LlmClient;
  server: LlmServer;
  model: string;
}

/**
 * 기능이 LLM 을 쓸 때. 꺼져 있거나 서버 · 모델이 없으면 undefined (그때는 기능이 LLM 없이 동작하거나 안내).
 * 서버는 처음 한 번만 찾는다
 */
export async function getLlm(): Promise<LlmConnection | undefined> {
  if (!userSetting<boolean>('enabled', false)) return undefined;
  const model = userSetting<string>('model', '').trim();
  if (!model) return undefined; // 모델이 없으면 서버를 찾지도 않는다
  if (!found) {
    if (Date.now() - missAt < MISS_MEMO_MS) return undefined;
    const myGen = gen;
    if (!finding) {
      const p: Promise<LlmServer | undefined> = getClient()
        .detect(candidates(), undefined, model)
        .then((hit) => hit?.server)
        .catch(() => undefined)
        .finally(() => {
          if (finding === p) finding = undefined;
        });
      finding = p;
    }
    const server = await finding;
    if (myGen !== gen) return undefined; // 찾는 사이 설정이 바뀜 — 옛 후보로 요청을 보내지 않는다
    if (!server) {
      missAt = Date.now();
      return undefined;
    }
    found = server;
  }
  if (!(await approveHost(found))) return undefined;
  return { client: getClient(), server: found, model };
}

/**
 * 이 PC 밖의 주소면 처음 한 번 허락을 받는다 (코드가 그 주소로 나가므로). 허락한 호스트는 기억.
 * 거절은 이번 세션 동안 기억해 기능이 부를 때마다 묻지 않는다 — askAgain(연결 확인 명령)일 때만 다시 묻는다
 */
async function approveHost(server: LlmServer, askAgain = false): Promise<boolean> {
  if (isLocalBase(server.base)) return true;
  const host = new URL(server.base).host;
  const approved = context?.globalState.get<string[]>(APPROVED_KEY, []) ?? [];
  if (approved.includes(host)) return true;
  if (askAgain) denied.delete(host);
  if (denied.has(host)) return false;
  let p = asking.get(host);
  if (!p) {
    p = Promise.resolve(
      vscode.window.showWarningMessage(
        `DevBoost: 로컬 LLM 주소가 이 PC 밖(${host})입니다. 이 기능을 쓰면 코드 · 질문이 그 서버로 전송됩니다. 허락할까요?`,
        { modal: true },
        '허락'
      )
    )
      .then(async (a) => {
        if (a !== '허락') {
          denied.add(host);
          return false;
        }
        const now = context?.globalState.get<string[]>(APPROVED_KEY, []) ?? [];
        if (!now.includes(host)) await context?.globalState.update(APPROVED_KEY, [...now, host]);
        return true;
      })
      .finally(() => asking.delete(host));
    asking.set(host, p);
  }
  return p;
}

function explain(e: unknown): string {
  if (e instanceof LlmError) return e.hint ? `${e.message} — ${e.hint}` : e.message;
  return String(e);
}

/** 명령: 서버 찾기 → 모델 고르기 → 짧은 JSON 요청으로 확인 → 켜기 */
async function checkAndPick() {
  const list = candidates();
  if (!list.length) {
    void vscode.window.showWarningMessage('DevBoost: 서버 주소가 비어 있습니다. 설정 `devBoost.llm.url` 을 적어 주세요.', '설정 열기').then((a) => a && vscode.commands.executeCommand('workbench.action.openSettings', 'devBoost.llm'));
    return;
  }
  const wanted = userSetting<string>('model', '').trim() || undefined;
  const hit = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'DevBoost: 로컬 LLM 서버 찾는 중…', cancellable: true },
    (_p, token) => {
      const ac = new AbortController();
      const sub = token.onCancellationRequested(() => ac.abort());
      return getClient()
        .detect(list, ac.signal, wanted)
        .catch(() => undefined)
        .finally(() => sub.dispose());
    }
  );
  if (!hit) {
    const where = list.map((s) => `${SERVER_LABEL[s.kind]} (${s.base})`).join(', ');
    void vscode.window.showWarningMessage(
      `DevBoost: 로컬 LLM 서버가 응답하지 않습니다 — ${where}. Ollama 는 실행 중인지, LM Studio 는 개발자 탭에서 로컬 서버를 켰는지 확인하세요.`,
      '설정 열기'
    ).then((a) => a && vscode.commands.executeCommand('workbench.action.openSettings', 'devBoost.llm'));
    return;
  }
  if (!(await approveHost(hit.server, true))) return;
  found = hit.server;
  missAt = 0;
  if (!hit.models.length) {
    const how = hit.server.kind === 'ollama' ? '`ollama pull <모델>` 로 모델을 받으세요' : 'LM Studio 에서 모델을 받으세요';
    void vscode.window.showWarningMessage(`DevBoost: ${SERVER_LABEL[hit.server.kind]} 에 모델이 없습니다. ${how}.`);
    return;
  }
  const current = userSetting<string>('model', '');
  const pick = await vscode.window.showQuickPick(
    hit.models.map((m) => ({ label: m, description: m === current ? '지금 쓰는 모델' : undefined })),
    { title: `DevBoost: ${SERVER_LABEL[hit.server.kind]} (${hit.server.base}) — 쓸 모델`, placeHolder: '모델 고르기' }
  );
  if (!pick) return;
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `DevBoost: ${pick.label} 확인 중… (처음에는 모델을 올리느라 오래 걸릴 수 있음)`, cancellable: true },
    async (_p, token) => {
      const ac = new AbortController();
      const sub = token.onCancellationRequested(() => ac.abort());
      return getClient()
        .chat<{ ok: boolean; reply: string }>(hit.server, pick.label, {
          messages: [
            { role: 'system', content: '너는 연결 확인용 응답기다. 주어진 JSON 형식으로만 답한다.' },
            { role: 'user', content: 'ok 는 true, reply 는 한국어로 "연결됨" 이라고 답해.' },
          ],
          schema: {
            name: 'check',
            schema: { type: 'object', properties: { ok: { type: 'boolean' }, reply: { type: 'string' } }, required: ['ok', 'reply'], additionalProperties: false },
          },
          maxTokens: 512, // 추론형 모델은 생각하는 데 토큰을 먼저 쓴다
          signal: ac.signal,
        })
        .then((r) => ({ r }), (e: unknown) => ({ e }))
        .finally(() => sub.dispose());
    }
  );
  if ('e' in result) {
    devBoostLog().appendLine(`[LLM] 확인 실패: ${explain(result.e)}`);
    void vscode.window.showErrorMessage(`DevBoost: ${pick.label} 확인 실패 — ${explain(result.e)}`);
    return;
  }
  const { r } = result;
  await conf().update('model', pick.label, vscode.ConfigurationTarget.Global);
  // 찾은 서버는 기억하지 않는다 (auto 는 처음 쓸 때 다시 찾음) — Ollama ↔ LM Studio 를 바꿔도 그대로 쓰게
  devBoostLog().appendLine(`[LLM] ${SERVER_LABEL[hit.server.kind]} ${hit.server.base} · ${r.model} · ${r.ms}ms · ${r.text.slice(0, 200)}`);
  const enabled = userSetting<boolean>('enabled', false);
  const msg = `DevBoost: ${SERVER_LABEL[hit.server.kind]} · ${pick.label} 연결됨 (${(r.ms / 1000).toFixed(1)}초, JSON 형식 ${r.json && typeof r.json === 'object' ? '지킴' : '확인 필요'}).`;
  if (enabled) void vscode.window.showInformationMessage(msg);
  else {
    const a = await vscode.window.showInformationMessage(`${msg} 로컬 LLM 기능을 켤까요?`, '켜기');
    if (a) await conf().update('enabled', true, vscode.ConfigurationTarget.Global);
  }
}

export function startLlm(ctx: vscode.ExtensionContext): vscode.Disposable[] {
  context = ctx;
  return [
    vscode.commands.registerCommand('devBoost.llm.check', checkAndPick),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('devBoost.llm')) {
        gen++;
        found = undefined;
        missAt = 0;
        if (!userSetting<boolean>('enabled', false)) client?.cancelAll();
      }
    }),
    {
      dispose: () => {
        client?.dispose();
        client = undefined;
        found = undefined;
        context = undefined;
      },
    },
  ];
}
