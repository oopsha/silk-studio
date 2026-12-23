//! libarchive and the 7-Zip SDK convert names through the C locale. A GUI app
//! (and a bare CI shell) starts in the "C" locale, where any non-ASCII name fails
//! to convert, so switch character handling to UTF-8 once.

#[cfg(windows)]
pub(crate) fn ensure_utf8() {}

#[cfg(not(windows))]
pub(crate) fn ensure_utf8() {
    use std::sync::Once;
    static ONCE: Once = Once::new();
    unsafe extern "C" {
        fn setlocale(category: i32, locale: *const std::ffi::c_char) -> *const std::ffi::c_char;
    }
    #[cfg(target_os = "macos")]
    const LC_CTYPE: i32 = 2;
    #[cfg(not(target_os = "macos"))]
    const LC_CTYPE: i32 = 0;
    ONCE.call_once(|| unsafe {
        for name in [c"UTF-8", c"C.UTF-8", c"en_US.UTF-8"] {
            if !setlocale(LC_CTYPE, name.as_ptr()).is_null() {
                break;
            }
        }
        let code_pages: Vec<u32> = preferred_languages().iter().filter_map(|language| code_page(language)).collect();
        silk_7zip_set_code_pages(code_pages.as_ptr(), code_pages.len() as u32);
    });
}

#[cfg(not(windows))]
unsafe extern "C" {
    fn silk_7zip_set_code_pages(code_pages: *const u32, count: u32);
}

/// The code page Windows uses for old ZIP names in this language; `None` for the others, whose
/// names are recognised from their bytes (zip_names.cpp).
#[cfg(not(windows))]
fn code_page(language: &str) -> Option<u32> {
    let language = language.replace('_', "-").to_lowercase();
    match language.split(['-', '.']).next()? {
        "ko" => Some(949),
        "ja" => Some(932),
        "zh" if ["hant", "tw", "hk", "mo"].iter().any(|part| language.contains(part)) => Some(950),
        "zh" => Some(936),
        _ => None,
    }
}

/// The user's languages, most wanted first, e.g. "ko-KR".
#[cfg(target_os = "macos")]
fn preferred_languages() -> Vec<String> {
    use std::ffi::{c_char, c_void, CStr};
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFLocaleCopyPreferredLanguages() -> *const c_void;
        fn CFArrayGetCount(array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
        fn CFStringGetCString(string: *const c_void, buffer: *mut c_char, size: isize, encoding: u32) -> u8;
        fn CFRelease(value: *const c_void);
    }
    const UTF8: u32 = 0x0800_0100;
    let mut languages = Vec::new();
    // SAFETY: the array holds CFStrings and is released once, after its last use.
    unsafe {
        let array = CFLocaleCopyPreferredLanguages();
        if array.is_null() {
            return languages;
        }
        for index in 0..CFArrayGetCount(array) {
            let mut buffer = [0 as c_char; 64];
            if CFStringGetCString(CFArrayGetValueAtIndex(array, index), buffer.as_mut_ptr(), buffer.len() as isize, UTF8) != 0 {
                languages.push(CStr::from_ptr(buffer.as_ptr()).to_string_lossy().into_owned());
            }
        }
        CFRelease(array);
    }
    languages
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn preferred_languages() -> Vec<String> {
    ["LC_ALL", "LC_CTYPE", "LANG"].iter().filter_map(|name| std::env::var(name).ok()).collect()
}
