import type { ReadableParts } from './readable';

export interface OutputFile {
	/** Path relative to the output folder (split mode) or '' for the single output file. */
	path: string;
	content: string;
}

export interface LayoutOptions {
	header: string;
	/** openapi-typescript's `paths`/`components`, when the user wants them too. */
	raw?: string;
	/** Extension used in relative imports: '' (bundlers, the default) or '.js' (Node16/NodeNext). */
	importExtension: string;
}

/** Everything in one file: models first, then each domain's endpoints, then the raw types if asked. */
export function layoutSingle(parts: ReadableParts, opts: LayoutOptions): string {
	const sections: string[] = [opts.header];
	if (parts.models.length) {
		sections.push(`// ---------- Models ----------\n\n${parts.models.map((m) => m.code).join('\n\n')}`);
	}
	for (const g of parts.groups) {
		sections.push(`// ---------- ${g.group} ----------\n\n${g.code}`);
	}
	if (opts.raw) {
		sections.push(`// ---------- Raw OpenAPI types (openapi-typescript) ----------\n\n${opts.raw}`);
	}
	return `${sections.join('\n\n')}\n`;
}

/**
 * One file per domain plus `common.ts` (models shared by several domains, the envelope, errors) and an
 * `index.ts` that re-exports everything. A model used by a single domain lives in that domain's file.
 */
export function layoutSplit(parts: ReadableParts, opts: LayoutOptions): OutputFile[] {
	const modelNames = new Set(parts.models.map((m) => m.name));
	const modelRefs = new Map(parts.models.map((m) => [m.name, references(m.code, modelNames, m.name)]));
	const fileOf = fileNames(parts.groups.map((g) => g.group));

	// Which domains need each model, directly or through another model.
	const users = new Map<string, Set<string>>(parts.models.map((m) => [m.name, new Set<string>()]));
	for (const g of parts.groups) {
		for (const ref of references(g.code, modelNames)) {
			users.get(ref)!.add(g.group);
		}
	}
	const COMMON = '\u0000common';
	const propagate = () => {
		let changed = true;
		while (changed) {
			changed = false;
			for (const [name, refs] of modelRefs) {
				for (const ref of refs) {
					const target = users.get(ref)!;
					for (const u of users.get(name)!) {
						if (!target.has(u)) {
							target.add(u);
							changed = true;
						}
					}
				}
			}
		}
	};
	propagate();
	// Unused models (and what they use) stay in common.
	for (const set of users.values()) {
		if (set.size === 0) {
			set.add(COMMON);
		}
	}
	propagate();

	const home = new Map<string, string>(); // model → group, or COMMON
	for (const [name, set] of users) {
		home.set(name, set.size === 1 ? [...set][0] : COMMON);
	}

	const files: OutputFile[] = [];
	const ext = opts.importExtension;

	const commonModels = parts.models.filter((m) => home.get(m.name) === COMMON);
	if (commonModels.length) {
		files.push({ path: 'common.ts', content: `${opts.header}\n\n${commonModels.map((m) => m.code).join('\n\n')}\n` });
	}

	for (const g of parts.groups) {
		const own = parts.models.filter((m) => home.get(m.name) === g.group);
		const body = [...own.map((m) => m.code), g.code].join('\n\n');
		const needed = [...references(body, modelNames)].filter((n) => home.get(n) === COMMON).sort();
		const imports = needed.length ? `import type { ${needed.join(', ')} } from './common${ext}';\n\n` : '';
		const sections = [own.length ? `// ---------- Models ----------\n\n${own.map((m) => m.code).join('\n\n')}` : '', `// ---------- Endpoints ----------\n\n${g.code}`]
			.filter(Boolean)
			.join('\n\n');
		files.push({ path: `${fileOf.get(g.group)}.ts`, content: `${opts.header}\n\n${imports}${sections}\n` });
	}

	if (opts.raw) {
		files.push({ path: 'openapi.ts', content: `${opts.header}\n\n${opts.raw}\n` });
	}

	const reexports = files
		.map((f) => f.path.replace(/\.ts$/, ''))
		.filter((p) => p !== 'openapi')
		.map((p) => `export type * from './${p}${ext}';`);
	if (opts.raw && /^export interface paths\b/m.test(opts.raw)) {
		reexports.push(`export type { paths, components, operations } from './openapi${ext}';`);
	}
	files.push({ path: 'index.ts', content: `${opts.header}\n\n${reexports.join('\n')}\n` });
	return files;
}

/** Model names used in a piece of code (comments and string literals don't count). */
function references(code: string, names: Set<string>, self?: string): Set<string> {
	const clean = code
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/\/\/.*$/gm, ' ')
		.replace(/"(?:[^"\\]|\\.)*"/g, '""');
	const found = new Set<string>();
	for (const [word] of clean.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
		if (word !== self && names.has(word)) {
			found.add(word);
		}
	}
	return found;
}

/** `files` → `files`, `API Keys` → `api-keys`; never `common`, `index` or `openapi`, never twice. */
function fileNames(groups: string[]): Map<string, string> {
	const used = new Set(['common', 'index', 'openapi']);
	const out = new Map<string, string>();
	for (const group of groups) {
		const base = group
			.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'api';
		let name = used.has(base) ? `${base}-api` : base;
		for (let i = 2; used.has(name); i++) {
			name = `${base}-${i}`;
		}
		used.add(name);
		out.set(group, name);
	}
	return out;
}
