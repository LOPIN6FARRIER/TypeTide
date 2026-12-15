import { posix, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { isInside, readSettings, type Source } from './config';
import { describeDiff, diffFingerprints, fingerprint, isEmptyDiff, summarizeDiff, type Fingerprint, type SpecDiff } from './core/diff';
import { GENERATED_MARKER, generateTypes } from './core/generate';
import { expandEnv, isRemote, loadSpec, SpecError } from './core/spec';
import { SECRET_PLACEHOLDER, secretKey, type SecretKind } from './secrets';

export type Status = 'synced' | 'changed' | 'pending' | 'error' | 'busy';

export interface SourceState {
	status: Status;
	error?: string;
	/** What changed in the API since the last sync (filled by a check). */
	pendingDiff?: SpecDiff;
	lastSync?: string;
}

/** Saved in workspaceState between sessions. */
interface Persisted {
	specHash: string;
	fingerprint: Fingerprint;
	lastSync: string;
	/** Every file written by the last sync (URIs), so files of removed domains can be cleaned up. */
	files?: string[];
}

export interface SyncResult {
	source: Source;
	ok: boolean;
	/** At least one file was created, changed or removed. */
	written: boolean;
	diff?: SpecDiff;
	error?: string;
}

const STATE_KEY = 'typetide.state';

export class Engine implements vscode.Disposable {
	private readonly states = new Map<string, SourceState>();
	private readonly running = new Map<string, Promise<unknown>>();
	/** Spec hash we already told the user about, so a periodic check doesn't nag twice. */
	private readonly notified = new Map<string, string>();
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;

	constructor(
		private readonly memento: vscode.Memento,
		readonly log: vscode.LogOutputChannel,
		private readonly secrets: vscode.SecretStorage,
	) {}

	dispose(): void {
		this.changed.dispose();
	}

	state(source: Source): SourceState {
		return this.states.get(source.id) ?? { status: 'pending' };
	}

	/** Loads what we know from previous sessions; no network. */
	async restore(sources: Source[]): Promise<void> {
		for (const source of sources) {
			const saved = this.persisted(source);
			const exists = await fileExists(mainFile(source));
			this.states.set(source.id, saved && exists ? { status: 'synced', lastSync: saved.lastSync } : { status: 'pending' });
		}
		this.changed.fire();
	}

	/** Downloads the spec, regenerates the file (only written when it changes) and records the new fingerprint. */
	sync(source: Source): Promise<SyncResult> {
		return this.exclusive(source, async () => {
			this.set(source, { ...this.state(source), status: 'busy', error: undefined });
			try {
				const { doc, hash } = await this.load(source);
				const settings = await readSettings(source.project);
				const files = await generateTypes(doc, {
					source: source.url,
					split: source.split,
					includePaths: settings.includePaths,
					importExtension: settings.importExtension,
					renames: source.renames,
					placement: source.placement,
					outputDir: relative(source.project.root.fsPath, source.outputUri.fsPath).split(sep).join('/'),
					warn: (message) => this.log.warn(`[${source.name}] ${message}`),
				});
				const previous = this.persisted(source);

				let changed = 0;
				const uris = files.map((f) => (f.path ? source.outputUri.with({ path: posix.join(source.outputUri.path, f.path) }) : source.outputUri));
				const outside = uris.find((u) => !isInside(source.project, u));
				if (outside) {
					throw new SpecError(`${vscode.workspace.asRelativePath(outside)} is outside ${source.project.name}.`);
				}
				for (const [i, file] of files.entries()) {
					if (await writeIfChanged(uris[i], file.content)) {
						changed++;
					}
				}
				// Files of domains that no longer exist; only ones TypeTide itself wrote.
				const current = new Set(uris.map((u) => u.toString()));
				for (const stale of (previous?.files ?? []).filter((f) => !current.has(f))) {
					if (await removeIfGenerated(vscode.Uri.parse(stale))) {
						changed++;
						this.log.info(`[${source.name}] removed ${vscode.workspace.asRelativePath(vscode.Uri.parse(stale))}`);
					}
				}
				const written = changed > 0;

				const next = fingerprint(doc);
				const diff = previous ? diffFingerprints(previous.fingerprint, next) : undefined;
				const lastSync = new Date().toISOString();
				await this.persist(source, { specHash: hash, fingerprint: next, lastSync, files: [...current] });
				this.notified.delete(source.id);

				const target = vscode.workspace.asRelativePath(source.outputUri);
				this.log.info(`[${source.name}] ${written ? `updated ${changed} file${changed === 1 ? '' : 's'} in` : 'unchanged'} ${target}`
					+ (diff && !isEmptyDiff(diff) ? ` (${summarizeDiff(diff)})` : ''));
				if (diff && !isEmptyDiff(diff)) {
					describeDiff(diff).forEach((line) => this.log.info(line));
				}
				this.set(source, { status: 'synced', lastSync });
				return { source, ok: true, written, diff };
			} catch (err) {
				return this.fail(source, err);
			}
		});
	}

	/** Downloads the spec and compares it with the last sync. Never writes the output file. */
	check(source: Source): Promise<SyncResult> {
		return this.exclusive(source, async () => {
			const before = this.state(source);
			this.set(source, { ...before, status: 'busy', error: undefined });
			try {
				const { doc, hash } = await this.load(source);
				const previous = this.persisted(source);
				if (!previous || !(await fileExists(mainFile(source)))) {
					this.set(source, { status: 'pending' });
					return { source, ok: true, written: false };
				}
				if (previous.specHash === hash) {
					this.set(source, { status: 'synced', lastSync: previous.lastSync });
					return { source, ok: true, written: false };
				}
				const diff = diffFingerprints(previous.fingerprint, fingerprint(doc));
				this.log.info(`[${source.name}] the API changed since the last sync: ${summarizeDiff(diff)}`);
				describeDiff(diff).forEach((line) => this.log.info(line));
				this.set(source, { status: 'changed', pendingDiff: diff, lastSync: previous.lastSync });
				if (this.notified.get(source.id) !== hash) {
					this.notified.set(source.id, hash);
					return { source, ok: true, written: false, diff };
				}
				return { source, ok: true, written: false };
			} catch (err) {
				return this.fail(source, err);
			}
		});
	}

	/** Deletes the files the last sync wrote (only files TypeTide generated) and forgets the source. */
	async removeGenerated(source: Source): Promise<number> {
		const files = this.persisted(source)?.files ?? [];
		let removed = 0;
		for (const f of files) {
			if (await removeIfGenerated(vscode.Uri.parse(f))) {
				removed++;
			}
		}
		await this.forget(source);
		return removed;
	}

	async forget(source: Source): Promise<void> {
		const all = { ...this.memento.get<Record<string, Persisted>>(STATE_KEY, {}) };
		delete all[source.id];
		await this.memento.update(STATE_KEY, all);
		for (const header of Object.keys(source.headers ?? {})) {
			await this.secrets.delete(secretKey(source.project.root, source.name, header, 'header'));
		}
		for (const param of Object.keys(source.query ?? {})) {
			await this.secrets.delete(secretKey(source.project.root, source.name, param, 'query'));
		}
	}

	/** Forgets states of sources that are no longer configured. */
	prune(sources: Source[]): void {
		const ids = new Set(sources.map((s) => s.id));
		for (const id of [...this.states.keys()]) {
			if (!ids.has(id)) {
				this.states.delete(id);
			}
		}
		this.changed.fire();
	}

	private async load(source: Source) {
		const headers = await this.resolve(source, source.headers, 'header');
		const query = await this.resolve(source, source.query, 'query');
		this.log.debug(`[${source.name}] loading ${isRemote(source.url) ? source.url : `file ${source.url}`}`);
		return loadSpec(source.url, { baseDir: source.project.root.fsPath, headers, query, timeoutMs: (await readSettings()).timeoutMs });
	}

	/** `${secret}` → SecretStorage, `${env:NAME}` → environment, anything else as written. */
	private async resolve(source: Source, values: Record<string, string> | undefined, kind: SecretKind): Promise<Record<string, string>> {
		const out: Record<string, string> = {};
		const label = kind === 'header' ? 'header' : 'query parameter';
		for (const [key, value] of Object.entries(values ?? {})) {
			if (value === SECRET_PLACEHOLDER) {
				const secret = await this.secrets.get(secretKey(source.project.root, source.name, key, kind));
				if (secret === undefined) {
					throw new SpecError(`${label} "${key}" is a secret that isn't set on this machine. Edit the source to enter it.`);
				}
				out[key] = secret;
				continue;
			}
			const { value: expanded, missing } = expandEnv(value);
			if (missing.length) {
				this.log.warn(`[${source.name}] ${label} "${key}": environment variable ${missing.join(', ')} is not set`);
			}
			out[key] = expanded;
		}
		return out;
	}

	private fail(source: Source, err: unknown): SyncResult {
		const message = err instanceof SpecError || err instanceof Error ? err.message : String(err);
		this.log.error(`[${source.name}] ${message}`);
		if (!(err instanceof SpecError) && err instanceof Error && err.stack) {
			this.log.debug(err.stack);
		}
		this.set(source, { ...this.state(source), status: 'error', error: message });
		return { source, ok: false, written: false, error: message };
	}

	private exclusive<T>(source: Source, work: () => Promise<T>): Promise<T> {
		const previous = this.running.get(source.id) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(work);
		this.running.set(source.id, next);
		void next.finally(() => {
			if (this.running.get(source.id) === next) {
				this.running.delete(source.id);
			}
		});
		return next;
	}

	private set(source: Source, state: SourceState): void {
		this.states.set(source.id, state);
		this.changed.fire();
	}

	private persisted(source: Source): Persisted | undefined {
		return this.memento.get<Record<string, Persisted>>(STATE_KEY, {})[source.id];
	}

	private async persist(source: Source, value: Persisted): Promise<void> {
		const all = { ...this.memento.get<Record<string, Persisted>>(STATE_KEY, {}), [source.id]: value };
		await this.memento.update(STATE_KEY, all);
	}
}

/** The file whose existence says "this source was generated": the output file, or index.ts of the folder. */
function mainFile(source: Source): vscode.Uri {
	return source.split ? vscode.Uri.joinPath(source.outputUri, 'index.ts') : source.outputUri;
}

async function removeIfGenerated(uri: vscode.Uri): Promise<boolean> {
	try {
		const head = Buffer.from(await vscode.workspace.fs.readFile(uri)).subarray(0, 400).toString('utf8');
		if (!head.includes(GENERATED_MARKER)) {
			return false;
		}
		await vscode.workspace.fs.delete(uri);
		return true;
	} catch {
		return false;
	}
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
	try {
		await vscode.workspace.fs.stat(uri);
		return true;
	} catch {
		return false;
	}
}

async function writeIfChanged(uri: vscode.Uri, content: string): Promise<boolean> {
	const bytes = Buffer.from(content, 'utf8');
	try {
		const current = await vscode.workspace.fs.readFile(uri);
		if (Buffer.from(current).equals(bytes)) {
			return false;
		}
	} catch {
		// not there yet
	}
	await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
	await vscode.workspace.fs.writeFile(uri, bytes);
	return true;
}
