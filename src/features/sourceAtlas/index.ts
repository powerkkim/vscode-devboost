import * as vscode from 'vscode';
import * as path from 'path';
import { Feature } from '../../core/feature';
import { atlasOptions, loadPipeline, killAtlasProbes } from './lazy';
import { AtlasPanel } from './ui/atlasPanel';

/**
 * Source Atlas — 열려 있는 .vue 파일을 루트로 컴포넌트·composable·store·API 관계를 분석한다.
 * open: 분석 결과를 Atlas 화면(Webview)으로 보여 줌 / dump: 분석 결과 JSON 을 출력 패널에 덤프.
 */
export const sourceAtlas: Feature = {
  id: 'sourceAtlas',
  name: 'Source Atlas',
  switches: ['sourceAtlas.enabled'],
  start(context) {
    const output = vscode.window.createOutputChannel('DevBoost Atlas');
    const dump = vscode.commands.registerCommand('devBoost.sourceAtlas.dump', async () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!doc || !doc.fileName.endsWith('.vue')) {
        void vscode.window.showWarningMessage('Source Atlas: 분석할 .vue 파일을 먼저 열어 주세요.');
        return;
      }
      const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (!folder) {
        void vscode.window.showWarningMessage('Source Atlas: 워크스페이스 폴더 안의 파일만 분석할 수 있습니다.');
        return;
      }
      const started = Date.now();
      try {
        // 단계 사이마다 양보하고 Vite 설정은 자식 프로세스를 기다리며 읽는 비동기 실행 (확장 호스트를 오래 막지 않게)
        const { analyzeSourceAsync } = await loadPipeline();
        const result = await analyzeSourceAsync(doc.fileName, atlasOptions(folder.uri.fsPath, true));
        if (!result) return;
        const { graph, notes } = result;
        output.clear();
        notes.forEach((n) => output.appendLine(`// ${n}`));
        output.appendLine(`// ${path.basename(doc.fileName)} — 노드 ${graph.nodes.length}, 엣지 ${graph.edges.length}, ${Date.now() - started}ms`);
        output.appendLine(JSON.stringify(graph, null, 2));
        output.show(true);
      } catch (e) {
        void vscode.window.showErrorMessage(`Source Atlas 분석 실패: ${(e as Error).message}`);
      }
    });
    const open = vscode.commands.registerCommand('devBoost.sourceAtlas.open', () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (!doc || !doc.fileName.endsWith('.vue')) {
        void vscode.window.showWarningMessage('Source Atlas: 분석할 .vue 파일을 먼저 열어 주세요.');
        return;
      }
      const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
      if (!folder) {
        void vscode.window.showWarningMessage('Source Atlas: 워크스페이스 폴더 안의 파일만 분석할 수 있습니다.');
        return;
      }
      AtlasPanel.show(context, doc.fileName, folder.uri.fsPath);
    });
    // 기능을 끄면 돌던 Vite 설정 읽기(자식 node)도 끝낸다
    return [output, dump, open, { dispose: killAtlasProbes }];
  },
};
