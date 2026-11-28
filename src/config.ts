import * as path from 'node:path';
import * as vscode from 'vscode';

export interface SourceConfig {
	name: string;
	url: string;
	output: string;
	headers?: Record<string, string>;
	/** Query parameters added to the spec URL, e.g. { "api_key": "${secret}" }. */
	query?: Record<string, string>;
	/** Rename generated types: { "AuthLogin": "Login" }. */
	renames?: Record<string, string>;
	enabled?: boolean;
}

export interface Source extends SourceConfig {
	/** Output is a folder: one file per domain. */
	split: boolean;
	/** Unique across the window: `<folder uri>::<name>`. */
	id: string;
	folder: vscode.WorkspaceFolder;
	outputUri: vscode.Uri;
}

export interface Settings {
	includePaths: boolean;
	importExtension: string;
	checkOnStartup: boolean;
	checkIntervalMinutes: number;
	timeoutMs: number;
}

export function readSettings(): Settings {
	const c = vscode.workspace.getConfiguration('typetide');
	return {
		includePaths: c.get<boolean>('includePaths', false),
		importExtension: c.get<string>('importExtension', '') === '.js' ? '.js' : '',
		checkOnStartup: c.get<boolean>('checkOnStartup', true),
		checkIntervalMinutes: Math.max(0, c.get<number>('checkIntervalMinutes', 0)),
		timeoutMs: Math.max(1, c.get<number>('requestTimeoutSeconds', 15)) * 1000,
	};
}

/** Every enabled source of every workspace folder, plus the problems found in the settings. */
export function readSources(): { sources: Source[]; problems: string[] } {
	const sources: Source[] = [];
	const problems: string[] = [];
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		// Sources belong to a project: only workspace / folder settings count. A list in the user settings
		// would otherwise apply to every project opened and write types into all of them.
		const inspected = vscode.workspace.getConfiguration('typetide', folder).inspect<unknown[]>('sources');
		const raw = inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? [];
		const seen = new Set<string>();
		for (const [i, entry] of (Array.isArray(raw) ? raw : []).entries()) {
			const where = `typetide.sources[${i}] in ${folder.name}`;
			const s = entry as Partial<SourceConfig>;
			if (!s || typeof s !== 'object' || typeof s.name !== 'string' || typeof s.url !== 'string' || typeof s.output !== 'string'
				|| !s.name.trim() || !s.url.trim() || !s.output.trim()) {
				problems.push(`${where}: "name", "url" and "output" are required.`);
				continue;
			}
			if (s.enabled === false) {
				continue;
			}
			if (seen.has(s.name)) {
				problems.push(`${where}: the name "${s.name}" is used twice.`);
				continue;
			}
			const outputUri = insideFolder(folder, s.output);
			if (!outputUri) {
				problems.push(`${where}: "output" must be a path inside the workspace folder.`);
				continue;
			}
			seen.add(s.name);
			sources.push({
				name: s.name,
				url: s.url.trim(),
				output: s.output,
				headers: isStringRecord(s.headers) ? s.headers : undefined,
				query: isStringRecord(s.query) ? s.query : undefined,
				renames: isStringRecord(s.renames) ? s.renames : undefined,
				split: isFolderOutput(s.output),
				id: `${folder.uri.toString()}::${s.name}`,
				folder,
				outputUri,
			});
		}
	}
	return { sources, problems };
}

/** The output can never leave the workspace folder (no `../`, no absolute paths elsewhere). */
function insideFolder(folder: vscode.WorkspaceFolder, output: string): vscode.Uri | undefined {
	const root = folder.uri.fsPath;
	const full = path.resolve(root, output);
	const rel = path.relative(root, full);
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
		return undefined;
	}
	return vscode.Uri.joinPath(folder.uri, ...rel.split(path.sep));
}

/** `src/types/files-api/` or `src/types/files-api` → folder; `src/types/files-api.ts` → single file. */
export function isFolderOutput(output: string): boolean {
	return !/\.(d\.)?[cm]?ts$/i.test(output.trim());
}

function isStringRecord(v: unknown): v is Record<string, string> {
	return !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string');
}

function sourcesTarget(): vscode.ConfigurationTarget {
	const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
	return multiRoot ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace;
}

/** The raw `typetide.sources` list of a project, exactly as stored (including disabled ones). */
export function readSourceList(folder: vscode.WorkspaceFolder): SourceConfig[] {
	const inspected = vscode.workspace.getConfiguration('typetide', folder).inspect<SourceConfig[]>('sources');
	const list = sourcesTarget() === vscode.ConfigurationTarget.WorkspaceFolder ? inspected?.workspaceFolderValue : inspected?.workspaceValue;
	return Array.isArray(list) ? list.map((s) => ({ ...s })) : [];
}

export async function writeSourceList(folder: vscode.WorkspaceFolder, list: SourceConfig[]): Promise<void> {
	await vscode.workspace.getConfiguration('typetide', folder).update('sources', list, sourcesTarget());
}
