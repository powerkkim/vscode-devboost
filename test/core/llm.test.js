// 로컬 LLM 연결: Ollama · LM Studio 를 흉내 내는 OpenAI 호환 가짜 서버로 확인
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { getEventListeners } = require('events');
const { LlmClient, LlmError, normalizeBase, extractJson, isLocalBase } = require(path.join(__dirname, '..', '..', 'out', 'core', 'llm.js'));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 가짜 OpenAI 호환 서버. reply(body) 로 답을 정한다 */
async function fakeServer(t, { models = ['gemma4:e4b', 'qwen3.5:9b'], reply, delayMs = 0, status } = {}) {
  const seen = [];
  let active = 0;
  let maxActive = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method, url: req.url, body });
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model' })) }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        active++;
        maxActive = Math.max(maxActive, active);
        const d = typeof delayMs === 'function' ? delayMs(body) : delayMs;
        if (d) await wait(d);
        active--;
        if (res.destroyed) return;
        if (status) {
          res.statusCode = status;
          res.end(JSON.stringify({ error: { message: `model "${body.model}" not found` } }));
          return;
        }
        const content = reply ? reply(body) : JSON.stringify({ ok: true, reply: '연결됨' });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ model: body.model, choices: [{ index: 0, message: { role: 'assistant', content } }] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  });
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  return { base, seen, maxActive: () => maxActive };
}

/** 아무도 듣지 않는 포트 */
async function deadBase() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return `http://127.0.0.1:${port}/v1`;
}

const schema = { name: 'check', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } };

test('주소 정리: 끝의 / 를 떼고 /v1 이 없으면 붙이고, localhost 는 127.0.0.1 로 (Node 18 의 ::1 문제)', () => {
  assert.strictEqual(normalizeBase('http://localhost:11434'), 'http://127.0.0.1:11434/v1');
  assert.strictEqual(normalizeBase(' http://localhost:1234/v1/ '), 'http://127.0.0.1:1234/v1');
  assert.strictEqual(normalizeBase('http://gpu-server:8000/v1'), 'http://gpu-server:8000/v1');
  assert.strictEqual(normalizeBase('127.0.0.1:1234'), 'http://127.0.0.1:1234/v1');
  assert.strictEqual(normalizeBase('http://localhostx:1/v1'), 'http://localhostx:1/v1', '이름의 일부는 그대로');
});

test('이 PC 안의 주소 판정 (밖이면 코드 전송 허락을 받는다)', () => {
  for (const u of ['http://127.0.0.1:11434/v1', 'http://localhost:1/v1', 'http://[::1]:1234/v1', 'http://127.1.2.3:8/v1']) assert.ok(isLocalBase(u), u);
  for (const u of ['http://gpu-server:8000/v1', 'http://192.168.0.5:11434/v1', 'https://api.example.com/v1', 'http://127.0.0.1.evil.com/v1', '잘못된']) assert.ok(!isLocalBase(u), u);
});

test('JSON 꺼내기: 그대로 · ```json 으로 감쌈 · 앞뒤에 말이 붙음, 아니면 bad-json', () => {
  assert.deepStrictEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepStrictEqual(extractJson('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepStrictEqual(extractJson('답입니다: {"a":3} 끝'), { a: 3 });
  assert.deepStrictEqual(extractJson('[1,2]'), [1, 2]);
  assert.throws(() => extractJson('모르겠습니다'), (e) => e instanceof LlmError && e.reason === 'bad-json');
});

test('서버 찾기: 순서대로 보고 응답하는 첫 서버와 모델 목록 (Ollama 가 꺼져 있으면 LM Studio)', async (t) => {
  const lm = await fakeServer(t, { models: ['google/gemma-4-e4b', 'qwen/qwen3.5-9b'] });
  const client = new LlmClient({ probeTimeoutMs: 500 });
  const hit = await client.detect([
    { kind: 'ollama', base: await deadBase() },
    { kind: 'lmstudio', base: lm.base },
  ]);
  assert.strictEqual(hit.server.kind, 'lmstudio');
  assert.deepStrictEqual(hit.models, ['google/gemma-4-e4b', 'qwen/qwen3.5-9b']);
  // 둘 다 켜져 있으면 앞의 것
  const ol = await fakeServer(t, { models: ['gemma4:e4b'] });
  const both = await client.detect([
    { kind: 'ollama', base: ol.base },
    { kind: 'lmstudio', base: lm.base },
  ]);
  assert.strictEqual(both.server.kind, 'ollama');
  // 아무도 없으면 undefined
  assert.strictEqual(await client.detect([{ kind: 'ollama', base: await deadBase() }]), undefined);
});

test('대화: OpenAI 호환 요청 본문 (json_schema · strict · stream false) 과 JSON 파싱', async (t) => {
  const s = await fakeServer(t);
  const client = new LlmClient();
  const r = await client.chat({ kind: 'ollama', base: s.base }, 'gemma4:e4b', {
    messages: [{ role: 'user', content: '확인' }],
    schema,
    maxTokens: 32,
  });
  assert.deepStrictEqual(r.json, { ok: true, reply: '연결됨' });
  assert.strictEqual(r.model, 'gemma4:e4b');
  const body = s.seen.find((x) => x.url === '/v1/chat/completions').body;
  assert.strictEqual(body.stream, false);
  assert.strictEqual(body.max_tokens, 32);
  assert.deepStrictEqual(body.response_format, { type: 'json_schema', json_schema: { name: 'check', strict: true, schema: schema.schema } });
  assert.ok(!('keep_alive' in body), '서버 전용 옵션은 보내지 않음');
});

test('대화: 모델이 ```json 으로 감싸 답해도 파싱한다 (스키마를 덜 지키는 작은 모델)', async (t) => {
  const s = await fakeServer(t, { reply: () => '```json\n{"ok": true}\n```' });
  const r = await new LlmClient().chat({ kind: 'lmstudio', base: s.base }, 'm', { messages: [{ role: 'user', content: 'x' }], schema });
  assert.deepStrictEqual(r.json, { ok: true });
});

test('요청은 한 번에 하나씩 (GPU 에 여러 요청을 쌓지 않음)', async (t) => {
  const s = await fakeServer(t, { delayMs: 40 });
  const client = new LlmClient();
  const server = { kind: 'ollama', base: s.base };
  const all = await Promise.all([1, 2, 3, 4].map((i) => client.chat(server, 'm', { messages: [{ role: 'user', content: String(i) }] })));
  assert.strictEqual(all.length, 4);
  assert.strictEqual(s.maxActive(), 1);
});

test('같은 key 의 새 요청이 오면 기다리던 옛 요청은 바로 취소된다 (돌고 있는 것은 끝까지)', async (t) => {
  const s = await fakeServer(t, { delayMs: 150, reply: (b) => b.messages[0].content });
  const client = new LlmClient();
  const server = { kind: 'ollama', base: s.base };
  const running = client.chat(server, 'm', { messages: [{ role: 'user', content: 'a' }], key: 'k' });
  await wait(20);
  const waiting = client.chat(server, 'm', { messages: [{ role: 'user', content: 'b' }], key: 'k' });
  const started = Date.now();
  const newest = client.chat(server, 'm', { messages: [{ role: 'user', content: 'c' }], key: 'k' });
  await assert.rejects(waiting, (e) => e instanceof LlmError && e.reason === 'cancelled');
  assert.ok(Date.now() - started < 100, '차례를 기다리지 않고 바로');
  assert.strictEqual((await running).text, 'a');
  assert.strictEqual((await newest).text, 'c');
  assert.deepStrictEqual(
    s.seen.filter((x) => x.url === '/v1/chat/completions').map((x) => x.body.messages[0].content),
    ['a', 'c'],
    '취소된 요청은 서버로 가지 않음'
  );
});

test('시간 제한: 첫 요청은 넉넉히(모델 올리는 시간), 그다음부터는 짧게', async (t) => {
  let n = 0;
  const s = await fakeServer(t, { delayMs: () => (++n === 1 ? 120 : 120) });
  const client = new LlmClient({ timeoutMs: 60, firstTimeoutMs: 400 });
  const server = { kind: 'ollama', base: s.base };
  const first = await client.chat(server, 'm', { messages: [{ role: 'user', content: '1' }] });
  assert.ok(first.text);
  await assert.rejects(client.chat(server, 'm', { messages: [{ role: 'user', content: '2' }] }), (e) => e instanceof LlmError && e.reason === 'timeout');
  // 다른 모델은 다시 "처음"
  assert.ok((await client.chat(server, 'other', { messages: [{ role: 'user', content: '3' }] })).text);
});

test('서버가 없으면 unreachable + 할 일 안내, 모델이 없으면 no-model + 받는 방법', async (t) => {
  const client = new LlmClient();
  await assert.rejects(client.chat({ kind: 'ollama', base: await deadBase() }, 'm', { messages: [{ role: 'user', content: 'x' }] }), (e) => {
    assert.strictEqual(e.reason, 'unreachable');
    assert.match(e.hint, /LM Studio/);
    return true;
  });
  const s = await fakeServer(t, { status: 404 });
  await assert.rejects(client.chat({ kind: 'ollama', base: s.base }, 'qwen3.5:9b', { messages: [{ role: 'user', content: 'x' }] }), (e) => {
    assert.strictEqual(e.reason, 'no-model');
    assert.match(e.hint, /ollama pull qwen3\.5:9b/);
    return true;
  });
  await assert.rejects(client.chat({ kind: 'ollama', base: s.base }, '', { messages: [] }), (e) => e.reason === 'no-model');
});

test('부르는 쪽 취소 · dispose: 돌고 있는 요청도 끊고, 뒤의 요청이 막히지 않는다', async (t) => {
  const s = await fakeServer(t, { delayMs: 300 });
  const client = new LlmClient();
  const server = { kind: 'ollama', base: s.base };
  const ac = new AbortController();
  const p = client.chat(server, 'm', { messages: [{ role: 'user', content: 'x' }], signal: ac.signal });
  await wait(30);
  const started = Date.now();
  ac.abort();
  await assert.rejects(p, (e) => e.reason === 'cancelled');
  assert.ok(Date.now() - started < 100);
  // 다음 요청은 정상
  const fast = await fakeServer(t);
  assert.ok((await client.chat({ kind: 'ollama', base: fast.base }, 'm', { messages: [{ role: 'user', content: 'y' }] })).text);
  // dispose: 돌던 것 취소, 이후 요청 거부
  const q = client.chat(server, 'm', { messages: [{ role: 'user', content: 'z' }] });
  await wait(30);
  client.dispose();
  await assert.rejects(q, (e) => e.reason === 'cancelled');
  await assert.rejects(client.chat(server, 'm', { messages: [{ role: 'user', content: 'w' }] }), (e) => e.reason === 'cancelled');
});

// ───────────── 리뷰 지적 수정 확인 ─────────────

/** 헤더는 바로 보내고 본문은 아주 천천히 (또는 멈춤) */
async function slowBodyServer(t, { stall = false } = {}) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (stall) {
      res.write('{"choices":[');
      return; // 끝내지 않음
    }
    const body = JSON.stringify({ choices: [{ message: { content: 'x'.repeat(50) } }] });
    let i = 0;
    const tick = setInterval(() => {
      if (i >= body.length) {
        clearInterval(tick);
        res.end();
        return;
      }
      res.write(body[i++]);
    }, 50);
    res.on('close', () => clearInterval(tick));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(r));
  });
  return { base: `http://127.0.0.1:${server.address().port}/v1`, hits: () => hits };
}

test('본문이 천천히 오거나 멈춰도 시간 제한이 걸리고, 뒤의 요청이 막히지 않는다', async (t) => {
  const slow = await slowBodyServer(t);
  const stall = await slowBodyServer(t, { stall: true });
  const ok = await fakeServer(t);
  const client = new LlmClient({ timeoutMs: 300, firstTimeoutMs: 300 });
  const m = { messages: [{ role: 'user', content: 'x' }] };
  let started = Date.now();
  await assert.rejects(client.chat({ kind: 'ollama', base: slow.base }, 'm', m), (e) => e.reason === 'timeout');
  assert.ok(Date.now() - started < 1500, `${Date.now() - started}ms`);
  started = Date.now();
  const a = client.chat({ kind: 'ollama', base: stall.base }, 'm', m);
  const b = client.chat({ kind: 'ollama', base: ok.base }, 'm', m); // 뒤에 줄 선 요청
  await assert.rejects(a, (e) => e.reason === 'timeout');
  assert.ok((await b).text, '뒤의 요청도 끝남');
  // 모델 목록도
  await assert.rejects(new LlmClient({ probeTimeoutMs: 200 }).listModels({ kind: 'ollama', base: stall.base }), (e) => e.reason === 'timeout');
});

test('본문이 멈춘 요청도 cancelAll · dispose 로 끊긴다', async (t) => {
  const stall = await slowBodyServer(t, { stall: true });
  const client = new LlmClient({ timeoutMs: 60_000, firstTimeoutMs: 60_000 });
  const p = client.chat({ kind: 'ollama', base: stall.base }, 'm', { messages: [{ role: 'user', content: 'x' }] });
  await wait(100);
  const started = Date.now();
  client.cancelAll();
  await assert.rejects(p, (e) => e.reason === 'cancelled');
  assert.ok(Date.now() - started < 200);
});

test('응답이 상한보다 크면 끊는다', async (t) => {
  const big = await fakeServer(t, { reply: () => 'x'.repeat(200_000) });
  const client = new LlmClient({ maxResponseBytes: 50_000 });
  await assert.rejects(client.chat({ kind: 'ollama', base: big.base }, 'm', { messages: [{ role: 'user', content: 'x' }] }), (e) => e.reason === 'too-large');
});

test('cancelAll 은 key 없이 기다리던 요청도 취소한다 (서버로 가지 않음)', async (t) => {
  const s = await fakeServer(t, { delayMs: 150 });
  const client = new LlmClient();
  const server = { kind: 'ollama', base: s.base };
  const all = [1, 2, 3].map((i) => client.chat(server, 'm', { messages: [{ role: 'user', content: String(i) }] }).then(() => 'ok', (e) => e.reason));
  await wait(30);
  client.cancelAll();
  assert.deepStrictEqual(await Promise.all(all), ['cancelled', 'cancelled', 'cancelled']);
  await wait(200);
  assert.strictEqual(s.seen.filter((x) => x.url === '/v1/chat/completions').length, 1, '이미 보낸 첫 요청만');
});

test('오래 사는 취소 신호로 여러 번 불러도 리스너가 쌓이지 않는다', async (t) => {
  const s = await fakeServer(t);
  const client = new LlmClient();
  const outer = new AbortController();
  for (let i = 0; i < 30; i++) await client.chat({ kind: 'ollama', base: s.base }, 'm', { messages: [{ role: 'user', content: 'x' }], signal: outer.signal });
  assert.strictEqual(getEventListeners(outer.signal, 'abort').length, 0);
});

test('이미 취소된 신호로 부르면 앞 요청을 기다리지 않고 바로 끝난다', async (t) => {
  const s = await fakeServer(t, { delayMs: 300 });
  const client = new LlmClient();
  const server = { kind: 'ollama', base: s.base };
  const first = client.chat(server, 'm', { messages: [{ role: 'user', content: 'x' }] });
  const ac = new AbortController();
  ac.abort();
  const started = Date.now();
  await assert.rejects(client.chat(server, 'm', { messages: [{ role: 'user', content: 'y' }], signal: ac.signal }), (e) => e.reason === 'cancelled');
  assert.ok(Date.now() - started < 50);
  await first;
});

test('서버 찾기: OpenAI 형식이 아닌 응답(다른 프로그램)은 건너뛰고, 모델이 있는 서버를 먼저 고른다', async (t) => {
  const other = http.createServer((req, res) => res.end('<html>다른 프로그램</html>'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => other.close(r)));
  const lm = await fakeServer(t, { models: ['qwen/qwen3.5-9b'] });
  const ol = await fakeServer(t, { models: ['gemma4:e4b'] });
  const client = new LlmClient({ probeTimeoutMs: 500 });
  const hit = await client.detect([
    { kind: 'ollama', base: `http://127.0.0.1:${other.address().port}/v1` },
    { kind: 'lmstudio', base: lm.base },
  ]);
  assert.strictEqual(hit.server.kind, 'lmstudio', '다른 프로그램을 Ollama 로 잡지 않음');
  // 둘 다 켜져 있을 때 고른 모델이 있는 쪽
  const both = [
    { kind: 'ollama', base: ol.base },
    { kind: 'lmstudio', base: lm.base },
  ];
  assert.strictEqual((await client.detect(both, undefined, 'qwen/qwen3.5-9b')).server.kind, 'lmstudio');
  assert.strictEqual((await client.detect(both, undefined, 'gemma4:e4b')).server.kind, 'ollama');
  assert.strictEqual((await client.detect(both, undefined, '없는모델')).server.kind, 'ollama', '없으면 첫 서버');
});

test('오류 구분: 형식이 깨진 응답 · 모델과 무관한 404 · 연결 끊김 알림', async (t) => {
  const garbage = http.createServer((req, res) => res.end('not json'));
  await new Promise((r) => garbage.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => garbage.close(r)));
  const gBase = `http://127.0.0.1:${garbage.address().port}/v1`;
  const unreachable = [];
  const client = new LlmClient({ onUnreachable: (s) => unreachable.push(s.kind) });
  const m = { messages: [{ role: 'user', content: 'x' }] };
  await assert.rejects(client.chat({ kind: 'ollama', base: gBase }, 'm', m), (e) => e.reason === 'bad-response');
  const nf = http.createServer((req, res) => ((res.statusCode = 404), res.end('404 page not found')));
  await new Promise((r) => nf.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => nf.close(r)));
  await assert.rejects(client.chat({ kind: 'custom', base: `http://127.0.0.1:${nf.address().port}/api` }, 'm', m), (e) => {
    assert.strictEqual(e.reason, 'http');
    assert.match(e.hint, /주소/);
    return true;
  });
  await assert.rejects(client.chat({ kind: 'lmstudio', base: await deadBase() }, 'm', m), (e) => e.reason === 'unreachable');
  assert.deepStrictEqual(unreachable, ['lmstudio']);
  // 답 길이 기본 상한을 보낸다
  const s = await fakeServer(t);
  await client.chat({ kind: 'ollama', base: s.base }, 'm', m);
  assert.strictEqual(s.seen.at(-1).body.max_tokens, 2048);
});
