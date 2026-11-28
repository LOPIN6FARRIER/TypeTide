import type * as vscode from 'vscode';

/** Value written to settings.json for a header whose real value lives in SecretStorage. */
export const SECRET_PLACEHOLDER = '${secret}';

export type SecretKind = 'header' | 'query';

/** One secret per project folder + source + header (case-insensitive) or query parameter. */
export function secretKey(folder: vscode.WorkspaceFolder, source: string, name: string, kind: SecretKind = 'header'): string {
	return `typetide:${folder.uri.toString()}::${source}::${kind}:${kind === 'header' ? name.toLowerCase() : name}`;
}
