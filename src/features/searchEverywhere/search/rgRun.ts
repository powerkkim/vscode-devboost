import * as os from 'os';
import type { ChildProcess } from 'child_process';

/**
 * rg 를 돌리는 방식 — 컴퓨터를 독차지하지 않게. (vscode 모듈에 의존하지 않음)
 *
 * rg 는 기본으로 CPU 코어 수만큼 스레드를 쓴다. 색인을 만들 때 여러 rg 가 한꺼번에 돌면 코어를 모두 써서
 * 컴퓨터 전체가 느려진다 (32코어에서 전체 CPU 90~100% 가 수십 초). 그래서
 *  - 스레드 수를 제한하고 (설정 `devBoost.searchEverywhere.rgThreads`, 기본 0 = 자동)
 *    색인 자동값은 코어의 1/4, 1~4 (32코어 4), 사용자가 기다리는 글 검색은 코어의 1/3 × 2
 *  - 색인 rg 는 프로세스 우선순위를 "낮음" 으로 (Windows BELOW_NORMAL) — 다른 프로그램이 CPU 를 먼저 쓰게
 *  - 색인용 rg 는 한 번에 하나씩 돌린다 (inTurn)
 *  - 색인용 rg 는 창이 포커스일 때만 시작하고 (setBackgroundGate, 포커스를 알아보지 못해도 최대 2분 뒤에는 시작),
 *    하나가 끝나면 걸린 시간의 절반(최대 3초) 쉰다
 *    — VS Code git 확장이 "창이 포커스이고 한가할 때 git status → 5초 쉼" 으로 돌리는 것과 같은 방식
 *  - 사용자가 결과를 기다리는 동안(hurry)은 포커스 조건 · 쉬는 시간을 건너뛰고 스레드도 글 검색만큼 쓴다
 *  - 띄운 rg 는 모두 기억해 두었다가 기능을 끄거나 VS Code 가 끝날 때 종료한다 (killAll)
 *    — VS Code 파일 검색(fileSearch.ts)의 killCmds 와 같은 방식. Windows 에서는 부모가 끝나도 자식이 남는다
 */

/** 0 = 자동 */
let setting = 0;

/** 자동일 때의 스레드 수: 코어의 1/3 (반올림), 최소 2. 32코어 → 11, 16코어 → 5, 8코어 → 3, 4코어 → 2 */
export function autoThreads(cores = os.cpus().length): number {
  return Math.max(2, Math.round(Math.max(1, cores) / 3));
}

/** 설정값을 넣는다 (0 이하 · 숫자가 아님 = 자동) */
export function setRgThreads(n: number | undefined) {
  setting = typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 글 검색의 기준 스레드 수 (설정값, 없으면 코어의 1/3) */
export function rgThreads(cores = os.cpus().length): number {
  return Math.max(1, Math.min(Math.max(1, cores), setting || autoThreads(cores)));
}

/** 뒤에서 도는 색인의 자동 스레드 수: 코어의 1/4, 1~4. 32코어 → 4, 16코어 → 4, 8코어 → 2, 4코어 → 1 */
export function autoIndexThreads(cores = os.cpus().length): number {
  return Math.min(4, Math.max(1, Math.round(Math.max(1, cores) / 4)));
}

/** 색인 rg 의 스레드 수 (설정값, 없으면 autoIndexThreads) */
export function indexThreads(cores = os.cpus().length): number {
  return Math.max(1, Math.min(Math.max(1, cores), setting || autoIndexThreads(cores)));
}

/** rg 에 붙일 스레드 인자. times: 배수 (사용자가 기다리는 글 검색은 조금 더 쓴다). 코어 수를 넘지 않는다 */
export function threadArgs(times = 1): string[] {
  const cores = Math.max(1, os.cpus().length);
  return ['--threads', String(Math.min(cores, rgThreads(cores) * times))];
}

/**
 * 색인 rg 에 붙일 스레드 인자. 사용자가 결과를 기다리는 중이면(hurry) 글 검색만큼 (2·4코어 PC 에서 1스레드로 첫 검색이 늦지 않게).
 * 실행을 시작할 때 정해진다
 */
export function indexThreadArgs(): string[] {
  const cores = Math.max(1, os.cpus().length);
  const n = urgent > 0 ? Math.max(indexThreads(cores), Math.min(cores, Math.max(2, rgThreads(cores)))) : indexThreads(cores);
  return ['--threads', String(n)];
}

/** 색인 rg 의 우선순위를 낮춘다 (실패해도 무시) */
export function lowPriority(child: ChildProcess) {
  try {
    if (child.pid !== undefined) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    /* 권한 · 이미 끝남 */
  }
}

// ───────────────────────── 띄운 프로세스 기억 ─────────────────────────

const live = new Set<ChildProcess>();

/** 띄운 rg 를 기억한다 (끝나면 저절로 빠진다) */
export function track<C extends ChildProcess>(child: C): C {
  live.add(child);
  const drop = () => live.delete(child);
  child.once('close', drop);
  child.once('error', drop);
  return child;
}

/** 지금 돌고 있는 rg 수 (진단 · 테스트) */
export function liveCount(): number {
  return live.size;
}

/** 돌고 있는 rg 를 모두 끝낸다. 끝낸 수 */
export function killAll(): number {
  let n = 0;
  for (const c of live) {
    try {
      if (c.exitCode === null && !c.killed) {
        c.kill();
        n++;
      }
    } catch {
      /* 이미 끝남 */
    }
  }
  live.clear();
  return n;
}

// 확장 호스트가 끝날 때 남은 rg 를 정리한다 (Windows 에서는 부모가 끝나도 자식이 계속 돈다)
process.once('exit', () => killAll());

// ───────────────────────── 색인 rg 차례 · 포커스 · 휴식 ─────────────────────────

/** 색인 rg 를 시작해도 되는 때까지 기다린다 (기본: 바로). SearchService 가 "창이 포커스일 때" 로 바꾼다 */
let gate: () => Promise<void> = () => Promise.resolve();

/**
 * 기다리는 중인 색인을 깨우는 신호: 사용자가 결과를 기다리기 시작했거나(hurry) 조건이 바뀌었을 때(setBackgroundGate).
 * 기다리는 쪽마다 깨우는 함수를 등록하고 끝나면 지운다 (끝나지 않는 Promise 에 반응을 쌓아 두지 않게)
 */
const waiters = new Set<() => void>();
function wakeAll() {
  for (const w of [...waiters]) w();
}

/** 조건이 바뀐 횟수 — 바뀌었을 때만 새 조건으로 다시 기다린다 (깨어날 때마다 gate() 를 새로 부르지 않게) */
let gateVersion = 0;

/** 조건을 바꾼다. 이미 옛 조건을 기다리던 색인도 깨워 새 조건으로 다시 보게 한다 (기능을 꺼도 대기열이 막히지 않게) */
export function setBackgroundGate(g: (() => Promise<void>) | undefined) {
  gate = g ?? (() => Promise.resolve());
  gateVersion++;
  wakeAll();
}

/** 사용자가 결과를 기다리는 중인 수 — 0 보다 크면 포커스 조건과 쉬는 시간을 건너뛰고, 스레드를 글 검색만큼 쓴다 */
let urgent = 0;

/**
 * 사용자가 결과를 기다리기 시작할 때 부른다 (검색). 그동안 색인 rg 는 포커스 조건과 쉬는 시간 없이 바로바로 돈다.
 * 돌려받은 함수를 꼭 불러 끝낸다 (여러 번 불러도 한 번만 센다)
 */
export function hurry(): () => void {
  urgent++;
  wakeAll();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    urgent--;
  };
}

/** 색인 rg 하나가 끝난 뒤 쉬는 시간 = 걸린 시간 × ratio (최대 maxMs). 테스트에서 바꿀 수 있다 */
export const REST = { ratio: 0.5, maxMs: 3000 };

/** p 가 끝나거나 깨울 때까지. p 가 끝났으면 true */
function untilDoneOrWoken(p: Promise<unknown>): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const wake = () => {
      waiters.delete(wake);
      resolve(false);
    };
    waiters.add(wake);
    p.then(
      () => {
        waiters.delete(wake);
        resolve(true);
      },
      () => {
        waiters.delete(wake);
        resolve(true);
      }
    );
  });
}

/** 조건(창 포커스)을 기다린다. 사용자가 기다리기 시작하면 바로 끝. 조건이 바뀌었을 때만 새로 묻는다 */
async function waitGate(): Promise<void> {
  let version = -1;
  let p: Promise<unknown> = Promise.resolve();
  while (urgent === 0) {
    if (version !== gateVersion) {
      version = gateVersion;
      p = Promise.resolve().then(gate).catch(() => undefined); // gate 가 바로 예외를 던져도 기다림이 끝난 것으로
    }
    if (await untilDoneOrWoken(p)) return;
  }
}

/** ms 동안 쉰다. 사용자가 기다리기 시작하면 바로 끝. 깨어나도 처음부터 다시 세지 않는다 (끝나는 시각 기준) */
async function rest(ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (urgent === 0) {
    const left = until - Date.now();
    if (left <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slept = new Promise<void>((r) => (timer = setTimeout(r, left)));
    const done = await untilDoneOrWoken(slept);
    if (timer && !done) clearTimeout(timer);
    if (done) return;
  }
}

let tail: Promise<unknown> = Promise.resolve();

/**
 * 앞의 것이 끝난 뒤에 돌린다 (색인용 rg 를 한 번에 하나씩). run 안에서 다시 inTurn 을 기다리면 안 된다.
 * 시작 전에 setBackgroundGate 의 조건(창 포커스)을 기다리고, 끝난 뒤 다음 것은 REST 만큼 쉬었다가 시작한다.
 * 사용자가 결과를 기다리는 동안(hurry) 은 둘 다 건너뛴다. 결과는 쉬는 시간과 관계없이 끝나는 즉시 돌려준다
 */
export function inTurn<T>(run: () => Promise<T>): Promise<T> {
  let started = 0;
  const p = tail
    .then(() => waitGate())
    .then(() => {
      started = Date.now();
      return run();
    });
  tail = p
    .catch(() => undefined)
    .then(() => {
      if (!started) return undefined;
      const ms = Math.min(REST.maxMs, Math.round((Date.now() - started) * REST.ratio));
      return ms > 0 ? rest(ms) : undefined;
    });
  return p;
}
