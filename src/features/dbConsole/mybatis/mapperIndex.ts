import * as vscode from 'vscode';
import * as fs from 'fs';
import { diag } from '../../../core/diag';
import { MapperDoc, parseMapper } from './mapper/mapperDoc';
import { FragmentResolver } from './mapper/render';

const EXCLUDE = '{**/node_modules/**,**/target/**,**/build/**,**/bin/**,**/out/**,**/dist/**,**/.git/**,**/.svn/**}';

interface Entry {
  file: string;
  mtime: number;
  doc?: MapperDoc;
}

/** 파일 앞부분만 읽어 namespace 를 찾는다 */
const HEAD_BYTES = 4096;
/** 한 번에 여는 파일 수 (동시에 너무 많이 열지 않게) */
const READ_BATCH = 32;
/** 감시 이벤트를 모으는 시간 */
const WATCH_BATCH_MS = 300;

const NS_RE = /<(?:mapper|sqlMap)\b[^>]*\bnamespace\s*=\s*["']([^"']+)["']/;

/** 파일 앞 4KB 에서 namespace (없거나 못 읽으면 undefined) */
async function readNamespace(file: string): Promise<string | undefined> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    return NS_RE.exec(buf.toString('utf8', 0, bytesRead))?.[1];
  } catch {
    return undefined; // 읽을 수 없는 파일은 무시
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/**
 * 워크스페이스의 mapper XML 색인: namespace → 파일.
 * 다른 mapper 의 <sql> 조각(<include refid="ns.id">)을 찾을 때 쓴다.
 * 처음 필요할 때 한 번 훑고, 이후에는 XML 이 바뀐 것만 다시 읽는다.
 * 파일은 비동기로 묶어서 읽고(확장 호스트를 붙잡지 않게), 감시 이벤트는 모아서 한 번에 처리한다 (git pull 로 XML 수백 개가 바뀌어도 알림 한 번)
 */
export class MapperIndex implements vscode.Disposable {
  private byNs = new Map<string, Entry>();
  private byFile = new Map<string, string>();
  private building: Promise<void> | undefined;
  private built = false;
  private disposed = false;
  private readonly watcher: vscode.FileSystemWatcher;
  private readonly changed = new vscode.EventEmitter<void>();
  /** 다시 읽을 XML (모아서 처리) */
  private readonly pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing = false;
  /** 읽는 도중에 지워진 파일 — 읽기가 끝난 뒤 되살리지 않게 (다시 생기면 빠진다) */
  private readonly removed = new Set<string>();
  /** 색인이 처음 만들어졌거나 mapper 가 바뀌었을 때 */
  readonly onDidChange = this.changed.event;

  constructor() {
    this.watcher = vscode.workspace.createFileSystemWatcher('**/*.xml');
    // 처음 색인을 만드는 동안(비동기라 수 초) 온 변경도 모아 두었다가 만든 뒤 처리한다
    const queue = (uri: vscode.Uri) => {
      if (!this.building || this.disposed) return;
      this.removed.delete(uri.fsPath);
      this.pending.add(uri.fsPath);
      this.schedule();
    };
    this.watcher.onDidChange(queue);
    this.watcher.onDidCreate(queue);
    this.watcher.onDidDelete((uri) => {
      this.pending.delete(uri.fsPath);
      if (this.building && (!this.built || this.flushing)) this.removed.add(uri.fsPath); // 읽는 중일 때만 기억
      this.forget(uri.fsPath);
    });
  }

  get ready(): boolean {
    return this.built;
  }

  private schedule() {
    if (!this.built || this.disposed) return; // 만드는 중이면 끝난 뒤 다시 부른다
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, WATCH_BATCH_MS);
  }

  ensureBuilt(): Promise<void> {
    if (!this.building) {
      const p = (async () => {
        const files = await vscode.workspace.findFiles('**/*.xml', EXCLUDE, 20000);
        await this.readAll(files.map((f) => f.fsPath));
        this.built = true;
        this.changed.fire();
        if (this.pending.size) this.schedule(); // 만드는 동안 온 변경
        else this.removed.clear();
      })();
      this.building = p;
      p.catch(() => {
        if (this.building !== p) return;
        this.building = undefined; // 실패하면 다음에 다시
        this.pending.clear();
        this.removed.clear();
      });
    }
    return this.building;
  }

  /** 모인 감시 이벤트 처리 (한 번에 하나씩) */
  private async flush() {
    if (this.flushing || this.disposed) return;
    this.flushing = true;
    const end = diag.start('mapper XML 감시 처리');
    try {
      while (this.pending.size && !this.disposed) {
        const files = [...this.pending];
        this.pending.clear();
        diag.count('mapper XML 감시 파일', files.length);
        await this.readAll(files);
      }
      if (!this.disposed) this.changed.fire();
    } finally {
      end();
      this.flushing = false;
      // 처리 중에 지워진 기록은 다 썼으므로 비운다 (커지지 않게) — 아직 읽을 것이 남아 있으면 남겨 둔다
      if (!this.pending.size) this.removed.clear();
    }
  }

  /** READ_BATCH 개씩 비동기로 읽는다 */
  private async readAll(files: string[]) {
    for (let i = 0; i < files.length && !this.disposed; i += READ_BATCH) {
      const part = files.slice(i, i + READ_BATCH);
      const got = await Promise.all(part.map(readNamespace));
      part.forEach((f, k) => this.set(f, got[k]));
    }
  }

  private set(file: string, ns: string | undefined) {
    if (this.removed.has(file)) return; // 읽는 사이에 지워짐
    const old = this.byFile.get(file);
    if (old && old !== ns) this.byNs.delete(old);
    if (!ns) {
      this.byFile.delete(file);
      return;
    }
    const prev = this.byNs.get(ns);
    // 같은 파일이 다시 읽혔으면 파싱해 둔 문서는 mtime 으로 다시 확인되므로 그대로 둔다
    this.byNs.set(ns, prev?.file === file ? prev : { file, mtime: -1 });
    this.byFile.set(file, ns);
  }

  private forget(file: string) {
    const ns = this.byFile.get(file);
    if (ns) {
      this.byNs.delete(ns);
      this.byFile.delete(file);
    }
  }

  /** namespace 의 문서. 열려 있는(저장 안 된) 편집기 내용을 우선한다 */
  docFor(namespace: string): MapperDoc | undefined {
    const e = this.byNs.get(namespace);
    if (!e) return undefined;
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === e.file);
    if (open && open.isDirty) return parseMapper(open.getText(), e.file) ?? undefined;
    try {
      const mtime = fs.statSync(e.file).mtimeMs;
      if (!e.doc || e.mtime !== mtime) {
        e.doc = parseMapper(fs.readFileSync(e.file, 'utf8'), e.file) ?? undefined;
        e.mtime = mtime;
      }
      return e.doc;
    } catch {
      return undefined;
    }
  }

  resolver(): FragmentResolver {
    return (ns, id) => {
      const doc = this.docFor(ns);
      const el = doc?.fragments.get(id);
      return doc && el ? { el, doc } : undefined;
    };
  }

  /** namespace + id 로 statement 위치 찾기 (연관 쿼리로 이동할 때) */
  locate(namespace: string, id: string): { file: string; line: number } | undefined {
    const doc = this.docFor(namespace);
    const st = doc?.statements.find((s) => s.id === id);
    return doc && st ? { file: doc.file, line: st.line } : undefined;
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.pending.clear();
    this.watcher.dispose();
    this.changed.dispose();
  }
}
