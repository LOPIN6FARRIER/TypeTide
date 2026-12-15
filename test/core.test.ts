import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { diffFingerprints, fingerprint } from '../src/core/diff';
import { generateTypes } from '../src/core/generate';
import { loadSpec, parseSpec, type OpenApiDoc } from '../src/core/spec';

const fixture = (name: string): OpenApiDoc => parseSpec(readFileSync(join(__dirname, '..', 'test', 'fixtures', name), 'utf8'));
const single = async (doc: OpenApiDoc) =>
	(await generateTypes(doc, { source: 'test', split: false, includePaths: false, importExtension: '' }))[0].content;

test('envelope APIs get ApiResponse<T> and CRUD names', async () => {
	const out = await single(fixture('files-api.json'));
	assert.match(out, /export interface ApiResponse<T = never> \{\n  success: true;\n  message: string;\n  data\?: T;\n\}/);
	assert.match(out, /export type ListFoldersResponse = ApiResponse<ListFoldersData>;/);
	assert.match(out, /export interface CreateFolderBody \{/);
	assert.match(out, /export interface GetFolderParams \{\n  id: string;\n\}/);
	assert.doesNotMatch(out, /paths\["/);
});

test('the envelope is found by structure, whatever its names', async () => {
	const doc = fixture('files-api.json');
	for (const op of Object.values(doc.paths ?? {}).flatMap((p) => Object.values(p ?? {}))) {
		const media = (op as any)?.responses?.['200']?.content?.['application/json'] ?? (op as any)?.responses?.['201']?.content?.['application/json'];
		const props = media?.schema?.properties;
		if (props) {
			media.schema.properties = { ok: { type: 'boolean' }, ...(props.data ? { result: props.data } : {}) };
			media.schema.required = ['ok'];
		}
	}
	const out = await single(doc);
	assert.match(out, /export interface ApiResponse<T = never> \{\n  ok: boolean;\n  result\?: T;\n\}/);
});

test('specs without an envelope keep their own types (FastAPI)', async () => {
	const out = await single(fixture('fastapi.yaml'));
	assert.doesNotMatch(out, /ApiResponse/);
	assert.match(out, /export interface Item \{/);
	assert.match(out, /export type CreateItemResponse = Item;/);
	assert.match(out, /export interface GetItemParams \{\n  item_id: number;\n\}/);
});

test('split layout: one file per domain, common.ts and index.ts', async () => {
	const files = await generateTypes(fixture('files-api.json'), { source: 'test', split: true, includePaths: false, importExtension: '' });
	const names = files.map((f) => f.path).sort();
	assert.ok(names.includes('index.ts') && names.includes('folders.ts'), names.join(', '));
	const index = files.find((f) => f.path === 'index.ts')!.content;
	assert.match(index, /export type \* from '\.\/folders';/);
});

test('domain destinations move a file and keep imports working', async () => {
	const doc = fixture('files-api.json');
	const warnings: string[] = [];
	const files = await generateTypes(doc, {
		source: 'test', split: true, includePaths: false, importExtension: '.js',
		placement: { Folders: '../../features/folders/', files: '../../features/files/api.ts', nope: 'x/' },
		outputDir: 'src/types/api',
		warn: (m) => warnings.push(m),
	});
	const byPath = new Map(files.map((f) => [f.path, f.content]));
	assert.ok(byPath.has('../../features/folders/folders.ts'), [...byPath.keys()].join(', '));
	assert.ok(byPath.has('../../features/files/api.ts'), [...byPath.keys()].join(', '));
	assert.ok(!byPath.has('folders.ts'));
	const index = byPath.get('index.ts')!;
	assert.match(index, /export type \* from '\.\.\/\.\.\/features\/folders\/folders\.js';/);
	assert.match(index, /export type \* from '\.\.\/\.\.\/features\/files\/api\.js';/);
	const folders = byPath.get('../../features/folders/folders.ts')!;
	assert.match(folders, /from '\.\.\/\.\.\/types\/api\/common\.js';/);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /"nope"/);
});

test('two domains in the same destination is an error', async () => {
	await assert.rejects(generateTypes(fixture('files-api.json'), {
		source: 'test', split: true, includePaths: false, importExtension: '',
		placement: { folders: 'common.ts' },
	}), /both be written to common\.ts/);
});

test('output does not depend on the clock', async () => {
	const doc = fixture('fastapi.yaml');
	assert.equal(await single(doc), await single(doc));
});

test('diff reports added, removed and modified endpoints', () => {
	const before = fixture('files-api.json');
	const after = structuredClone(before);
	delete after.paths!['/api/health'];
	(after.paths!['/api/folders/{id}'] as any).get.summary = 'changed';
	after.paths!['/api/new'] = { get: { responses: {} } };
	const d = diffFingerprints(fingerprint(before), fingerprint(after));
	assert.deepEqual(d.added, ['GET /api/new']);
	assert.deepEqual(d.removed, ['GET /api/health']);
	assert.deepEqual(d.modified, ['GET /api/folders/{id}']);
});

test('Swagger 2.0 is converted to OpenAPI 3 on the fly', async () => {
	const { doc } = await loadSpec('swagger2.json', { baseDir: join(__dirname, '..', 'test', 'fixtures'), timeoutMs: 1000 });
	assert.match(doc.openapi ?? '', /^3\./);
	const out = await single(doc);
	assert.match(out, /export interface NewNote \{\n  title: string;\n  tags\?: string\[\];\n\}/);
	assert.match(out, /export type CreateNoteBody = NewNote;/);
	assert.match(out, /export type ListNotesResponse = Note\[\];/);
	assert.match(out, /export interface GetNoteParams \{\n  id: number;\n\}/);
});

test('renames apply to the final name: one type per key, numbered names included', async () => {
	const ok = { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { title: { type: 'string' } } } } } } };
	const doc = {
		openapi: '3.0.0',
		info: { title: 'music', version: '1' },
		paths: {
			'/music': { get: { operationId: 'getMusic', responses: ok } },
			'/music/{slug}': { get: { operationId: 'getMusic', parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }], responses: ok } },
		},
	} as unknown as OpenApiDoc;
	const plain = await single(doc);
	assert.match(plain, /export interface GetMusicResponse \{/);
	assert.match(plain, /export interface GetMusic2Params \{/);

	const files = await generateTypes(doc, {
		source: 'test', split: false, includePaths: false, importExtension: '',
		renames: { GetMusic: 'ListMusic', GetMusic2: 'GetMusicBySlug' },
	});
	const out = files[0].content;
	assert.match(out, /export interface ListMusicResponse \{/);
	assert.match(out, /export interface GetMusicBySlugParams \{\n  slug: string;\n\}/);
	assert.doesNotMatch(out, /ListMusic2|GetMusic2/);
});
