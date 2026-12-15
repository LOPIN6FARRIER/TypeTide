# Changelog

## 1.1.2

- Fix: renames are matched against the final generated name. Two endpoints with the same name (`GetMusic`, `GetMusic2`) can now be renamed separately, and a key no longer renames both of them (which produced `ListMusic` and `ListMusic2`).

## 1.1.1

- Fix: the extension failed to activate in 1.1.0 (`Cannot find module './impl/format'`), so no command worked (`command 'typetide.addSource' not found`). The bundle now uses the ESM build of `jsonc-parser`.

## 1.1.0

- Several projects in one window: a folder below the opened one (`front/`, `backend/`) can hold its own `.vscode/settings.json` with sources. **Add API source** asks which project gets it (or browse to any folder inside the workspace); paths, secrets and `includePaths` / `importExtension` are per project. Discovery only goes down from the opened folders.
- `domainOutputs`: in folder mode, send a domain's file to another folder or file of the project; imports and `index.ts` follow. Editable in the form, with the spec's domains suggested after Test connection.

## 1.0.0

First release.

- OpenAPI 3.0 / 3.1 / 3.2 and Swagger 2.0 sources (URL or local file, JSON or YAML) per project, managed from the TypeTide panel with an add/edit form and Test connection.
- Readable types: models for repeated shapes, CRUD-style names, JSDoc from the spec, `ApiResponse<T>` for a shared envelope detected by structure.
- Single file or one file per domain with `common.ts` and `index.ts`; files of removed domains are cleaned up.
- Change detection on startup and on an interval, with the endpoint diff in the panel and the log.
- Private APIs: headers and query parameters, Bearer and Basic auth helpers, secrets stored with VS Code SecretStorage.
- Optional raw openapi-typescript `paths` for openapi-fetch.
