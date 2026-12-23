//! The archive types' icons inside the Windows program. Shared with `build.rs`, which embeds
//! `windows/doc-icons/<name>.ico` under these numbers (drawn by `macos/doc-icons/make.swift`).

/// Numbers above the app icon's 32512, so that the app icon stays the program's first one.
pub const DOC_ICONS: &[(&str, u16)] = &[
    ("zip", 32601),
    ("7z", 32602),
    ("rar", 32603),
    ("tar", 32604),
    ("tgz", 32605),
    ("gz", 32606),
    ("bz2", 32607),
    ("xz", 32608),
    ("lz", 32609),
    ("lzma", 32610),
    ("lzh", 32611),
    ("iso", 32612),
    ("zpaq", 32613),
];

/// The icon number of a file extension (without the dot); the same grouping as in `Info.plist`.
#[allow(dead_code)] // build.rs only needs the list.
pub fn doc_icon(extension: &str) -> Option<u16> {
    let name = match extension {
        "zipx" => "zip",
        "taz" => "tgz",
        "gzip" => "gz",
        "txz" => "xz",
        "lha" => "lzh",
        "rar5" => "rar",
        other => other,
    };
    DOC_ICONS.iter().find(|(icon, _)| *icon == name).map(|(_, id)| *id)
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_archive_extension_has_an_icon() {
        // Same list as `shell_menu::ARCHIVE_EXTENSIONS`, which only exists on Windows.
        for extension in ["zip", "zipx", "tar", "tgz", "taz", "gz", "gzip", "bz2", "xz", "txz", "lz", "lzma", "lzh", "lha", "iso", "7z", "zpaq", "rar", "rar5"] {
            assert!(super::doc_icon(extension).is_some(), "{extension}");
        }
    }
}
