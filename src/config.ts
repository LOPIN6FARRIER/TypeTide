import * as path from 'node:path';
import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser';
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
	/**
	 * Folder output only: where a domain's file goes instead of the output folder, relative to the project.
	 * `{ "auth": "src/features/auth/api.ts", "users": "src/features/users/" }`.
	 */
	domainOutputs?: Record<string, string>;
	enabled?: boolean;
}

/**
 * A folder whose `.vscode/settings.json` holds `typetide.sources`: a workspace folder, or a folder below one
 * (a `front/` or `backend/` repo inside the folder that was opened). Never a folder above the workspace.
 */
export interface Project {
	root: vscode.Uri;
	/** The workspace folder that contains it. */
	folder: vscode.WorkspaceFolder;
	/** Path from the workspace folder ('' for the workspace folder itself), with `/`. */
	rel: string;
	/** `front`, or `suah/front` when it is below a workspace folder. */
	name: string;
}

export interface Source extends SourceConfig {
	/** Output is a folder: one file per domain. */
	split: boolean;
	/** Unique across the window: `<project uri>::<name>`. */
	id: string;
	project: Project;
	outputUri: vscode.Uri;
	/** Domain → where its file goes, relative to the output folder (`../features/auth/api.ts`, or a folder ending in `/`). */
	placement?: Record<string, string>;
}

export interface Settings {
	includePaths: boolean;
	importExtension: string;
	checkOnStartup: boolean;
	checkIntervalMinutes: number;
	timeoutMs: number;
}

const IGNORED_DIRS = '{node_modules,.git,dist,build,out,coverage,.next,.nuxt,.turbo,.cache,vendor,target}';
const MAX_NESTED = 200;

export function settingsUri(project: Project): vscode.Uri {
	return vscode.Uri.joinPath(project.root, '.vscode', 'settings.json');
}

function nested(project: Project): boolean {
	return project.rel !== '';
}

export function rootProject(folder: vscode.WorkspaceFolder): Project {
	return { root: folder.uri, folder, rel: '', name: folder.name };
}

/** Builds the project for a folder inside a workspace folder; undefined if it is outside every one. */
export function projectAt(uri: vscode.Uri): Project | undefined {
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	if (!folder) {
		return undefined;
	}
	const rel = path.relative(folder.uri.fsPath, uri.fsPath);
	if (rel.startsWith('..') || path.isAbsolute(rel)) {
		return undefined;
	}
	if (!rel) {
		return rootProject(folder);
	}
	const posix = rel.split(path.sep).join('/');
	return { root: uri, folder, rel: posix, name: `${folder.name}/${posix}` };
}

/**
 * Every project of the window: the workspace folders, plus every folder below them whose own
 * `.vscode/settings.json` mentions `typetide.sources`. The search only goes down.
 */
export async function findProjects(): Promise<Project[]> {
	const projects: Project[] = [];
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		projects.push(rootProject(folder));
		const files = await vscode.workspace.findFiles(
			new vscode.RelativePattern(folder, '*/**/.vscode/settings.json'),
			`**/${IGNORED_DIRS}/**`,
			MAX_NESTED,
		);
		for (const file of files.sort((a, b) => a.fsPath.localeCompare(b.fsPath))) {
			const text = await readText(file);
			if (text?.includes('"typetide.')) {
				const project = projectAt(vscode.Uri.joinPath(file, '..', '..'));
				if (project && nested(project)) {
					projects.push(project);
				}
			}
		}
	}
	return projects;
}

/**
 * Folders that could receive a source: the projects already known plus folders below the workspace
 * folders that look like a JS/TS project (package.json, tsconfig.json, deno.json).
 */
export async function candidateProjects(known: Project[]): Promise<Project[]> {
	const byUri = new Map(known.map((p) => [p.root.toString(), p]));
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		const files = await vscode.workspace.findFiles(
			new vscode.RelativePattern(folder, '*/**/{package.json,tsconfig.json,deno.json}'),
			`**/${IGNORED_DIRS}/**`,
			MAX_NESTED,
		);
		for (const file of files) {
			const project = projectAt(vscode.Uri.joinPath(file, '..'));
			if (project && !byUri.has(project.root.toString())) {
				byUri.set(project.root.toString(), project);
			}
		}
	}
	return [...byUri.values()].sort((a, b) => a.folder.index - b.folder.index || a.rel.localeCompare(b.rel));
}

/** Settings of a nested project's own settings.json, parsed (comments and trailing commas allowed). */
async function readNestedSettings(project: Project): Promise<Record<string, unknown>> {
	const text = await readText(settingsUri(project));
	if (!text) {
		return {};
	}
	const errors: ParseError[] = [];
	const value = parseJsonc(text, errors, { allowTrailingComma: true });
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** `includePaths` and `importExtension` can differ per project (a Vite front and a node16 back). */
export async function readSettings(project?: Project): Promise<Settings> {
	const c = vscode.workspace.getConfiguration('typetide', project?.folder);
	const own = project && nested(project) ? await readNestedSettings(project) : {};
	const pick = <T>(key: string, fallback: T): T => {
		const v = own[`typetide.${key}`];
		return v !== undefined && typeof v === typeof fallback ? v as T : c.get<T>(key, fallback);
	};
	return {
		includePaths: pick('includePaths', false),
		importExtension: pick<string>('importExtension', '') === '.js' ? '.js' : '',
		checkOnStartup: c.get<boolean>('checkOnStartup', true),
		checkIntervalMinutes: Math.max(0, c.get<number>('checkIntervalMinutes', 0)),
		timeoutMs: Math.max(1, c.get<number>('requestTimeoutSeconds', 15)) * 1000,
	};
}

/** Every enabled source of every project, plus the problems found in the settings. */
export async function readSources(projects: Project[]): Promise<{ sources: Source[]; problems: string[] }> {
	const sources: Source[] = [];
	const problems: string[] = [];
	for (const project of projects) {
		const raw = await rawSourceList(project);
		const seen = new Set<string>();
		for (const [i, entry] of raw.entries()) {
			const where = `typetide.sources[${i}] in ${project.name}`;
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
			const outputUri = insideProject(project, s.output);
			if (!outputUri) {
				problems.push(`${where}: "output" must be a path inside ${project.name}.`);
				continue;
			}
			const split = isFolderOutput(s.output);
			const domainOutputs = isStringRecord(s.domainOutputs) ? s.domainOutputs : undefined;
			let placement: Record<string, string> | undefined;
			if (split && domainOutputs) {
				placement = {};
				for (const [domain, target] of Object.entries(domainOutputs)) {
					const rel = placementFor(project, s.output, target);
					if (rel === undefined) {
						problems.push(`${where}: domainOutputs "${domain}" must be a path inside ${project.name}.`);
						continue;
					}
					placement[domain] = rel;
				}
			}
			seen.add(s.name);
			sources.push({
				name: s.name,
				url: s.url.trim(),
				output: s.output,
				headers: isStringRecord(s.headers) ? s.headers : undefined,
				query: isStringRecord(s.query) ? s.query : undefined,
				renames: isStringRecord(s.renames) ? s.renames : undefined,
				domainOutputs,
				split,
				id: `${project.root.toString()}::${s.name}`,
				project,
				outputUri,
				placement,
			});
		}
	}
	return { sources, problems };
}

/** A path inside the project (no `../` out of it, no absolute paths elsewhere). */
function insideProject(project: Project, rel: string): vscode.Uri | undefined {
	const root = project.root.fsPath;
	const full = path.resolve(root, rel);
	const inner = path.relative(root, full);
	if (!inner || inner.startsWith('..') || path.isAbsolute(inner)) {
		return undefined;
	}
	return vscode.Uri.joinPath(project.root, ...inner.split(path.sep));
}

/** A domain target, relative to the output folder; a folder target keeps a trailing `/`. */
function placementFor(project: Project, output: string, target: string): string | undefined {
	if (!target.trim() || !insideProject(project, target)) {
		return undefined;
	}
	const norm = (p: string) => path.posix.normalize(p.trim().replace(/\\/g, '/')).replace(/\/+$/, '');
	const rel = path.posix.relative(norm(output), norm(target)) || '.';
	return isFolderOutput(target) ? `${rel}/` : rel;
}

/** True when `uri` is the project root or below it. */
export function isInside(project: Project, uri: vscode.Uri): boolean {
	const rel = path.relative(project.root.fsPath, uri.fsPath);
	return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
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

async function rawSourceList(project: Project): Promise<unknown[]> {
	if (nested(project)) {
		const list = (await readNestedSettings(project))['typetide.sources'];
		return Array.isArray(list) ? list : [];
	}
	// Sources belong to a project: only workspace / folder settings count. A list in the user settings
	// would otherwise apply to every project opened and write types into all of them.
	const inspected = vscode.workspace.getConfiguration('typetide', project.folder).inspect<unknown[]>('sources');
	const list = inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? [];
	return Array.isArray(list) ? list : [];
}

/** The raw `typetide.sources` list of a project, exactly as stored (including disabled ones). */
export async function readSourceList(project: Project): Promise<SourceConfig[]> {
	if (nested(project)) {
		return (await rawSourceList(project)).map((s) => ({ ...(s as SourceConfig) }));
	}
	const inspected = vscode.workspace.getConfiguration('typetide', project.folder).inspect<SourceConfig[]>('sources');
	const list = sourcesTarget() === vscode.ConfigurationTarget.WorkspaceFolder ? inspected?.workspaceFolderValue : inspected?.workspaceValue;
	return Array.isArray(list) ? list.map((s) => ({ ...s })) : [];
}

/**
 * Saves the list. VS Code only reads the settings.json of workspace folders, so a nested project's file is
 * edited in place (comments and the other settings are kept).
 */
export async function writeSourceList(project: Project, list: SourceConfig[]): Promise<void> {
	if (!nested(project)) {
		await vscode.workspace.getConfiguration('typetide', project.folder).update('sources', list, sourcesTarget());
		return;
	}
	const uri = settingsUri(project);
	const text = (await readText(uri)) ?? '{}\n';
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const indent = /^( +)"/m.exec(text)?.[1];
	const edits = modify(text.trim() ? text : '{}', ['typetide.sources'], list, {
		formattingOptions: indent ? { insertSpaces: true, tabSize: indent.length, eol } : { insertSpaces: false, tabSize: 4, eol },
	});
	const next = applyEdits(text.trim() ? text : '{}', edits);
	await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
	await vscode.workspace.fs.writeFile(uri, Buffer.from(next.endsWith('\n') ? next : `${next}${eol}`, 'utf8'));
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
	try {
		return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
	} catch {
		return undefined;
	}
}
