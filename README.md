<img src="apps/silk-db-studio/src-tauri/icons/icon.png" width="72" align="left" alt="" />

# Silk Studio

**Tools for your work** — a monorepo for Silk Studio's desktop apps: **Silk DB Studio** and **Silk Zip**. Website: [silkstudio.co.kr](https://silkstudio.co.kr/en/)

<br clear="left"/>

[![CI](https://github.com/oopsha/silk-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/oopsha/silk-studio/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oopsha/silk-studio?include_prereleases&label=Silk%20DB%20Studio)](https://github.com/oopsha/silk-studio/releases)

## Products

| Product | What it is | Platforms | Status |
| --- | --- | --- | --- |
| **[Silk DB Studio](https://silkstudio.co.kr/en/silk-db/)** | AI desktop database client for Oracle, PostgreSQL, MySQL, MariaDB, SQL Server, and SQLite | Windows · macOS | Beta |
| **[Silk Zip](https://silkstudio.co.kr/en/silk-zip/)** | Free archive utility with no ads | Windows 10 · 11 (x64) | Coming soon |

## Silk DB Studio

**[Product page →](https://silkstudio.co.kr/en/silk-db/)**

> ⚠️ **Beta** — currently validated through real-world use on SQL Server / Oracle. PostgreSQL / MySQL / MariaDB have completed basic verification (connect, query, browse objects) and are still gathering feedback.

### Download

- **[silkstudio.co.kr →](https://silkstudio.co.kr/en/silk-db/#download)** — includes per-OS install guidance
- **[GitHub Releases →](https://github.com/oopsha/silk-studio/releases)** (Windows `.exe`/`.msi`, macOS `.dmg`, arm64/x64 each)

Installers bundle **jdbc-agent** and an **Eclipse Temurin JRE 17**, so no system Java install is needed.

### Features

| Feature | Description |
| --- | --- |
| AI assistant (BYOK) | Generate SQL from natural language, review a diff before running, audit call cost/tokens |
| PL/SQL snapshot · diff · rollback | A local snapshot on every save of a procedure/function/trigger; review the diff, roll back instantly |
| Safe UPDATE | Blocks UPDATE on tables without a primary key; previews affected rows before running |
| Server-side paging | Browse large results with server paging/filtering/sorting; edit values right in the grid |
| Multi-session | Each editor tab keeps its own connection and results; sessions restore after restart (Hot Exit) |
| Search across connections | `Ctrl+Shift+O` searches tables/views/procedures across every connected profile |
| SSM & SSH tunnels | Built-in AWS SSM port forwarding and SSH jump hosts to reach databases on private networks |
| Zero-dependency runtime | Bundled JDBC agent + JRE — connect right away, nothing to install separately |

## Silk Zip

**[Product page →](https://silkstudio.co.kr/en/silk-zip/)** · [User guide](https://silkstudio.co.kr/en/silk-zip/guide/) · [Support](https://silkstudio.co.kr/en/silk-zip/support/) · [Privacy policy](https://silkstudio.co.kr/en/silk-zip/privacy/)

An archive utility for Windows, free to use (at work too) with no ads. The Microsoft Store release is in preparation.

- Compress and extract from the Explorer context menu
- Create ZIP, 7z, TAR, GZ, TGZ, and XZ; extract RAR, 7z, ISO, and many more formats
- Edit inside zip, 7z, and tar archives
- Passwords and split volumes for ZIP and 7z

## Documentation

- **Readme**: [English](README.md) · [한국어](README.ko.md)
- **Silk DB Studio user guide**: [English](docs/user-guide.md) · [한국어](docs/user-guide.ko.md)
- **Silk Zip user guide**: [English](https://silkstudio.co.kr/en/silk-zip/guide/) · [한국어](https://silkstudio.co.kr/silk-zip/guide/)

## Workspace

- `apps/silk-db-studio` — the Tauri desktop DB studio and its DB-specific UI
- `apps/silk-zip` — the Tauri desktop archive utility
- `crates/silk-archive` — archive engine used by Silk Zip
- `crates/silk-zip-menu`, `crates/silk-zip-shell` — Explorer context menu integration
- `packages/silk-editor` — Monaco editor, editor state, tab bar
- `packages/silk-workbench` — commands, menus, layout services, workbench views
- `packages/silk-ui` — design tokens, fonts, icons, shared UI hooks
- `packages/db-protocol` — Java/Rust/TypeScript agent protocol contracts
- `packages/jdbc-agent` — the shared Java JDBC sidecar
- `crates/silk-db-agent-client` — the shared Rust process and protocol client

Dependency direction:

| App | TypeScript packages | Rust crates |
|---|---|---|
| **Silk DB Studio** | `silk-ui`, `silk-editor`, `silk-workbench`, `db-protocol` | `silk-db-agent-client` (runs `jdbc-agent`), `ssh-tunnel-client`, `ssm-tunnel-client`, `silk-window-state` |
| **Silk Zip** | `silk-ui`, `silk-editor`, `silk-workbench` | `silk-archive`, `silk-zip-menu`, `silk-window-state` |

Among the shared UI packages, `silk-workbench` builds on `silk-editor`, which builds on `silk-ui`.

## Development

Requirements: **Node.js 22+**, **pnpm 11** (`package.json#packageManager` — Corepack recommended).

```powershell
corepack enable
pnpm install
cd packages/jdbc-agent
.\gradlew.bat build
cd ../..
pnpm --filter @silk-studio/db-studio tauri dev
```

To run Silk Zip instead:

```powershell
pnpm --filter @silk-studio/zip tauri dev
```

On first launch of Silk DB Studio, use the **Connections** icon in the left Activity Bar → **New Connection** (or the **Connection → New Connection** menu) to create a profile and connect.
