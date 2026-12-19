import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { rgCwd } from './ripgrep';
import { diag } from '../../../core/diag';
import { inTurn, indexThreadArgs, lowPriority, track } from './rgRun';

/**
 * 프로젝트 심볼 색인. 언어 서버 없이 rg 로 선언 줄만 모아 메모리에 둔다.
 * (vscode 모듈에 의존하지 않아서 단독 테스트가 가능하다)
 *
 * - 클래스·인터페이스·enum (Java·Kotlin·Groovy·Scala·TS·JS)
 * - 메서드·필드 (Java), fun (Kotlin), 함수·메서드 (TS·JS·Vue)
 * - 처음 한 번 워크스페이스 전체를 rg 로 훑고, 이후에는 바뀐 파일만 다시 읽는다
 * - jar 안의 라이브러리 클래스는 없다 (소스가 프로젝트에 없음)
 */

export type ClassKind = 'class' | 'interface' | 'enum';
export type MemberKind = 'method' | 'field' | 'variable';

export interface ClassEntry {
  name: string;
  kind: ClassKind | MemberKind;
  /** 메서드·필드가 들어 있는 클래스 (그 줄보다 앞에 나온 마지막 클래스 선언) */
  container?: string;
  /** 절대 경로 */
  file: string;
  /** 0부터 시작하는 줄 번호 */
  line: number;
  /** 패키지 (Java·Kotlin). 없으면 '' */
  pkg: string;
}

/** 색인할 파일 */
export const CLASS_FILE_GLOBS = ['*.java', '*.kt', '*.groovy', '*.scala', '*.ts', '*.tsx', '*.mts', '*.js', '*.jsx', '*.mjs', '*.vue'];

/** TS·JS·Vue (함수·메서드를 JS 규칙으로 읽는 파일) */
const JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.vue']);

/** 선언 앞에 올 수 있는 수식어 (Java·Kotlin·Scala·TS) */
const MODS =
  'public|protected|private|internal|abstract|final|static|sealed|non-sealed|data|open|inner|annotation|value|strictfp|' +
  'export|default|declare|const|case|implicit|lazy|override|fun|expect|actual|inline';

/**
 * rg 정규식 (Rust 문법). 한 줄에 package 또는 클래스 선언 하나.
 *  $1 = 패키지, $2 = Kotlin `enum class` 의 class, $3 = 종류(class·interface·…), $4 = 이름
 * 줄 맨 앞(공백 뒤)에서 시작하는 선언만 본다 → 주석(`* class Foo`)·문자열 안의 단어는 대부분 걸러진다.
 * `enum class`(Kotlin), `@interface`(어노테이션 정의)도 포함.
 */
export const CLASS_DECL_PATTERN =
  `^\\s*package\\s+([\\w.]+)` +
  `|^\\s*(?:@[\\w.]+(?:\\((?:[^()]|\\([^()]*\\))*\\))?\\s+)*(?:(?:${MODS})\\s+)*(?:enum\\s+(class)|(class|interface|enum|record|@interface|object|trait))\\s+([A-Za-z_$][\\w$]*)`;

/** 어노테이션 하나 (인자 안의 괄호 한 단계까지) */
const ANN1 = `@[\\w.]+(?:\\((?:[^()]|\\([^()]*\\))*\\))?\\s+`;
const ANN = `(?:${ANN1})*`;
/** 수식어와 어노테이션이 섞여도 됨: `public @Nullable String foo(`, `private @Autowired Foo foo;` */
const MODS_ANN = (mods: string) => `(?:(?:${mods})\\s+|${ANN1})*`;
/** Java 타입: 이름 + 제네릭(세 단계까지) + 배열·가변 인자 */
const JTYPE = `([\\w.$]+(?:<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>)?(?:\\[\\])*(?:\\.\\.\\.)?)`;

/**
 * TS·JS·Vue 함수·메서드. Java 규칙보다 앞에 둔다 (`async load() {` 를 Java 메서드 "async load(" 로 읽지 않게).
 * Java·Kotlin 줄에는 맞지 않는 모양이고, 맞더라도 parseClassOutput 이 확장자로 걸러 쓴다.
 *  $6 = function 이름, $7 = const·let·var 이름 = 화살표·function, $8 = 메서드 축약 `name(…) {`, $9 = 객체 속성 `name: function` / `name: () =>`
 * `if (…) {` 같은 문장은 JS_NOT_A_NAME 으로 걸러낸다
 */
const JS_MEMBER_PATTERN =
  `|^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s*([A-Za-z_$][\\w$]*)\\s*[<(]` +
  `|^\\s*(?:export\\s+)?(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*(?::[^=]+)?=>|[A-Za-z_$][\\w$]*\\s*=>)` +
  `|^\\s*(?:(?:public|private|protected|static|async|override|get|set)\\s+)*\\*?([A-Za-z_$][\\w$]*)\\s*(?:<[^>]*>)?\\s*\\([^;]*\\)\\s*(?::\\s*[^{;]+)?\\{\\s*$` +
  `|^\\s*([A-Za-z_$][\\w$]*)\\s*:\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>)` +
  // 최상위 변수 (줄 맨 앞, 들여쓰기 없음 — <script setup>·모듈의 상태. 함수 안 지역 변수는 넣지 않음)
  //  $10 = 이름, $11 = { a, b: c } 구조 분해 안쪽, $12 = [x, y] 구조 분해 안쪽 (한 줄에 닫힌 것만)
  `|^(?:export\\s+)?(?:const|let|var)\\s+(?:([A-Za-z_$][\\w$]*)|\\{([^}]*)\\}|\\[([^\\]]*)\\])\\s*(?::[^=]+)?=`;

/** JS 메서드 축약 규칙에 걸리지만 선언이 아닌 단어 */
const JS_NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'with', 'do', 'else', 'typeof', 'await', 'new', 'super', 'this']);

/**
 * 메서드·필드 정규식 (Java, Kotlin fun, TS·JS·Vue). 클래스 선언 정규식 뒤에 이어 붙인다.
 *  $5 = Kotlin fun 이름, $6~$12 = TS·JS (위), $13·$14 = Java 메서드 반환 타입·이름, $15·$16 = Java 필드 타입·이름
 * - 메서드: [어노테이션][수식어][<T>] 타입 이름( — 이름은 소문자로 시작 (생성자 제외)
 *   `return foo(`, `else if (` 처럼 문장이 걸리는 경우는 타입 자리 단어로 걸러낸다 (parseClassOutput)
 * - 필드: public·protected·private·static 중 하나가 있어야 함 (메서드 안 지역 변수와 구분). 수식어 없는 필드는 놓친다
 * Spring Boot 소스 기준: Java 파서가 찾은 메서드·필드의 99.5% 를 찾음, 무작위 표본에서 잘못 잡힌 줄 없음
 */
export const MEMBER_DECL_PATTERN =
  `|^\\s*${ANN}(?:(?:public|protected|private|internal|open|override|abstract|final|suspend|inline|operator|infix|tailrec|external|actual|expect)\\s+)*fun\\s+(?:<[^>]*>\\s*)?(?:[\\w.]+\\.)?([A-Za-z_]\\w*)\\s*\\(` +
  JS_MEMBER_PATTERN +
  `|^\\s*${MODS_ANN('public|protected|private|static|final|abstract|synchronized|native|default|strictfp')}(?:<(?:[^<>]|<[^<>]*>)*>\\s+)?${MODS_ANN('final')}${JTYPE}\\s+([a-z_$][\\w$]*)\\s*\\(` +
  `|^\\s*${MODS_ANN('final|transient|volatile')}(?:public|protected|private|static)\\s+${MODS_ANN('public|protected|private|static|final|transient|volatile')}${JTYPE}\\s+([A-Za-z_$][\\w$]*)\\s*(?:=|;)`;

/** 메서드 정규식의 "타입" 자리에 오면 선언이 아니라 문장인 단어 */
const NOT_A_TYPE = new Set(['return', 'else', 'new', 'throw', 'case', 'yield', 'await', 'assert', 'do', 'try', 'if', 'for', 'while', 'switch', 'catch', 'synchronized', 'this', 'super', 'package', 'import', 'goto', 'instanceof']);

/** rg 출력 한 줄의 치환 결과 → 탭으로 구분: 패키지, enum-class, 종류, 클래스 이름, Kotlin fun, JS 4칸, Java 메서드 타입·이름, 필드 타입·이름 */
const REPLACE = '$1\t$2\t$3\t$4\t$5\t$6\t$7\t$8\t$9\t${10}\t${11}\t${12}\t${13}\t${14}\t${15}\t${16}';

/**
 * onlyGlobs: 주면 확장자 목록 대신 이 경로들만 읽는다 (저장·생성된 파일 갱신용).
 * 파일을 rg 에 직접 넘기면 .gitignore·숨김 폴더 규칙이 적용되지 않으므로, 루트에서 경로 glob 으로 좁힌다.
 */
/** 메서드·필드를 모으는 파일 (두 번째 단계) */
export const MEMBER_FILE_GLOBS = ['*.java', '*.kt', '*.ts', '*.tsx', '*.mts', '*.js', '*.jsx', '*.mjs', '*.vue'];

/**
 * mode: 'classes' = 클래스 선언만 (모든 대상 확장자, 빠름) / 'all' = 클래스 + 메서드·필드
 * (기본 대상은 Java·Kotlin. onlyGlobs 를 주면 그 경로들)
 */
export function buildClassArgs(roots: string[], excludeGlobs: string[], onlyGlobs?: string[], mode: 'classes' | 'all' = 'all'): string[] {
  const args = [
    '--no-config',
    '--no-heading',
    '--with-filename',
    '--line-number',
    '--null', // 파일 경로 뒤에 \0 (Windows 경로의 ':' 와 구분)
    '--only-matching',
    '--max-filesize',
    '1M',
    '--max-columns',
    '0',
    '-r',
    REPLACE,
  ];
  for (const g of onlyGlobs ?? (mode === 'classes' ? CLASS_FILE_GLOBS : MEMBER_FILE_GLOBS)) args.push('--iglob', g);
  for (const g of excludeGlobs) args.push('--iglob', `!${g}`);
  args.push('-e', mode === 'classes' ? CLASS_DECL_PATTERN : CLASS_DECL_PATTERN + MEMBER_DECL_PATTERN, '--', ...roots);
  return args;
}

function kindOf(word: string): ClassKind {
  if (word === 'interface' || word === '@interface' || word === 'trait') return 'interface';
  if (word === 'enum') return 'enum';
  return 'class'; // class, record, object
}

/**
 * rg 출력을 파일별 클래스 목록으로. rg 는 한 파일의 결과를 이어서 내보내므로
 * 같은 파일 안에서 앞에 나온 package 줄을 그 뒤 선언들의 패키지로 쓴다.
 */
/**
 * 문자열을 원본(rg 출력 전체)과 떼어 내고 같은 값은 하나로 공유한다.
 * split·slice 로 잘라 낸 문자열은 V8 안에서 원본 문자열 전체를 붙잡고 있어서, 그대로 두면 rg 출력(수십 MB)이 메모리에 남는다.
 */
function makeInterner() {
  const pool = new Map<string, string>();
  return (v: string): string => {
    let hit = pool.get(v);
    if (hit === undefined) {
      hit = v.length < 13 ? v : Buffer.from(v, 'utf8').toString('utf8'); // 12자 이하는 V8 이 원래 복사해서 만듦
      if (hit !== v) hit = v; // 내용이 달라지는 경우(짝 없는 서로게이트)는 원본
      pool.set(hit, hit);
    }
    return hit;
  };
}

/**
 * rg 출력을 받는 대로 줄 단위로 읽어 파일별 항목으로 만든다.
 * 출력 전체(수십 MB)를 모았다가 split 하면 같은 내용이 메모리에 2~3벌 생기므로, 조각이 올 때마다 줄을 처리하고 버린다.
 * 여러 번의 rg 실행(부분 갱신)을 한 파서로 이어 받을 수 있다 — 실행이 끝날 때마다 endRun()
 */
export class ClassOutputParser {
  readonly byFile = new Map<string, ClassEntry[]>();
  private readonly intern = makeInterner();
  private readonly pkgOf = new Map<string, string>();
  /** 파일별 마지막으로 나온 클래스 (메서드·필드의 소속) */
  private readonly classOf = new Map<string, string>();
  private lastRaw = '';
  private file = '';
  /** 아직 줄바꿈이 오지 않은 마지막 조각 */
  private rest = '';

  /** rg 출력 조각 */
  push(chunk: string) {
    const s = this.rest ? this.rest + chunk : chunk;
    let start = 0;
    let nl: number;
    while ((nl = s.indexOf('\n', start)) >= 0) {
      this.line(s.slice(start, nl));
      start = nl + 1;
    }
    this.rest = start < s.length ? s.slice(start) : '';
  }

  /** rg 한 번이 끝났을 때 (줄바꿈 없이 끝난 마지막 줄) */
  endRun() {
    if (this.rest) this.line(this.rest);
    this.rest = '';
  }

  private line(raw: string) {
    const { intern, pkgOf, classOf, byFile } = this;
    const z = raw.indexOf('\0');
    if (z < 0) return;
    // 키는 path.normalize: 감시자(fsPath)가 주는 경로와 구분자를 맞춘다 (Windows 에서 rg 가 '/' 를 섞어 낼 수 있음).
    // 한 파일의 줄은 이어서 나오므로 경로 문자열은 파일마다 하나만 만든다 (메서드가 수십만 개일 때 메모리)
    const rawFile = raw.slice(0, z);
    if (rawFile !== this.lastRaw) {
      this.lastRaw = rawFile;
      this.file = intern(path.normalize(rawFile));
    }
    const file = this.file;
    const rest = raw.slice(z + 1).replace(/\r$/, '');
    const colon = rest.indexOf(':');
    if (colon < 0) return;
    const line = Number(rest.slice(0, colon)) - 1;
    const [pkg, enumClass, word, name, kfun, jsFn, jsVar, jsMethod, jsProp, topVar, topObj, topArr, mtype, mname, , fname] = rest.slice(colon + 1).split('\t');
    if (pkg) {
      if (pkg !== 'object') pkgOf.set(file, intern(pkg)); // Scala `package object util` 은 패키지 선언이 아님
      return;
    }
    let entry: ClassEntry | undefined;
    if (name) {
      const n = intern(name);
      classOf.set(file, n);
      entry = { name: n, kind: enumClass ? 'enum' : kindOf(word), file, line, pkg: pkgOf.get(file) ?? '' };
    } else {
      const ext = path.extname(file).toLowerCase();
      // 규칙과 확장자가 맞는 것만 (Java 줄의 JS 모양, JS 줄의 Java 모양은 버림)
      const isJs = JS_EXTS.has(ext);
      const js = isJs ? jsFn || jsVar || jsProp || (jsMethod && !JS_NOT_A_NAME.has(jsMethod) ? jsMethod : '') : '';
      // 최상위 변수: 이름 하나 또는 구조 분해의 이름들
      const vars = isJs && !js ? (topVar ? [topVar] : destructuredNames(topObj || topArr || '')) : [];
      if (vars.length) {
        const container = classOf.get(file) ?? intern(path.basename(file, path.extname(file)));
        const list = byFile.get(file) ?? [];
        for (const v of vars) list.push({ name: intern(v), kind: 'variable', container, file, line, pkg: pkgOf.get(file) ?? '' });
        byFile.set(file, list);
        return;
      }
      const member: [string, MemberKind] | undefined =
        js ? [js, 'method']
        : kfun && ext === '.kt' ? [kfun, 'method']
        : mname && ext === '.java' && !NOT_A_TYPE.has(mtype) ? [mname, 'method']
        : fname && ext === '.java' ? [fname, 'field']
        : undefined;
      if (member) {
        // 소속: 앞에 나온 클래스. 없으면(JS 함수·Vue 컴포넌트) 파일 이름
        const container = classOf.get(file) ?? (JS_EXTS.has(ext) ? intern(path.basename(file, path.extname(file))) : undefined);
        entry = { name: intern(member[0]), kind: member[1], container, file, line, pkg: pkgOf.get(file) ?? '' };
      }
    }
    if (!entry) return;
    const list = byFile.get(file) ?? [];
    list.push(entry);
    byFile.set(file, list);
  }
}

/** rg 출력 전체 → 파일별 항목 (테스트 · 작은 출력용) */
export function parseClassOutput(out: string): Map<string, ClassEntry[]> {
  const p = new ClassOutputParser();
  p.push(out);
  p.endRun();
  return p.byFile;
}

/** 구조 분해 안쪽 → 변수 이름들. `a, b: c, d = 1, ...rest` → a, c, d, rest (안쪽에 또 {} [] 가 있으면 그 부분은 건너뜀) */
export function destructuredNames(inner: string): string[] {
  const out: string[] = [];
  for (const raw of inner.split(',')) {
    let p = raw.trim().replace(/^\.\.\./, '');
    if (!p) continue;
    const colon = p.indexOf(':');
    if (colon >= 0) p = p.slice(colon + 1).trim();
    p = p.replace(/\s*=.*$/, '').trim();
    if (/^[A-Za-z_$][\w$]*$/.test(p)) out.push(p);
  }
  return out;
}

/**
 * rg 를 돌려 출력을 parser 에 흘려 넣는다. isStale() 이 true 가 되면 끊고 false (끝까지 읽었으면 true).
 * 색인용 rg 는 한 번에 하나씩, 스레드 수를 제한해서, 창이 포커스일 때 (컴퓨터를 독차지하지 않게)
 */
function runRg(rgPath: string, args: string[], parser: ClassOutputParser, isStale?: () => boolean, cwd?: string): Promise<boolean> {
  return inTurn(() => {
    if (isStale?.()) return Promise.resolve(false); // 차례를 기다리는 동안 필요 없어짐
    const end = diag.start('rg 실행 (클래스 색인)');
    return runRgRaw(rgPath, [...indexThreadArgs(), ...args], parser, isStale, cwd).finally(end);
  });
}

/** 쓸모없어졌는지 확인하는 간격 */
const STALE_CHECK_MS = 50;

function runRgRaw(rgPath: string, args: string[], parser: ClassOutputParser, isStale?: () => boolean, cwd?: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const child = track(spawn(rgPath, args, { stdio: ['ignore', 'pipe', 'ignore'], cwd, windowsHide: true }));
    lowPriority(child);
    let done = false;
    const stop = () => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      child.kill();
      diag.count('색인 rg 중단 (필요 없어짐)');
      resolve(false);
    };
    const timer = isStale ? setInterval(() => isStale() && stop(), STALE_CHECK_MS) : undefined;
    let got = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      got = true;
      if (!done) parser.push(c);
    });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      reject(e);
    });
    child.on('close', (code, signal) => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      if (isStale?.()) {
        resolve(false); // 끊긴 이유가 "필요 없어짐" (기능 끔 · 새 색인) — 받은 것을 쓰지 않는다
        return;
      }
      // 0=찾음, 1=없음, 2=일부 파일 읽기 실패 → 모두 받은 만큼 쓴다.
      // 그 밖(백신 · 메모리 부족 등으로 밖에서 끊김)은 일부만 받은 것이므로 실패 → 다음에 다시 만든다.
      // Windows 에서 밖에서 끊으면 signal 없이 1 로 끝난다 — rg 는 하나라도 찾으면 0 이므로 "1 인데 출력이 있음" 은 끊긴 것
      if (signal || (code !== null && code > 2) || (code === 1 && got)) {
        diag.note(`색인 rg 가 도중에 끝남 (${signal ?? code}) — 결과를 버리고 다음에 다시 만듦`);
        reject(new Error(`rg 가 도중에 끝남 (${signal ?? code})`));
        return;
      }
      parser.endRun();
      resolve(true);
    });
  });
}

/** glob 특수문자를 글자 그대로 맞도록 감싼다 */
function escapeGlob(p: string): string {
  return p.replace(/[[\]{}*?!]/g, (c) => `[${c}]`);
}

const hasClassExt = (f: string) => CLASS_FILE_GLOBS.some((g) => f.toLowerCase().endsWith(g.slice(1)));

export class ClassIndex {
  private byFile = new Map<string, ClassEntry[]>();
  private all: ClassEntry[] | undefined;
  private classList: ClassEntry[] | undefined;
  private memberList: ClassEntry[] | undefined;
  private building: Promise<void> | undefined;
  /** 메서드·필드(두 번째 단계)를 다 모았는지 */
  membersReady = false;
  /** 두 번째 단계가 도는 동안 따로 갱신된 파일 (두 번째 단계 결과로 덮어쓰지 않게) */
  private touchedDuringMembers = new Set<string>();
  /** 지운 파일·폴더 → 지운 시각. 그 전에 시작한 rg 결과가 지운 파일을 되살리지 않게 */
  private deleted = new Map<string, number>();
  /** 메서드·필드 단계가 끝나면(성공·실패 모두) 풀리는 Promise */
  private membersDone: Promise<void> = Promise.resolve();
  private resolveMembers: (() => void) | undefined;
  private key = '';
  private roots: string[] = [];
  private excludes: string[] = [];
  /** 전체 색인 번호. 갱신 중에 전체 색인이 새로 시작되면 그 갱신 결과는 버린다 */
  private buildId = 0;
  /** 저장·생성으로 다시 읽을 경로 (파일 또는 폴더). BATCH_MS 동안 모아 rg 한 번으로 처리 */
  private pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 예약을 처음 건 시각 (몰려드는 변경을 기다리되 MAX_WAIT_MS 를 넘기지 않으려고) */
  private firstAt = 0;
  private flushing: Promise<void> | undefined;
  /** 전체 색인을 마쳤는지 */
  ready = false;
  /** 마지막 전체 색인에 걸린 시간 (속도 기록용) */
  lastBuildMs = 0;
  /** 메서드·필드 단계에 걸린 시간 */
  lastMembersMs = 0;
  /** 기록용 (출력 패널) */
  onLog: ((msg: string) => void) | undefined;
  /** 무엇이 바뀌었는지 모를 때(감시 이벤트가 넘침) 잠잠해진 뒤 전체를 다시 만든다 */
  private rebuildWanted = false;
  private disposed = false;

  static BATCH_MS = 300;
  /** 모인 경로가 이보다 많으면 몰려드는 변경(git pull · checkout)으로 보고, 잠잠해질 때까지 기다린다 */
  static BURST = 20;
  /** 몰려드는 변경이 이만큼 멈추면 처리한다 */
  static QUIET_MS = 2000;
  /** 변경이 끊이지 않아도 이만큼 지나면 처리한다 */
  static MAX_WAIT_MS = 30000;
  /** 한 번에 바뀐 경로가 이보다 많으면 (git checkout 등) 전체를 다시 만든다 */
  static MAX_BATCH = 200;
  /** 바뀐 경로가 파일인지 폴더인지 한 번에 확인하는 개수 */
  static STAT_BATCH = 64;

  constructor(private readonly rgPath: string) {}

  /**
   * 색인이 준비될 때까지 기다린다. 루트·제외 설정이 바뀌었으면 새로 만든다.
   * 만드는 중에 다시 불려도 rg 는 한 번만 돈다.
   */
  ensure(roots: string[], excludeGlobs: string[]): Promise<void> {
    const key = JSON.stringify([roots, excludeGlobs]);
    if (key !== this.key) {
      this.key = key;
      this.roots = roots;
      this.excludes = excludeGlobs;
      this.ready = false;
      this.membersReady = false;
      this.resolveMembers?.();
      this.membersDone = new Promise<void>((r) => (this.resolveMembers = r));
      const id = ++this.buildId;
      const started = Date.now();
      // 1단계: 클래스 선언만 (빠름) → 클래스 검색은 이것으로 바로 시작
      // 그사이 설정이 또 바뀌거나 기능이 꺼지면 돌던 rg 를 끊는다 (끝까지 돌며 CPU 를 쓰지 않게)
      const parser = new ClassOutputParser();
      const p: Promise<void> = runRg(this.rgPath, buildClassArgs(roots, excludeGlobs, undefined, 'classes'), parser, () => this.isStale(id), rgCwd(roots)).then((ok) => {
        if (!ok || this.buildId !== id) return;
        this.byFile = parser.byFile;
        for (const f of [...this.byFile.keys()]) if (this.deletedSince(f, started)) this.byFile.delete(f);
        this.all = undefined;
        this.ready = true;
        this.lastBuildMs = Date.now() - started;
        diag.time('클래스 색인 전체 만들기', this.lastBuildMs);
        diag.note(`클래스 색인 전체 만들기 끝 — 파일 ${this.byFile.size}개 ${this.lastBuildMs}ms (메서드·필드는 이어서)`);
        this.onLog?.(`[색인] 클래스 ${this.byFile.size}개 파일 ${this.lastBuildMs}ms → 메서드·필드 이어서`);
        if (this.pending.size || this.rebuildWanted) this.schedule(); // 만드는 동안 바뀐 파일
        this.buildMembers(id);
      });
      this.building = p;
      p.catch(() => {
        if (this.buildId === id) {
          this.key = ''; // 실패하면 다음에 다시 시도
          this.resolveMembers?.();
        }
      });
    }
    return this.building!;
  }

  /** 이 번호의 전체 색인이 쓸모없어졌는가 (설정이 바뀌어 새로 시작됨 · 기능 꺼짐) */
  private isStale(id: number): boolean {
    return this.disposed || this.buildId !== id;
  }

  /** 메서드·필드 단계가 끝날 때 (이미 끝났으면 바로) */
  whenMembersDone(): Promise<void> {
    return this.membersDone;
  }

  /** f(또는 그 위 폴더)가 time 이후에 지워졌는가 */
  private deletedSince(f: string, time: number): boolean {
    if (!this.deleted.size) return false;
    for (let p = f; ; ) {
      const t = this.deleted.get(p);
      if (t !== undefined && t >= time) return true;
      const parent = path.dirname(p);
      if (parent === p) return false;
      p = parent;
    }
  }

  /** 2단계: Java·Kotlin 메서드·필드. 끝나면 그 파일들의 항목을 (클래스 포함) 통째로 바꾼다 */
  private buildMembers(id: number) {
    this.touchedDuringMembers.clear();
    const started = Date.now();
    const parser = new ClassOutputParser();
    runRg(this.rgPath, buildClassArgs(this.roots, this.excludes, undefined, 'all'), parser, () => this.isStale(id), rgCwd(this.roots))
      .then((ok) => {
        if (!ok || this.buildId !== id) return;
        for (const [f, list] of parser.byFile) {
          if (!this.touchedDuringMembers.has(f) && !this.deletedSince(f, started)) this.byFile.set(f, list);
        }
        this.all = undefined;
        this.membersReady = true;
        this.lastMembersMs = Date.now() - started;
        this.onLog?.(`[색인] 메서드·필드 포함 ${this.entries().length}개 ${this.lastMembersMs}ms`);
      })
      .catch((e) => this.onLog?.(`[경고] 메서드·필드 색인 실패 (클래스만으로 계속): ${e}`)) // 실패하면 클래스만으로 계속 (다음 전체 색인 때 다시)
      .finally(() => {
        if (this.buildId === id) this.resolveMembers?.();
      });
  }

  /**
   * 파일·폴더가 저장·생성되면 다시 읽도록 예약한다. 폴더(이름 변경·이동)면 그 아래 전체.
   * 짧은 시간에 몰린 변경은 모아서 rg 한 번으로 처리한다.
   */
  queueUpdate(p: string) {
    this.pending.add(path.normalize(p));
    this.schedule();
  }

  /**
   * 몇 개 안 되는 변경(저장)은 BATCH_MS 뒤에 처리한다.
   * 많이 몰려들면(git pull · checkout 은 파일을 여러 번에 나눠 쓴다) 잠잠해질 때까지 미뤄, 전체 다시 만들기가 한 번만 일어나게 한다
   */
  private schedule() {
    if (this.disposed) return;
    const burst = this.pending.size > ClassIndex.BURST || this.rebuildWanted;
    if (this.timer) {
      if (!burst) return;
      clearTimeout(this.timer);
    }
    const now = Date.now();
    if (!this.firstAt) this.firstAt = now;
    const wait = burst ? Math.max(0, Math.min(ClassIndex.QUIET_MS, this.firstAt + ClassIndex.MAX_WAIT_MS - now)) : ClassIndex.BATCH_MS;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.firstAt = 0;
      // 부분 갱신이 실패하면(rg 가 끊김 등) 모아 둔 경로는 이미 비워졌으므로 전체를 다시 만들어 맞춘다
      this.flush().catch((e) => {
        diag.note(`클래스 색인 부분 갱신 실패 → 전체 다시 만듦: ${e}`);
        this.requestRebuild();
      });
    }, wait);
  }

  /** 예약된 갱신을 처리한다 (테스트에서 직접 부를 수 있음). 처리가 겹치지 않게 차례로 */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing.catch(() => undefined);
    if (this.disposed || !this.ready || (!this.pending.size && !this.rebuildWanted)) return; // 전체 색인이 끝나면 다시 예약된다
    const p = this.flushPending();
    this.flushing = p;
    try {
      await p;
    } finally {
      this.flushing = undefined;
    }
  }

  private async flushPending(): Promise<void> {
    if (this.rebuildWanted) {
      this.rebuildWanted = false;
      this.pending.clear();
      diag.note('파일 변경을 다 따라가지 못함 → 클래스 색인 전체 다시 만듦');
      this.onLog?.('[색인] 파일 변경이 너무 많아 → 전체 다시 만듦');
      this.key = '';
      await this.ensure(this.roots, this.excludes).catch(() => undefined);
      return;
    }
    const paths = [...this.pending];
    this.pending.clear();
    const started = Date.now();
    // 색인과 관계있는 경로만 센다: 색인에 있는 파일, 색인 대상 확장자, 확장자 없는 경로(폴더일 수 있음).
    // .class·로그처럼 색인하지 않는 파일이 한꺼번에 바뀌었다고 전체를 다시 만들지 않게
    const relevant = paths.filter((p) => this.byFile.has(p) || hasClassExt(p) || !path.extname(p));
    if (relevant.length > ClassIndex.MAX_BATCH) {
      diag.note(`바뀐 소스·폴더 ${relevant.length}개 (받은 경로 ${paths.length}개) → 클래스 색인 전체 다시 만듦`);
      this.onLog?.(`[색인] 바뀐 소스·폴더 ${relevant.length}개 (예: ${relevant[0]}) → 전체 다시 만듦`);
      this.key = '';
      await this.ensure(this.roots, this.excludes).catch(() => undefined);
      return;
    }
    // rg 는 경로 glob 을 실행 폴더(cwd) 기준으로 맞추므로 루트별로 cwd 를 루트로 두고 돌린다
    const globsByRoot = new Map<string, string[]>();
    const files: string[] = [];
    const dirs: string[] = [];
    // 이미 색인에 있는 파일(저장)은 .gitignore·제외 판정이 끝난 파일이므로 rg 에 직접 넘긴다 (트리를 훑지 않음)
    const known: string[] = [];
    // 폴더인지는 실제로 확인 (이름에 점이 있는 폴더 v1.2, 확장자 없는 파일 Dockerfile 구분).
    // 색인 대상이 아닌 파일이 수천 개 섞여 와도 같이 바뀐 소스가 늦게 반영되지 않게, 하나씩 기다리지 않고 묶어서 확인한다
    const unknown = paths.filter((p) => !this.byFile.has(p));
    const stats = new Map<string, fs.Stats | undefined>();
    for (let i = 0; i < unknown.length; i += ClassIndex.STAT_BATCH) {
      const part = unknown.slice(i, i + ClassIndex.STAT_BATCH);
      const got = await Promise.all(part.map((p) => fs.promises.stat(p).catch(() => undefined)));
      part.forEach((p, k) => stats.set(p, got[k]));
    }
    for (const p of paths) {
      if (this.byFile.has(p)) {
        known.push(p);
        continue;
      }
      const st = stats.get(p);
      if (!st) continue; // 그사이 지워짐 (삭제 이벤트가 따로 처리)
      const isDir = st.isDirectory();
      if (!isDir && !hasClassExt(p)) continue;
      const root = this.roots.find((r) => {
        const rel = path.relative(r, p);
        return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
      });
      if (!root) continue;
      const rel = escapeGlob(path.relative(root, p).split(path.sep).join('/'));
      const globs = globsByRoot.get(root) ?? [];
      if (isDir) {
        // 폴더 생성·이름 변경·이동·복사: 그 아래 전체
        dirs.push(p);
        for (const g of CLASS_FILE_GLOBS) globs.push(`/${rel}/**/${g}`);
      } else {
        files.push(p);
        globs.push(`/${rel}`);
      }
      globsByRoot.set(root, globs);
    }
    if (!globsByRoot.size && !known.length) return;
    const id = this.buildId;
    // 여러 번 돌려도 한 파서로 받는다 (실행마다 endRun)
    const parser = new ClassOutputParser();
    const stale = () => this.isStale(id);
    if (known.length) {
      // 경로를 직접 넘기면 glob 필터가 적용되지 않으므로 onlyGlobs 없이 (확장자는 이미 맞는 파일들)
      const args = buildClassArgs(known, [], ['*'], 'all');
      if (!(await runRg(this.rgPath, args, parser, stale))) return;
    }
    for (const [root, globs] of globsByRoot) {
      if (!(await runRg(this.rgPath, buildClassArgs([root], this.excludes, globs, 'all'), parser, stale, root))) return;
    }
    if (this.buildId !== id || !this.ready) return; // 그사이 전체 색인이 다시 시작됨
    const found = parser.byFile;
    for (const f of [...files, ...known]) {
      this.byFile.delete(f);
      this.touchedDuringMembers.add(f);
    }
    for (const d of dirs) this.dropUnder(d);
    for (const [f, list] of found) {
      if (this.deletedSince(f, started)) continue; // rg 가 읽은 뒤에 지워진 파일
      this.byFile.set(f, list);
      this.touchedDuringMembers.add(f);
    }
    this.all = undefined;
    diag.time('클래스 색인 부분 갱신', Date.now() - started);
    diag.count('클래스 색인 부분 갱신 경로', known.length + files.length + dirs.length);
    // 실제로 다시 읽은 것만 적는다 (색인 대상이 아닌 파일은 빼고)
    this.onLog?.(`[색인] 갱신 ${[...known, ...files, ...dirs].map((p) => path.basename(p)).join(', ')} ${Date.now() - started}ms`);
  }

  removeFile(file: string) {
    file = path.normalize(file);
    const now = Date.now();
    this.deleted.set(file, now);
    // 오래된 기록은 정리 (진행 중인 rg 보다 오래된 것만 의미 있음)
    if (this.deleted.size > 1000) for (const [k, t] of this.deleted) if (now - t > 10 * 60 * 1000) this.deleted.delete(k);
    if (this.byFile.delete(file)) this.all = undefined;
    // 폴더가 지워진 경우: 그 아래 파일들
    this.dropUnder(file);
  }

  private dropUnder(dir: string) {
    const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
    for (const f of [...this.byFile.keys()]) {
      if (f.startsWith(prefix)) {
        this.byFile.delete(f);
        this.all = undefined;
      }
    }
  }

  /** 다음 검색 때 전체를 다시 만든다 (설정 변경 등) */
  reset() {
    this.key = '';
    this.ready = false;
  }

  /**
   * 무엇이 바뀌었는지 모를 때 (파일 감시 이벤트가 넘쳐 버려짐) — 잠잠해진 뒤 전체를 다시 만든다.
   * 아직 한 번도 만들지 않았으면 할 일 없음 (처음 쓸 때 새로 만든다)
   */
  requestRebuild() {
    if (!this.key || this.disposed) return;
    this.rebuildWanted = true;
    this.schedule();
  }

  /** 기능을 끌 때: 예약을 지우고 돌던 rg 를 끊는다 */
  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.resolveMembers?.();
  }

  /** 이 파일의 이 이름 클래스가 색인에 있는가 */
  /** 한 파일의 항목 (줄 순서) */
  fileEntries(file: string): ClassEntry[] {
    return this.byFile.get(path.normalize(file)) ?? [];
  }

  has(file: string, name: string): boolean {
    return (this.byFile.get(path.normalize(file)) ?? []).some((e) => e.name === name);
  }

  /** 이 파일의 이 이름 심볼(클래스·메서드·필드)이 색인에 있는가 */
  hasSymbol(file: string, name: string): boolean {
    return (this.byFile.get(path.normalize(file)) ?? []).some((e) => e.name === name);
  }

  /** 클래스·메서드·필드 전부 */
  entries(): ClassEntry[] {
    if (!this.all) {
      this.all = [];
      this.classList = [];
      this.memberList = [];
      for (const list of this.byFile.values()) {
        for (const e of list) {
          this.all.push(e);
          if (e.kind === 'method' || e.kind === 'field' || e.kind === 'variable') this.memberList.push(e);
          else this.classList.push(e);
        }
      }
    }
    return this.all;
  }

  /** 메서드·필드만 */
  members(): ClassEntry[] {
    this.entries();
    return this.memberList!;
  }

  /** 클래스·인터페이스·enum 만 */
  classes(): ClassEntry[] {
    this.entries();
    return this.classList!;
  }
}
