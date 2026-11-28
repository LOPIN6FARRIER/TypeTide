import * as vscode from 'vscode';
import type { Source } from './config';
import type { Engine, Status } from './engine';
import { summarizeDiff } from './core/diff';

const LABEL: Record<Status, string> = {
	synced: '$(check) up to date',
	changed: '$(warning) API changed',
	pending: '$(circle-outline) not generated yet',
	error: '$(error) error',
	busy: '$(sync~spin) working…',
};

export class StatusBar implements vscode.Disposable {
	private readonly item = vscode.window.createStatusBarItem('typetide.status', vscode.StatusBarAlignment.Right, 100);

	constructor(private readonly engine: Engine) {
		this.item.name = 'TypeTide';
		this.item.command = 'typetide.syncAll';
	}

	dispose(): void {
		this.item.dispose();
	}

	render(sources: Source[]): void {
		if (sources.length === 0) {
			this.item.hide();
			return;
		}
		const states = sources.map((s) => ({ source: s, state: this.engine.state(s) }));
		const count = (status: Status) => states.filter((x) => x.state.status === status).length;
		const toUpdate = count('changed') + count('pending');

		if (count('busy')) {
			this.item.text = '$(sync~spin) TypeTide';
		} else if (count('error')) {
			this.item.text = `$(error) TypeTide`;
		} else if (toUpdate) {
			this.item.text = `$(warning) TypeTide: ${toUpdate} to update`;
		} else {
			this.item.text = '$(check) TypeTide';
		}
		this.item.backgroundColor = count('error')
			? new vscode.ThemeColor('statusBarItem.errorBackground')
			: toUpdate ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

		const md = new vscode.MarkdownString(undefined, true);
		md.appendMarkdown('**TypeTide**\n\n');
		for (const { source, state } of states) {
			const detail = state.status === 'error' ? ` - ${state.error}`
				: state.status === 'changed' && state.pendingDiff ? ` - ${summarizeDiff(state.pendingDiff)}`
				: state.lastSync ? ` - synced ${new Date(state.lastSync).toLocaleString()}` : '';
			md.appendText(`${source.name}: `);
			md.appendMarkdown(LABEL[state.status]);
			md.appendText(`${detail}\n`);
			md.appendMarkdown('\n');
		}
		md.appendMarkdown('\nClick to sync all.');
		this.item.tooltip = md;
		this.item.show();
	}
}
