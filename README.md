<p align="center">
  <img src="images/icon.png" width="128" alt="TypeTide logo">
</p>

<h1 align="center">TypeTide</h1>

<p align="center">
  Keep your frontend's TypeScript types in sync with the APIs it consumes.<br>
  Any OpenAPI or Swagger spec in, types that read like you wrote them out.
</p>

---

Point TypeTide at an `openapi.json` or `swagger.json` (Express, katax, FastAPI, NestJS, Spring, ASP.NET, Hono...), choose where the types go, and it writes them for you. When the API changes, TypeTide tells you which endpoints were added, removed or modified before anything is overwritten.

## Features

- **Readable types.** `interface Folder { ... }`, `GetFolderParams`, `CreateFolderBody`, `ListFoldersResponse`, with the descriptions from the spec as JSDoc. No `paths["/api/..."]["get"]...` lookups.
- **Named models.** Shapes repeated across endpoints become one model (`Folder`, `User`, `FileInfo`); named schemas keep their names.
- **Envelope detection.** A shared response wrapper such as `{ success, message, data }` or `{ ok, result }` becomes `ApiResponse<T>`, detected from the structure, not from property names.
- **One file or one per domain.** `folders.ts`, `auth.ts`, `files.ts`... plus `common.ts` and `index.ts`.
- **Change detection.** Checks on startup (and optionally every N minutes) and shows the endpoint diff. It never overwrites your files on its own.
- **Private APIs.** Bearer tokens, API keys, Basic auth and key-in-the-URL, with secrets stored encrypted on your machine, never in `settings.json`.
- **Quiet git history.** Files only change when the API does, and files of domains that disappear are removed (only files TypeTide wrote).
- **Several projects in one window.** Open the folder that holds your `front/` and `backend/` repos and add a source to `front/`: its own `.vscode/settings.json` gets it and the types go there.
- **Domain destinations.** In folder mode, send `auth` to `src/features/auth/` and `users` to `src/features/users/api.ts`; imports and `index.ts` follow.
- **Panel in the Activity Bar** with every source, its status, last sync and pending changes.

## Getting started

1. Open the **TypeTide** panel in the Activity Bar and click **+**.
2. Paste the spec URL (or a path to a local `openapi.json` / `.yaml`), click **Test connection**.
3. Choose **One file per domain** or **A single file**, then **Save and sync**.

```ts
import type { Folder, CreateFolderBody, GetFolderResponse } from './types/files-api';
```

## What you get

```ts
// src/types/files-api/folders.ts
import type { ApiResponse } from './common';

export interface Folder {
  /** Folder UUID. */
  id: string;
  name: string;
  parent_id: string | null;
  created_at: string;
}

/** GET /api/folders/{id} - Get folder details */
export interface GetFolderParams {
  id: string;
}
export interface GetFolderQuery {
  with_stats?: "true" | "false";
}
export type GetFolderResponse = ApiResponse<GetFolderData>;

/** POST /api/folders - Create a folder */
export interface CreateFolderBody {
  name: string;
  parent_id?: string | null;
}
export type CreateFolderData = Folder;
```

Names come from the method and the path: `GET /folders` is `ListFolders`, `POST /folders` is `CreateFolder`, `GET /folders/{id}` is `GetFolder`, `PUT`/`PATCH` is `UpdateFolder`, `DELETE` is `DeleteFolder`, and actions such as `POST /auth/login` are `AuthLogin`. A clean `operationId` wins over the path, and any name can be changed with **Renames**. When two endpoints get the same name they are numbered (`GetMusic`, `GetMusic2`) and each one is renamed by its own key.

## Private APIs

Every source can send headers and query parameters. Tick **Secret** on a value and it is stored encrypted on your machine with VS Code's SecretStorage (Windows Credential Manager, macOS Keychain, libsecret); `settings.json` only gets `${secret}`, so tokens never reach git.

| API expects | In the form |
|---|---|
| `Authorization: Bearer <token>` | **+ Bearer token** |
| API key header (`x-api-key: ...`) | **+ Add header**, Secret |
| Basic auth | **+ Basic auth**, enter username and password |
| Key in the URL (`?api_key=...`) | **+ Add query parameter**, Secret |
| A value from an environment variable (CI) | `${env:NAME}` as the value |

Teammates who clone the project enter their own secret the first time; TypeTide tells them it's missing.

## Settings

Sources live in the project's `.vscode/settings.json` (the form writes them for you):

```jsonc
{
  "typetide.sources": [
    {
      "name": "files",
      "url": "https://files.vinicioesparza.dev/openapi.json",
      "output": "src/types/files-api/",
      "headers": { "Authorization": "${secret}" },
      "renames": { "AuthLogin": "Login" }
    }
  ]
}
```

| Setting | Default | |
|---|---|---|
| `typetide.sources` | `[]` | `name`, `url`, `output` (`.ts` file or folder), optional `headers`, `query`, `renames`, `domainOutputs`, `enabled`. Only read from workspace settings, so sources never leak into other projects. |
| `typetide.includePaths` | `false` | Also emit openapi-typescript's raw `paths` / `components`, for [openapi-fetch](https://openapi-ts.dev/openapi-fetch/). |
| `typetide.importExtension` | `""` | Extension in imports between generated files: empty for bundlers, `.js` for `node16` / `nodenext`. |
| `typetide.checkOnStartup` | `true` | Check every source when the project opens. |
| `typetide.checkIntervalMinutes` | `0` | Periodic check; 0 turns it off. |
| `typetide.requestTimeoutSeconds` | `15` | Timeout per request. |

## Several projects in one folder

If you open a folder that contains several repos (`suah/front`, `suah/backend`, `suah/admin`), **+** asks which project consumes the API. Pick `front` and the source is saved in `front/.vscode/settings.json`; `output` and local spec paths are relative to `front/`, and `typetide.includePaths` / `typetide.importExtension` can be set there too. TypeTide looks for these files only below the opened folder (skipping `node_modules`, `dist`...), never above it. Opening `front/` on its own later uses the same settings.

## Domain destinations

With **One file per domain**, every domain lands in the output folder. To put one next to the feature that uses it, add a destination (the form lists the domains after **Test connection**):

```jsonc
{
  "name": "files",
  "url": "https://api.example.com/openapi.json",
  "output": "src/types/files-api/",
  "domainOutputs": {
    "auth": "src/features/auth/",          // folder: auth.ts goes inside
    "folders": "src/features/folders/api.ts" // exact file
  }
}
```

Keys match the domain or its file name (`api-keys`, `API Keys`). `common.ts` and `index.ts` stay in the output folder and imports between the files are rewritten to follow them. Paths must be inside the project.

## Commands

| Command | |
|---|---|
| TypeTide: Sync all API types | Download every spec and regenerate what changed |
| TypeTide: Check APIs for changes | Compare every API with the last sync without writing anything |
| TypeTide: Add API source | Open the source form |
| TypeTide: Remove source | Remove a source, optionally with its generated files |
| TypeTide: Show log | Output channel with the diff of every sync |

## Notes

- OpenAPI 3.0, 3.1 and 3.2, JSON or YAML. Swagger 2.0 documents are converted to OpenAPI 3 automatically.
- `output` and `domainOutputs` must be inside the project folder.
- TypeTide only runs in trusted workspaces, since it downloads URLs and writes files from the workspace settings.

## License

[MIT](LICENSE)
