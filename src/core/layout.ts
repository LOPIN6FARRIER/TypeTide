import { posix } from 'node:path';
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
	/**
	 * Split layout only: domain (its name or its file name, case and dashes ignored) → where its file goes,
	 * relative to the output folder (`../features/auth/api.ts`). A value ending in `/` is a folder that
	 * gets `<domain>.ts`. Imports between the files follow them.
	 */
	placement?: Record<string, string>;
	/** The output folder relative to the project (`src/types/api`), so imports can climb out of it and back. */
	outputDir?: string;
	warn?: (message: string) => void;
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
	const fileOf = domainFileNames(parts.groups.map((g) => g.group));
	const pathOf = placeDomains(fileOf, opts);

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
	const base = opts.outputDir ?? '';
	const importPath = (from: string, to: string) => `${relativeImport(posix.join(base, from), posix.join(base, to))}${ext}`;

	const commonModels = parts.models.filter((m) => home.get(m.name) === COMMON);
	if (commonModels.length) {
		files.push({ path: 'common.ts', content: `${opts.header}\n\n${commonModels.map((m) => m.code).join('\n\n')}\n` });
	}

	for (const g of parts.groups) {
		const own = parts.models.filter((m) => home.get(m.name) === g.group);
		const body = [...own.map((m) => m.code), g.code].join('\n\n');
		const file = pathOf.get(g.group)!;
		const needed = [...references(body, modelNames)].filter((n) => home.get(n) === COMMON).sort();
		const imports = needed.length ? `import type { ${needed.join(', ')} } from '${importPath(file, 'common.ts')}';\n\n` : '';
		const sections = [own.length ? `// ---------- Models ----------\n\n${own.map((m) => m.code).join('\n\n')}` : '', `// ---------- Endpoints ----------\n\n${g.code}`]
			.filter(Boolean)
			.join('\n\n');
		files.push({ path: file, content: `${opts.header}\n\n${imports}${sections}\n` });
	}

	if (opts.raw) {
		files.push({ path: 'openapi.ts', content: `${opts.header}\n\n${opts.raw}\n` });
	}

	const reexports = files
		.filter((f) => f.path !== 'openapi.ts')
		.map((f) => `export type * from '${importPath('index.ts', f.path)}';`);
	if (opts.raw && /^export interface paths\b/m.test(opts.raw)) {
		reexports.push(`export type { paths, components, operations } from '${importPath('index.ts', 'openapi.ts')}';`);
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

/** Where each domain's file goes, relative to the output folder. Two files in one place is an error. */
function placeDomains(fileOf: Map<string, string>, opts: LayoutOptions): Map<string, string> {
	const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
	const wanted = new Map(Object.entries(opts.placement ?? {}).map(([domain, target]) => [key(domain), { domain, target }]));
	const used = new Set<string>();
	const out = new Map<string, string>();
	for (const [group, file] of fileOf) {
		const hit = wanted.get(key(file)) ?? wanted.get(key(group));
		let target = `${file}.ts`;
		if (hit) {
			used.add(hit.domain);
			target = posix.normalize(hit.target.endsWith('/') ? posix.join(hit.target, `${file}.ts`) : hit.target);
		}
		out.set(group, target);
	}
	for (const { domain } of wanted.values()) {
		if (!used.has(domain)) {
			opts.warn?.(`domainOutputs: the spec has no domain "${domain}" (domains: ${[...fileOf.values()].join(', ')}).`);
		}
	}
	const taken = new Map<string, string>([['common.ts', 'common'], ['index.ts', 'index'], ['openapi.ts', 'openapi']]);
	for (const [group, target] of out) {
		const other = taken.get(target.toLowerCase());
		if (other !== undefined) {
			throw new Error(`domainOutputs: "${group}" and "${other}" would both be written to ${target}.`);
		}
		taken.set(target.toLowerCase(), group);
	}
	return out;
}

/** `./common`, `../../types/api/common`: from one generated file to another, both relative to the project. */
function relativeImport(from: string, to: string): string {
	// A deep virtual root keeps `..` segments meaningful without touching the real file system or cwd.
	const root = `/${'_/'.repeat(64)}`;
	const rel = posix.relative(posix.dirname(root + from), root + to).replace(/(\.d)?\.[cm]?ts$/i, '');
	return rel.startsWith('../') ? rel : `./${rel}`;
}

/** `files` → `files`, `API Keys` → `api-keys`; never `common`, `index` or `openapi`, never twice. */
export function domainFileNames(groups: string[]): Map<string, string> {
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
