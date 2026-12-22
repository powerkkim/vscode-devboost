import type { DbKind } from '../driver/types';
import { sqlLiteral } from './insertSql';

/**
 * 결과 표의 한 열에서 고른 값들 → IN 절에 붙여 넣을 목록 ("IN 목록으로 복사"). vscode 에 의존하지 않는다.
 */

interface Col {
  name: string;
  type: string;
  numeric: boolean;
}

/** Oracle 이 IN 목록 하나에 받는 값 수 (넘으면 ORA-01795) */
export const IN_LIST_LIMIT = 1000;

export interface InList {
  /** ('A', 'B', 'C') — 값이 없으면 빈 글 */
  text: string;
  /** 목록에 들어간 값 수 */
  count: number;
  /** 뺀 중복 · NULL 수 */
  duplicates: number;
  nulls: number;
}

/**
 * 값은 그 DB 의 글자 표기로 (숫자는 그대로, 글자는 따옴표, Oracle 날짜는 TO_DATE — INSERT 복사와 같은 규칙).
 * 중복은 처음 것만, NULL 은 뺀다 (IN 은 NULL 과 맞지 않는다). 순서는 고른 순서 그대로
 */
export function toInList(values: (string | null)[], col: Col, kind: DbKind = 'oracle'): InList {
  const seen = new Set<string>();
  let nulls = 0;
  for (const v of values) {
    if (v === null) nulls++;
    else seen.add(v);
  }
  const items = [...seen].map((v) => sqlLiteral(v, col, kind));
  return { text: items.length ? `(${items.join(', ')})` : '', count: items.length, duplicates: values.length - nulls - items.length, nulls };
}
