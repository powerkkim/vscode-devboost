/**
 * 로컬 LLM 연결 — Ollama · LM Studio 를 같은 방식으로. (vscode 모듈에 의존하지 않아 단독 테스트 가능)
 *
 * 둘 다 "OpenAI 호환 API" 를 제공하므로 그 한 가지로만 말한다:
 *  - 모델 목록 `GET  {base}/models`
 *  - 대화      `POST {base}/chat/completions`  (답을 JSON 으로 강제할 때 response_format: json_schema)
 * Ollama `http://localhost:11434/v1`, LM Studio `http://localhost:1234/v1`. 같은 형식이면 회사 서버(vLLM 등)도 주소만 바꿔 붙는다.
 *
 * 조심성 (VS Code 를 느리게 하지 않게)
 *  - 요청은 한 번에 하나 (GPU 하나에 여러 요청을 쌓지 않음). 같은 종류의 새 요청이 오면 기다리던 옛 것은 취소
 *  - 모든 요청에 시간 제한 · 취소. 첫 요청은 모델을 GPU 에 올리느라 오래 걸리므로 넉넉히
 *  - 서버를 찾는 것은 켤 때 · 필요할 때 한 번 (주기적으로 두드리지 않음)
 *  - JSON 은 `json_schema` 방식만 (LM Studio 는 json_object 를 받지 않음)
 *  - 시간 제한 · 취소는 응답 본문을 다 받을 때까지 (헤더만 오고 본문이 멈춰도 줄이 막히지 않게), 응답 크기 상한
 *  - 주소는 127.0.0.1 (Node 18 에서 localhost 가 ::1 로 먼저 풀려 IPv4 에서만 듣는 Ollama 에 붙지 못하는 문제)
 */

export type LlmServerKind = 'ollama' | 'lmstudio' | 'custom';

export interface LlmServer {
  kind: LlmServerKind;
  /** `/v1` 까지 포함한 주소 (끝의 / 없음) */
  base: string;
}

/** 자동으로 찾을 때 보는 순서 */
export const KNOWN_SERVERS: LlmServer[] = [
  { kind: 'ollama', base: 'http://127.0.0.1:11434/v1' },
  { kind: 'lmstudio', base: 'http://127.0.0.1:1234/v1' },
];

/** 응답 본문 상한 */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** 이 PC 안의 주소인가 (밖으로 코드가 나가지 않는 주소) */
export function isLocalBase(base: string): boolean {
  try {
    const h = new URL(base).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
  } catch {
    return false;
  }
}

export const SERVER_LABEL: Record<LlmServerKind, string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  custom: '직접 지정한 서버',
};

/** 사용자에게 보여 줄 수 있는 실패 (이유 · 할 일) */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly reason: 'unreachable' | 'timeout' | 'cancelled' | 'http' | 'no-model' | 'bad-json' | 'bad-response' | 'too-large' | 'empty',
    readonly hint?: string
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

/** 주소 정리: 끝의 / 를 떼고, `/v1` 이 없으면 붙이고, localhost 는 127.0.0.1 로 */
export function normalizeBase(url: string): string {
  let u = url.trim().replace(/\/+$/, '');
  if (!/^[a-z]+:\/\//i.test(u)) u = `http://${u}`;
  u = u.replace(/^(https?:\/\/)localhost(?=[:/]|$)/i, '$1127.0.0.1');
  if (!/\/v\d+$/.test(u)) u += '/v1';
  return u;
}

type FetchFn = typeof fetch;

export interface LlmOptions {
  /** 테스트용 */
  fetch?: FetchFn;
  /** 서버 찾기 · 모델 목록 (ms) */
  probeTimeoutMs?: number;
  /** 대화 요청 (ms) */
  timeoutMs?: number;
  /** 이 서버 · 모델로 처음 하는 대화 요청 (모델을 올리는 시간 포함, ms) */
  firstTimeoutMs?: number;
  /** 응답 본문 상한 (바이트) */
  maxResponseBytes?: number;
  /** 서버에 연결할 수 없을 때 (찾아 둔 서버를 버리게) */
  onUnreachable?: (server: LlmServer) => void;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  /** 주면 답을 이 JSON 스키마에 맞게 강제하고 파싱해서 돌려준다 */
  schema?: { name: string; schema: Record<string, unknown> };
  temperature?: number;
  maxTokens?: number;
  /** 같은 key 의 요청이 새로 오면 기다리던(아직 시작 안 한) 옛 요청은 취소된다 (예: 입력할 때마다 묻는 기능) */
  key?: string;
  /** 부르는 쪽의 취소 */
  signal?: AbortSignal;
}

export interface ChatResult<T = unknown> {
  /** 모델이 쓴 글 */
  text: string;
  /** schema 를 줬을 때 파싱한 값 */
  json?: T;
  ms: number;
  model: string;
}

/** 모델이 ```json … ``` 으로 감싸거나 앞뒤에 말을 붙인 경우까지 JSON 을 꺼낸다 */
export function extractJson(text: string): unknown {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    /* 아래에서 다시 */
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      /* 아래에서 다시 */
    }
  }
  const start = t.search(/[{[]/);
  const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(t.slice(start, end + 1));
    } catch {
      /* 실패 */
    }
  }
  throw new LlmError('모델의 답이 JSON 이 아닙니다', 'bad-json', '구조화 출력을 잘 지원하는 모델(7B 이상 권장)로 바꿔 보세요');
}

const HINT_UNREACHABLE =
  'Ollama 는 실행 중인지(`ollama serve` 또는 트레이 아이콘), LM Studio 는 개발자 탭에서 로컬 서버를 켰는지(`lms server start`) 확인하세요';

/** 시간 제한 · 취소 안에서 받은 응답 */
interface RawResponse {
  status: number;
  ok: boolean;
  text: string;
}

/** 답 길이 기본 상한 (토큰) — 끝없이 쓰지 않게 */
const DEFAULT_MAX_TOKENS = 2048;

/** 한 번에 하나씩 · 시간 제한 · 취소가 되는 OpenAI 호환 클라이언트 */
export class LlmClient {
  private readonly fetchFn: FetchFn;
  private readonly o: Required<Omit<LlmOptions, 'fetch' | 'onUnreachable'>>;
  private readonly onUnreachable?: (server: LlmServer) => void;
  private tail: Promise<unknown> = Promise.resolve();
  /** key → 기다리는 요청의 취소 */
  private readonly waiting = new Map<string, AbortController>();
  /** 아직 끝나지 않은 모든 대화 요청 (기다리는 것 포함) — cancelAll 이 key 없는 것까지 끊게 */
  private readonly pending = new Set<AbortController>();
  /** 이미 대화해 본 서버·모델 (첫 요청 시간 제한 구분) */
  private readonly warm = new Set<string>();
  private readonly running = new Set<AbortController>();
  private disposed = false;

  constructor(options: LlmOptions = {}) {
    this.fetchFn = options.fetch ?? fetch;
    this.onUnreachable = options.onUnreachable;
    this.o = {
      probeTimeoutMs: options.probeTimeoutMs ?? 1500,
      timeoutMs: options.timeoutMs ?? 60_000,
      firstTimeoutMs: options.firstTimeoutMs ?? 180_000,
      maxResponseBytes: options.maxResponseBytes ?? MAX_RESPONSE_BYTES,
    };
  }

  /**
   * 시간 제한 · 취소를 붙인 요청. 응답 본문까지 다 받은 뒤에야 끝난다 (헤더만 오고 본문이 멈춰도 시간 제한이 걸리게).
   * 본문이 상한을 넘으면 끊는다
   */
  private async request(server: LlmServer, url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<RawResponse> {
    if (this.disposed) throw new LlmError('LLM 연결이 닫혔습니다', 'cancelled');
    if (signal?.aborted) throw new LlmError('취소됨', 'cancelled');
    const ac = new AbortController();
    let timedOut = false;
    let tooLarge = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);
    const onAbort = () => ac.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    this.running.add(ac);
    let connected = false;
    try {
      const res = await this.fetchFn(url, { ...init, signal: ac.signal });
      connected = true;
      let text = '';
      if (res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > this.o.maxResponseBytes) {
            tooLarge = true;
            ac.abort();
            await reader.cancel().catch(() => undefined);
            break;
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      }
      if (tooLarge) throw new LlmError(`응답이 너무 큽니다 (${Math.round(this.o.maxResponseBytes / 1024 / 1024)}MB 초과)`, 'too-large');
      return { status: res.status, ok: res.ok, text };
    } catch (e) {
      if (e instanceof LlmError) throw e;
      if (timedOut) throw new LlmError(`응답이 ${Math.round(timeoutMs / 1000)}초 안에 오지 않았습니다`, 'timeout', '모델이 크거나 처음 올리는 중일 수 있습니다');
      if (ac.signal.aborted) throw new LlmError('취소됨', 'cancelled');
      if (!connected) {
        this.onUnreachable?.(server);
        throw new LlmError(`LLM 서버에 연결할 수 없습니다 (${url})`, 'unreachable', HINT_UNREACHABLE);
      }
      throw new LlmError(`응답을 받는 도중 끊겼습니다 (${url})`, 'http');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.running.delete(ac);
    }
  }

  /** 서버의 모델 목록. OpenAI 형식({ data: [...] })이 아니면 이 서버가 아닌 것으로 본다 */
  async listModels(server: LlmServer, signal?: AbortSignal): Promise<string[]> {
    const res = await this.request(server, `${server.base}/models`, { method: 'GET', headers: { Accept: 'application/json' } }, this.o.probeTimeoutMs, signal);
    if (!res.ok) throw new LlmError(`모델 목록을 받지 못했습니다 (HTTP ${res.status})`, 'http');
    let body: { data?: unknown } | undefined;
    try {
      body = JSON.parse(res.text) as { data?: unknown };
    } catch {
      body = undefined;
    }
    if (!body || !Array.isArray(body.data)) throw new LlmError('OpenAI 호환 LLM 서버의 응답이 아닙니다 (다른 프로그램이 이 포트를 쓰는 중일 수 있음)', 'bad-response');
    return (body.data as { id?: unknown }[]).map((m) => m?.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  /**
   * 응답하는 서버를 찾는다. candidates 순서대로 (기본: Ollama → LM Studio). 모델 목록까지 함께.
   * wantModel 을 주면 그 모델이 있는 서버를 먼저 고른다 (둘 다 켜져 있을 때 서버와 모델이 엇갈리지 않게).
   * 모두 응답이 없으면 undefined
   */
  async detect(candidates: LlmServer[] = KNOWN_SERVERS, signal?: AbortSignal, wantModel?: string): Promise<{ server: LlmServer; models: string[] } | undefined> {
    let first: { server: LlmServer; models: string[] } | undefined;
    for (const server of candidates) {
      try {
        const models = await this.listModels(server, signal);
        if (!wantModel || models.includes(wantModel)) return { server, models };
        first ??= { server, models };
      } catch (e) {
        if (e instanceof LlmError && e.reason === 'cancelled') throw e;
      }
    }
    return first;
  }

  /**
   * 대화 요청. 한 번에 하나씩 차례로 돈다.
   * 같은 key 의 새 요청이 오면, 아직 차례를 기다리던 옛 요청은 바로 'cancelled' 로 끝난다 (이미 돌고 있는 것은 끝까지)
   */
  chat<T = unknown>(server: LlmServer, model: string, req: ChatRequest): Promise<ChatResult<T>> {
    if (!model) return Promise.reject(new LlmError('모델이 정해지지 않았습니다', 'no-model', '명령 "DevBoost: 로컬 LLM 연결 확인 · 모델 고르기" 로 고르세요'));
    const outer = req.signal;
    if (outer?.aborted) return Promise.reject(new LlmError('취소됨', 'cancelled'));
    if (this.disposed) return Promise.reject(new LlmError('LLM 연결이 닫혔습니다', 'cancelled'));
    // 이 요청 하나의 취소. 바깥 신호는 여기에만 이어 붙이고 끝나면 뗀다 (오래 사는 신호에 리스너가 쌓이지 않게)
    const mine = new AbortController();
    const onOuter = () => mine.abort();
    outer?.addEventListener('abort', onOuter, { once: true });
    this.pending.add(mine);
    if (req.key) {
      this.waiting.get(req.key)?.abort();
      this.waiting.set(req.key, mine);
    }
    const cleanup = () => {
      outer?.removeEventListener('abort', onOuter);
      this.pending.delete(mine);
      if (req.key && this.waiting.get(req.key) === mine) this.waiting.delete(req.key);
    };
    const run = async (): Promise<ChatResult<T>> => {
      if (req.key && this.waiting.get(req.key) === mine) this.waiting.delete(req.key);
      if (mine.signal.aborted) throw new LlmError('취소됨', 'cancelled');
      return this.send<T>(server, model, req, mine.signal);
    };
    const p = this.tail.then(run, run);
    this.tail = p.catch(() => undefined);
    // 취소되면 차례를 기다리지 않고 바로 끝낸다 (차례가 오면 run 은 바로 건너뜀)
    const aborted = new Promise<never>((_, reject) => {
      if (mine.signal.aborted) reject(new LlmError('취소됨', 'cancelled'));
      else mine.signal.addEventListener('abort', () => reject(new LlmError('취소됨', 'cancelled')), { once: true });
    });
    return Promise.race([p, aborted]).finally(cleanup);
  }

  private async send<T>(server: LlmServer, model: string, req: ChatRequest, signal: AbortSignal): Promise<ChatResult<T>> {
    const warmKey = `${server.base}|${model}`;
    const timeout = this.warm.has(warmKey) ? this.o.timeoutMs : this.o.firstTimeoutMs;
    const body: Record<string, unknown> = {
      model,
      messages: req.messages,
      stream: false,
      temperature: req.temperature ?? 0.2,
      max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
    };
    if (req.schema) {
      // 두 서버 모두 받는 방식: json_schema (LM Studio 는 json_object 를 받지 않음)
      body.response_format = { type: 'json_schema', json_schema: { name: req.schema.name, strict: true, schema: req.schema.schema } };
    }
    const started = Date.now();
    const res = await this.request(
      server,
      `${server.base}/chat/completions`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) },
      timeout,
      signal
    );
    if (!res.ok) {
      const detail = res.text.slice(0, 300);
      const noModel = /model[^]{0,80}(not found|does not exist|not loaded|try pulling)|no models? (are )?loaded/i.test(detail);
      if (noModel) {
        throw new LlmError(`모델 "${model}" 을 쓸 수 없습니다`, 'no-model', server.kind === 'ollama' ? `\`ollama pull ${model}\` 로 받으세요` : 'LM Studio 에서 모델을 받고 불러오세요');
      }
      throw new LlmError(
        `LLM 서버 오류 (HTTP ${res.status}) ${detail}`,
        'http',
        res.status === 404 ? `주소가 맞는지 확인하세요 (${server.base} — OpenAI 호환 주소는 보통 /v1 로 끝남)` : undefined
      );
    }
    let data: { choices?: { message?: { content?: string } }[]; model?: string };
    try {
      data = JSON.parse(res.text) as typeof data;
    } catch {
      throw new LlmError('LLM 서버의 응답 형식을 읽을 수 없습니다', 'bad-response');
    }
    if (!Array.isArray(data?.choices)) throw new LlmError('LLM 서버의 응답 형식이 OpenAI 호환이 아닙니다', 'bad-response');
    this.warm.add(warmKey); // 모델이 올라가 답했다
    const text = data.choices[0]?.message?.content ?? '';
    if (!text.trim()) {
      throw new LlmError('모델이 빈 답을 보냈습니다', 'empty', '추론형 모델이면 생각하는 데 답 길이를 다 썼을 수 있습니다 — 답 길이를 늘리거나 다른 모델로');
    }
    const result: ChatResult<T> = { text, ms: Date.now() - started, model: data.model ?? model };
    if (req.schema) result.json = extractJson(text) as T;
    return result;
  }

  /** 돌고 있는 요청과 기다리는 요청을 모두 취소 */
  cancelAll() {
    for (const ac of [...this.pending]) ac.abort();
    this.waiting.clear();
    for (const ac of [...this.running]) ac.abort();
  }

  dispose() {
    this.disposed = true;
    this.cancelAll();
  }
}
