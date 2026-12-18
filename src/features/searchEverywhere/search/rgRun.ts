import * as os from 'os';

/**
 * rg 를 돌리는 방식 — 컴퓨터를 독차지하지 않게.
 *
 * rg 는 기본으로 CPU 코어 수만큼 스레드를 쓴다. 색인을 만들 때 여러 rg 가 한꺼번에 돌면 코어를 모두 써서
 * 컴퓨터 전체가 느려진다 (32코어에서 전체 CPU 90~100% 가 수십 초). 그래서
 *  - 스레드 수를 제한하고 (설정 `devBoost.searchEverywhere.rgThreads`, 기본 0 = 자동: 코어의 1/3, 최소 2)
 *  - 색인용 rg 는 한 번에 하나씩 돌린다 (inTurn)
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

let tail: Promise<unknown> = Promise.resolve();

/** 앞의 것이 끝난 뒤에 돌린다 (색인용 rg 를 한 번에 하나씩). run 안에서 다시 inTurn 을 기다리면 안 된다 */
export function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const p = tail.then(run, run);
  tail = p.catch(() => undefined);
  return p;
}
