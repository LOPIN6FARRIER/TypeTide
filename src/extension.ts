import * as vscode from 'vscode';
import * as path from 'node:path';
import {
	candidateProjects, findProjects, projectAt, readSettings, readSourceList, readSources, settingsUri, writeSourceList,
	type Project, type Source,
} from './config';
import { isEmptyDiff, summarizeDiff } from './core/diff';
import { Engine, type SyncResult } from './engine';
import { openSourceForm } from './sourceForm';
import { SourceItem, SourcesView } from './sourcesView';
import { StatusBar } from './statusBar';

let sources: Source[] = [];
let projects: Project[] = [];

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const log = vscode.window.createOutputChannel('TypeTide', { log: true });
	const engine = new Engine(context.workspaceState, log, context.secrets);
	const statusBar = new StatusBar(engine);
	const view = new SourcesView(engine, () => sources);
	const tree = vscode.window.createTreeView('typetide.sources', { treeDataProvider: view, showCollapseAll: true });
	context.subscriptions.push(log, engine, statusBar, tree);

	let reportedProblems = '';
	const reload = async () => {
		projects = await findProjects();
		const read = await readSources(projects);
		sources = read.sources;
		const problems = read.problems.join('\n');
		if (problems && problems !== reportedProblems) {
			read.problems.forEach((p) => log.warn(p));
			void vscode.window.showWarningMessage(`TypeTide: ${read.problems[0]}`, 'Open settings').then((pick) => {
				if (pick) {
					void vscode.commands.executeCommand('typetide.openSettings');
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

	/**
	 * The project that consumes the API: a workspace folder or a folder below one (`front/` inside the folder
	 * that was opened). Its own .vscode/settings.json gets the source and paths are relative to it.
	 */
	const pickProject = async (): Promise<Project | undefined> => {
		const folders = vscode.workspace.workspaceFolders ?? [];
		if (folders.length === 0) {
			void vscode.window.showWarningMessage('TypeTide: open a project folder first.');
			return undefined;
		}
		const candidates = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Window, title: 'TypeTide: looking for projects' },
			() => candidateProjects(projects),
		);
		if (candidates.length === 1) {
			return candidates[0];
		}
		const withSources = new Set(sources.map((s) => s.project.root.toString()));
		type Item = vscode.QuickPickItem & { project?: Project; browse?: boolean };
		const items: Item[] = candidates.map((p) => ({
			label: p.rel ? `$(folder) ${p.rel}` : `$(root-folder) ${p.folder.name}`,
			description: [p.rel && folders.length > 1 ? p.folder.name : '', withSources.has(p.root.toString()) ? 'has sources' : ''].filter(Boolean).join(' · '),
			detail: p.rel ? `${p.rel}/.vscode/settings.json` : 'workspace settings',
			project: p,
		}));
		items.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: '$(folder-opened) Choose another folder…', browse: true });
		const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Which project consumes this API? Its types and settings go there.' });
		if (!pick?.browse) {
			return pick?.project;
		}
		const chosen = await vscode.window.showOpenDialog({
			canSelectFolders: true,
			canSelectFiles: false,
			canSelectMany: false,
			defaultUri: folders[0].uri,
			openLabel: 'Use this project',
		});
		if (!chosen?.[0]) {
			return undefined;
		}
		const project = projectAt(chosen[0]);
		if (!project) {
			void vscode.window.showWarningMessage('TypeTide: choose a folder inside the open workspace.');
		}
		return project;
	};

	const afterSave = async (project: Project, name: string, syncAfter: boolean) => {
		log.info(`saved source "${name}" in ${project.name}`);
		await reload();
		const saved = sources.find((s) => s.project.root.toString() === project.root.toString() && s.name === name);
		if (saved && syncAfter) {
			await syncAll([saved]);
		}
	};

	const pickSource = async (): Promise<Source | undefined> => {
		if (sources.length <= 1) {
			return sources[0];
		}
		const many = new Set(sources.map((s) => s.project.root.toString())).size > 1;
		const pick = await vscode.window.showQuickPick(
			sources.map((s) => ({
				label: s.name,
				description: engine.state(s).status,
				detail: `${s.url} → ${many ? `${s.project.name}/` : ''}${s.output}`,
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
		vscode.commands.registerCommand('typetide.openSettings', async () => {
			const withSources = projects.filter((p) => sources.some((s) => s.project.root.toString() === p.root.toString()));
			const choices = withSources.length ? withSources : projects.slice(0, 1);
			let project = choices[0];
			if (choices.length > 1) {
				const pick = await vscode.window.showQuickPick(
					choices.map((p) => ({ label: p.name, detail: path.join(p.rel, '.vscode', 'settings.json'), project: p })),
					{ placeHolder: 'Settings of which project?' },
				);
				project = pick?.project as Project;
			}
			if (!project) {
				return;
			}
			try {
				await vscode.workspace.fs.stat(settingsUri(project));
				await vscode.window.showTextDocument(settingsUri(project));
			} catch {
				await vscode.commands.executeCommand('workbench.action.openWorkspaceSettingsFile');
			}
		}),
		vscode.commands.registerCommand('typetide.showOutput', () => log.show()),
		vscode.commands.registerCommand('typetide.addSource', async () => {
			const project = await pickProject();
			if (project) {
				await openSourceForm({ project }, context.secrets, (await readSettings()).timeoutMs, (name, syncAfter) => afterSave(project, name, syncAfter));
			}
		}),
		vscode.commands.registerCommand('typetide.editSource', async (item?: SourceItem) => {
			const source = item instanceof SourceItem ? item.source : await pickSource();
			if (!source) {
				return;
			}
			const index = (await readSourceList(source.project)).findIndex((s) => s.name === source.name);
			await openSourceForm({ project: source.project, index: index >= 0 ? index : undefined }, context.secrets, (await readSettings()).timeoutMs,
				(name, syncAfter) => afterSave(source.project, name, syncAfter));
		}),
		vscode.commands.registerCommand('typetide.removeSource', async (item?: SourceItem) => {
			const source = item instanceof SourceItem ? item.source : await pickSource();
			if (!source) {
				return;
			}
			const withFiles = 'Remove and delete generated files';
			const pick = await vscode.window.showWarningMessage(
				`Remove the API source "${source.name}"?`,
				{ modal: true, detail: `It will be removed from ${source.project.rel ? `${source.project.rel}/` : ''}.vscode/settings.json. The generated types in ${source.output} stay unless you also delete them.` },
				'Remove',
				withFiles,
			);
			if (!pick) {
				return;
			}
			await writeSourceList(source.project, (await readSourceList(source.project)).filter((s) => s.name !== source.name));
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
				await schedule();
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => reload()),
	);

	// Nested projects' settings.json files are not VS Code settings: watch them ourselves.
	const watcher = vscode.workspace.createFileSystemWatcher('**/.vscode/settings.json');
	let pendingReload: NodeJS.Timeout | undefined;
	const reloadSoon = (uri: vscode.Uri) => {
		const project = projectAt(vscode.Uri.joinPath(uri, '..', '..'));
		if (!project?.rel || uri.fsPath.split(path.sep).includes('node_modules')) {
			return;
		}
		clearTimeout(pendingReload);
		pendingReload = setTimeout(() => void reload().then(schedule), 300);
	};
	context.subscriptions.push(watcher, watcher.onDidChange(reloadSoon), watcher.onDidCreate(reloadSoon), watcher.onDidDelete(reloadSoon),
		{ dispose: () => clearTimeout(pendingReload) });

	let timer: NodeJS.Timeout | undefined;
	const schedule = async () => {
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		const minutes = (await readSettings()).checkIntervalMinutes;
		if (minutes > 0) {
			timer = setInterval(() => void checkAll(sources, false), minutes * 60_000);
		}
	};
	context.subscriptions.push({ dispose: () => timer && clearInterval(timer) });

	await reload();
	await schedule();
	if ((await readSettings()).checkOnStartup && sources.length) {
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
