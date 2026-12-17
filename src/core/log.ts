import * as vscode from 'vscode';

let channel: vscode.OutputChannel | undefined;

/** 출력 패널의 "DevBoost" 채널 — 기능들이 함께 쓴다 (처음 쓸 때 만든다) */
export function devBoostLog(): vscode.OutputChannel {
  return (channel ??= vscode.window.createOutputChannel('DevBoost'));
}
