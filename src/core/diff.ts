import { listOperations } from './operations';
import { hashOf, type OpenApiDoc } from './spec';

/** Short hashes of each operation and each named schema, kept between syncs to tell what changed. */
export interface Fingerprint {
	operations: Record<string, string>;
	schemas: Record<string, string>;
}

export interface SpecDiff {
	added: string[];
	removed: string[];
	modified: string[];
	schemasChanged: string[];
}

export function fingerprint(doc: OpenApiDoc): Fingerprint {
	const operations: Record<string, string> = {};
	for (const { key, op, pathParameters } of listOperations(doc)) {
		operations[key] = hashOf({ op, pathParameters }, 16);
	}
	const schemas: Record<string, string> = {};
	for (const [name, schema] of Object.entries(doc.components?.schemas ?? {})) {
		schemas[name] = hashOf(schema, 16);
	}
	return { operations, schemas };
}

export function diffFingerprints(before: Fingerprint, after: Fingerprint): SpecDiff {
	const keys = (o: Record<string, string>) => Object.keys(o);
	const added = keys(after.operations).filter((k) => !(k in before.operations));
	const removed = keys(before.operations).filter((k) => !(k in after.operations));
	const modified = keys(after.operations).filter((k) => k in before.operations && before.operations[k] !== after.operations[k]);
	const schemaNames = new Set([...keys(before.schemas), ...keys(after.schemas)]);
	const schemasChanged = [...schemaNames].filter((n) => before.schemas[n] !== after.schemas[n]);
	return { added: added.sort(), removed: removed.sort(), modified: modified.sort(), schemasChanged: schemasChanged.sort() };
}

export function isEmptyDiff(d: SpecDiff): boolean {
	return d.added.length + d.removed.length + d.modified.length + d.schemasChanged.length === 0;
}

/** "2 new, 1 removed, 3 changed endpoints, 1 schema changed" */
export function summarizeDiff(d: SpecDiff): string {
	const parts: string[] = [];
	if (d.added.length) {
		parts.push(`${d.added.length} new`);
	}
	if (d.removed.length) {
		parts.push(`${d.removed.length} removed`);
	}
	if (d.modified.length) {
		parts.push(`${d.modified.length} changed`);
	}
	let text = parts.length ? `${parts.join(', ')} endpoint${d.added.length + d.removed.length + d.modified.length === 1 ? '' : 's'}` : '';
	if (d.schemasChanged.length) {
		const s = `${d.schemasChanged.length} schema${d.schemasChanged.length === 1 ? '' : 's'} changed`;
		text = text ? `${text}, ${s}` : s;
	}
	return text || 'no endpoint changes (only descriptions or metadata)';
}

export function describeDiff(d: SpecDiff): string[] {
	return [
		...d.added.map((k) => `  + ${k}`),
		...d.removed.map((k) => `  - ${k}`),
		...d.modified.map((k) => `  ~ ${k}`),
		...d.schemasChanged.map((n) => `  ~ schema ${n}`),
	];
}
