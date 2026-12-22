import { Snapshot, SyncFile } from './sync';

/**
 * 동기화 뷰에 보일 모양 (계산만 — vscode 모듈에 의존하지 않는다).
 * Eclipse Team Synchronize 처럼: 파일마다 방향(들어올 · 나갈 · 양쪽)을 붙여 한 목록으로 합치고,
 * 보기(전체 · 들어올 것 · 나갈 것 · 충돌 예상)로 거르고, 폴더 트리로 묶는다.
 */

/** 파일의 방향. both = 양쪽에서 고친 파일 (충돌 예상 묶음) */
export type Dir = 'in' | 'out' | 'both';
/** 보기 */
export type Mode = 'all' | 'in' | 'out' | 'conflict';
export type Layout = 'tree' | 'list';

export const MODES: Mode[] = ['all', 'in', 'out', 'conflict'];

export interface Entry {
  file: SyncFile;
  dir: Dir;
}

export interface Counts {
  in: number;
  out: number;
  both: number;
}

export interface Folder {
  /** 저장소 기준 경로 (끝에 / 없음) */
  path: string;
  /** 보일 이름 — 파일 없이 하위 폴더 하나뿐인 폴더는 한 줄로 잇는다 (src/main/java) */
  label: string;
  folders: Folder[];
  files: Entry[];
  counts: Counts;
}

/** 세 묶음 → 방향을 붙인 한 목록 (경로순) */
export function entries(s: Snapshot): Entry[] {
  const out: Entry[] = [
    ...s.incoming.files.map((file): Entry => ({ file, dir: 'in' })),
    ...s.outgoing.files.map((file): Entry => ({ file, dir: 'out' })),
    ...s.conflicts.map((file): Entry => ({ file, dir: 'both' })),
  ];
  return out.sort((a, b) => a.file.path.localeCompare(b.file.path));
}

/** 보기로 거르기. 들어올 것 · 나갈 것에는 양쪽에서 고친 파일도 든다 (Eclipse 와 같게) */
export function byMode(list: Entry[], mode: Mode): Entry[] {
  if (mode === 'all') return list;
  if (mode === 'conflict') return list.filter((e) => e.dir === 'both');
  return list.filter((e) => e.dir === mode || e.dir === 'both');
}

export function count(list: Entry[]): Counts {
  const c: Counts = { in: 0, out: 0, both: 0 };
  for (const e of list) c[e.dir]++;
  return c;
}

/** 폴더 트리. 폴더 먼저(이름순), 그다음 파일 */
export function folderTree(list: Entry[], prefix = ''): { folders: Folder[]; files: Entry[] } {
  const files: Entry[] = [];
  const by = new Map<string, Entry[]>();
  for (const e of list) {
    const rest = e.file.path.slice(prefix.length);
    const i = rest.indexOf('/');
    if (i < 0) {
      files.push(e);
      continue;
    }
    const name = rest.slice(0, i);
    const got = by.get(name);
    if (got) got.push(e);
    else by.set(name, [e]);
  }
  const folders = [...by]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, sub]): Folder => {
      let path = prefix + name;
      let label = name;
      let inner = folderTree(sub, path + '/');
      while (!inner.files.length && inner.folders.length === 1) {
        const only = inner.folders[0];
        label += '/' + only.label;
        path = only.path;
        inner = only;
      }
      return { path, label, folders: inner.folders, files: inner.files, counts: count(sub) };
    });
  return { folders, files };
}

/** 개수를 짧게: ↓2 ↑1 ⇄1 (0 은 뺌) */
export function countText(c: Counts): string {
  return [c.in && `↓${c.in}`, c.out && `↑${c.out}`, c.both && `⇄${c.both}`].filter(Boolean).join(' ');
}
