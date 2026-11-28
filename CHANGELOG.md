# Changelog

## 1.0.0

First release.

- OpenAPI 3.0 / 3.1 / 3.2 and Swagger 2.0 sources (URL or local file, JSON or YAML) per project, managed from the TypeTide panel with an add/edit form and Test connection.
- Readable types: models for repeated shapes, CRUD-style names, JSDoc from the spec, `ApiResponse<T>` for a shared envelope detected by structure.
- Single file or one file per domain with `common.ts` and `index.ts`; files of removed domains are cleaned up.
- Change detection on startup and on an interval, with the endpoint diff in the panel and the log.
- Private APIs: headers and query parameters, Bearer and Basic auth helpers, secrets stored with VS Code SecretStorage.
- Optional raw openapi-typescript `paths` for openapi-fetch.
