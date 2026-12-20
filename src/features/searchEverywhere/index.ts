import * as vscode from 'vscode';
import { Feature } from '../../core/feature';
import { SearchService, TabId } from './search/searchService';
import { SearchEverywherePanel } from './ui/webviewPanel';
import { SearchEverywhereView, PANEL_VIEW_ID } from './ui/panelView';
import { openQuickPick } from './ui/quickPick';

/**
 * 시작 후 색인을 미리 만들기까지 기다리는 시간.
 * VS Code 를 켠 직후에는 Java 언어 서버 · Volar · Git 등이 한꺼번에 시작하므로 그 구간을 피한다 (2초 → 8초).
 * 그 전에 검색하면 그때 바로 만든다. 창이 포커스가 아니면 포커스가 올 때까지(최대 2분) 미룬다 (rgRun 의 setBackgroundGate)
 */
const WARM_UP_DELAY_MS = 8000;

/**
 * Search Everywhere 기능.
 * start()가 돌려준 Disposable들을 dispose하면 커맨드 등록·파일 감시가 모두 해제된다 (기능 OFF).
 */
export const searchEverywhere: Feature = {
  id: 'searchEverywhere',
  name: 'Search Everywhere',
  switches: ['searchEverywhere.enabled'],
  start(context) {
    const service = new SearchService(context);
    const panelView = new SearchEverywhereView(context, service);
    // 색인을 처음 열 때 만들면 첫 검색이 그만큼 기다린다 → 시작 작업이 몰리는 구간이 지난 뒤 뒤에서 미리 만든다
    const warmTimer = setTimeout(() => service.warmUp(), WARM_UP_DELAY_MS);

    // 왼쪽 Activity Bar 아이콘은 ui 설정이 'panel'일 때만. 설정이 바뀌면 즉시 반영되도록 context key로 관리
    const uiSetting = () => vscode.workspace.getConfiguration('devBoost.searchEverywhere').get<string>('ui', 'popup');
    const syncContext = () =>
      void vscode.commands.executeCommand('setContext', 'devBoost.searchEverywhere.panelUi', uiSetting() === 'panel');
    syncContext();
    const configWatcher = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('devBoost.searchEverywhere.ui')) {
        syncContext();
      }
    });
    const cmd = (command: string, tab: TabId) =>
      vscode.commands.registerCommand(`devBoost.searchEverywhere.${command}`, () => {
        // 설정 devBoost.searchEverywhere.ui:
        //   "popup"(기본: 에디터 탭) | "panel"(Activity Bar 사이드바) | "window"(별도 창) | "quickPick"(VS Code 기본 목록)
        const ui = uiSetting();
        if (ui === 'quickPick') {
          openQuickPick(service, tab);
        } else if (ui === 'popup' || ui === 'window') {
          SearchEverywherePanel.show(context, service, tab, ui);
        } else {
          void panelView.show(tab);
        }
      });
    return [
      { dispose: () => clearTimeout(warmTimer) },
      configWatcher,
      { dispose: () => void vscode.commands.executeCommand('setContext', 'devBoost.searchEverywhere.panelUi', false) },
      vscode.window.registerWebviewViewProvider(PANEL_VIEW_ID, panelView, {
        webviewOptions: { retainContextWhenHidden: true }, // 접었다 펴도 화면을 다시 만들지 않음 (빠름)
      }),
      cmd('open', 'all'),
      cmd('classes', 'classes'),
      cmd('files', 'files'),
      cmd('symbols', 'symbols'),
      cmd('text', 'text'),
      service,
    ];
  },
};
