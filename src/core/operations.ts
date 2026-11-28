import type { OpenApiDoc } from './spec';

export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface Operation {
	path: string;
	method: HttpMethod;
	/** `GET /api/folders/{id}` */
	key: string;
	op: Record<string, unknown>;
	/** Path-level parameters, which apply to every method of the path. */
	pathParameters: unknown[];
}

export function listOperations(doc: OpenApiDoc): Operation[] {
	const out: Operation[] = [];
	for (const [path, item] of Object.entries(doc.paths ?? {})) {
		if (!item || typeof item !== 'object') {
			continue;
		}
		const pathParameters = Array.isArray(item.parameters) ? item.parameters : [];
		for (const method of HTTP_METHODS) {
			const op = item[method];
			if (op && typeof op === 'object') {
				out.push({ path, method, key: `${method.toUpperCase()} ${path}`, op: op as Record<string, unknown>, pathParameters });
			}
		}
	}
	return out;
}

/** Follows local `#/...` references (also chains of them). Returns undefined for external or broken refs. */
export function deref(doc: OpenApiDoc, value: unknown, depth = 0): Record<string, unknown> | undefined {
	if (!value || typeof value !== 'object' || depth > 20) {
		return undefined;
	}
	const ref = (value as { $ref?: unknown }).$ref;
	if (typeof ref !== 'string') {
		return value as Record<string, unknown>;
	}
	if (!ref.startsWith('#/')) {
		return undefined;
	}
	let target: unknown = doc;
	for (const raw of ref.slice(2).split('/')) {
		const part = raw.replace(/~1/g, '/').replace(/~0/g, '~');
		target = target && typeof target === 'object' ? (target as Record<string, unknown>)[part] : undefined;
	}
	return deref(doc, target, depth + 1);
}

/** Prefers application/json, then any *json type, then the first one. */
export function pickContentType(content: unknown): string | undefined {
	if (!content || typeof content !== 'object') {
		return undefined;
	}
	const types = Object.keys(content);
	return types.find((t) => t === 'application/json')
		?? types.find((t) => /[/+]json\b/i.test(t))
		?? types[0];
}
