// 결과 표 (쿼리 아래·하단 패널이 함께 쓴다).
//  - 칸 너비를 내용에 맞춘다: 머리글과 앞쪽 행들의 글자 수로 정하고(한글은 두 칸), 표가 화면 전체로 늘어나지 않는다
//  - 보이는 행만 그린다: 수만 행이어도 DOM 은 화면에 보이는 만큼 (스크롤하면 바꿔 그린다)
//  - 칸을 누르거나 끌어서 고르고(Shift+누름 · 화살표로 넓힌다) Ctrl+C 로 복사, 오른쪽 클릭으로 메뉴
//    행 번호 = 행 전체, 머리글 Ctrl+누름 · 오른쪽 클릭 = 열 전체, Ctrl+A = 전체. 머리글을 그냥 누르면 정렬
//  - 고른 범위는 화면 좌표(몇 번째 행·칸) 네 개만 기억한다 — 행이 아무리 많아도 가볍다

export type Cell = string | null;
export interface Col {
  name: string;
  type: string;
  numeric: boolean;
}
export interface GridData {
  columns: Col[];
  rows: Cell[][];
}
/** 칸마다 어느 테이블에서 왔는지 (여러 테이블 JOIN 결과를 테이블별 색으로) */
export interface ColumnGroups {
  /** 칸마다 테이블 번호 (모르면 undefined) */
  groups: (number | undefined)[];
  /** 테이블 번호 → 이름 (머리글 도움말) */
  labels: string[];
}
/** 테이블 색 가짓수 (넘으면 돌려 쓴다) */
const GROUP_COLORS = 6;
export interface Sort {
  col: number;
  dir: 1 | -1;
}

export interface GridOptions {
  /** 지금 정렬 (주인이 들고 있다) */
  sort(): Sort | undefined;
  /** 머리글을 눌렀다: 오름 → 내림 → 원래 순서 */
  onSort(col: number): void;
  onCopy(text: string): void;
  /** 고른 범위로 하는 일 (원래 행 번호·칸 번호를 넘긴다). 없으면 메뉴에 나오지 않는다 */
  onCopyIn?(col: number, rows: number[]): void;
  /** 고른 행 전체(모든 칸)를 INSERT 문으로 */
  onCopyInsert?(rows: number[]): void;
  onCsv?(rows: number[], cols: number[]): void;
  /** 머리글에 타입을 보일지 */
  showTypes?: boolean;
}

/** 고른 범위: 화면 순서의 행(r) · 칸(c), 양 끝 포함 */
export interface Bounds {
  r1: number;
  r2: number;
  c1: number;
  c2: number;
}
/**
 * 고른 범위의 두 끝 (처음 누른 칸 a → 지금 칸 f). rows/cols 가 켜져 있으면 그 방향은 끝까지
 * (열 전체를 골라 둔 채 행이 더 와도 따라 늘어난다)
 */
export interface Selection {
  ar: number;
  ac: number;
  fr: number;
  fc: number;
  allRows?: boolean;
  allCols?: boolean;
}

export function boundsOf(s: Selection, rowCount: number, colCount: number): Bounds {
  return {
    r1: s.allRows ? 0 : Math.min(s.ar, s.fr),
    r2: s.allRows ? rowCount - 1 : Math.min(rowCount - 1, Math.max(s.ar, s.fr)),
    c1: s.allCols ? 0 : Math.min(s.ac, s.fc),
    c2: s.allCols ? colCount - 1 : Math.min(colCount - 1, Math.max(s.ac, s.fc)),
  };
}

/** 고른 범위를 탭 구분 글로 (칸 하나만 골랐으면 값 그대로 — 줄바꿈도 남긴다) */
export function selectionTsv(d: GridData, order: number[], b: Bounds, header: boolean): string {
  if (b.r2 < b.r1 || b.c2 < b.c1) return '';
  if (!header && b.r1 === b.r2 && b.c1 === b.c2) return d.rows[order[b.r1]]?.[b.c1] ?? '';
  const lines = header ? [d.columns.slice(b.c1, b.c2 + 1).map((c) => c.name).join('\t')] : [];
  for (let k = b.r1; k <= b.r2; k++) {
    const r = d.rows[order[k]];
    let line = '';
    for (let c = b.c1; c <= b.c2; c++) {
      const v = r[c];
      line += (c > b.c1 ? '\t' : '') + (v === null ? '' : v.replace(/[\t\r\n]+/g, ' '));
    }
    lines.push(line);
  }
  return lines.join('\n');
}

export interface Grid {
  /** 스크롤되는 상자 (높이는 쓰는 쪽이 CSS 로 정한다) */
  root: HTMLElement;
  /** 행이 붙었거나 정렬이 바뀌었다 */
  refresh(): void;
  /** 화면 순서의 원래 행 번호 */
  order(): number[];
  /** 칸별 테이블 색을 바꾼다 (칸 정보를 나중에 받았을 때) */
  setGroups(g: ColumnGroups | undefined): void;
}

/** 칸 너비를 셀 때 볼 앞쪽 행 수 (전부 보면 큰 결과에서 느리다) */
const SAMPLE_ROWS = 300;
/** 칸 너비 한도 (글자 수) */
const MIN_CH = 4;
const MAX_CH = 60;
/** 화면 밖에 미리 그려 둘 행 수 (빠르게 스크롤할 때 빈칸이 보이지 않게) */
const OVERSCAN = 30;

/** 글자 폭: 한글·한자·전각은 두 칸 */
function width(s: string): number {
  let w = 0;
  for (const ch of s) w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1;
  return w;
}

export function sortedOrder(d: GridData, s: Sort | undefined): number[] {
  const idx = d.rows.map((_, i) => i);
  if (!s) return idx;
  const numeric = d.columns[s.col]?.numeric;
  return idx.sort((a, b) => {
    const x = d.rows[a][s.col];
    const y = d.rows[b][s.col];
    if (x === y) return a - b;
    if (x === null) return 1;
    if (y === null) return -1;
    const c = numeric ? Number(x) - Number(y) : x < y ? -1 : 1;
    return (c || a - b) * s.dir;
  });
}

/** 탭 구분 글 (엑셀에 붙여 넣기 좋게). NULL 은 빈 칸 */
export function toTsv(d: GridData, order: number[], header: boolean): string {
  const lines = header ? [d.columns.map((c) => c.name).join('\t')] : [];
  for (const i of order) lines.push(d.rows[i].map((v) => (v === null ? '' : v.replace(/[\t\r\n]+/g, ' '))).join('\t'));
  return lines.join('\n');
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export function createGrid(d: GridData, opts: GridOptions, initialGroups?: ColumnGroups): Grid {
  const root = el('div', 'grid');
  root.tabIndex = -1;
  if (!d.columns.length) {
    root.appendChild(el('div', 'grid-empty', '칸이 없는 결과입니다.'));
    return { root, refresh() {}, order: () => [], setGroups() {} };
  }

  // ── 칸 너비 (한 번 정한다: 스크롤하며 바뀌지 않게) ──
  const chars = d.columns.map((c) => Math.max(width(c.name) + (opts.showTypes ? width(c.type) + 1 : 0) + 2, MIN_CH));
  const sample = d.rows.slice(0, SAMPLE_ROWS);
  for (const r of sample) r.forEach((v, i) => (chars[i] = Math.max(chars[i], Math.min(MAX_CH, width(v ?? 'NULL')))));
  const rownumCh = Math.max(3, String(d.rows.length).length + 1);
  const table = el('table');
  const colgroup = el('colgroup');
  const addCol = (ch: number) => {
    const c = el('col');
    c.style.width = `calc(${ch}ch + 18px)`;
    colgroup.appendChild(c);
  };
  addCol(rownumCh);
  chars.forEach(addCol);
  table.appendChild(colgroup);

  const thead = el('thead');
  const tbody = el('tbody');
  table.append(thead, tbody);
  root.appendChild(table);

  let order = sortedOrder(d, opts.sort());
  /** 칸마다 붙일 class (테이블 색·테이블이 바뀌는 경계) */
  let colClass: string[] = [];
  let groups: ColumnGroups | undefined;
  const applyGroups = (g: ColumnGroups | undefined) => {
    groups = g;
    colClass = d.columns.map((_, i) => {
      const n = g?.groups[i];
      const prev = i > 0 ? g?.groups[i - 1] : undefined;
      const edge = g && i > 0 && n !== prev ? ' tgb' : '';
      return (n === undefined ? '' : ` tg tg${n % GROUP_COLORS}`) + edge;
    });
  };
  applyGroups(initialGroups);
  /** 고른 범위 (화면 좌표) */
  let sel: Selection | undefined;
  const nCols = d.columns.length;
  const bounds = () => (sel ? boundsOf(sel, order.length, nCols) : undefined);
  /** 정렬·행 수가 바뀌면 화면 좌표가 다른 행을 가리킨다 → 고른 것을 푼다 (열 전체·전체 선택은 그대로 맞다) */
  const sortKey = () => {
    const s = opts.sort();
    return s ? `${s.col}:${s.dir}` : '';
  };
  let lastSort = sortKey();
  let lastCount = d.rows.length;
  let rowHeight = 0;
  let drawn = { from: -1, to: -1, n: -1 };

  const drawHead = () => {
    const tr = el('tr');
    tr.appendChild(el('th', 'rownum', '#'));
    const s = opts.sort();
    d.columns.forEach((c, i) => {
      const th = el('th', (c.numeric ? 'num' : '') + (colClass[i] ?? ''));
      th.dataset.c = String(i);
      th.appendChild(document.createTextNode(c.name));
      if (opts.showTypes && c.type) th.appendChild(el('span', 'type', c.type));
      if (s?.col === i) th.appendChild(el('span', 'sort', s.dir > 0 ? ' ▲' : ' ▼'));
      const g = groups?.groups[i];
      th.title = `${g !== undefined ? groups!.labels[g] + ' · ' : ''}${c.name} · ${c.type} · 눌러서 정렬 (가져온 행 안에서) · Ctrl+누름 · 오른쪽 클릭: 열 전체 고르기`;
      th.addEventListener('click', (e) => {
        if (!e.ctrlKey && !e.metaKey) opts.onSort(i);
      });
      tr.appendChild(th);
    });
    thead.textContent = '';
    thead.appendChild(tr);
  };

  const spacer = (h: number) => {
    const tr = el('tr', 'grid-spacer');
    const td = el('td');
    td.colSpan = d.columns.length + 1;
    td.style.height = `${h}px`;
    tr.appendChild(td);
    return tr;
  };

  const drawRows = (force = false) => {
    const n = order.length;
    const rh = rowHeight || 22;
    const view = root.clientHeight || 300;
    const from = Math.max(0, Math.floor(root.scrollTop / rh) - OVERSCAN);
    const to = Math.min(n, Math.ceil((root.scrollTop + view) / rh) + OVERSCAN);
    if (!force && from === drawn.from && to === drawn.to && n === drawn.n) return;
    drawn = { from, to, n };
    const frag = document.createDocumentFragment();
    if (from > 0) frag.appendChild(spacer(from * rh));
    for (let k = from; k < to; k++) {
      const ri = order[k];
      const tr = el('tr');
      const b = bounds();
      const inRow = !!b && k >= b.r1 && k <= b.r2;
      const num = el('td', 'rownum' + (inRow && sel!.allCols ? ' sel' : ''), String(k + 1));
      num.dataset.k = String(k);
      tr.appendChild(num);
      d.rows[ri].forEach((v, ci) => {
        const td = el('td', (v === null ? 'null' : '') + (d.columns[ci]?.numeric ? ' num' : '') + (colClass[ci] ?? ''), v === null ? 'NULL' : v);
        if (v !== null && width(v) > MAX_CH) td.title = v.length > 2000 ? v.slice(0, 2000) + '…' : v;
        td.dataset.k = String(k);
        td.dataset.c = String(ci);
        if (inRow && ci >= b!.c1 && ci <= b!.c2) td.classList.add('sel');
        if (sel && sel.ar === k && sel.ac === ci && !sel.allRows && !sel.allCols) td.classList.add('picked');
        tr.appendChild(td);
      });
      frag.appendChild(tr);
    }
    if (to < n) frag.appendChild(spacer((n - to) * rh));
    tbody.textContent = '';
    tbody.appendChild(frag);
    // 처음 그릴 때 실제 행 높이를 재고 다시 맞춘다
    if (!rowHeight) {
      const first = tbody.querySelector('tr:not(.grid-spacer)') as HTMLElement | null;
      if (first && first.offsetHeight) {
        rowHeight = first.offsetHeight;
        drawRows(true);
      }
    }
  };

  let frame = 0;
  root.addEventListener('scroll', () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      drawRows();
    });
  });
  /** 고른 범위가 바뀌었다: 그려 둔 칸의 표시만 바꾼다 (행을 새로 그리지 않는다) */
  const paint = () => {
    const b = bounds();
    for (const td of tbody.querySelectorAll<HTMLElement>('td[data-k]')) {
      const k = Number(td.dataset.k);
      const inRow = !!b && k >= b.r1 && k <= b.r2;
      if (td.dataset.c === undefined) {
        td.classList.toggle('sel', inRow && !!sel!.allCols);
        continue;
      }
      const c = Number(td.dataset.c);
      td.classList.toggle('sel', inRow && c >= b!.c1 && c <= b!.c2);
      td.classList.toggle('picked', !!sel && !sel.allRows && !sel.allCols && sel.ar === k && sel.ac === c);
    }
    for (const th of thead.querySelectorAll<HTMLElement>('th[data-c]')) {
      const c = Number(th.dataset.c);
      th.classList.toggle('sel', !!b && !!sel!.allRows && c >= b.c1 && c <= b.c2);
    }
  };
  const select = (s: Selection | undefined) => {
    sel = s;
    paint();
  };
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

  /** 화면 좌표 → 몇 번째 행·칸 (표 밖이면 가장 가까운 칸) */
  const cellAt = (x: number, y: number): { k: number; c: number } => {
    const box = root.getBoundingClientRect();
    const rh = rowHeight || 22;
    const k = clamp(Math.floor((y - box.top - thead.offsetHeight + root.scrollTop) / rh), 0, order.length - 1);
    const tx = x - box.left + root.scrollLeft;
    let c = 0;
    const ths = thead.querySelectorAll<HTMLElement>('th[data-c]');
    for (let i = 0; i < ths.length; i++) if (tx >= ths[i].offsetLeft) c = i;
    return { k, c };
  };

  // ── 끌어서 고르기: 표 밖으로 나가면 그 방향으로 스크롤하며 넓힌다 ──
  let drag: { x: number; y: number; frame: number } | undefined;
  const dragTo = () => {
    if (!drag || !sel) return;
    const { k, c } = cellAt(drag.x, drag.y);
    if (k === sel.fr && c === sel.fc) return;
    select({ ...sel, fr: k, fc: c });
  };
  const dragTick = () => {
    if (!drag) return;
    const box = root.getBoundingClientRect();
    const top = box.top + thead.offsetHeight;
    const dy = drag.y < top ? drag.y - top : drag.y > box.bottom ? drag.y - box.bottom : 0;
    const dx = drag.x < box.left ? drag.x - box.left : drag.x > box.right ? drag.x - box.right : 0;
    if (dy || dx) {
      root.scrollTop += clamp(dy, -60, 60);
      root.scrollLeft += clamp(dx, -60, 60);
      dragTo();
    }
    drag.frame = requestAnimationFrame(dragTick);
  };
  const onDragMove = (e: MouseEvent) => {
    if (!drag) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    dragTo();
  };
  const endDrag = () => {
    if (!drag) return;
    cancelAnimationFrame(drag.frame);
    drag = undefined;
    document.removeEventListener('mousemove', onDragMove, true);
    document.removeEventListener('mouseup', endDrag, true);
  };
  const startDrag = (e: MouseEvent) => {
    endDrag();
    drag = { x: e.clientX, y: e.clientY, frame: requestAnimationFrame(dragTick) };
    document.addEventListener('mousemove', onDragMove, true);
    document.addEventListener('mouseup', endDrag, true);
  };

  /** 누른 곳이 무엇인가: 칸 · 행 번호 · 머리글 */
  const hit = (target: EventTarget | null) => {
    const cell = (target as HTMLElement | null)?.closest?.('td,th') as HTMLElement | null;
    if (!cell || !root.contains(cell)) return undefined;
    const k = cell.dataset.k === undefined ? undefined : Number(cell.dataset.k);
    const c = cell.dataset.c === undefined ? undefined : Number(cell.dataset.c);
    if (cell.tagName === 'TH') return c === undefined ? undefined : ({ kind: 'col', c } as const);
    if (k === undefined) return undefined;
    return c === undefined ? ({ kind: 'row', k } as const) : ({ kind: 'cell', k, c } as const);
  };

  root.addEventListener('mousedown', (e) => {
    const h = hit(e.target);
    if (!h) return;
    e.preventDefault(); // 글자 선택 · 편집기 커서 이동을 막는다
    root.focus({ preventScroll: true });
    if (e.button !== 0) return; // 오른쪽 누름은 contextmenu 에서
    const extend = e.shiftKey && !!sel;
    if (h.kind === 'col') {
      // 머리글: Ctrl+누름만 열 고르기 (그냥 누르면 정렬)
      if (!e.ctrlKey && !e.metaKey) return;
      select(extend ? { ...sel!, fc: h.c, allRows: true, allCols: false } : { ar: 0, ac: h.c, fr: 0, fc: h.c, allRows: true });
      return;
    }
    if (h.kind === 'row') select(extend ? { ...sel!, fr: h.k, allCols: true, allRows: false } : { ar: h.k, ac: 0, fr: h.k, fc: 0, allCols: true });
    else select(extend ? { ar: sel!.ar, ac: sel!.ac, fr: h.k, fc: h.c } : { ar: h.k, ac: h.c, fr: h.k, fc: h.c });
    startDrag(e);
  });

  const copy = (header: boolean) => {
    const b = bounds();
    if (b) opts.onCopy(selectionTsv(d, order, b, header));
  };
  const rowsOf = (b: Bounds) => {
    const out: number[] = [];
    for (let k = b.r1; k <= b.r2; k++) out.push(order[k]);
    return out;
  };
  const colsOf = (b: Bounds) => {
    const out: number[] = [];
    for (let c = b.c1; c <= b.c2; c++) out.push(c);
    return out;
  };

  // ── 오른쪽 클릭 메뉴 ──
  let closeMenu = () => {};
  root.addEventListener('contextmenu', (e) => {
    const h = hit(e.target);
    if (!h) return;
    e.preventDefault(); // VS Code 기본 메뉴 대신
    e.stopPropagation();
    closeMenu();
    // 고른 범위 밖을 눌렀으면 그 칸(행·열)을 고른다
    const b0 = bounds();
    if (h.kind === 'cell' && !(b0 && h.k >= b0.r1 && h.k <= b0.r2 && h.c >= b0.c1 && h.c <= b0.c2)) select({ ar: h.k, ac: h.c, fr: h.k, fc: h.c });
    else if (h.kind === 'row' && !(b0 && sel!.allCols && h.k >= b0.r1 && h.k <= b0.r2)) select({ ar: h.k, ac: 0, fr: h.k, fc: 0, allCols: true });
    else if (h.kind === 'col' && !(b0 && sel!.allRows && h.c >= b0.c1 && h.c <= b0.c2)) select({ ar: 0, ac: h.c, fr: 0, fc: h.c, allRows: true });
    const b = bounds();
    if (!b) return;
    const nRows = b.r2 - b.r1 + 1;
    const n = nRows.toLocaleString('ko-KR');
    const oneCol = b.c1 === b.c2;
    type Item = [label: string, run: () => void, enabled?: boolean, hint?: string] | null;
    const items: Item[] = [
      ['복사', () => copy(false), true, 'Ctrl+C'],
      ['헤더 포함 복사', () => copy(true)],
    ];
    if (opts.onCopyIn) items.push(['IN 목록으로 복사', () => opts.onCopyIn!(b.c1, rowsOf(b)), oneCol, oneCol ? `('A','B',…)` : '한 열만 골랐을 때']);
    if (opts.onCopyInsert) items.push([`INSERT 문으로 복사 (${n}행)`, () => opts.onCopyInsert!(rowsOf(b))]);
    if (opts.onCsv) items.push(['고른 범위를 CSV 로 저장', () => opts.onCsv!(rowsOf(b), colsOf(b))]);
    items.push(null);
    if (h.kind === 'cell') items.push(['이 열 전체 고르기', () => select({ ar: 0, ac: h.c, fr: 0, fc: h.c, allRows: true })]);
    items.push(['전체 고르기', () => select({ ar: 0, ac: 0, fr: 0, fc: 0, allRows: true, allCols: true }), true, 'Ctrl+A']);

    const menu = el('div', 'grid-menu');
    for (const it of items) {
      if (!it) {
        menu.appendChild(el('div', 'grid-menu-sep'));
        continue;
      }
      const [label, run, enabled = true, hint] = it;
      const btn = el('button', '', label);
      btn.type = 'button';
      btn.disabled = !enabled;
      if (hint) btn.appendChild(el('span', 'hint', hint));
      btn.addEventListener('click', () => {
        closeMenu();
        run();
        root.focus({ preventScroll: true });
      });
      menu.appendChild(btn);
    }
    document.body.appendChild(menu);
    // 화면 밖으로 나가지 않게
    menu.style.left = `${Math.max(0, Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(0, Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 4))}px`;
    const outside = (ev: Event) => {
      if (!menu.contains(ev.target as Node)) closeMenu();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') closeMenu();
    };
    closeMenu = () => {
      closeMenu = () => {};
      menu.remove();
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', closeMenu);
      window.removeEventListener('resize', closeMenu);
      document.removeEventListener('scroll', closeMenu, true);
    };
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', closeMenu);
    window.addEventListener('resize', closeMenu);
    document.addEventListener('scroll', closeMenu, true);
  });

  /** 화살표로 옮긴 칸이 보이게 스크롤한다 */
  const reveal = (k: number, c: number) => {
    const rh = rowHeight || 22;
    const head = thead.offsetHeight;
    if (k * rh < root.scrollTop) root.scrollTop = k * rh;
    else if ((k + 1) * rh > root.scrollTop + root.clientHeight - head) root.scrollTop = (k + 1) * rh - (root.clientHeight - head);
    const th = thead.querySelector<HTMLElement>(`th[data-c="${c}"]`);
    const num = thead.querySelector<HTMLElement>('th.rownum');
    if (!th) return;
    const left = th.offsetLeft - (num?.offsetWidth ?? 0);
    if (left < root.scrollLeft) root.scrollLeft = left;
    else if (th.offsetLeft + th.offsetWidth > root.scrollLeft + root.clientWidth) root.scrollLeft = th.offsetLeft + th.offsetWidth - root.clientWidth;
  };
  const MOVES: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };

  root.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    const done = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (mod && key === 'c' && sel) {
      done();
      copy(false);
    } else if (mod && key === 'a' && order.length) {
      done();
      select({ ar: 0, ac: 0, fr: 0, fc: 0, allRows: true, allCols: true });
    } else if (e.key === 'Escape' && sel) {
      done();
      select(undefined);
    } else if (MOVES[e.key] && sel && !mod && !e.altKey) {
      done();
      const [dk, dc] = MOVES[e.key];
      const k = clamp(sel.fr + dk, 0, order.length - 1);
      const c = clamp(sel.fc + dc, 0, nCols - 1);
      // Shift: 처음 칸은 두고 넓힌다. 아니면 그 칸 하나로 옮긴다
      select(e.shiftKey ? { ar: sel.ar, ac: sel.ac, fr: k, fc: c } : { ar: k, ac: c, fr: k, fc: c });
      reveal(k, c);
    }
  });

  drawHead();
  // 화면에 붙은 뒤에야 높이를 알 수 있다
  requestAnimationFrame(() => drawRows(true));
  drawRows(true);

  return {
    root,
    refresh() {
      order = sortedOrder(d, opts.sort());
      const key = sortKey();
      const moved = key !== lastSort || (key !== '' && d.rows.length !== lastCount);
      lastSort = key;
      lastCount = d.rows.length;
      if (moved && sel && !sel.allRows) sel = undefined;
      drawHead();
      drawRows(true);
      paint();
    },
    order: () => order,
    setGroups(g) {
      applyGroups(g);
      drawHead();
      drawRows(true);
      paint();
    },
  };
}
