import * as os from 'os';

/**
 * 진단 기록: DevBoost 가 무엇을 얼마나 했는지 5초 단위로 센다 (vscode 모듈에 의존하지 않음).
 *
 *  - 세기(count · time)는 늘 한다 — 숫자 하나를 더할 뿐이라 부하가 없다
 *  - 켜면(setEnabled) 1초마다 확장 호스트의 지연 · CPU, 컴퓨터 전체 CPU 를 재고, 일이 있었던 5초 구간을 한 줄씩 내보낸다(sink)
 *  - report(): 최근 30분의 합계 · 구간표 · 기록을 글로 만든다
 *
 * 지연 = 1초 타이머가 밀린 시간. 확장 호스트(모든 확장이 함께 쓰는 프로세스)가 그만큼 막혀 있었다는 뜻이다.
 * 확장 호스트 CPU 는 코어 하나 기준(100% = 코어 하나를 다 씀), 전체 CPU 는 모든 코어 기준이다.
 * rg · git 같은 바깥 프로세스가 쓴 CPU 는 확장 호스트 CPU 에 들어가지 않고 전체 CPU 에만 보인다.
 */

export const BUCKET_MS = 5000;
/** 기억하는 구간 수 (30분) */
const KEEP = 360;
const NOTES_MAX = 300;
const SAMPLE_MS = 1000;

interface Stat {
  n: number;
  ms: number;
  max: number;
}

interface Bucket {
  at: number;
  stats: Map<string, Stat>;
  /** 표본 수 (켜져 있을 때만) */
  samples: number;
  lagMax: number;
  hostCpu: number;
  sysCpu: number;
  rssMb: number;
}

const newBucket = (at: number): Bucket => ({ at, stats: new Map(), samples: 0, lagMax: 0, hostCpu: 0, sysCpu: 0, rssMb: 0 });

const two = (n: number) => String(n).padStart(2, '0');
function clock(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** 컴퓨터 전체 CPU 시간 (모든 코어 합) */
function cpuTimes(): { busy: number; total: number } {
  let busy = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    busy += t.user + t.nice + t.sys + t.irq;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { busy, total };
}

/** 파일 감시 이벤트 이름 (구간표의 "파일" 칸에 합쳐 보인다) */
export const FILE_EVENTS = ['파일 생김', '파일 바뀜', '파일 지워짐'] as const;

export class Diag {
  private buckets: Bucket[] = [];
  private cur: Bucket = newBucket(0);
  private notes: { at: number; text: string }[] = [];
  private sink: ((line: string) => void) | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private enabledAt = 0;
  private lastTick = 0;
  private lastCpu = process.cpuUsage();
  private lastSys = cpuTimes();
  /** 시각 (테스트에서 바꿔 끼운다) */
  now: () => number = () => Date.now();

  get enabled(): boolean {
    return !!this.timer;
  }

  /** 한 줄씩 내보낼 곳 (출력 패널) */
  setSink(sink: ((line: string) => void) | undefined) {
    this.sink = sink;
  }

  setEnabled(on: boolean) {
    if (on === this.enabled) return;
    if (!on) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.note('진단 기록 끔');
      return;
    }
    this.enabledAt = this.now();
    this.lastTick = this.now();
    this.lastCpu = process.cpuUsage();
    this.lastSys = cpuTimes();
    this.timer = setInterval(() => this.sample(), SAMPLE_MS);
    this.timer.unref?.();
    this.note('진단 기록 켬');
  }

  /** 지금 구간 (5초가 지났으면 넘긴다) */
  private bucket(): Bucket {
    const t = this.now();
    const at = t - (t % BUCKET_MS);
    if (at !== this.cur.at) {
      const done = this.cur;
      if (done.at && (done.stats.size || done.samples)) {
        this.buckets.push(done);
        if (this.buckets.length > KEEP) this.buckets.splice(0, this.buckets.length - KEEP);
        if (this.enabled && this.sink && isBusy(done)) this.sink(`[진단] ${clock(done.at)} ${lineOf(done)}`);
      }
      this.cur = newBucket(at);
    }
    return this.cur;
  }

  /** 횟수만 센다 */
  count(name: string, n = 1) {
    const b = this.bucket();
    const s = b.stats.get(name);
    if (s) s.n += n;
    else b.stats.set(name, { n, ms: 0, max: 0 });
  }

  /** 걸린 시간과 함께 센다 */
  time(name: string, ms: number) {
    const b = this.bucket();
    const s = b.stats.get(name);
    if (s) {
      s.n++;
      s.ms += ms;
      if (ms > s.max) s.max = ms;
    } else b.stats.set(name, { n: 1, ms, max: ms });
  }

  /** 시작해 두고, 끝날 때 돌려받은 함수를 부른다 */
  start(name: string): () => void {
    const t = this.now();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.time(name, this.now() - t);
    };
  }

  /** 눈여겨볼 일 (전체 색인 다시 만들기, 실패 등) */
  note(text: string) {
    const at = this.now();
    this.notes.push({ at, text });
    if (this.notes.length > NOTES_MAX) this.notes.splice(0, this.notes.length - NOTES_MAX);
    if (this.enabled && this.sink) this.sink(`[진단] ${clock(at)} ${text}`);
  }

  private sample() {
    const t = this.now();
    const elapsed = t - this.lastTick;
    this.lastTick = t;
    if (elapsed <= 0) return;
    const cpu = process.cpuUsage();
    const hostMs = (cpu.user - this.lastCpu.user + (cpu.system - this.lastCpu.system)) / 1000;
    this.lastCpu = cpu;
    const sys = cpuTimes();
    const total = sys.total - this.lastSys.total;
    const sysPct = total > 0 ? ((sys.busy - this.lastSys.busy) / total) * 100 : 0;
    this.lastSys = sys;
    const b = this.bucket();
    b.samples++;
    b.lagMax = Math.max(b.lagMax, Math.max(0, elapsed - SAMPLE_MS));
    b.hostCpu += (hostMs / elapsed) * 100;
    b.sysCpu += sysPct;
    b.rssMb = Math.max(b.rssMb, process.memoryUsage().rss / 1048576);
  }

  /** 최근 구간 (지금 구간 포함) */
  private all(): Bucket[] {
    this.bucket();
    return this.cur.stats.size || this.cur.samples ? [...this.buckets, this.cur] : [...this.buckets];
  }

  /** 보고서 (markdown). head: 맨 위에 넣을 줄들 (버전 · 환경 — 부르는 쪽이 채운다) */
  report(head: string[] = []): string {
    const all = this.all();
    const out: string[] = [`# DevBoost 진단 보고서 — ${new Date(this.now()).toLocaleString()}`, ''];
    out.push(...head.map((h) => `- ${h}`));
    out.push(`- 컴퓨터: ${os.platform()} ${os.arch()} · CPU ${os.cpus().length}코어 · 메모리 ${Math.round(os.totalmem() / 1073741824)}GB (남은 ${Math.round(os.freemem() / 1073741824)}GB)`);
    out.push(
      this.enabled
        ? `- 진단 기록: 켜짐 (${clock(this.enabledAt)} 부터) — 지연 · CPU 를 1초마다 잼`
        : '- 진단 기록: 꺼짐 — 횟수 · 시간만 있고 지연 · CPU 는 없음. 켠 뒤 느려지는 일을 다시 해 보세요'
    );
    out.push('');

    out.push(`## 합계 (최근 ${Math.round((KEEP * BUCKET_MS) / 60000)}분)`, '');
    const sum = new Map<string, Stat>();
    for (const b of all)
      for (const [k, s] of b.stats) {
        const t = sum.get(k);
        if (t) {
          t.n += s.n;
          t.ms += s.ms;
          t.max = Math.max(t.max, s.max);
        } else sum.set(k, { ...s });
      }
    if (!sum.size) out.push('기록된 일이 없습니다.');
    else {
      out.push('| 항목 | 횟수 | 합계 ms | 가장 긴 것 ms |', '|---|---:|---:|---:|');
      for (const [k, s] of [...sum].sort((a, b) => b[1].ms - a[1].ms || b[1].n - a[1].n)) out.push(`| ${k} | ${s.n} | ${Math.round(s.ms)} | ${Math.round(s.max)} |`);
    }
    out.push('');

    const busy = all.filter(isBusy);
    out.push(`## 구간 (5초 단위, 일이 있었던 구간${busy.length > 240 ? ' — 최근 240개' : ''})`, '');
    if (!busy.length) out.push('일이 있었던 구간이 없습니다.');
    else {
      out.push('| 시각 | 파일 이벤트 | 한 일 (횟수 · ms) | 지연 최대 ms | 확장 호스트 CPU | 전체 CPU | 메모리 MB |', '|---|---:|---|---:|---:|---:|---:|');
      for (const b of busy.slice(-240)) {
        const s = b.samples;
        out.push(
          `| ${clock(b.at)} | ${fileEvents(b) || ''} | ${workOf(b)} | ${s ? Math.round(b.lagMax) : ''} | ${s ? Math.round(b.hostCpu / s) + '%' : ''} | ${s ? Math.round(b.sysCpu / s) + '%' : ''} | ${s ? Math.round(b.rssMb) : ''} |`
        );
      }
    }
    out.push('');

    out.push('## 기록', '');
    if (!this.notes.length) out.push('없음');
    else for (const n of this.notes) out.push(`- ${clock(n.at)} ${n.text}`);
    out.push('');
    out.push(
      '## 읽는 법',
      '',
      '- 지연 최대가 크다(수백 ms 이상) → 확장 호스트가 막혀 있었음. 같은 구간에 DevBoost 가 한 일이 없으면 다른 확장',
      '- 확장 호스트 CPU 는 낮은데 전체 CPU 가 높다 → 확장 호스트 밖의 프로세스 (rg · git · Java 언어 서버 · 백신 등). 같은 구간의 rg · git 시간을 함께 볼 것',
      '- 전체 색인 다시 만들기가 여러 번 이어진다 → 파일이 한꺼번에 바뀔 때 DevBoost 색인이 원인일 수 있음',
      ''
    );
    return out.join('\n');
  }

  /** 테스트용: 처음 상태로 */
  reset() {
    this.setEnabled(false);
    this.buckets = [];
    this.cur = newBucket(0);
    this.notes = [];
  }
}

function fileEvents(b: Bucket): number {
  let n = 0;
  for (const k of FILE_EVENTS) n += b.stats.get(k)?.n ?? 0;
  return n;
}

/** 파일 이벤트를 뺀 나머지 한 일 */
function workOf(b: Bucket): string {
  const parts: string[] = [];
  for (const [k, s] of b.stats) {
    if ((FILE_EVENTS as readonly string[]).includes(k)) continue;
    parts.push(s.ms ? `${k} ${s.n}회 ${Math.round(s.ms)}ms` : `${k} ${s.n}`);
  }
  return parts.join(' · ');
}

/** 내보낼 만한 구간인가: DevBoost 가 한 일이 있거나, 확장 호스트가 막혔거나 바빴거나, 컴퓨터가 바빴거나 */
function isBusy(b: Bucket): boolean {
  if (b.stats.size) return true;
  if (!b.samples) return false;
  return b.lagMax >= 200 || b.hostCpu / b.samples >= 50 || b.sysCpu / b.samples >= 70;
}

function lineOf(b: Bucket): string {
  const parts: string[] = [];
  const files = fileEvents(b);
  if (files) parts.push(`파일 이벤트 ${files}`);
  const work = workOf(b);
  if (work) parts.push(work);
  if (b.samples) parts.push(`지연 최대 ${Math.round(b.lagMax)}ms`, `확장 호스트 CPU ${Math.round(b.hostCpu / b.samples)}%`, `전체 CPU ${Math.round(b.sysCpu / b.samples)}%`);
  return parts.join(' | ');
}

/** 확장 전체가 함께 쓰는 하나 */
export const diag = new Diag();
