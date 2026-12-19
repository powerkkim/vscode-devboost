/**
 * 파일 감시 이벤트를 모았다가 나눠서 처리한다. (vscode 모듈에 의존하지 않아 단독 테스트 가능)
 *
 * VS Code 의 파일 감시자(platform/files/node/watcher)와 같은 방식:
 *  - 75ms 동안 모은다 (RunOnceWorker, FILE_CHANGES_HANDLER_DELAY = 75)
 *  - 같은 경로의 이벤트는 하나로 합친다 (coalesceEvents) — 생김+바뀜 = 생김, 생김+지워짐 = 지워짐 …
 *  - 한 번에 500개만 처리하고 200ms 쉰다 (ThrottledWorker maxWorkChunkSize · throttleDelay)
 *  - 3만 개를 넘게 쌓이면 더 받지 않고 버린다 (maxBufferedWork) → 무엇이 바뀌었는지 모르므로 onOverflow 로 "전체 다시"
 * git pull · checkout · 빌드처럼 파일 수만 개가 한꺼번에 바뀔 때 이벤트마다 일을 하며 확장 호스트를 붙잡지 않게 한다.
 */

export type FsChange = 'create' | 'change' | 'delete';

/** 같은 경로에 이어 온 두 이벤트를 하나로 */
export function mergeChange(prev: FsChange, next: FsChange): FsChange {
  if (prev === 'create' && next === 'change') return 'create'; // 새로 생긴 파일이 이어서 써짐 → 여전히 새 파일
  return next; // 생김→지워짐 = 지워짐, 지워짐→생김 = 생김, 바뀜→지워짐 = 지워짐
}

export interface EventBufferOptions {
  /** 모으는 시간 */
  delayMs?: number;
  /** 한 번에 처리하는 개수 */
  chunk?: number;
  /** 묶음 사이 쉬는 시간 */
  restMs?: number;
  /** 쌓아 두는 최대 개수 (넘으면 버리고 onOverflow) */
  maxBuffered?: number;
  /** 경로 비교에서 대소문자 무시 (Windows · macOS) */
  ignoreCase?: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class EventBuffer {
  private readonly pending = new Map<string, { path: string; type: FsChange }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private overflowed = false;
  /** 대소문자만 다른 경로를 따로 남길 때 붙이는 번호 */
  private seq = 0;
  private disposed = false;
  private readonly o: Required<EventBufferOptions>;

  constructor(
    private readonly handle: (batch: { path: string; type: FsChange }[]) => void,
    private readonly onOverflow: () => void,
    options: EventBufferOptions = {}
  ) {
    this.o = {
      delayMs: options.delayMs ?? 75,
      chunk: options.chunk ?? 500,
      restMs: options.restMs ?? 200,
      maxBuffered: options.maxBuffered ?? 30000,
      ignoreCase: options.ignoreCase ?? process.platform !== 'linux',
    };
  }

  /** 쌓여 있는 이벤트 수 (테스트) */
  get size(): number {
    return this.pending.size;
  }

  push(path: string, type: FsChange) {
    if (this.disposed || this.overflowed) return; // 넘친 뒤에는 "전체 다시" 를 할 때까지 받지 않는다
    const key = this.o.ignoreCase ? path.toLowerCase() : path;
    const prev = this.pending.get(key);
    if (prev && prev.path !== path && this.pending.size >= this.o.maxBuffered) {
      this.overflowed = true;
      this.pending.clear();
    } else if (prev && prev.path !== path) {
      // 대소문자만 다른 경로(Foo.java → foo.java 이름 바꾸기): 합치면 옛 표기가 남으므로 둘 다 남긴다 (VS Code coalesceEvents 와 같음).
      // 앞의 것을 따로 떼어 두고 새 것을 그 뒤에 넣어 순서를 지킨다
      this.pending.delete(key);
      this.pending.set(`${key}\u0000${++this.seq}`, prev);
      this.pending.set(key, { path, type });
    } else if (prev) {
      prev.type = mergeChange(prev.type, type);
    } else {
      if (this.pending.size >= this.o.maxBuffered) {
        this.overflowed = true;
        this.pending.clear();
      } else {
        this.pending.set(key, { path, type });
      }
    }
    this.arm(this.o.delayMs);
  }

  private arm(ms: number) {
    if (this.timer || this.running || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, ms);
  }

  private async drain() {
    this.running = true;
    try {
      while (!this.disposed && (this.overflowed || this.pending.size)) {
        if (this.overflowed) {
          this.overflowed = false;
          this.pending.clear();
          this.onOverflow();
          continue;
        }
        const batch: { path: string; type: FsChange }[] = [];
        for (const [k, v] of this.pending) {
          this.pending.delete(k);
          batch.push(v);
          if (batch.length >= this.o.chunk) break;
        }
        try {
          this.handle(batch);
        } catch {
          /* 한 묶음의 실패가 다음 묶음을 막지 않게 */
        }
        if (this.pending.size || this.overflowed) await sleep(this.o.restMs);
      }
    } finally {
      this.running = false;
      if (!this.disposed && (this.pending.size || this.overflowed)) this.arm(this.o.delayMs);
    }
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }
}
