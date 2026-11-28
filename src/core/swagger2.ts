import { SpecError, type OpenApiDoc } from './spec';

/**
 * Swagger 2.0 → OpenAPI 3.0, in memory, with swagger2openapi (the converter behind most tools).
 * Small problems in the source are patched instead of failing, like most editors do.
 */
export async function convertSwagger2(doc: OpenApiDoc): Promise<OpenApiDoc> {
	const { convertObj } = await import('swagger2openapi');
	try {
		const result = await convertObj(structuredClone(doc) as never, { patch: true, warnOnly: true, resolve: false });
		return result.openapi as unknown as OpenApiDoc;
	} catch (err) {
		throw new SpecError(`Couldn't convert this Swagger 2.0 document to OpenAPI 3: ${err instanceof Error ? err.message : String(err)}`);
	}
}
