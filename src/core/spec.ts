import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { convertSwagger2 } from './swagger2';

/** Loose OpenAPI 3.x document: only the parts TypeTide reads. */
export interface OpenApiDoc {
	openapi?: string;
	swagger?: string;
	info?: { title?: string; version?: string };
	paths?: Record<string, Record<string, unknown> | undefined>;
	components?: {
		schemas?: Record<string, unknown>;
		responses?: Record<string, unknown>;
		requestBodies?: Record<string, unknown>;
		parameters?: Record<string, unknown>;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

export interface LoadedSpec {
	doc: OpenApiDoc;
	/** sha256 of the document in canonical form: whitespace or key order changes don't count as changes. */
	hash: string;
}

export class SpecError extends Error {}

const ENV_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Replaces `${env:NAME}` with the environment value. Returns the names that were not set. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): { value: string; missing: string[] } {
	const missing: string[] = [];
	const out = value.replace(ENV_RE, (_, name: string) => {
		const v = env[name];
		if (v === undefined) {
			missing.push(name);
			return '';
		}
		return v;
	});
	return { value: out, missing };
}

export function isRemote(url: string): boolean {
	return /^https?:\/\//i.test(url);
}

export interface LoadOptions {
	/** Folder that relative file paths resolve against. */
	baseDir: string;
	headers?: Record<string, string>;
	/** Query parameters added to remote URLs (may hold secrets: never shown in messages). */
	query?: Record<string, string>;
	timeoutMs: number;
	fetchImpl?: typeof fetch;
}

export async function loadSpec(url: string, opts: LoadOptions): Promise<LoadedSpec> {
	const text = isRemote(url) ? await fetchText(url, opts) : await readLocal(url, opts.baseDir);
	let doc = parseSpec(text);
	if (typeof doc.swagger === 'string') {
		// The hash is taken from the converted document, so it only changes when the API does.
		doc = await convertSwagger2(doc);
	}
	return { doc, hash: hashOf(doc) };
}

/** The URL with the extra query parameters. */
export function withQuery(url: string, query: Record<string, string> | undefined): string {
	if (!query || Object.keys(query).length === 0) {
		return url;
	}
	const u = new URL(url);
	for (const [k, v] of Object.entries(query)) {
		u.searchParams.set(k, v);
	}
	return u.toString();
}

async function fetchText(url: string, opts: LoadOptions): Promise<string> {
	const doFetch = opts.fetchImpl ?? fetch;
	// Messages always show the URL as configured, never the added (possibly secret) parameters.
	const target = withQuery(url, opts.query);
	let res: Response;
	try {
		res = await doFetch(target, {
			headers: { accept: 'application/json, application/yaml;q=0.9, */*;q=0.8', ...opts.headers },
			signal: AbortSignal.timeout(opts.timeoutMs),
		});
	} catch (err) {
		const reason = err instanceof Error && err.name === 'TimeoutError'
			? `timed out after ${Math.round(opts.timeoutMs / 1000)} s`
			: (err instanceof Error ? (err.cause as Error | undefined)?.message ?? err.message : String(err));
		throw new SpecError(`Couldn't reach ${url}: ${reason}`);
	}
	if (!res.ok) {
		throw new SpecError(`${url} answered ${res.status} ${res.statusText}`.trim());
	}
	return res.text();
}

async function readLocal(path: string, baseDir: string): Promise<string> {
	const full = isAbsolute(path) ? path : resolve(baseDir, path);
	try {
		return await readFile(full, 'utf8');
	} catch {
		throw new SpecError(`Couldn't read ${full}`);
	}
}

export function parseSpec(text: string): OpenApiDoc {
	let doc: unknown;
	const trimmed = text.trimStart();
	try {
		doc = trimmed.startsWith('{') ? JSON.parse(trimmed) : parseYaml(text);
	} catch {
		throw new SpecError('The document is neither valid JSON nor valid YAML.');
	}
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
		throw new SpecError('The document is not an OpenAPI object.');
	}
	const spec = doc as OpenApiDoc;
	if (typeof spec.swagger === 'string') {
		if (!spec.swagger.startsWith('2')) {
			throw new SpecError(`Swagger ${spec.swagger} is not supported: only Swagger 2.0 and OpenAPI 3.x.`);
		}
		return spec; // converted to OpenAPI 3 by loadSpec
	}
	if (typeof spec.openapi !== 'string' || !spec.openapi.startsWith('3')) {
		throw new SpecError('Missing "openapi: 3.x" field: this doesn\'t look like an OpenAPI 3 document.');
	}
	return spec;
}

/** JSON with object keys sorted, so equal documents always serialize the same way. */
export function stableStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(',')}]`;
	}
	if (value && typeof value === 'object') {
		const entries = Object.keys(value as Record<string, unknown>)
			.sort()
			.filter((k) => (value as Record<string, unknown>)[k] !== undefined)
			.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
		return `{${entries.join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

export function hashOf(value: unknown, length = 64): string {
	return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, length);
}
