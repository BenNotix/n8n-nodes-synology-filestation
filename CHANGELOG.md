# Changelog

All notable changes to `n8n-nodes-synology-filestation` are documented in this file.

## [1.4.2] - 2026-12-21

### Changed

- **Synology File Station Trigger**: **Watch Subfolders** moved into the **Options** collection on new trigger nodes (node version 1.1).
- Existing nodes keep their settings. The trigger and the File Station node now have a version 1.1. Nodes added before 1.4.2 stay on version 1 and read **Watch Subfolders**, **Task IDs** (Background Task → Clear Finished) and **File Name** (File → Upload) at the top level, where their workflows saved them. This undoes the fallback to defaults that 1.4.1 introduced for **Task IDs** and **File Name**.
- Tooling: `@n8n/node-cli` 1.6.5.

## [1.4.1] - 2026-12-10

### Changed

- **Breaking**: the **Synology Cloud Sync** node is merged into the **Synology File Station** node as three resources: **Cloud Sync Connection**, **Cloud Sync Task** and **Cloud Sync Report**. The operations and parameters are the same. Replace the old node in your workflows with the Synology File Station node and the matching resource. The package now contains one regular node and one trigger node, as n8n requires.
- **Background Task → Clear Finished**: **Task IDs** moved into a new **Options** collection.
- **File → Upload**: **File Name** moved into the **Options** collection. Workflows that set these at the top level fall back to the defaults until you set them again under **Options**.
- The Cloud Sync notice on the node form moved to the README.

## [1.4.0] - 2026-12-04

### Added

- Folder → **List Mount Points**: list the folders where a remote CIFS/NFS share or an ISO image is mounted (`SYNO.FileStation.VirtualFolder`), with sorting and extra fields.
- Archive → Extract and List Contents: **File Name Encoding** option (the DSM `codepage` parameter) to decode file names of archives made on another system.
- Archive → List Contents: **Folder Item ID** option to list one folder inside the archive.
- Builder hints (`builderHint`) on the three nodes, so the n8n AI workflow builder finds them and knows how they relate.

### Changed

- Delete operations (file, folder, share link, favorite, Cloud Sync connection and task) return `deleted: true`. The existing `success` and identifier fields stay.
- Tooling: `@n8n/node-cli` 1.5, ESLint 9.39, Prettier 3.10, release-it 21 and TypeScript 5.9. CI and the publish workflow run on Node.js 24.
- Placeholders use the "e.g." form, and the UI text and error messages use plain punctuation without dashes.
- Folder → Get Many action reads "Get many files in a folder".
- The smoke suite has 60 assertions.

### Fixed

- README links to the n8n documentation that redirected.
- The trigger node no longer needs an `eslint-disable` comment: it declares `usableAsTool` as unset, because a polling trigger cannot run as an AI tool.

## [1.3.1] - 2026-08-04

### Fixed

- The credential **Test** button sends the **Custom Headers** again, so it works behind an auth proxy such as Cloudflare Access. The headers are injected through a declarative expression on the test request — no runtime code, the package still passes `@n8n/scan-community-package` with zero violations. (Regression introduced in 1.3.0 when the programmatic credential test was replaced by the declarative one.)

## [1.3.0] - 2026-08-04

### Changed

- **Verification-ready**: the package now passes `npx @n8n/scan-community-package` with zero violations. The DSM login was restructured so credential reading and HTTP calls live in separate functions, and the credential test is declarative again (an `ICredentialTestRequest` on the credential — no runtime code). Note: the declarative test cannot send Custom Headers, so behind an auth proxy such as Cloudflare Access the credential Test button may fail while the nodes themselves work.
- The end-to-end smoke suite (53 assertions against a mock DSM server) now lives in the repository — `npm run test:smoke` after a build.
- Utility → Get Info action reads "Get NAS information".

## [1.2.0] - 2026-08-04

### Added

- **Synology Cloud Sync** node (same credential): monitor and control the Cloud Sync package. Connections (list with sync status, get settings and cloud info, pause/resume one or all, filterable sync logs with pagination, unlink), sync tasks (list folder pairs with status, remove) and reports (package configuration, recently synchronized files). Usable as an AI Agent tool.
- Explicit error message when the Cloud Sync package is not installed on the NAS, instead of DSM's generic "requested API does not exist".

### Notes

- The Cloud Sync API is not officially documented by Synology; the node uses the same reverse-engineered `SYNO.CloudSync` endpoints as the DSM web UI (confirmed identical on DSM 6 and DSM 7). Creating connections or sync tasks (OAuth flows) is out of scope.

## [1.1.1] - 2026-08-03

### Changed

- Wording pass over the whole UI for consistent, professional English: "share link" everywhere (was mixed with "sharing link"), "Get Folder Size" (was "Get Directory Size"), "Refresh" compress mode label (was the raw API value "Refreshen"), "Task Type" filter for background tasks (was "API Filter"), aligned File Type and Pattern descriptions across the action and trigger nodes, and clearer DSM error messages (reworded the awkward verbatim strings from the official error tables).
- Long-running operations now return a consistent shape: Copy/Move, Compress and Extract include `success: true` and echo the operated paths, like Delete already did.
- README: new Compatibility section, corrected manual-install instructions (`~/.n8n/nodes`), the "Watch a folder" example now uses the Trigger node, and a Version history section points to this changelog.

### Fixed

- Share Link → Create now resolves the Sharing-specific error codes (2000–2002) and attaches the path-format hint, like every other operation.
- The Search: Find operation and the trigger share one search implementation with a single polling interval.

## [1.1.0] - 2026-08-03

### Added

- **Synology File Station Trigger** node: starts workflows on _File Created_, _File Updated_ or _File Created or Updated_ events. Watches a folder (subfolders optional) with pattern/extension/type filters, polling through NAS-side searches. The cursor is built on NAS timestamps with the NAS's own clock as reference, an overlap window and per-path deduplication — robust to clock drift, slow recursive scans, same-second bursts and files copied in with a preserved modification time.
- **File → Exists** operation: returns `exists: true/false` (and `isdir`) instead of failing when the path is absent.
- **AI agent support** documented: the node is exposed as an AI Agent tool (`usableAsTool`); resources now carry descriptions to help LLM tool selection. Requires `N8N_COMMUNITY_PACKAGES_ALLOW_TOOL_USAGE=true` on self-hosted n8n.

### Changed

- The node and credential icons now use the official Synology wordmark (light and dark variants).

## [1.0.3] - 2026-08-03

### Fixed

- The path-format hint (macOS `/Volumes/…` and internal `/volumeN/…` paths) now also appears on **per-file** errors — the way DSM actually reports an unknown path to `get`, `download`, `rename` and folder `create` (e.g. "No such file or directory (error 408)"). Previously the hint was only attached to top-level API errors.

## [1.0.2] - 2026-08-03

### Fixed

- Path parameters are now normalized before being sent to the NAS: wrapping shell quotes (from paths pasted out of Finder or a terminal) are stripped and a missing leading slash is added.
- Clear, actionable errors for the most common path mistakes instead of DSM's generic "Unknown error of file operation (401)": macOS mount paths (`/Volumes/…`) and internal volume paths (`/volume1/…`) are flagged with an explanation when a request fails, and Windows-style paths (`C:\…`, `\\NAS\…`) are rejected upfront.

## [1.0.1] - 2026-08-03

### Added

- **Custom Headers** option in the Synology API credential: extra HTTP headers sent with every request to the NAS — API discovery, login/logout, JSON and binary requests, multipart uploads and the credential test. Main use case: DSM exposed through a Cloudflare Tunnel protected by Cloudflare Access, which requires the `CF-Access-Client-Id` / `CF-Access-Client-Secret` service-token headers on each request. Header names and values are stripped of CR/LF characters.
- New "Reaching a NAS from a remote n8n" section in the README: Tailscale/WireGuard VPN, Cloudflare Tunnel (+ Access via Custom Headers), Synology DDNS with Let's Encrypt, and why QuickConnect cannot work.

## [1.0.0] - 2026-08-03

Initial release.

### Added

- **Synology API credential** with session-based login (`SYNO.API.Auth`, `format=sid`), programmatic connection test with precise error messages, and optional SSL validation bypass for self-signed certificates.
- **Synology File Station node** — 8 resources, 33 operations:
  - **File**: upload (RFC 1867 multipart), download (streamed, folders as ZIP), copy, move, rename, delete, get
  - **Folder**: create, delete, get many (contents with glob/sort/filters), list shares
  - **Share Link**: create, get, get many, update, delete, clear invalid
  - **Search**: server-side find with filters (pattern, extension, type, size and date ranges, owner, group) — starts the task, polls, collects and cleans up
  - **Archive**: compress (zip/7z), extract, list contents
  - **Utility**: check write permission, directory size, File Station info, MD5, thumbnail
  - **Favorite**: add, update, delete, get many, clear broken
  - **Background Task**: get many, clear finished
- Runtime discovery of API paths and versions through `SYNO.API.Info` — DSM 6 and DSM 7 supported with the same credential.
- Non-blocking NAS tasks (copy/move/delete/compress/extract/search) are polled to completion with a configurable timeout, or can return their task ID immediately.
