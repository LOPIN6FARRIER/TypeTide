import { deref, listOperations, pickContentType, type Operation } from './operations';
import { hashOf, type OpenApiDoc } from './spec';

/**
 * Hand-written-looking TypeScript for an OpenAPI document:
 *
 *   export interface Folder { id: string; name: string; ... }      // shapes used more than once get a name
 *   export interface ApiResponse<T = never> { ...; data?: T }       // the shared response envelope, if there is one
 *
 * The envelope is found by structure, not by names: the property that changes from endpoint to endpoint
 * while every other property stays the same is the payload (`data`, `result`, `payload`, anything).
 *   export interface GetFolderParams { id: string }
 *   export type GetFolderData = Folder;
 *   export type GetFolderResponse = ApiResponse<GetFolderData>;
 *
 * Everything is printed from the schemas (no `paths["..."]` lookups), so hovering a type shows its fields.
 */
export interface ReadableOptions {
	/** Rename any generated name: `{ "AuthLogin": "Login" }`. */
	renames?: Record<string, string>;
}

type Schema = Record<string, unknown>;

interface Endpoint {
	operation: Operation;
	base: string;
	group: string;
	/** Success body schema (after following refs), or undefined. */
	body?: Schema;
	/** The same schema as written in the spec (may be a $ref), used for printing. */
	bodyRaw?: unknown;
	bodyContentType?: string;
	/** The envelope's payload property (whatever it is called) when the API uses one. */
	data?: { schema: unknown; required: boolean };
	request?: { schema: unknown; contentType: string };
	params: Schema[];
}

const SKIP_KEYS = new Set(['description', 'title', 'example', 'examples', 'deprecated', 'default', 'externalDocs', 'xml']);
const GENERIC_PROPS = new Set(['items', 'data', 'results', 'records', 'list', 'entries', 'rows', 'values', 'children', 'nodes', 'content', 'payload', 'result']);
const PAGE_PROPS = new Set(['nextCursor', 'next_cursor', 'cursor', 'count', 'total', 'page', 'pageSize', 'page_size', 'hasMore', 'has_more']);
/** Names that would shadow a global type in the consumer's code. */
const RESERVED: Record<string, string> = {
	File: 'FileInfo', Blob: 'BlobInfo', Error: 'ApiError', Response: 'ResponseInfo', Request: 'RequestInfo', Record: 'RecordItem',
	Date: 'DateInfo', Event: 'EventItem', Storage: 'StorageInfo', Location: 'LocationInfo', Notification: 'NotificationItem',
	Node: 'NodeItem', Element: 'ElementItem', Document: 'DocumentItem', Headers: 'HeadersInfo', URL: 'UrlInfo', Map: 'MapItem',
	Set: 'SetItem', Promise: 'PromiseItem', Object: 'ObjectItem', Array: 'ArrayItem', String: 'StringItem', Number: 'NumberItem',
	Boolean: 'BooleanItem', Symbol: 'SymbolItem', Function: 'FunctionItem', Image: 'ImageInfo', Range: 'RangeInfo',
	Selection: 'SelectionItem', Comment: 'CommentItem', Text: 'TextItem', Window: 'WindowInfo', History: 'HistoryItem',
	Screen: 'ScreenInfo', Navigator: 'NavigatorInfo', Partial: 'PartialItem', Required: 'RequiredItem', Pick: 'PickItem',
	Omit: 'OmitItem', Exclude: 'ExcludeItem', Extract: 'ExtractItem', Readonly: 'ReadonlyItem', Awaited: 'AwaitedItem',
};

/** Printed declarations, before deciding whether they go to one file or one per domain. */
export interface ReadableParts {
	/** Named models, the envelope and error types, sorted by name. */
	models: { name: string; code: string }[];
	/** Endpoint declarations grouped by domain (tag or first path segment), in spec order. */
	groups: { group: string; names: string[]; code: string }[];
}

export function buildReadable(doc: OpenApiDoc, opts: ReadableOptions = {}): ReadableParts {
	return new ReadableBuilder(doc, opts).build();
}

class ReadableBuilder {
	private readonly componentNames = new Map<string, string>();
	/** shape hash → model name for extracted inline shapes */
	private readonly modelByHash = new Map<string, string>();
	private readonly models: { name: string; schema: Schema }[] = [];
	private readonly used = new Set<string>();
	/** generated names (before renames) already handed out, so numbering ignores renames */
	private readonly generated = new Set<string>();
	private envelope?: { hash: string; schema: Schema; key: string; keyRequired: boolean; name: string };
	/** while printing a model body, its own hash must not collapse into its name */
	private printing?: string;

	constructor(private readonly doc: OpenApiDoc, private readonly opts: ReadableOptions) {}

	build(): ReadableParts {
		const operations = listOperations(this.doc);
		const prefix = commonPrefix(operations.map((o) => o.path));

		// 1. Named component schemas keep their names.
		for (const raw of Object.keys(this.doc.components?.schemas ?? {}).sort()) {
			const pascal = pascalCase(raw) || 'Schema';
			const name = this.named(RESERVED[pascal] ?? pascal);
			this.componentNames.set(raw, name);
		}
		// 2. A shared envelope ({ success, message, data }, { ok, result }, ...) becomes ApiResponse<T>.
		this.detectEnvelope(operations);
		// 3. Endpoints with readable names.
		const endpoints = this.describeEndpoints(operations, prefix);
		// 4. Inline shapes used more than once become models.
		this.extractModels(endpoints);
		// 5. Error responses declared in components.
		const errorModels = this.componentResponses();

		const componentSchemas = Object.entries(this.doc.components?.schemas ?? {});
		const models = [
			...componentSchemas.map(([raw, s]) => ({ name: this.componentNames.get(raw)!, schema: s as Schema })),
			...this.models,
			...errorModels,
		].map(({ name, schema }) => ({ name, code: this.declare(name, schema, '') }));
		if (this.envelope) {
			models.push({ name: this.envelope.name, code: this.printEnvelope() });
		}
		models.sort((a, b) => a.name.localeCompare(b.name));

		const groups: ReadableParts['groups'] = [];
		for (const e of endpoints) {
			let group = groups.find((g) => g.group === e.group);
			if (!group) {
				group = { group: e.group, names: [], code: '' };
				groups.push(group);
			}
			const code = this.printEndpoint(e);
			group.code += `${group.code ? '\n\n' : ''}${code}`;
			group.names.push(...declaredNames(code));
		}
		return { models, groups };
	}

	// ---------------------------------------------------------------- endpoints

	private describeEndpoints(operations: Operation[], prefix: string[]): Endpoint[] {
		const raw = operations.map((operation) => {
			const success = successBody(this.doc, operation.op.responses);
			const body = success ? deref(this.doc, success.schema) : undefined;
			let data: Endpoint['data'];
			if (body && this.envelope && this.isEnvelope(body)) {
				const props = (body.properties ?? {}) as Record<string, unknown>;
				const key = this.envelope.key;
				if (key in props) {
					data = { schema: props[key], required: Array.isArray(body.required) && (body.required as unknown[]).includes(key) };
				}
			}
			const requestBody = deref(this.doc, operation.op.requestBody);
			const contentType = pickContentType(requestBody?.content);
			const request = contentType
				? { schema: (requestBody!.content as Record<string, { schema?: unknown }>)[contentType]?.schema, contentType }
				: undefined;
			const params = [...operation.pathParameters, ...(Array.isArray(operation.op.parameters) ? operation.op.parameters : [])]
				.map((p) => deref(this.doc, p))
				.filter((p): p is Schema => !!p && typeof p.name === 'string');
			return { operation, body, bodyRaw: success?.schema, bodyContentType: success?.contentType, data, request, params };
		});

		const listish = (r: (typeof raw)[number]) => isListShape(this.doc, r.data ? r.data.schema : r.body);
		const collections = new Set(raw.filter((r) => r.operation.method === 'get' && listish(r)).map((r) => r.operation.path));
		const methodsByPath = new Map<string, Set<string>>();
		for (const r of raw) {
			methodsByPath.set(r.operation.path, (methodsByPath.get(r.operation.path) ?? new Set()).add(r.operation.method));
		}

		const endpoints: Endpoint[] = raw.map((r) => ({
			...r,
			base: this.named(endpointBase(r.operation, prefix, listish(r), collections, methodsByPath)),
			group: groupOf(r.operation, prefix),
		}));
		return endpoints;
	}

	private printEndpoint(e: Endpoint): string {
		const { operation, base } = e;
		const lines: string[] = [];
		const summary = typeof operation.op.summary === 'string' ? operation.op.summary.trim() : '';
		const showSummary = summary && summary.toUpperCase() !== operation.key.toUpperCase();
		lines.push(`/** ${escapeComment(operation.key + (showSummary ? ` - ${summary}` : ''))}${operation.op.deprecated ? ' @deprecated' : ''} */`);

		const pathParams = e.params.filter((p) => p.in === 'path');
		const queryParams = e.params.filter((p) => p.in === 'query');
		if (pathParams.length) {
			lines.push(this.declare(`${base}Params`, paramsSchema(pathParams, true), '', true));
		}
		if (queryParams.length) {
			lines.push(this.declare(`${base}Query`, paramsSchema(queryParams, false), '', true));
		}
		if (e.request?.schema !== undefined) {
			lines.push(this.declare(`${base}Body`, e.request.schema, ''));
		}
		if (e.data) {
			lines.push(this.declare(`${base}Data`, e.data.schema, ''));
			lines.push(`export type ${base}Response = ${this.envelope!.name}<${base}Data>;`);
		} else if (e.body && this.envelope && this.isEnvelope(e.body)) {
			lines.push(`export type ${base}Response = ${this.envelope.name};`);
		} else if (e.body) {
			lines.push(this.declare(`${base}Response`, e.bodyRaw ?? e.body, ''));
		}
		return lines.join('\n');
	}

	// ---------------------------------------------------------------- envelope

	/**
	 * An envelope is a set of properties every response repeats ({ success, message }) around one property
	 * whose schema changes per endpoint (the payload). Every property of every response is tried as the
	 * payload; the winner must cover 3+ endpoints and at least half of them, and its payload must vary.
	 */
	private detectEnvelope(operations: Operation[]): void {
		const bodies: Schema[] = [];
		for (const { op } of operations) {
			const success = successBody(this.doc, op.responses);
			const body = success ? deref(this.doc, success.schema) : undefined;
			if (body && body.properties && typeof body.properties === 'object') {
				bodies.push(body);
			}
		}
		const keys = new Set(bodies.flatMap((b) => Object.keys(b.properties as object)));

		interface Bucket { key: string; hash: string; schema: Schema; n: number; withKey: number; required: number; payloads: Set<string> }
		const buckets = new Map<string, Bucket>();
		for (const key of keys) {
			for (const body of bodies) {
				const hash = envelopeHash(body, key);
				if (!hash) {
					continue;
				}
				const id = `${key}\u0000${hash}`;
				const b = buckets.get(id) ?? { key, hash, schema: body, n: 0, withKey: 0, required: 0, payloads: new Set<string>() };
				b.n++;
				const props = body.properties as Record<string, unknown>;
				if (key in props) {
					b.withKey++;
					b.payloads.add(shapeHash(this.doc, props[key]));
					if (Array.isArray(body.required) && (body.required as unknown[]).includes(key)) {
						b.required++;
					}
				}
				buckets.set(id, b);
			}
		}

		const best = [...buckets.values()]
			// a payload that never changes is part of the envelope, not the payload
			.filter((b) => b.n >= 3 && b.n * 2 >= bodies.length && b.payloads.size >= 2)
			.sort((a, b) => b.n - a.n || b.payloads.size - a.payloads.size || a.key.localeCompare(b.key))[0];
		if (!best) {
			return;
		}
		this.envelope = {
			hash: best.hash,
			schema: best.schema,
			key: best.key,
			keyRequired: best.required * 2 > best.withKey,
			name: this.claim('ApiResponse'),
		};
	}

	private isEnvelope(body: Schema): boolean {
		return !!this.envelope && envelopeHash(body, this.envelope.key) === this.envelope.hash;
	}

	private printEnvelope(): string {
		const env = this.envelope!;
		const props = { ...((env.schema.properties ?? {}) as Record<string, unknown>) };
		delete props[env.key];
		const required = new Set(((env.schema.required ?? []) as string[]).filter((k) => k !== env.key));
		const lines = Object.entries(props).map(([key, value]) => this.property(key, value, required.has(key), '  '));
		lines.push(`  ${propertyKey(env.key)}${env.keyRequired ? '' : '?'}: T;`);
		return `/** Shape every response shares. */\nexport interface ${env.name}<T = never> {\n${lines.join('\n')}\n}`;
	}

	// ---------------------------------------------------------------- models

	/** Finds object shapes repeated across the spec and gives each one a name. */
	private extractModels(endpoints: Endpoint[]): void {
		const seen = new Map<string, { schema: Schema; count: number; votes: Map<string, number>; firstSeen: number }>();
		let order = 0;
		const componentHashes = new Map<string, string>();
		for (const [raw, s] of Object.entries(this.doc.components?.schemas ?? {})) {
			componentHashes.set(shapeHash(this.doc, s), this.componentNames.get(raw)!);
		}

		const visit = (value: unknown, names: { name: string; weight: number }[], depth: number, root: string) => {
			if (!value || typeof value !== 'object' || depth > 12) {
				return;
			}
			const ref = (value as { $ref?: unknown }).$ref;
			if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
				return;
			}
			const s = deref(this.doc, value);
			if (!s) {
				return;
			}
			for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
				if (Array.isArray(s[key])) {
					(s[key] as unknown[]).forEach((x) => visit(x, names, depth + 1, root));
				}
			}
			if (s.items) {
				visit(s.items, names.map((n) => ({ ...n, name: singular(n.name) })), depth + 1, root);
			}
			const props = s.properties as Record<string, unknown> | undefined;
			if (!props || Object.keys(props).length === 0) {
				return;
			}
			const hash = shapeHash(this.doc, s);
			if (!componentHashes.has(hash)) {
				const entry = seen.get(hash) ?? { schema: s, count: 0, votes: new Map(), firstSeen: order++ };
				entry.count++;
				for (const { name, weight } of names) {
					if (name) {
						entry.votes.set(name, (entry.votes.get(name) ?? 0) + weight);
					}
				}
				seen.set(hash, entry);
			}
			for (const [key, child] of Object.entries(props)) {
				const name = GENERIC_PROPS.has(key) ? `${root}Item` : pascalCase(key);
				visit(child, [{ name: name === 'ItemItem' ? 'Item' : name, weight: GENERIC_PROPS.has(key) ? 1 : 3 }], depth + 1, root);
			}
		};

		for (const e of endpoints) {
			const root = singular(pascalCase(e.group)) || 'Item';
			// CRUD endpoints name their data after the resource (GetFolder → Folder); actions after
			// the action (AuthLogin → AuthLoginResult), so the model never clashes with the endpoint.
			const crud = /^(Get|List|Create|Update|Replace|Delete)(?=[A-Z])/.exec(e.base);
			const noun = crud ? singular(e.base.slice(crud[0].length)) : `${e.base}Result`;
			if (e.data) {
				const isPage = isListShape(this.doc, e.data.schema) && !isArraySchema(this.doc, e.data.schema);
				visit(e.data.schema, [{ name: isPage ? `${noun}Page` : noun, weight: 2 }], 0, root);
			} else if (e.body && !(this.envelope && this.isEnvelope(e.body))) {
				visit(e.body, [{ name: noun, weight: 2 }], 0, root);
			}
			if (e.request?.schema) {
				// The body itself gets <Base>Body; only what is nested inside it can become a model.
				const body = deref(this.doc, e.request.schema);
				for (const [key, child] of Object.entries((body?.properties ?? {}) as Record<string, unknown>)) {
					const name = GENERIC_PROPS.has(key) ? `${root}Item` : pascalCase(key);
					visit(child, [{ name: name === 'ItemItem' ? 'Item' : name, weight: GENERIC_PROPS.has(key) ? 1 : 3 }], 1, root);
				}
			}
		}

		const candidates = [...seen.entries()]
			// A repeated one-property object ({ id }) reads better inline than as a model.
			.filter(([, v]) => v.count >= 2 && Object.keys((v.schema.properties ?? {}) as object).length >= 2)
			.map(([hash, v]) => ({
				hash,
				schema: v.schema,
				weight: [...v.votes.values()].reduce((a, b) => a + b, 0),
				names: rankNames(v.votes),
				firstSeen: v.firstSeen,
			}))
			.sort((a, b) => b.weight - a.weight || a.firstSeen - b.firstSeen);

		for (const c of candidates) {
			const wanted = c.names.map((n) => this.rename(RESERVED[n] ?? n)).filter(Boolean);
			const free = wanted.find((n) => !this.used.has(n));
			const name = this.claim(free ?? wanted[0] ?? 'Model');
			this.modelByHash.set(c.hash, name);
			this.models.push({ name, schema: c.schema });
		}
		for (const [hash, name] of componentHashes) {
			this.modelByHash.set(hash, name);
		}
	}

	private componentResponses(): { name: string; schema: Schema }[] {
		const out: { name: string; schema: Schema }[] = [];
		for (const [raw, value] of Object.entries(this.doc.components?.responses ?? {})) {
			const response = deref(this.doc, value);
			const type = pickContentType(response?.content);
			const schema = type ? (response!.content as Record<string, { schema?: unknown }>)[type]?.schema : undefined;
			const s = deref(this.doc, schema);
			if (!s) {
				continue;
			}
			const pascal = pascalCase(raw);
			const name = this.named(RESERVED[pascal] ?? (pascal.startsWith('Api') ? pascal : `Api${pascal}`));
			out.push({ name, schema: s });
		}
		return out;
	}

	// ---------------------------------------------------------------- printing

	/** `export interface X {...}` for plain objects, `export type X = ...` for anything else. */
	private declare(name: string, schema: unknown, indent: string, standalone = false): string {
		const s = deref(this.doc, schema);
		const doc = s && typeof s.description === 'string' ? jsdoc(s.description, indent) : '';
		const hash = s ? shapeHash(this.doc, s) : undefined;
		const own = !!hash && this.modelByHash.get(hash) === name;
		const previous = this.printing;
		// Declaring the model itself (or a standalone shape like Params): print it in full, not as a model name.
		if (own || standalone || (hash && !this.modelByHash.has(hash))) {
			this.printing = hash;
		}
		try {
			if (s && isPlainObject(s) && hash === this.printing) {
				return `${doc}export interface ${name} ${this.printObject(s, indent)}`;
			}
			return `${doc}export type ${name} = ${this.print(schema, indent)};`;
		} finally {
			this.printing = previous;
		}
	}

	private depth = 0;

	private print(value: unknown, indent: string): string {
		// Self-referencing inline schemas (not through components.schemas) would recurse forever.
		if (this.depth > 30) {
			return 'unknown';
		}
		this.depth++;
		try {
			return this.printInner(value, indent);
		} finally {
			this.depth--;
		}
	}

	private printInner(value: unknown, indent: string): string {
		if (value === true || value === undefined) {
			return 'unknown';
		}
		if (value === false) {
			return 'never';
		}
		if (!value || typeof value !== 'object') {
			return 'unknown';
		}
		const ref = (value as { $ref?: unknown }).$ref;
		if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
			const raw = decodeURIComponent(ref.slice('#/components/schemas/'.length).replace(/~1/g, '/').replace(/~0/g, '~'));
			const name = this.componentNames.get(raw);
			if (name) {
				return withNull(name, value as Schema);
			}
		}
		const s = deref(this.doc, value);
		if (!s) {
			return 'unknown';
		}
		if (s.properties && Object.keys(s.properties).length) {
			const hash = shapeHash(this.doc, s);
			const model = this.modelByHash.get(hash);
			if (model && hash !== this.printing) {
				return model;
			}
		}

		let out: string;
		if ('const' in s) {
			out = literal(s.const);
		} else if (Array.isArray(s.enum)) {
			out = union(s.enum.map(literal));
		} else if (Array.isArray(s.oneOf) || Array.isArray(s.anyOf)) {
			out = union(((s.oneOf ?? s.anyOf) as unknown[]).map((x) => this.print(x, indent)));
		} else if (Array.isArray(s.allOf)) {
			const parts = (s.allOf as unknown[]).map((x) => this.print(x, indent));
			out = parts.length === 1 ? parts[0] : parts.map((p) => (p.includes(' | ') ? `(${p})` : p)).join(' & ');
		} else {
			const types = Array.isArray(s.type) ? (s.type as string[]) : typeof s.type === 'string' ? [s.type] : inferTypes(s);
			out = types.length ? union(types.map((t) => this.printType(t, s, indent))) : 'unknown';
		}
		return withNull(out, s);
	}

	private printType(type: string, s: Schema, indent: string): string {
		switch (type) {
			case 'string':
				return s.format === 'binary' ? 'Blob' : 'string';
			case 'integer':
			case 'number':
				return 'number';
			case 'boolean':
				return 'boolean';
			case 'null':
				return 'null';
			case 'array': {
				const item = this.print(s.items, indent);
				return /[|&\s]/.test(item) && !item.startsWith('{') ? `(${item})[]` : `${item}[]`;
			}
			case 'object':
				return this.printObject(s, indent);
			default:
				return 'unknown';
		}
	}

	private printObject(s: Schema, indent: string): string {
		const props = (s.properties ?? {}) as Record<string, unknown>;
		const keys = Object.keys(props);
		const extra = s.additionalProperties;
		if (keys.length === 0) {
			if (extra === false) {
				return 'Record<string, never>';
			}
			return `Record<string, ${extra && typeof extra === 'object' ? this.print(extra, indent) : 'unknown'}>`;
		}
		const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
		const inner = `${indent}  `;
		const lines = keys.map((key) => this.property(key, props[key], required.has(key), inner));
		if (extra && extra !== false) {
			lines.push(`${inner}[key: string]: ${typeof extra === 'object' ? 'unknown' : 'unknown'};`);
		}
		return `{\n${lines.join('\n')}\n${indent}}`;
	}

	private property(key: string, value: unknown, required: boolean, indent: string): string {
		const s = deref(this.doc, value);
		const notes: string[] = [];
		if (s && typeof s.description === 'string' && s.description.trim()) {
			notes.push(s.description.trim());
		}
		if (s?.deprecated) {
			notes.push('@deprecated');
		}
		const doc = notes.length ? jsdoc(notes.join('\n'), indent) : '';
		return `${doc}${indent}${propertyKey(key)}${required ? '' : '?'}: ${this.print(value, indent)};`;
	}

	// ---------------------------------------------------------------- names

	private claim(name: string): string {
		let candidate = name;
		for (let i = 2; this.used.has(candidate); i++) {
			candidate = `${name}${i}`;
		}
		this.used.add(candidate);
		return candidate;
	}

	/**
	 * Final name for a generated one. Duplicates are numbered first (GetMusic, GetMusic2), then the rename
	 * keyed by that exact name applies: each key renames one type, and a numbered name can be renamed.
	 */
	private named(auto: string): string {
		let generated = auto;
		for (let i = 2; this.generated.has(generated) || this.used.has(generated); i++) {
			generated = `${auto}${i}`;
		}
		this.generated.add(generated);
		return this.claim(this.rename(generated));
	}

	private rename(name: string): string {
		return this.opts.renames?.[name] ?? name;
	}
}

// -------------------------------------------------------------------- helpers

/**
 * Best names first. When the top suggestions tie and share leading words
 * (AuthLoginResult, AuthRegisterResult), their common part comes first (AuthResult).
 */
function rankNames(votes: Map<string, number>): string[] {
	const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	const top = ranked.filter(([, w]) => w === ranked[0]?.[1]).map(([n]) => n);
	const names = ranked.map(([n]) => n);
	if (top.length > 1) {
		const split = top.map((n) => n.match(/[A-Z_][a-z0-9]*|[0-9]+/g) ?? [n]);
		const prefix: string[] = [];
		for (let i = 0; split.every((w) => w.length > i + 1 && w[i] === split[0][i]); i++) {
			prefix.push(split[0][i]);
		}
		const lasts = new Set(split.map((w) => w[w.length - 1]));
		if (prefix.length) {
			names.unshift(prefix.join('') + (lasts.size === 1 ? [...lasts][0] : ''));
		}
	}
	return [...new Set(names)];
}

function declaredNames(code: string): string[] {
	return [...code.matchAll(/^export (?:interface|type) ([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
}

function successBody(doc: OpenApiDoc, responses: unknown): { schema: unknown; contentType: string } | undefined {
	if (!responses || typeof responses !== 'object') {
		return undefined;
	}
	const codes = Object.keys(responses).filter((c) => /^2(\d\d|XX)$/i.test(c)).sort();
	for (const code of codes) {
		const response = deref(doc, (responses as Record<string, unknown>)[code]);
		const contentType = pickContentType(response?.content);
		if (contentType) {
			return { schema: (response!.content as Record<string, { schema?: unknown }>)[contentType]?.schema, contentType };
		}
	}
	return undefined;
}

/** Hash of a response body without its payload property: equal for every response that shares the envelope. */
function envelopeHash(body: Schema, payloadKey: string): string | undefined {
	const props = { ...((body.properties ?? {}) as Record<string, unknown>) };
	delete props[payloadKey];
	if (Object.keys(props).length === 0) {
		return undefined;
	}
	const required = ((body.required ?? []) as string[]).filter((k) => k !== payloadKey).sort();
	return hashOf(strip({ type: body.type ?? 'object', properties: props, required }), 16);
}

function shapeHash(doc: OpenApiDoc, s: unknown): string {
	return hashOf(strip(deref(doc, s) ?? s), 16);
}

/** Drops documentation-only keys, so two equal shapes with different descriptions still match. */
function strip(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(strip);
	}
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (!SKIP_KEYS.has(k)) {
				out[k] = k === 'properties' && v && typeof v === 'object'
					? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, strip(pv)]))
					: strip(v);
			}
		}
		if (Array.isArray(out.required)) {
			out.required = [...(out.required as string[])].sort();
		}
		return out;
	}
	return value;
}

function isPlainObject(s: Schema): boolean {
	const t = s.type;
	const objectType = t === undefined || t === 'object' || (Array.isArray(t) && t.length === 1 && t[0] === 'object');
	return objectType && !!s.properties && Object.keys(s.properties).length > 0 && !s.anyOf && !s.oneOf && !s.allOf && !s.nullable;
}

function isArraySchema(doc: OpenApiDoc, schema: unknown): boolean {
	const s = deref(doc, schema);
	return !!s && (s.type === 'array' || (Array.isArray(s.type) && s.type.includes('array')));
}

/** A list endpoint returns an array, or a page object: an array next to a cursor/count/total. */
function isListShape(doc: OpenApiDoc, schema: unknown): boolean {
	if (isArraySchema(doc, schema)) {
		return true;
	}
	const s = deref(doc, schema);
	const props = (s?.properties ?? {}) as Record<string, unknown>;
	const keys = Object.keys(props);
	const hasArray = keys.some((k) => isArraySchema(doc, props[k]));
	return hasArray && keys.some((k) => PAGE_PROPS.has(k) || k === 'items');
}

function inferTypes(s: Schema): string[] {
	if (s.properties || s.additionalProperties) {
		return ['object'];
	}
	if (s.items) {
		return ['array'];
	}
	return [];
}

function withNull(type: string, s: Schema): string {
	return s.nullable === true && !/\bnull\b/.test(type) ? union([type, 'null']) : type;
}

function union(parts: string[]): string {
	const unique = [...new Set(parts)];
	return unique.length === 0 ? 'never' : unique.join(' | ');
}

function literal(value: unknown): string {
	return value === null ? 'null' : JSON.stringify(value) ?? 'unknown';
}

function propertyKey(key: string): string {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

function jsdoc(text: string, indent: string): string {
	const lines = text.replace(/\*\//g, '*\\/').split(/\r?\n/).map((l) => l.trimEnd());
	return lines.length === 1
		? `${indent}/** ${lines[0]} */\n`
		: `${indent}/**\n${lines.map((l) => `${indent} * ${l}`.trimEnd()).join('\n')}\n${indent} */\n`;
}

function escapeComment(text: string): string {
	return text.replace(/\*\//g, '*\\/').replace(/\s+/g, ' ');
}

function paramsSchema(params: Schema[], allRequired: boolean): Schema {
	const properties: Record<string, unknown> = {};
	const required: string[] = [];
	for (const p of params) {
		const name = p.name as string;
		const schema = { ...((p.schema as Schema | undefined) ?? {}) };
		if (typeof p.description === 'string' && !schema.description) {
			schema.description = p.description;
		}
		properties[name] = schema;
		if (allRequired || p.required === true) {
			required.push(name);
		}
	}
	return { type: 'object', properties, required };
}

// -------------------------------------------------------------------- naming

const CLEAN_OPERATION_ID = /^[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*$/;

/** Leading literal segments every path shares (`/api`), dropped from the names. */
export function commonPrefix(paths: string[]): string[] {
	if (paths.length < 2) {
		return [];
	}
	const split = paths.map(segments);
	const prefix: string[] = [];
	for (let i = 0; ; i++) {
		const seg = split[0][i];
		if (seg === undefined || isParam(seg) || !split.every((s) => s[i] === seg && s.length > i + 1)) {
			return prefix;
		}
		prefix.push(seg);
	}
}

/**
 * GET /folders → ListFolders, POST /folders → CreateFolder, GET /folders/{id} → GetFolder,
 * PUT /folders/{id} → UpdateFolder, DELETE /folders/{id} → DeleteFolder, POST /auth/login → AuthLogin.
 */
export function endpointBase(
	{ path, method, op }: Operation,
	prefix: string[],
	listish: boolean,
	collections: Set<string>,
	methodsByPath: Map<string, Set<string>>,
): string {
	const id = op.operationId;
	// FastAPI's generated ids (`read_item_items__item_id__get`) are long and noisy: use the path instead.
	if (typeof id === 'string' && id.length <= 40 && !id.includes('__') && CLEAN_OPERATION_ID.test(id)) {
		const name = pascalCase(id);
		if (name) {
			return name;
		}
	}
	const segs = segments(path).slice(prefix.length).filter((s) => !/^v\d+$/i.test(s));
	const parts: string[] = [];
	segs.forEach((seg, i) => {
		if (!isParam(seg)) {
			const next = segs[i + 1];
			parts.push(next && isParam(next) ? singular(pascalCase(seg)) : pascalCase(seg));
		}
	});
	const endsWithParam = segs.length > 0 && isParam(segs[segs.length - 1]);
	const noun = parts.join('') || 'Root';
	switch (method) {
		case 'get':
			return (!endsWithParam && listish ? 'List' : 'Get') + noun;
		case 'post':
			if (!endsWithParam && collections.has(path) && parts.length) {
				return `Create${parts.slice(0, -1).join('')}${singular(parts[parts.length - 1])}`;
			}
			return noun;
		case 'put':
			return (methodsByPath.get(path)?.has('patch') ? 'Replace' : 'Update') + noun;
		case 'patch':
			return `Update${noun}`;
		case 'delete':
			return `Delete${noun}`;
		default:
			return pascalCase(method) + noun;
	}
}

function groupOf({ path, op }: Operation, prefix: string[]): string {
	const tag = Array.isArray(op.tags) && typeof op.tags[0] === 'string' ? op.tags[0] : undefined;
	if (tag) {
		return tag;
	}
	const first = segments(path).slice(prefix.length).find((s) => !isParam(s) && !/^v\d+$/i.test(s));
	return first ?? 'root';
}

function segments(path: string): string[] {
	return path.split('/').filter(Boolean);
}

function isParam(segment: string): boolean {
	return /^\{.+\}$/.test(segment);
}

/** `Folders` → `Folder`, `Activities` → `Activity`, `Boxes` → `Box`, `Status` stays. */
export function singular(word: string): string {
	if (/ies$/.test(word) && word.length > 4) {
		return `${word.slice(0, -3)}y`;
	}
	if (/(ss|us|is|news|data|metadata|series|species)$/i.test(word)) {
		return word;
	}
	if (/(sh|ch|x|z|ss)es$/.test(word)) {
		return word.slice(0, -2);
	}
	if (/s$/.test(word) && word.length > 2) {
		return word.slice(0, -1);
	}
	return word;
}

/** `change-password` → `ChangePassword`, `listFiles` → `ListFiles`, `2fa` → `_2fa` (valid identifier). */
export function pascalCase(input: string): string {
	const words = input
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean);
	const name = words.map((w) => w[0].toUpperCase() + w.slice(1)).join('');
	return /^[0-9]/.test(name) ? `_${name}` : name;
}
