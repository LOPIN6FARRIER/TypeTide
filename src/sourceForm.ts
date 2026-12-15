import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { isFolderOutput, readSourceList, writeSourceList, type Project, type SourceConfig } from './config';
import { listDomains } from './core/generate';
import { listOperations } from './core/operations';
import { expandEnv, loadSpec } from './core/spec';
import { SECRET_PLACEHOLDER, secretKey, type SecretKind } from './secrets';

/** What the form edits: a new source, or the entry at `index` of a project's `typetide.sources`. */
export interface FormTarget {
	project: Project;
	index?: number;
}

/** [name, value, secret]. A secret row with an empty value keeps the stored secret. */
type SecretRow = [string, string, boolean];

interface FormValues {
	name: string;
	url: string;
	output: string;
	headers: SecretRow[];
	query: SecretRow[];
	renames: [string, string][];
	/** Folder output only: [domain, path inside the project]. */
	domainOutputs: [string, string][];
	enabled: boolean;
}

type FromWebview =
	| { type: 'test'; values: FormValues }
	| { type: 'save'; values: FormValues; syncAfter: boolean }
	| { type: 'cancel' };

const open = new Map<string, vscode.WebviewPanel>();

/** Opens (or focuses) the add/edit form. Resolves with the saved source name, or undefined if closed. */
export async function openSourceForm(
	target: FormTarget,
	secrets: vscode.SecretStorage,
	timeoutMs: number,
	onSaved: (name: string, syncAfter: boolean) => void,
): Promise<void> {
	const { project } = target;
	const list = await readSourceList(project);
	const current = target.index !== undefined ? list[target.index] : undefined;
	const key = `${project.root.toString()}::${current?.name ?? '+new'}`;
	const existing = open.get(key);
	if (existing) {
		existing.reveal();
		return;
	}

	const panel = vscode.window.createWebviewPanel(
		'typetide.sourceForm',
		current ? `TypeTide: ${current.name}` : 'TypeTide: new source',
		vscode.ViewColumn.Active,
		{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
	);
	open.set(key, panel);
	panel.onDidDispose(() => open.delete(key));

	const initial: FormValues = {
		name: current?.name ?? '',
		url: current?.url ?? '',
		output: current?.output ?? '',
		// Stored secrets never go to the webview: the row shows as "saved".
		headers: toRows(current?.headers),
		query: toRows(current?.query),
		renames: Object.entries(current?.renames ?? {}),
		domainOutputs: Object.entries(current?.domainOutputs ?? {}),
		enabled: current?.enabled !== false,
	};
	const otherNames = list.filter((_, i) => i !== target.index).map((s) => s.name);
	const where = `${project.rel ? `${project.rel}/` : ''}.vscode/settings.json`;
	panel.webview.html = formHtml(panel.webview, initial, !current, otherNames, project.name, where);

	panel.webview.onDidReceiveMessage(async (msg: FromWebview) => {
		if (msg.type === 'cancel') {
			panel.dispose();
			return;
		}
		if (msg.type === 'test') {
			const result = await testConnection(msg.values, project, timeoutMs, (name, kind) =>
				current ? secrets.get(secretKey(project.root, current.name, name, kind)) : Promise.resolve(undefined));
			void panel.webview.postMessage({ type: 'testResult', ...result });
			return;
		}
		if (msg.type === 'save') {
			const problem = validate(msg.values, otherNames);
			if (problem) {
				void panel.webview.postMessage({ type: 'error', message: problem });
				return;
			}
			const entry = toConfig(msg.values, current);
			await saveSecrets(secrets, project.root, msg.values, current);
			const fresh = await readSourceList(project);
			const index = target.index !== undefined && fresh[target.index]?.name === current?.name ? target.index : undefined;
			if (index !== undefined) {
				fresh[index] = entry;
			} else {
				fresh.push(entry);
			}
			await writeSourceList(project, fresh);
			panel.dispose();
			onSaved(entry.name, msg.syncAfter);
		}
	});
}

export function validate(v: FormValues, otherNames: string[]): string | undefined {
	if (!/^[\w.-]+$/.test(v.name.trim())) {
		return 'Name: use letters, numbers, dots, dashes or underscores.';
	}
	if (otherNames.includes(v.name.trim())) {
		return `Name: "${v.name.trim()}" is already used by another source.`;
	}
	if (!v.url.trim()) {
		return 'Spec: enter the URL or path of the OpenAPI document.';
	}
	const out = v.output.trim();
	if (!out || out.startsWith('/') || /^[a-z]:/i.test(out) || out.split(/[\\/]/).includes('..')) {
		return 'Output: use a path inside the project, like src/types/files-api/ or src/types/files-api.ts.';
	}
	for (const [k] of v.headers) {
		if (k.trim() && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k.trim())) {
			return `Headers: "${k}" is not a valid header name.`;
		}
	}
	if (v.query.some(([k]) => k.trim()) && !/^https?:\/\//i.test(v.url.trim())) {
		return 'Query parameters only apply to http(s) URLs.';
	}
	for (const [from, to] of v.renames) {
		if ((from.trim() || to.trim()) && !(/^[A-Za-z_$][\w$]*$/.test(from.trim()) && /^[A-Za-z_$][\w$]*$/.test(to.trim()))) {
			return `Renames: "${from}" → "${to}" must both be valid TypeScript names.`;
		}
	}
	for (const [domain, target] of v.domainOutputs ?? []) {
		if (!domain.trim() && !target.trim()) {
			continue;
		}
		const t = target.trim();
		if (!domain.trim() || !t || t.startsWith('/') || /^[a-z]:/i.test(t) || t.split(/[\\/]/).includes('..')) {
			return `Domain destinations: "${domain}" needs a path inside the project, like src/features/${domain.trim() || 'auth'}/ or src/features/auth/api.ts.`;
		}
	}
	return undefined;
}

/** Keeps any field the form doesn't know about (written by hand) when editing. */
export function toConfig(v: FormValues, previous?: SourceConfig): SourceConfig {
	const headers = fromRows(v.headers);
	const query = fromRows(v.query);
	const renames = Object.fromEntries(v.renames.filter(([a, b]) => a.trim() && b.trim()).map(([a, b]) => [a.trim(), b.trim()]));
	const entry: SourceConfig & Record<string, unknown> = { ...(previous ?? {}), name: v.name.trim(), url: v.url.trim(), output: v.output.trim() };
	if (Object.keys(headers).length) {
		entry.headers = headers;
	} else {
		delete entry.headers;
	}
	if (Object.keys(query).length) {
		entry.query = query;
	} else {
		delete entry.query;
	}
	if (Object.keys(renames).length) {
		entry.renames = renames;
	} else {
		delete entry.renames;
	}
	const domainOutputs = Object.fromEntries((v.domainOutputs ?? []).filter(([a, b]) => a.trim() && b.trim()).map(([a, b]) => [a.trim(), b.trim()]));
	if (isFolderOutput(entry.output) && Object.keys(domainOutputs).length) {
		entry.domainOutputs = domainOutputs;
	} else {
		delete entry.domainOutputs;
	}
	if (v.enabled) {
		delete entry.enabled;
	} else {
		entry.enabled = false;
	}
	return entry;
}

/**
 * Secret rows: a typed value replaces the stored one; an empty value keeps it (moved to the new key if the
 * source or header was renamed). Secrets of headers that were removed or are no longer secret are deleted.
 */
async function saveSecrets(store: vscode.SecretStorage, folder: vscode.Uri, v: FormValues, previous?: SourceConfig) {
	const name = v.name.trim();
	const keep = new Set<string>();
	const kinds: [SecretKind, SecretRow[], Record<string, string> | undefined][] = [
		['header', v.headers, previous?.headers],
		['query', v.query, previous?.query],
	];
	for (const [kind, rows] of kinds) {
		for (const [rawKey, value, secret] of rows) {
			const key = rawKey.trim();
			if (!key || !secret) {
				continue;
			}
			const id = secretKey(folder, name, key, kind);
			keep.add(id);
			if (value) {
				await store.store(id, value);
			} else if (previous && previous.name !== name) {
				const old = await store.get(secretKey(folder, previous.name, key, kind));
				if (old !== undefined) {
					await store.store(id, old);
				}
			}
		}
	}
	for (const [kind, , before] of kinds) {
		for (const [key, value] of Object.entries(before ?? {})) {
			const id = secretKey(folder, previous!.name, key, kind);
			if (value === SECRET_PLACEHOLDER && !keep.has(id)) {
				await store.delete(id);
			}
		}
	}
}

function toRows(values: Record<string, string> | undefined): SecretRow[] {
	// Stored secrets never go to the webview: the row shows as "saved".
	return Object.entries(values ?? {}).map(([k, v]): SecretRow => (v === SECRET_PLACEHOLDER ? [k, '', true] : [k, v, false]));
}

function fromRows(rows: SecretRow[]): Record<string, string> {
	return Object.fromEntries(rows.filter(([k]) => k.trim()).map(([k, val, secret]) => [k.trim(), secret ? SECRET_PLACEHOLDER : val]));
}

async function testConnection(
	v: FormValues,
	project: Project,
	timeoutMs: number,
	storedSecret: (name: string, kind: SecretKind) => Thenable<string | undefined>,
) {
	const missing: string[] = [];
	const resolve = async (rows: SecretRow[], kind: SecretKind): Promise<Record<string, string> | string> => {
		const out: Record<string, string> = {};
		for (const [k, val, secret] of rows) {
			const key = k.trim();
			if (!key) {
				continue;
			}
			if (secret) {
				const value = val || (await storedSecret(key, kind));
				if (value === undefined) {
					return `${kind === 'header' ? 'Header' : 'Query parameter'} ${key}: enter the secret value.`;
				}
				out[key] = value;
			} else {
				const expanded = expandEnv(val);
				out[key] = expanded.value;
				missing.push(...expanded.missing);
			}
		}
		return out;
	};
	const headers = await resolve(v.headers, 'header');
	const query = await resolve(v.query, 'query');
	if (typeof headers === 'string' || typeof query === 'string') {
		return { ok: false, message: (typeof headers === 'string' ? headers : query) as string };
	}
	try {
		const { doc } = await loadSpec(v.url.trim(), { baseDir: project.root.fsPath, headers, query, timeoutMs });
		const title = [doc.info?.title, doc.info?.version].filter(Boolean).join(' ') || 'OpenAPI document';
		const endpoints = listOperations(doc).length;
		const note = missing.length ? ` (environment variable ${[...new Set(missing)].join(', ')} not set)` : '';
		const renames = Object.fromEntries(v.renames.filter(([a, b]) => a.trim() && b.trim()).map(([a, b]) => [a.trim(), b.trim()]));
		return {
			ok: true,
			message: `${title} · OpenAPI ${doc.openapi} · ${endpoints} endpoint${endpoints === 1 ? '' : 's'}${note}`,
			domains: listDomains(doc, renames),
		};
	} catch (err) {
		return { ok: false, message: err instanceof Error ? err.message : String(err) };
	}
}

function formHtml(webview: vscode.Webview, values: FormValues, isNew: boolean, otherNames: string[], projectName: string, where: string): string {
	const nonce = randomBytes(16).toString('base64');
	const data = JSON.stringify({ values, isNew, otherNames, split: values.output ? isFolderOutput(values.output) : true })
		.replace(/</g, '\\u003c');
	return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 8px 24px 32px; max-width: 720px; }
  h1 { font-size: 1.4em; font-weight: 600; margin: 12px 0 2px; }
  .sub { color: var(--vscode-descriptionForeground); margin: 0 0 20px; }
  label { display: block; font-weight: 600; margin: 18px 0 6px; }
  .hint { color: var(--vscode-descriptionForeground); font-size: .92em; margin-top: 4px; }
  .basic { margin: 8px 0 4px; padding: 10px; border: 1px solid var(--vscode-widget-border, var(--vscode-input-border, #444)); border-radius: 4px; }
  .secret { display: flex; align-items: center; gap: 4px; white-space: nowrap; font-weight: normal; margin: 0; color: var(--vscode-descriptionForeground); }
  input[type=text], input[type=password] { width: 100%; box-sizing: border-box; padding: 5px 8px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; font-family: inherit; font-size: inherit; }
  input[type=text]:focus, input[type=password]:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .row { display: flex; gap: 8px; align-items: center; }
  .row input { flex: 1; }
  .pairs .row { margin-bottom: 6px; }
  .layout { display: flex; gap: 10px; }
  .choice { flex: 1; border: 1px solid var(--vscode-widget-border, var(--vscode-input-border, #444)); border-radius: 4px; padding: 10px 12px; cursor: pointer; }
  .choice.on { border-color: var(--vscode-focusBorder); background: var(--vscode-list-inactiveSelectionBackground); }
  .choice b { display: block; margin-bottom: 2px; }
  .choice span { color: var(--vscode-descriptionForeground); font-size: .92em; }
  button { font-family: inherit; font-size: inherit; padding: 5px 14px; border: none; border-radius: 2px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.icon { background: transparent; color: var(--vscode-icon-foreground); padding: 4px 8px; }
  button.icon:hover { background: var(--vscode-toolbar-hoverBackground); }
  button.link { background: transparent; color: var(--vscode-textLink-foreground); padding: 2px 0; }
  button.link:hover { background: transparent; text-decoration: underline; }
  button.danger { color: var(--vscode-errorForeground); white-space: nowrap; }
  .actions { display: flex; gap: 8px; margin-top: 28px; align-items: center; }
  .spacer { flex: 1; }
  .msg { margin-top: 8px; padding: 8px 10px; border-radius: 3px; display: none; }
  .msg.ok { display: block; background: var(--vscode-inputValidation-infoBackground); border: 1px solid var(--vscode-inputValidation-infoBorder); }
  .msg.err { display: block; background: var(--vscode-inputValidation-errorBackground); border: 1px solid var(--vscode-inputValidation-errorBorder); }
  .toggle { display: flex; gap: 8px; align-items: center; margin-top: 18px; font-weight: 600; }
  code { font-family: var(--vscode-editor-font-family); }
</style>
</head>
<body>
<h1>${isNew ? 'Add API source' : 'Edit API source'}</h1>
<p class="sub">Project: ${escapeHtml(projectName)} · saved in ${escapeHtml(where)}</p>

<label for="name">Name</label>
<input id="name" type="text" placeholder="files-api">
<div class="hint">Short name shown in the TypeTide panel.</div>

<label for="url">OpenAPI spec</label>
<div class="row">
  <input id="url" type="text" placeholder="https://api.example.com/openapi.json">
  <button id="test" class="secondary">Test connection</button>
</div>
<div class="hint">URL (JSON or YAML) or a path inside the project.</div>
<div id="testMsg" class="msg"></div>

<label>Layout</label>
<div class="layout">
  <div class="choice" id="splitOn"><b>One file per domain</b><span>folders.ts, auth.ts… + common.ts and index.ts</span></div>
  <div class="choice" id="splitOff"><b>A single file</b><span>Everything in one .ts file</span></div>
</div>

<label for="output">Output</label>
<input id="output" type="text">
<div class="hint" id="outputHint"></div>

<label>Headers <span class="hint">(optional)</span></label>
<div class="pairs" id="headers"></div>
<div class="row" style="gap:16px">
  <button class="link" id="addHeader">+ Add header</button>
  <button class="link" id="addBearer">+ Bearer token</button>
  <button class="link" id="addBasic">+ Basic auth</button>
</div>
<div id="basicBox" class="basic" hidden>
  <div class="row">
    <input id="basicUser" type="text" placeholder="Username">
    <input id="basicPass" type="password" placeholder="Password">
    <button id="basicAdd" class="secondary">Add</button>
    <button id="basicCancel" class="link" title="Cancel">Cancel</button>
  </div>
  <div class="hint">Creates a secret <code>Authorization: Basic …</code> header. Username and password are not stored anywhere else.</div>
</div>
<div class="hint">Tokens: tick <b>Secret</b> and the value is stored encrypted on this machine (only <code>\${secret}</code> goes to settings.json, so it never reaches git). <code>\${env:NAME}</code> also works.</div>

<label>Query parameters <span class="hint">(optional)</span></label>
<div class="pairs" id="query"></div>
<button class="link" id="addQuery">+ Add query parameter</button>
<div class="hint">For APIs that take the key in the URL (<code>?api_key=…</code>). Secret values are added only when downloading and never shown in the log.</div>

<label>Renames <span class="hint">(optional)</span></label>
<div class="pairs" id="renames"></div>
<button class="link" id="addRename">+ Add rename</button>
<div class="hint">Rename a generated type, e.g. <code>AuthLogin</code> → <code>Login</code>.</div>

<div id="domainsBox">
<label>Domain destinations <span class="hint">(optional)</span></label>
<div class="pairs" id="domainOutputs"></div>
<button class="link" id="addDomain">+ Add destination</button>
<datalist id="domainList"></datalist>
<div class="hint">Send a domain's file somewhere else in the project, e.g. <code>auth</code> → <code>src/features/auth/</code> (a folder: <code>auth.ts</code> goes inside) or <code>src/features/auth/api.ts</code> (that exact file). The rest stays in the output folder and imports keep working. <b>Test connection</b> lists the domains.</div>
</div>

<div class="toggle"><input type="checkbox" id="enabled"><label for="enabled" style="margin:0">Enabled</label></div>

<div id="saveMsg" class="msg"></div>
<div class="actions">
  <button id="saveSync">Save and sync</button>
  <button id="save" class="secondary">Save</button>
  <span class="spacer"></span>
  <button id="cancel" class="secondary">Cancel</button>
</div>

<script nonce="${nonce}">
(() => {
  const vscode = acquireVsCodeApi();
  const init = ${data};
  const $ = (id) => document.getElementById(id);
  let split = init.split;
  let outputTouched = !!init.values.output;

  $('name').value = init.values.name;
  $('url').value = init.values.url;
  $('output').value = init.values.output;
  $('enabled').checked = init.values.enabled;

  function pairRow(container, a, b, placeholders, secretOption, secret) {
    const row = document.createElement('div');
    row.className = 'row';
    const k = document.createElement('input'); k.type = 'text'; k.value = a; k.placeholder = placeholders[0];
    const v = document.createElement('input'); v.value = b; v.placeholder = placeholders[1];
    row.append(k, v);
    if (secretOption) {
      const saved = secret && !b;
      const box = document.createElement('label'); box.className = 'secret'; box.title = 'Store the value encrypted on this machine, not in settings.json';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!secret;
      const apply = () => {
        v.type = cb.checked ? 'password' : 'text';
        v.placeholder = cb.checked ? (saved ? '•••••• saved (leave empty to keep)' : 'Secret value') : placeholders[1];
      };
      cb.onchange = apply; apply();
      box.append(cb, document.createTextNode(' Secret'));
      row.append(box);
    } else {
      v.type = 'text';
    }
    const del = document.createElement('button'); del.className = 'link danger'; del.textContent = 'Remove'; del.title = 'Remove';
    del.onclick = () => row.remove();
    row.append(del);
    container.append(row);
  }
  const HEADER_PH = ['Authorization', 'Bearer \${env:API_TOKEN}'];
  const RENAME_PH = ['AuthLogin', 'Login'];
  init.values.headers.forEach(([a, b, secret]) => pairRow($('headers'), a, b, HEADER_PH, true, secret));
  init.values.query.forEach(([a, b, secret]) => pairRow($('query'), a, b, ['api_key', 'value'], true, secret));
  $('addQuery').onclick = () => pairRow($('query'), '', '', ['api_key', 'value'], true, true);
  $('addBearer').onclick = () => pairRow($('headers'), 'Authorization', 'Bearer ', HEADER_PH, true, true);
  $('addBasic').onclick = () => { $('basicBox').hidden = false; $('basicUser').focus(); };
  $('basicCancel').onclick = () => { $('basicBox').hidden = true; $('basicUser').value = ''; $('basicPass').value = ''; };
  $('basicAdd').onclick = () => {
    const raw = $('basicUser').value + ':' + $('basicPass').value;
    const bytes = new TextEncoder().encode(raw);
    let bin = ''; bytes.forEach((b) => { bin += String.fromCharCode(b); });
    pairRow($('headers'), 'Authorization', 'Basic ' + btoa(bin), HEADER_PH, true, true);
    $('basicCancel').onclick();
  };
  init.values.renames.forEach(([a, b]) => pairRow($('renames'), a, b, RENAME_PH, false));
  const DOMAIN_PH = ['auth', 'src/features/auth/'];
  function domainRow(a, b) {
    pairRow($('domainOutputs'), a, b, DOMAIN_PH, false);
    $('domainOutputs').lastElementChild.querySelector('input').setAttribute('list', 'domainList');
  }
  function setDomains(names) {
    const list = $('domainList');
    list.replaceChildren(...names.map((n) => { const o = document.createElement('option'); o.value = n; return o; }));
  }
  init.values.domainOutputs.forEach(([a, b]) => domainRow(a, b));
  setDomains(init.values.domainOutputs.map(([a]) => a));
  $('addDomain').onclick = () => domainRow('', '');
  $('addHeader').onclick = () => pairRow($('headers'), '', '', HEADER_PH, true, true);
  $('addRename').onclick = () => pairRow($('renames'), '', '', RENAME_PH, false);

  function slug() { return ($('name').value.trim() || 'api').replace(/[^\\w.-]/g, '-'); }
  function suggested() { return split ? 'src/types/' + slug() + '/' : 'src/types/' + slug() + '.ts'; }
  function renderLayout() {
    $('splitOn').classList.toggle('on', split);
    $('splitOff').classList.toggle('on', !split);
    $('domainsBox').hidden = !split;
    $('output').placeholder = suggested();
    $('outputHint').textContent = split ? 'Folder inside the project (no .ts extension).' : 'A .ts file inside the project.';
    if (!outputTouched) $('output').value = suggested();
  }
  $('splitOn').onclick = () => { split = true; fixOutputExtension(); renderLayout(); };
  $('splitOff').onclick = () => { split = false; fixOutputExtension(); renderLayout(); };
  function fixOutputExtension() {
    if (!outputTouched) return;
    const v = $('output').value.trim();
    const isFile = /\\.(d\\.)?ts$/i.test(v);
    if (split && isFile) $('output').value = v.replace(/\\.(d\\.)?ts$/i, '/');
    if (!split && !isFile) $('output').value = v.replace(/[\\\\/]+$/, '') + '.ts';
  }
  $('output').addEventListener('input', () => { outputTouched = true; });
  $('name').addEventListener('input', renderLayout);
  renderLayout();

  function pairs(id) {
    return [...$(id).querySelectorAll('.row')].map((r) => {
      const i = r.querySelectorAll('input');
      return i[2] ? [i[0].value, i[1].value, i[2].checked] : [i[0].value, i[1].value];
    });
  }
  function values() {
    return { name: $('name').value, url: $('url').value, output: $('output').value, headers: pairs('headers'), query: pairs('query'), renames: pairs('renames'), domainOutputs: split ? pairs('domainOutputs') : [], enabled: $('enabled').checked };
  }
  function show(id, ok, text) { const el = $(id); el.className = 'msg ' + (ok ? 'ok' : 'err'); el.textContent = text; }

  $('test').onclick = () => {
    if (!$('url').value.trim()) { show('testMsg', false, 'Enter the URL or path first.'); return; }
    $('test').disabled = true; $('test').textContent = 'Testing…';
    vscode.postMessage({ type: 'test', values: values() });
  };
  function save(syncAfter) {
    const v = values();
    if (init.otherNames.includes(v.name.trim())) { show('saveMsg', false, 'Name: "' + v.name.trim() + '" is already used by another source.'); return; }
    vscode.postMessage({ type: 'save', values: v, syncAfter });
  }
  $('save').onclick = () => save(false);
  $('saveSync').onclick = () => save(true);
  $('cancel').onclick = () => vscode.postMessage({ type: 'cancel' });

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'testResult') {
      $('test').disabled = false; $('test').textContent = 'Test connection';
      show('testMsg', m.ok, (m.ok ? 'Connected: ' : '') + m.message);
      if (m.domains) setDomains(m.domains);
    } else if (m.type === 'error') {
      show('saveMsg', false, m.message);
    }
  });
  $(init.isNew ? 'url' : 'name').focus();
})();
</script>
</body>
</html>`;
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
