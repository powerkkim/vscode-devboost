import * as vscode from 'vscode';
import { diag } from './diag';
import { devBoostLog } from './log';

/**
 * 진단 기록의 VS Code 쪽: 설정 `devBoost.diagnostics.enabled`, 켜기/끄기 · 보고서 명령, 켜져 있는 동안의 상태바 표시.
 * 기능 스위치와 관계없이 늘 등록한다 (어느 기능이 느린지 모를 때 쓰는 것이므로).
 * 꺼져 있으면 타이머도 출력도 없다 — 횟수만 센다 (core/diag.ts).
 */
export function startDiagnostics(context: vscode.ExtensionContext, runningFeatures: () => string[]): vscode.Disposable[] {
  const conf = () => vscode.workspace.getConfiguration('devBoost.diagnostics');
  diag.setSink((line) => devBoostLog().appendLine(line));

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 89);
  status.name = 'DevBoost 진단 기록';
  status.text = '$(pulse) 진단 기록 중';
  status.tooltip = 'DevBoost 진단 기록이 켜져 있습니다 — 누르면 보고서를 엽니다. 끄기: 명령 "DevBoost: 진단 기록 켜기 / 끄기"';
  status.command = 'devBoost.diag.report';

  const apply = () => {
    const on = conf().get<boolean>('enabled', false);
    diag.setEnabled(on);
    if (on) status.show();
    else status.hide();
  };
  apply();

  const toggle = async () => {
    const on = !conf().get<boolean>('enabled', false);
    const where = conf().inspect('enabled')?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await conf().update('enabled', on, where);
    apply();
    if (on) {
      devBoostLog().show(true);
      void vscode.window.showInformationMessage('DevBoost 진단 기록을 켰습니다. 느려지는 일(예: git pull)을 한 뒤 상태바 "진단 기록 중" 을 눌러 보고서를 여세요.');
    } else void vscode.window.showInformationMessage('DevBoost 진단 기록을 껐습니다.');
  };

  const report = async () => {
    const version = String((context.extension?.packageJSON as { version?: string } | undefined)?.version ?? '');
    const others = vscode.extensions.all.filter((e) => e.isActive && !e.id.startsWith('vscode.') && e.id !== context.extension?.id).map((e) => e.id);
    const text = diag.report([
      `DevBoost ${version} · VS Code ${vscode.version}`,
      `켜진 기능: ${runningFeatures().join(', ') || '없음'}`,
      `작업 폴더 ${vscode.workspace.workspaceFolders?.length ?? 0}개`,
      `켜져 있는 다른 확장 ${others.length}개: ${others.join(', ')}`,
    ]);
    const doc = await vscode.workspace.openTextDocument({ content: text, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
  };

  return [
    status,
    vscode.commands.registerCommand('devBoost.diag.toggle', toggle),
    vscode.commands.registerCommand('devBoost.diag.report', report),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('devBoost.diagnostics') && apply()),
    { dispose: () => (diag.setEnabled(false), diag.setSink(undefined)) },
  ];
}
