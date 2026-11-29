# Partner Center 입력값

## 가격 및 가용성
- 가격: 무료
- 시장: 모든 시장 (원하면 조정)

## 속성
- 범주: 유틸리티 및 도구
- 개인정보처리방침: https://silkstudio.co.kr/silk-zip/privacy/ (영어: https://silkstudio.co.kr/en/silk-zip/privacy/)
- 웹사이트: https://silkstudio.co.kr/silk-zip/
- 지원 연락처: https://silkstudio.co.kr/silk-zip/support/ (영어: https://silkstudio.co.kr/en/silk-zip/support/)

## 패키지
- `target\store\SilkZip_1.1.0.0_x64.msix` (서명하지 않고 업로드)

## 제출 옵션
- 게시: 인증 통과 즉시 게시 (공개 시점을 맞춰야 하면 보류)

## 제한된 기능 사용 사유 (영어, 그대로 붙여넣기)

### runFullTrust
Silk Zip is a Win32 desktop archive utility. It needs full trust to read and write the archives and folders the user selects anywhere on their computer, and to provide its File Explorer context menu.

### unvirtualizedResources
입력 칸은 약 500자에서 잘립니다.

Silk Zip lets users choose which archive types open with it (Settings > File associations). It writes per-user (HKCU) entries: ProgIDs and OpenWithProgids under Software\Classes, Software\SilkZip (Default Apps data, display language) and Software\RegisteredApplications. Explorer and Windows Settings must see them, so registry virtualization is off. Associations are written only when the user applies them, and removed when cleared. No admin rights needed.

## 심사 참고 사항 (영어, 그대로 붙여넣기)
No account or sign-in is required.

To test:
1. Start Silk Zip from the Start menu. Add files to the new archive and select the button to start compressing.
2. In File Explorer, right-click a file or a ZIP archive and use the "Silk Zip" menu (on Korean Windows it is shown as "실크집").
3. To test file associations, open Settings in Silk Zip, choose File associations, select extensions and apply. If another app is already the default, confirm Silk Zip in the Windows Default Apps page that the app can open. Then double-click an archive.

The app is available in English and Korean. Double-click opening and the context menu use a COM class declared in the package manifest, which requires User Account Control to be enabled, as for other packaged apps.

## 연령 등급
설문을 직접 작성합니다.
