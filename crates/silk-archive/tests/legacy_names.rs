//! ZIP names without the UTF-8 flag are in the Windows OEM code page (CP949 on Korean Windows),
//! as written by the built-in "Compressed (zipped) Folder" command.

use silk_archive::{extract_archive, list_archive, update_archive, EntryChange};
use std::{fs, path::PathBuf, sync::atomic::AtomicBool};

#[cfg(windows)]
fn korean() -> bool {
    extern "system" {
        fn GetOEMCP() -> u32;
    }
    unsafe { GetOEMCP() == 949 }
}

/// Elsewhere Korean names are recognised whatever the user's language is.
#[cfg(not(windows))]
fn korean() -> bool {
    true
}

struct Workspace(PathBuf);

impl Workspace {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("silk-names-{}-{label}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A ZIP of empty stored files whose names are exactly these bytes, without the UTF-8 flag.
fn zip(names: &[&[u8]]) -> Vec<u8> {
    let (mut out, mut directory) = (Vec::new(), Vec::new());
    for name in names {
        let offset = out.len() as u32;
        let mut fields = Vec::new();
        for value in [20u16, 0, 0, 0, 0x21] {
            fields.extend_from_slice(&value.to_le_bytes());
        }
        fields.extend_from_slice(&[0; 12]); // CRC and sizes of an empty file
        fields.extend_from_slice(&(name.len() as u16).to_le_bytes());
        fields.extend_from_slice(&[0; 2]);
        out.extend_from_slice(b"PK\x03\x04");
        out.extend_from_slice(&fields);
        out.extend_from_slice(name);
        directory.extend_from_slice(b"PK\x01\x02\x14\0");
        directory.extend_from_slice(&fields);
        directory.extend_from_slice(&[0; 10]);
        directory.extend_from_slice(&offset.to_le_bytes());
        directory.extend_from_slice(name);
    }
    let offset = out.len() as u32;
    out.extend_from_slice(&directory);
    out.extend_from_slice(b"PK\x05\x06\0\0\0\0");
    for _ in 0..2 {
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
    }
    out.extend_from_slice(&(directory.len() as u32).to_le_bytes());
    out.extend_from_slice(&offset.to_le_bytes());
    out.extend_from_slice(&[0; 2]);
    out
}

/// Characters that only appear when bytes were wrongly read as UTF-8.
fn garbled(name: &str) -> bool {
    name.chars().any(|c| c == '\u{FFFD}' || ('\u{EF80}'..='\u{EFFF}').contains(&c))
}

#[test]
fn reads_names_in_the_oem_code_page() {
    let workspace = Workspace::new("oem");
    let archive = workspace.0.join("cp949.zip");
    // "한글시험/보고서.txt" and "한글시험/가족.txt" in CP949.
    let folder: &[u8] = b"\xC7\xD1\xB1\xDB\xBD\xC3\xC7\xE8/";
    let report = [folder, b"\xBA\xB8\xB0\xED\xBC\xAD.txt"].concat();
    let family = [folder, b"\xB0\xA1\xC1\xB7.txt"].concat();
    fs::write(&archive, zip(&[&report, &family])).unwrap();
    let korean = korean();

    let names: Vec<String> = list_archive(&archive).unwrap().entries.into_iter().map(|entry| entry.path).collect();
    assert!(!names.iter().any(|name| garbled(name)), "{names:?}");
    if korean {
        assert_eq!(names, ["한글시험/보고서.txt", "한글시험/가족.txt"]);
    }

    // Extraction writes the same names the listing shows.
    let cancelled = AtomicBool::new(false);
    let out = workspace.0.join("out");
    extract_archive(&archive, &out, None, false, &cancelled, |_| {}).unwrap();
    for name in &names {
        assert!(out.join(name).is_file(), "{name}");
    }

    // So does editing: a listed name can be deleted.
    update_archive(&archive, &[EntryChange::Delete { path: names[0].clone() }], &[], None, &cancelled, |_| {}).unwrap();
    let left: Vec<String> = list_archive(&archive).unwrap().entries.into_iter().map(|entry| entry.path).collect();
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(!garbled(&left[0]), "{left:?}");
}

#[test]
fn still_reads_utf8_names_written_without_the_flag() {
    let workspace = Workspace::new("utf8");
    let archive = workspace.0.join("utf8.zip");
    fs::write(&archive, zip(&["한글/파일.txt".as_bytes()])).unwrap();
    assert_eq!(list_archive(&archive).unwrap().entries[0].path, "한글/파일.txt");
}

/// A pair of bytes such as C2 A1 is both a Korean syllable and valid UTF-8; the other names decide.
#[cfg(not(windows))]
#[test]
fn reads_all_names_of_an_archive_in_the_same_encoding() {
    let workspace = Workspace::new("mixed");
    let archive = workspace.0.join("mixed.zip");
    fs::write(&archive, zip(&[b"\xC2\xA1.txt", b"\xC7\xD1\xB1\xDB.txt", b"plain.txt"])).unwrap();
    let names: Vec<String> = list_archive(&archive).unwrap().entries.into_iter().map(|entry| entry.path).collect();
    assert_eq!(names, ["징.txt", "한글.txt", "plain.txt"]);
}
