import * as vscode from 'vscode';
import { LlmClient, LlmError, LlmServer, KNOWN_SERVERS, SERVER_LABEL, normalizeBase } from './llm';
import { devBoostLog } from './log';

/**
 * 로컬 LLM 의 VS Code 쪽: 설정 `devBoost.llm.*`, 명령 "로컬 LLM 연결 확인 · 모델 고르기".
 * 기능 스위치와 관계없이 등록하되, 꺼져 있으면(기본) 아무 요청도 하지 않는다 — 서버를 찾는 것도 이 명령을 누르거나 기능이 처음 쓸 때 한 번.
 * 다른 기능은 getLlm() 으로 연결을 얻어 쓴다.
 */

const conf = () => vscode.workspace.getConfiguration('devBoost.llm');

let client: LlmClient | undefined;
/** 찾아 둔 서버 (설정이 바뀌면 버림) */
let found: LlmServer | undefined;

function getClient(): LlmClient {
  client ??= new LlmClient();
  return client;
}

/** 설정이 가리키는 서버 후보 */
function candidates(): LlmServer[] {
  const kind = conf().get<string>('server', 'auto');
  const url = conf().get<string>('url', '').trim();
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
  if (!conf().get<boolean>('enabled', false)) return undefined;
  const model = conf().get<string>('model', '').trim();
  if (!found) {
    const hit = await getClient().detect(candidates()).catch(() => undefined);
    if (!hit) return undefined;
    found = hit.server;
  }
  return model ? { client: getClient(), server: found, model } : undefined;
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
  const hit = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'DevBoost: 로컬 LLM 서버 찾는 중…' }, () =>
    getClient().detect(list).catch(() => undefined)
  );
  if (!hit) {
    const where = list.map((s) => `${SERVER_LABEL[s.kind]} (${s.base})`).join(', ');
    void vscode.window.showWarningMessage(
      `DevBoost: 로컬 LLM 서버가 응답하지 않습니다 — ${where}. Ollama 는 실행 중인지, LM Studio 는 개발자 탭에서 로컬 서버를 켰는지 확인하세요.`,
      '설정 열기'
    ).then((a) => a && vscode.commands.executeCommand('workbench.action.openSettings', 'devBoost.llm'));
    return;
  }
  found = hit.server;
  if (!hit.models.length) {
    const how = hit.server.kind === 'ollama' ? '`ollama pull <모델>` 로 모델을 받으세요' : 'LM Studio 에서 모델을 받으세요';
    void vscode.window.showWarningMessage(`DevBoost: ${SERVER_LABEL[hit.server.kind]} 에 모델이 없습니다. ${how}.`);
    return;
  }
  const current = conf().get<string>('model', '');
  const pick = await vscode.window.showQuickPick(
    hit.models.map((m) => ({ label: m, description: m === current ? '지금 쓰는 모델' : undefined })),
    { title: `DevBoost: ${SERVER_LABEL[hit.server.kind]} (${hit.server.base}) — 쓸 모델`, placeHolder: '모델 고르기' }
  );
  if (!pick) return;
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `DevBoost: ${pick.label} 확인 중… (처음에는 모델을 올리느라 오래 걸릴 수 있음)`, cancellable: true },
    async (_p, token) => {
      const ac = new AbortController();
      token.onCancellationRequested(() => ac.abort());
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
          maxTokens: 64,
          signal: ac.signal,
        })
        .then((r) => ({ r }), (e: unknown) => ({ e }));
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
  const enabled = conf().get<boolean>('enabled', false);
  const msg = `DevBoost: ${SERVER_LABEL[hit.server.kind]} · ${pick.label} 연결됨 (${(r.ms / 1000).toFixed(1)}초, JSON 형식 ${r.json && typeof r.json === 'object' ? '지킴' : '확인 필요'}).`;
  if (enabled) void vscode.window.showInformationMessage(msg);
  else {
    const a = await vscode.window.showInformationMessage(`${msg} 로컬 LLM 기능을 켤까요?`, '켜기');
    if (a) await conf().update('enabled', true, vscode.ConfigurationTarget.Global);
  }
}

export function startLlm(): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('devBoost.llm.check', checkAndPick),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('devBoost.llm')) {
        found = undefined;
        if (!conf().get<boolean>('enabled', false)) client?.cancelAll();
      }
    }),
    {
      dispose: () => {
        client?.dispose();
        client = undefined;
        found = undefined;
      },
    },
  ];
}
