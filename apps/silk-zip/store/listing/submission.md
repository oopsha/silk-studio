# Partner Center 입력값

## 가격 및 가용성
- 가격: 무료
- 시장: 모든 시장 (원하면 조정)

## 속성
- 범주: 유틸리티 및 도구
- 개인정보처리방침: https://silkstudio.co.kr/silk-zip/privacy/ (영어: https://silkstudio.co.kr/en/silk-zip/privacy/)
- 웹사이트: https://silkstudio.co.kr/silk-zip/
- 지원 연락처: 직접 입력

## 패키지
- `target\store\SilkZip_1.1.0.0_x64.msix` (서명하지 않고 업로드)

## 제출 옵션
- 게시: 수동 게시 (심사 통과 후 직접 게시)

## 제한된 기능 사용 사유 (영어, 그대로 붙여넣기)

### runFullTrust
Silk Zip is a Win32 desktop archive utility. It needs full trust to read and write the archives and folders the user selects anywhere on their computer, and to provide its File Explorer context menu.

### unvirtualizedResources
Silk Zip lets the user choose, extension by extension, which archive types open with the app (Settings > File associations). To do this it writes per-user registry entries under HKEY_CURRENT_USER: its ProgIDs and OpenWithProgids entries under Software\Classes, and its entry for Windows Default Apps (Software\SilkZip\Capabilities and Software\RegisteredApplications). It also stores the display language under Software\SilkZip so that the File Explorer menu uses the same language as the app. File Explorer and Windows Settings must be able to see these values, so registry write virtualization is disabled. The association entries are written only when the user applies a selection, are removed when the user clears it, and require no administrator rights. The app does not change machine-wide settings and does not override the user's default app choice.

## 심사 참고 사항 (영어, 그대로 붙여넣기)
No account or sign-in is required.

To test:
1. Start Silk Zip from the Start menu. Add files to the new archive and select the button to start compressing.
2. In File Explorer, right-click a file or a ZIP archive and use the "Silk Zip" menu (on Korean Windows it is shown as "실크집").
3. To test file associations, open Settings in Silk Zip, choose File associations, select extensions and apply. If another app is already the default, confirm Silk Zip in the Windows Default Apps page that the app can open. Then double-click an archive.

The app is available in English and Korean. Double-click opening and the context menu use a COM class declared in the package manifest, which requires User Account Control to be enabled, as for other packaged apps.

## 연령 등급
설문을 직접 작성합니다.
