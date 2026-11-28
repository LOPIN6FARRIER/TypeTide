import * as vscode from 'vscode';
import { readSettings, readSourceList, readSources, writeSourceList, type Source } from './config';
import { isEmptyDiff, summarizeDiff } from './core/diff';
import { Engine, type SyncResult } from './engine';
import { openSourceForm } from './sourceForm';
import { SourceItem, SourcesView } from './sourcesView';
import { StatusBar } from './statusBar';

let sources: Source[] = [];

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const log = vscode.window.createOutputChannel('TypeTide', { log: true });
	const engine = new Engine(context.workspaceState, log, context.secrets);
	const statusBar = new StatusBar(engine);
	const view = new SourcesView(engine, () => sources);
	const tree = vscode.window.createTreeView('typetide.sources', { treeDataProvider: view, showCollapseAll: true });
	context.subscriptions.push(log, engine, statusBar, tree);

	let reportedProblems = '';
	const reload = async () => {
		const read = readSources();
		sources = read.sources;
		const problems = read.problems.join('\n');
		if (problems && problems !== reportedProblems) {
			read.problems.forEach((p) => log.warn(p));
			void vscode.window.showWarningMessage(`TypeTide: ${read.problems[0]}`, 'Open settings').then((pick) => {
				if (pick) {
					void vscode.commands.executeCommand('workbench.action.openWorkspaceSettings', 'typetide.sources');
				}
			});
		}
		reportedProblems = problems;
		engine.prune(sources);
		await engine.restore(sources);
	};

	const render = () => {
		statusBar.render(sources);
		view.refresh();
		const toUpdate = sources.filter((s) => ['changed', 'pending', 'error'].includes(engine.state(s).status)).length;
		tree.badge = toUpdate ? { value: toUpdate, tooltip: `${toUpdate} API source${toUpdate === 1 ? '' : 's'} need attention` } : undefined;
	};
	context.subscriptions.push(engine.onDidChange(render));

	const syncAll = async (targets: Source[]) => {
		if (targets.length === 0) {
			const pick = await vscode.window.showInformationMessage('TypeTide has no API sources yet.', 'Add source');
			if (pick) {
				await vscode.commands.executeCommand('typetide.addSource');
			}
			return;
		}
		const results = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: 'TypeTide: syncing API types' },
			() => Promise.all(targets.map((s) => engine.sync(s))),
		);
		reportSync(results);
	};

	const checkAll = async (targets: Source[], interactive: boolean) => {
		const results = await Promise.all(targets.map((s) => engine.check(s)));
		const changed = results.filter((r) => r.ok && r.diff);
		for (const r of changed) {
			const pick = await vscode.window.showInformationMessage(
				`TypeTide: ${r.source.name} changed (${summarizeDiff(r.diff!)}).`,
				'Update types',
				'Show changes',
			);
			if (pick === 'Update types') {
				reportSync([await engine.sync(r.source)]);
			} else if (pick === 'Show changes') {
				log.show(true);
			}
		}
		const pending = targets.filter((s) => engine.state(s).status === 'pending');
		if (pending.length && interactive) {
			const pick = await vscode.window.showInformationMessage(
				`TypeTide: ${pending.map((s) => s.name).join(', ')} ${pending.length === 1 ? 'has' : 'have'} no generated types yet.`,
				'Generate now',
			);
			if (pick) {
				await syncAll(pending);
			}
		}
		const failed = results.filter((r) => !r.ok);
		if (interactive) {
			if (failed.length) {
				showFailures(failed);
			} else if (!changed.length && !pending.length) {
				void vscode.window.showInformationMessage('TypeTide: every API matches its types.');
			}
		}
	};

	const reportSync = (results: SyncResult[]) => {
		const failed = results.filter((r) => !r.ok);
		const ok = results.filter((r) => r.ok);
		if (failed.length) {
			showFailures(failed);
		}
		if (ok.length) {
			const changes = ok.filter((r) => r.written && r.diff && !isEmptyDiff(r.diff))
				.map((r) => `${r.source.name}: ${summarizeDiff(r.diff!)}`);
			const written = ok.filter((r) => r.written).length;
			const message = written === 0
				? `TypeTide: types already up to date (${ok.length}).`
				: `TypeTide: updated ${written} file${written === 1 ? '' : 's'}.${changes.length ? ` ${changes.join('; ')}.` : ''}`;
			void vscode.window.showInformationMessage(message, ...(changes.length ? ['Show changes'] : [])).then((pick) => {
				if (pick) {
					log.show(true);
				}
			});
		}
	};

	const showFailures = (failed: SyncResult[]) => {
		const first = failed[0];
		const more = failed.length > 1 ? ` (+${failed.length - 1} more)` : '';
		void vscode.window.showErrorMessage(`TypeTide: ${first.source.name}: ${first.error}${more}`, 'Show log').then((pick) => {
			if (pick) {
				log.show(true);
			}
		});
	};

	const pickFolder = async (): Promise<vscode.WorkspaceFolder | undefined> => {
		const folders = vscode.workspace.workspaceFolders ?? [];
		if (folders.length === 0) {
			void vscode.window.showWarningMessage('TypeTide: open a project folder first.');
			return undefined;
		}
		return folders.length === 1 ? folders[0] : vscode.window.showWorkspaceFolderPick({ placeHolder: 'Which project consumes this API?' });
	};

	const afterSave = async (folder: vscode.WorkspaceFolder, name: string, syncAfter: boolean) => {
		log.info(`saved source "${name}" in ${folder.name}`);
		await reload();
		const saved = sources.find((s) => s.folder.uri.toString() === folder.uri.toString() && s.name === name);
		if (saved && syncAfter) {
			await syncAll([saved]);
		}
	};

	const pickSource = async (): Promise<Source | undefined> => {
		if (sources.length <= 1) {
			return sources[0];
		}
		const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
		const pick = await vscode.window.showQuickPick(
			sources.map((s) => ({
				label: s.name,
				description: engine.state(s).status,
				detail: `${s.url} → ${multiRoot ? `${s.folder.name}/` : ''}${s.output}`,
				source: s,
			})),
			{ placeHolder: 'Which API?' },
		);
		return pick?.source;
	};

	context.subscriptions.push(
		vscode.commands.registerCommand('typetide.syncAll', () => syncAll(sources)),
		vscode.commands.registerCommand('typetide.checkAll', () => checkAll(sources, true)),
		vscode.commands.registerCommand('typetide.syncSource', async (item?: SourceItem) => {
			const source = item instanceof SourceItem ? item.source : await pickSource();
			if (source) {
				await syncAll([source]);
			}
		}),
		vscode.commands.registerCommand('typetide.checkSource', async (item?: SourceItem) => {
			const source = item instanceof SourceItem ? item.source : await pickSource();
			if (source) {
				await checkAll([source], true);
			}
		}),
		vscode.commands.registerCommand('typetide.openOutput', async (item?: SourceItem) => {
			const source = item instanceof SourceItem ? item.source : await pickSource();
			if (!source) {
				return;
			}
			const target = source.split ? vscode.Uri.joinPath(source.outputUri, 'index.ts') : source.outputUri;
			try {
				await vscode.workspace.fs.stat(target);
			} catch {
				void vscode.window.showInformationMessage(`TypeTide: ${source.name} has no generated types yet.`, 'Generate now')
					.then((pick) => pick && syncAll([source]));
				return;
			}
			if (source.split) {
				await vscode.commands.executeCommand('revealInExplorer', source.outputUri);
			}
			await vscode.window.showTextDocument(target, { preview: true });
		}),
		vscode.commands.registerCommand('typetide.openSettings', () =>
			vscode.commands.executeCommand('workbench.action.openWorkspaceSettingsFile')),
		vscode.commands.registerCommand('typetide.showOutput', () => log.show()),
		vscode.commands.registerCommand('typetide.addSource', async () => {
			const folder = await pickFolder();
			if (folder) {
				openSourceForm({ folder }, context.secrets, readSettings().timeoutMs, (name, syncAfter) => afterSave(folder, name, syncAfter));
			}
		}),
		vscode.commands.registerCommand('typetide.editSource', async (item?: SourceItem) => {
			const source = item instanceof SourceItem ? item.source : await pickSource();
			if (!source) {
				return;
			}
			const index = readSourceList(source.folder).findIndex((s) => s.name === source.name);
			openSourceForm({ folder: source.folder, index: index >= 0 ? index : undefined }, context.secrets, readSettings().timeoutMs,
				(name, syncAfter) => afterSave(source.folder, name, syncAfter));
		}),
		vscode.commands.registerCommand('typetide.removeSource', async (item?: SourceItem) => {
			const source = item instanceof SourceItem ? item.source : await pickSource();
			if (!source) {
				return;
			}
			const withFiles = 'Remove and delete generated files';
			const pick = await vscode.window.showWarningMessage(
				`Remove the API source "${source.name}"?`,
				{ modal: true, detail: `It will be removed from .vscode/settings.json. The generated types in ${source.output} stay unless you also delete them.` },
				'Remove',
				withFiles,
			);
			if (!pick) {
				return;
			}
			await writeSourceList(source.folder, readSourceList(source.folder).filter((s) => s.name !== source.name));
			if (pick === withFiles) {
				const removed = await engine.removeGenerated(source);
				log.info(`[${source.name}] removed source and ${removed} generated file${removed === 1 ? '' : 's'}`);
			} else {
				await engine.forget(source);
				log.info(`[${source.name}] removed source (generated files kept)`);
			}
			await reload();
		}),
		vscode.workspace.onDidChangeConfiguration(async (e) => {
			if (e.affectsConfiguration('typetide')) {
				await reload();
				schedule();
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => reload()),
	);

	let timer: NodeJS.Timeout | undefined;
	const schedule = () => {
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		const minutes = readSettings().checkIntervalMinutes;
		if (minutes > 0) {
			timer = setInterval(() => void checkAll(sources, false), minutes * 60_000);
		}
	};
	context.subscriptions.push({ dispose: () => timer && clearInterval(timer) });

	await reload();
	schedule();
	if (readSettings().checkOnStartup && sources.length) {
		void checkAll(sources, false).then(() => {
			const pending = sources.filter((s) => engine.state(s).status === 'pending');
			if (pending.length) {
				void vscode.window.showInformationMessage(
					`TypeTide: ${pending.map((s) => s.name).join(', ')} ${pending.length === 1 ? 'has' : 'have'} no generated types yet.`,
					'Generate now',
				).then((pick) => pick && syncAll(pending));
			}
		});
	}
}

export function deactivate(): void {}
