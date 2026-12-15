---
name: typetide
description: Configure and use the TypeTide VS Code extension, which generates TypeScript types from OpenAPI / Swagger specs and keeps them in sync. Covers typetide.sources in .vscode/settings.json (name, url, output, headers, query, renames, domainOutputs, enabled), one file vs one file per domain, several projects inside one opened folder (front, worker, backend each with its own .vscode/settings.json), domain destinations, secrets with ${secret} and ${env:NAME}, includePaths / importExtension, change detection and troubleshooting. Use when the user wants to add or edit an API source, generate or move API types, set up TypeTide in a repo or a folder of repos, or asks why TypeTide is not finding or writing types, even if they only say "sync my API types" or "types from openapi".
---

# TypeTide

TypeTide is a VS Code extension. It downloads an OpenAPI 3.x or Swagger 2.0 document (URL or local file, JSON or YAML), turns it into readable TypeScript types (`interface Folder`, `CreateFolderBody`, `GetFolderResponse`, `ApiResponse<T>`), and writes them into the project. It checks the API for changes and shows the diff, and it never overwrites files unless the user syncs.

Everything is configured in the `.vscode/settings.json` of the project that consumes the API. The panel's form writes these settings for you, but editing them by hand is fine.

## Where the configuration lives

A **project** is a folder whose `.vscode/settings.json` contains `typetide.sources`. Two cases:

1. **The opened folder is the repo.** The sources go in `<repo>/.vscode/settings.json` (workspace settings). Sources in the user settings are ignored on purpose, so they never leak into other projects.
2. **The opened folder holds several repos.** Example: you open `products/suah`, which contains `suah/` (the front), `worker/` and so on. Each repo can have its own `.vscode/settings.json` with its own sources:

```
products/suah/                    ← opened folder
├── suah/                         ← front repo
│   └── .vscode/settings.json     ← front's sources; types are written inside suah/
├── worker/
│   └── .vscode/settings.json     ← worker's sources
└── .vscode/settings.json         ← optional: sources of the opened folder itself
```

- When you click **+** (Add API source), TypeTide asks which project consumes the API. It lists the opened folder and every subfolder with a `package.json`, `tsconfig.json` or `deno.json`, plus "Choose another folder…". The `.vscode/settings.json` is created **inside the chosen folder**. There is no fixed `front/` prefix.
- TypeTide only searches **down** from the opened folders, never up. It skips `node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, `.next`, `.nuxt`, `.turbo`, `.cache`, `vendor` and `target`.
- A nested `settings.json` is found if it mentions `typetide.`. VS Code itself ignores nested settings files, so TypeTide reads and edits them directly (comments and other settings are kept) and watches them for changes.
- Opening the repo on its own later (`products/suah/suah`) uses the same file, state and secrets.
- In a nested project, these paths are relative to **that project**: `output`, `domainOutputs`, and local spec paths in `url` (for example `../worker/openapi.yaml`).

## A source

```jsonc
{
  "typetide.sources": [
    {
      "name": "files",                                  // required, letters/numbers/. _ -; unique per project
      "url": "https://api.example.com/openapi.json",   // required, http(s) URL or path relative to the project
      "output": "src/types/files-api/",                // required, folder → one file per domain; .ts → single file
      "headers": { "Authorization": "${secret}" },     // optional
      "query": { "api_key": "${secret}" },             // optional, http(s) URLs only
      "renames": { "AuthLogin": "Login" },             // optional, rename generated types
      "domainOutputs": { "auth": "src/features/auth/" }, // optional, folder output only
      "enabled": true                                  // optional, false keeps it but skips it
    }
  ]
}
```

### Output: one file or one per domain

- `output` ends in `.ts` (also `.d.ts`, `.mts`, `.cts`): everything goes into that single file.
- Any other `output` is a folder: one file per domain (tag or first path segment, e.g. `folders.ts`, `api-keys.ts`), plus `common.ts` (models shared by several domains, the envelope, errors) and `index.ts` (re-exports everything). A model used by a single domain lives in that domain's file.
- `output` must stay inside the project (no `..` out of it, no absolute paths).

### Domain destinations (`domainOutputs`)

This only applies to folder output. It moves a domain's file somewhere else in the project:

```jsonc
"output": "src/types/files-api/",
"domainOutputs": {
  "auth": "src/features/auth/",            // folder: src/features/auth/auth.ts
  "folders": "src/features/folders/api.ts" // exact file: renames and moves the file
}
```

- Keys match the domain name or its file name. Case, spaces and dashes are ignored (`API Keys` = `api-keys`). **Test connection** in the form lists the domains as suggestions.
- `common.ts` and `index.ts` stay in `output`. Imports from moved files to `common.ts`, and the re-exports in `index.ts`, are rewritten as relative paths, including `importExtension`.
- Errors: two domains in the same file, or a domain sent to `common.ts`, `index.ts` or `openapi.ts`. A key with no matching domain in the spec only produces a warning in the log.
- Paths must be inside the project. When a destination changes, the old file is deleted only if TypeTide generated it.

### Renames

`renames` maps a generated type name to the name you want (`"AuthLogin": "Login"`, `"FileInfo": "StoredFile"`). Both sides must be valid TypeScript identifiers. Renames apply wherever the type is written, moved files included.

The key is the name as generated, number included: when two endpoints produce the same name they become `GetMusic` and `GetMusic2`, and each key renames only that one (`"GetMusic": "ListMusic", "GetMusic2": "GetMusicBySlug"`). Renaming an endpoint renames its `Params`, `Query`, `Body`, `Data` and `Response` types together.

## Private APIs and secrets

| API expects | Configuration |
|---|---|
| `Authorization: Bearer <token>` | header `Authorization` = `${secret}` (form: **+ Bearer token**) |
| API key header | header `x-api-key` = `${secret}` |
| Basic auth | form: **+ Basic auth** (stored as a secret `Authorization: Basic …`) |
| Key in the URL | `query: { "api_key": "${secret}" }` |
| Value from the environment (CI) | `"${env:API_TOKEN}"` anywhere in a value |

- `${secret}` means the real value is stored encrypted in VS Code SecretStorage on this machine. It is keyed by project folder, source name and header or parameter, and it never goes into `settings.json` or git. To enter or change it, open the source in the form, tick **Secret** and type the value. Leaving the field empty keeps the stored value.
- A teammate who clones the repo gets the error "header X is a secret that isn't set on this machine" until they enter their own value.
- Never write real tokens into `settings.json`. Use `${secret}` or `${env:NAME}`.

## Other settings

These go in the same `settings.json`. The first two can be set per nested project.

| Setting | Default | Meaning |
|---|---|---|
| `typetide.includePaths` | `false` | Also emit openapi-typescript's raw `paths` / `components` / `operations` (`openapi.ts` in folder mode), for openapi-fetch. |
| `typetide.importExtension` | `""` | `""` for bundlers (Vite, Next, webpack); `".js"` for `moduleResolution: node16/nodenext`. |
| `typetide.checkOnStartup` | `true` | Check every source when the window opens. It never writes. |
| `typetide.checkIntervalMinutes` | `0` | Periodic check; 0 = off. |
| `typetide.requestTimeoutSeconds` | `15` | Per request. |

## Commands and panel

The TypeTide panel in the Activity Bar lists every source with its status (up to date, API changed, not generated yet, error), its project, its output, its domain destinations, the last sync and the pending endpoint diff.

- **TypeTide: Add API source** (`+`): pick the project, then fill in the form. Use **Test connection** to check the URL and auth and list the domains, then **Save and sync**.
- **Sync all API types** / per-source sync: download, regenerate, and write only the files that changed.
- **Check APIs for changes**: compare with the last sync without writing anything.
- **Edit source**, **Remove source** (optionally deleting the generated files), **Open generated types**.
- **Edit sources in settings.json**: opens the right project's file. It asks which one when there are several.
- **Show log**: the diff of every sync and every warning.

## Typical tasks

**Generate the front's types from the backend in a folder of repos**
1. Open the parent folder. Click **+** and pick the front repo.
2. URL: the backend's `/openapi.json`, or a local path relative to the front such as `../backend/openapi.yaml`.
3. Choose **One file per domain**, set output `src/types/api/`, then **Save and sync**.
4. Import from the generated folder: `import type { Folder, CreateFolderBody } from '@/types/api';`

**Put each domain next to its feature**
Add `domainOutputs` (form: **Domain destinations**) such as `auth → src/features/auth/` and `users → src/features/users/api.ts`, then sync.

**Two projects consuming two APIs**
Add one source to each project, picking the project each time. Each one gets its own `.vscode/settings.json`, and both appear in the same panel.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Sources in a subfolder are not listed | Its `.vscode/settings.json` must mention `typetide.sources`. The folder must be below the opened folder and not inside an ignored directory such as `node_modules` or `dist`. |
| Sources in user settings do nothing | By design. Move them to the project's `.vscode/settings.json`. |
| "output must be a path inside …" | `output` / `domainOutputs` use `..` or an absolute path that leaves the project. |
| "… is a secret that isn't set on this machine" | Edit the source and type the secret value. |
| "domainOutputs: X and Y would both be written to …" | Two domains point to the same file, or one points to `common.ts` / `index.ts`. |
| Warning "the spec has no domain …" | The key doesn't match any domain. Run Test connection to see the names. |
| Imports fail with node16/nodenext | Set `typetide.importExtension` to `".js"`. |
| Nothing is written after a sync | The API didn't change, so the files are identical. The log says "unchanged". |
| Workspace untrusted | TypeTide only runs in trusted workspaces. |
