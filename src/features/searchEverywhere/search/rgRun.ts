import * as os from 'os';
import type { ChildProcess } from 'child_process';

/**
 * rg 를 돌리는 방식 — 컴퓨터를 독차지하지 않게. (vscode 모듈에 의존하지 않음)
 *
 * rg 는 기본으로 CPU 코어 수만큼 스레드를 쓴다. 색인을 만들 때 여러 rg 가 한꺼번에 돌면 코어를 모두 써서
 * 컴퓨터 전체가 느려진다 (32코어에서 전체 CPU 90~100% 가 수십 초). 그래서
 *  - 스레드 수를 제한하고 (설정 `devBoost.searchEverywhere.rgThreads`, 기본 0 = 자동: 코어의 1/3, 최소 2)
 *  - 색인용 rg 는 한 번에 하나씩 돌린다 (inTurn)
 *  - 색인용 rg 는 창이 포커스일 때만 시작하고 (setBackgroundGate), 하나가 끝나면 걸린 시간의 절반(최대 3초) 쉰다
 *    — VS Code git 확장이 "창이 포커스이고 한가할 때 git status → 5초 쉼" 으로 돌리는 것과 같은 방식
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

/** 지금 색인에 쓰는 스레드 수 */
export function rgThreads(cores = os.cpus().length): number {
  return Math.max(1, Math.min(Math.max(1, cores), setting || autoThreads(cores)));
}

/** rg 에 붙일 스레드 인자. times: 배수 (사용자가 기다리는 글 검색은 조금 더 쓴다). 코어 수를 넘지 않는다 */
export function threadArgs(times = 1): string[] {
  const cores = Math.max(1, os.cpus().length);
  return ['--threads', String(Math.min(cores, rgThreads(cores) * times))];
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

export function setBackgroundGate(g: (() => Promise<void>) | undefined) {
  gate = g ?? (() => Promise.resolve());
}

/** 색인 rg 하나가 끝난 뒤 쉬는 시간 = 걸린 시간 × ratio (최대 maxMs). 테스트에서 바꿀 수 있다 */
export const REST = { ratio: 0.5, maxMs: 3000 };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let tail: Promise<unknown> = Promise.resolve();

/**
 * 앞의 것이 끝난 뒤에 돌린다 (색인용 rg 를 한 번에 하나씩). run 안에서 다시 inTurn 을 기다리면 안 된다.
 * 시작 전에 setBackgroundGate 의 조건(창 포커스)을 기다리고, 끝난 뒤 다음 것은 REST 만큼 쉬었다가 시작한다.
 * 결과는 쉬는 시간과 관계없이 끝나는 즉시 돌려준다
 */
export function inTurn<T>(run: () => Promise<T>): Promise<T> {
  let started = 0;
  const p = tail
    .then(() => gate().catch(() => undefined))
    .then(() => {
      started = Date.now();
      return run();
    });
  tail = p
    .catch(() => undefined)
    .then(() => {
      const rest = Math.min(REST.maxMs, Math.round((Date.now() - started) * REST.ratio));
      return rest > 0 ? sleep(rest) : undefined;
    });
  return p;
}
