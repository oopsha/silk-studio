<img src="apps/silk-db-studio/src-tauri/icons/icon.png" width="72" align="left" alt="" />

# Silk Studio

**일하는 도구를 만듭니다** — Silk Studio의 데스크톱 앱 **Silk DB Studio**와 **실크집(Silk Zip)**을 담은 모노레포입니다. 홈페이지: [silkstudio.co.kr](https://silkstudio.co.kr/)

<br clear="left"/>

[![CI](https://github.com/oopsha/silk-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/oopsha/silk-studio/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oopsha/silk-studio?include_prereleases&label=Silk%20DB%20Studio)](https://github.com/oopsha/silk-studio/releases)

## 제품

| 제품 | 소개 | 지원 환경 | 상태 |
| --- | --- | --- | --- |
| **[Silk DB Studio](https://silkstudio.co.kr/silk-db/)** | 오라클(Oracle), PostgreSQL, MySQL, MariaDB, SQL Server, SQLite를 위한 AI 데스크톱 DB 클라이언트 | Windows · macOS | 베타 |
| **[실크집 (Silk Zip)](https://silkstudio.co.kr/silk-zip/)** | 광고 없는 무료 압축 프로그램 | Windows 10 · 11 (x64) | 출시 준비 중 |

## Silk DB Studio

**[제품 페이지 →](https://silkstudio.co.kr/silk-db/)**

> ⚠️ **베타** — 현재 SQL Server / Oracle 환경 위주로 실사용 검증되었습니다. PostgreSQL / MySQL / MariaDB는 기본 기능(연결·쿼리·오브젝트 탐색) 검증까지만 완료된 상태로, 계속 피드백을 받고 있습니다.

### 다운로드

- **[silkstudio.co.kr →](https://silkstudio.co.kr/silk-db/#download)** — OS별 설치 가이드 포함
- **[GitHub Releases →](https://github.com/oopsha/silk-studio/releases)** (Windows `.exe`/`.msi`, macOS `.dmg`, arm64/x64 각각 제공)

설치 파일에 **jdbc-agent**와 **Eclipse Temurin JRE 17**이 번들되어 있어 시스템에 Java를 따로 설치할 필요가 없습니다.

### 주요 기능

| 기능 | 설명 |
| --- | --- |
| AI 어시스턴트 (BYOK) | 자연어로 SQL 생성, 실행 전 diff 검토, 호출 비용/토큰 감사 로그 |
| PL/SQL 스냅샷 · Diff · 롤백 | 프로시저·함수·트리거 저장 시마다 로컬 스냅샷, 변경 diff 확인 후 즉시 롤백 |
| 안전한 UPDATE | PK 없는 테이블은 UPDATE 차단, 실행 전 변경될 행 미리보기 |
| 서버 사이드 페이징 | 대용량 결과도 서버 페이징·필터·정렬로 가볍게 탐색, 그리드에서 바로 수정 |
| 멀티 세션 | 에디터 탭마다 독립된 연결·실행 결과, 종료 후에도 세션 복원(Hot Exit) |
| 전 연결 대상 검색 | `Ctrl+Shift+O`로 연결된 모든 프로필의 테이블·뷰·프로시저 검색 |
| SSM & SSH 터널 | AWS SSM 포트 포워딩·SSH 점프호스트를 내장해 사설망 DB에 바로 연결 |
| Zero-dependency 런타임 | JDBC 에이전트 + JRE 번들, 별도 설치 없이 바로 연결 |

## 실크집 (Silk Zip)

**[제품 페이지 →](https://silkstudio.co.kr/silk-zip/)** · [사용 가이드](https://silkstudio.co.kr/silk-zip/guide/) · [지원](https://silkstudio.co.kr/silk-zip/support/) · [개인정보처리방침](https://silkstudio.co.kr/silk-zip/privacy/)

광고 없는 Windows용 무료 압축 프로그램이며, 회사에서도 무료입니다. Microsoft Store 출시를 준비하고 있습니다.

- 탐색기 우클릭 메뉴로 압축하고 풀기
- ZIP, 7z, TAR, GZ, TGZ, XZ 압축, RAR·7z·ISO 등 다양한 형식 압축 풀기
- zip, 7z, tar 압축 파일 안에서 바로 편집
- ZIP, 7z 암호와 분할 압축

## 문서

- **Readme**: [English](README.md) · [한국어](README.ko.md)
- **Silk DB Studio 사용자 가이드**: [한국어](docs/user-guide.ko.md) · [English](docs/user-guide.md)
- **실크집 사용 가이드**: [한국어](https://silkstudio.co.kr/silk-zip/guide/) · [English](https://silkstudio.co.kr/en/silk-zip/guide/)

## 워크스페이스

- `apps/silk-db-studio` — Tauri 데스크톱 DB 스튜디오 및 DB 전용 UI
- `apps/silk-zip` — Tauri 데스크톱 압축 프로그램
- `crates/silk-archive` — 실크집이 쓰는 압축 엔진
- `crates/silk-zip-menu`, `crates/silk-zip-shell` — 탐색기 우클릭 메뉴 연동
- `packages/silk-editor` — Monaco 에디터, 에디터 상태, 탭 바
- `packages/silk-workbench` — 커맨드, 메뉴, 레이아웃 서비스, 워크벤치 뷰
- `packages/silk-ui` — 디자인 토큰, 폰트, 아이콘, 공용 UI 훅
- `packages/db-protocol` — Java/Rust/TypeScript 에이전트 프로토콜 계약
- `packages/jdbc-agent` — 공용 Java JDBC 사이드카
- `crates/silk-db-agent-client` — 공용 Rust 프로세스 및 프로토콜 클라이언트

의존성 방향:

| 앱 | TypeScript 패키지 | Rust 크레이트 |
|---|---|---|
| **Silk DB Studio** | `silk-ui`, `silk-editor`, `silk-workbench`, `db-protocol` | `silk-db-agent-client` (실행 대상: `jdbc-agent`), `ssh-tunnel-client`, `ssm-tunnel-client`, `silk-window-state` |
| **실크집** | `silk-ui`, `silk-editor`, `silk-workbench` | `silk-archive`, `silk-zip-menu`, `silk-window-state` |

공용 UI 패키지끼리는 `silk-workbench`가 `silk-editor`를, `silk-editor`가 `silk-ui`를 사용합니다.

## 개발

요구 사항: **Node.js 22+**, **pnpm 11** (`package.json#packageManager` — Corepack 권장).

```powershell
corepack enable
pnpm install
cd packages/jdbc-agent
.\gradlew.bat build
cd ../..
pnpm --filter @silk-studio/db-studio tauri dev
```

실크집을 실행하려면:

```powershell
pnpm --filter @silk-studio/zip tauri dev
```

Silk DB Studio를 처음 실행하면 좌측 Activity Bar의 **연결(Connections)** 아이콘 → **새 연결**(또는 상단 메뉴 **연결 → New Connection**)로 프로필을 만들고 연결하세요.
