//! The app draws its windows with the Microsoft Edge WebView2 Runtime. Windows 11 includes it and
//! most Windows 10 computers have it; without it nothing can be shown, so a native message box
//! explains this and offers Microsoft's installer.
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDYES, MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO, SW_SHOWNORMAL,
};

/// Microsoft's permanent link to the Evergreen Bootstrapper. The browser downloads the file at
/// once; the product page shows nothing in the old Edge of a computer that lacks the runtime.
const INSTALLER: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

/// True when the runtime is there; otherwise tells the user and returns false.
pub fn available() -> bool {
    if tauri::webview_version().is_ok_and(|version| !version.is_empty()) {
        return true;
    }
    let title = HSTRING::from(crate::language::pick("실크집", "Silk Zip"));
    let text = HSTRING::from(crate::language::pick(
        "실크집을 실행하려면 Microsoft Edge WebView2 런타임이 필요합니다.\n\n\
         설치 파일(MicrosoftEdgeWebview2Setup.exe)을 내려받아 실행한 뒤 실크집을 다시 시작해 주세요.\n\n\
         지금 내려받으시겠습니까?",
        "Silk Zip needs the Microsoft Edge WebView2 Runtime.\n\n\
         Download the installer (MicrosoftEdgeWebview2Setup.exe), run it, then start Silk Zip again.\n\n\
         Download it now?",
    ));
    unsafe {
        if MessageBoxW(None, &text, &title, MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND) == IDYES {
            let link = HSTRING::from(INSTALLER);
            let _ = ShellExecuteW(None, w!("open"), &link, PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
        }
    }
    false
}
