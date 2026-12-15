import * as vscode from 'vscode';
import type { Source } from './config';
import { summarizeDiff } from './core/diff';
import type { Engine, SourceState, Status } from './engine';

/** Tree node: a source, or one of its detail lines. */
export class SourceItem extends vscode.TreeItem {
	constructor(readonly source: Source, state: SourceState, multiRoot: boolean) {
		super(source.name, vscode.TreeItemCollapsibleState.Collapsed);
		this.id = source.id;
		this.description = STATUS_TEXT[state.status] + (multiRoot ? ` · ${source.project.name}` : '');
		this.iconPath = STATUS_ICON[state.status];
		this.contextValue = 'typetide.source';
		const tip = new vscode.MarkdownString(undefined, true);
		tip.appendMarkdown(`**${source.name}** - ${STATUS_TEXT[state.status]}\n\n`);
		tip.appendText(`${source.url}\n→ ${source.project.name}/${source.output}`);
		for (const [domain, target] of Object.entries(source.split ? source.domainOutputs ?? {} : {})) {
			tip.appendText(`\n   ${domain} → ${target}`);
		}
		if (state.error) {
			tip.appendMarkdown('\n\n');
			tip.appendText(state.error);
		}
		this.tooltip = tip;
	}
}

class DetailItem extends vscode.TreeItem {
	constructor(label: string, description: string | undefined, icon: string, command?: vscode.Command, color?: string) {
		super(label, vscode.TreeItemCollapsibleState.None);
		this.description = description;
		this.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
		this.command = command;
		this.tooltip = description ? `${label} ${description}` : label;
	}
}

const STATUS_TEXT: Record<Status, string> = {
	synced: 'up to date',
	changed: 'API changed',
	pending: 'not generated yet',
	error: 'error',
	busy: 'working…',
};

const STATUS_ICON: Record<Status, vscode.ThemeIcon> = {
	synced: new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed')),
	changed: new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground')),
	pending: new vscode.ThemeIcon('circle-large-outline'),
	error: new vscode.ThemeIcon('error', new vscode.ThemeColor('list.errorForeground')),
	busy: new vscode.ThemeIcon('sync~spin'),
};

/** Sidebar list of API sources with their status, output, last sync and pending changes. */
export class SourcesView implements vscode.TreeDataProvider<vscode.TreeItem> {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.changed.event;

	constructor(private readonly engine: Engine, private readonly sources: () => Source[]) {}

	refresh(): void {
		this.changed.fire();
	}

	getTreeItem(item: vscode.TreeItem): vscode.TreeItem {
		return item;
	}

	getChildren(parent?: vscode.TreeItem): vscode.TreeItem[] {
		const multiRoot = new Set(this.sources().map((s) => s.project.root.toString())).size > 1;
		if (!parent) {
			return this.sources().map((s) => new SourceItem(s, this.engine.state(s), multiRoot));
		}
		if (!(parent instanceof SourceItem)) {
			return [];
		}
		const { source } = parent;
		const state = this.engine.state(source);
		const items: vscode.TreeItem[] = [
			new DetailItem('Spec', source.url, 'globe', /^https?:/i.test(source.url)
				? { command: 'vscode.open', title: 'Open spec', arguments: [vscode.Uri.parse(source.url)] }
				: undefined),
			new DetailItem(source.split ? 'Folder' : 'File', source.output, source.split ? 'folder' : 'file-code', {
				command: 'typetide.openOutput',
				title: 'Open types',
				arguments: [parent],
			}),
		];
		for (const [domain, target] of Object.entries(source.split ? source.domainOutputs ?? {} : {})) {
			items.push(new DetailItem(domain, `→ ${target}`, 'symbol-namespace'));
		}
		if (state.lastSync) {
			items.push(new DetailItem('Synced', new Date(state.lastSync).toLocaleString(), 'history'));
		}
		if (state.status === 'error' && state.error) {
			items.push(new DetailItem('Error', state.error, 'error', { command: 'typetide.showOutput', title: 'Show log' }, 'list.errorForeground'));
		}
		if (state.status === 'changed' && state.pendingDiff) {
			const d = state.pendingDiff;
			items.push(new DetailItem('Changes', summarizeDiff(d), 'diff', { command: 'typetide.showOutput', title: 'Show log' }, 'list.warningForeground'));
			const lines: [string[], string, string][] = [
				[d.added, 'diff-added', 'gitDecoration.addedResourceForeground'],
				[d.removed, 'diff-removed', 'gitDecoration.deletedResourceForeground'],
				[d.modified, 'diff-modified', 'gitDecoration.modifiedResourceForeground'],
			];
			for (const [keys, icon, color] of lines) {
				for (const key of keys.slice(0, 20)) {
					items.push(new DetailItem(key, undefined, icon, undefined, color));
				}
			}
			for (const name of d.schemasChanged.slice(0, 20)) {
				items.push(new DetailItem(`schema ${name}`, undefined, 'symbol-structure', undefined, 'gitDecoration.modifiedResourceForeground'));
			}
		}
		return items;
	}
}
