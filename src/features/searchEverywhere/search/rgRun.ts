import * as os from 'os';

/**
 * rg 를 돌리는 방식 — 컴퓨터를 독차지하지 않게.
 *
 * rg 는 기본으로 CPU 코어 수만큼 스레드를 쓴다. 색인을 만들 때 여러 rg 가 한꺼번에 돌면 코어를 모두 써서
 * 컴퓨터 전체가 느려진다 (32코어에서 전체 CPU 90~100% 가 수십 초). 그래서
 *  - 스레드 수를 제한하고 (설정 `devBoost.searchEverywhere.rgThreads`, 기본 4, 0 = 제한 없음)
 *  - 색인용 rg 는 한 번에 하나씩 돌린다 (inTurn)
 */

let limit = 4;

/** 설정값을 넣는다 (0 이하 = 제한 없음) */
export function setRgThreads(n: number | undefined) {
  limit = typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 4;
}

/**
 * rg 에 붙일 스레드 인자. times: 배수 (사용자가 기다리는 글 검색은 조금 더 쓴다).
 * 코어 수보다 크면 코어 수로, 제한이 없으면 인자를 붙이지 않는다 (rg 기본값)
 */
export function threadArgs(times = 1): string[] {
  if (limit <= 0) return [];
  const cores = Math.max(1, os.cpus().length);
  return ['--threads', String(Math.max(1, Math.min(cores, limit * times)))];
}

let tail: Promise<unknown> = Promise.resolve();

/** 앞의 것이 끝난 뒤에 돌린다 (색인용 rg 를 한 번에 하나씩). run 안에서 다시 inTurn 을 기다리면 안 된다 */
export function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const p = tail.then(run, run);
  tail = p.catch(() => undefined);
  return p;
}
