//! How ZIP Deflate entries are accepted or rejected, including unusual and damaged ones.
use silk_archive::extract_archive;
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicBool, AtomicU32, Ordering},
};

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!(
            "silk-deflate-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn crc32(data: &[u8]) -> u32 {
    !data.iter().fold(!0u32, |crc, &byte| {
        (0..8).fold(crc ^ u32::from(byte), |c, _| (c >> 1) ^ (0xEDB8_8320 & (0u32.wrapping_sub(c & 1))))
    })
}

/// A raw Deflate stream made of uncompressed ("stored") blocks.
fn deflate(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut chunks = data.chunks(65_535).peekable();
    if data.is_empty() {
        return vec![3, 0];
    }
    while let Some(chunk) = chunks.next() {
        let length = chunk.len() as u16;
        out.push(u8::from(chunks.peek().is_none()));
        out.extend_from_slice(&length.to_le_bytes());
        out.extend_from_slice(&(!length).to_le_bytes());
        out.extend_from_slice(chunk);
    }
    out
}

/// A ZIP with one Deflate entry `a.bin` whose header fields are exactly what is passed.
fn zip(packed: &[u8], crc: u32, size: u32) -> Vec<u8> {
    let name = b"a.bin";
    let fields = |out: &mut Vec<u8>| {
        for value in [20u16, 0, 8, 0, 0x21] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        for value in [crc, packed.len() as u32, size] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
    };
    let mut out = b"PK\x03\x04".to_vec();
    fields(&mut out);
    out.extend_from_slice(name);
    out.extend_from_slice(packed);
    let directory = out.len() as u32;
    out.extend_from_slice(b"PK\x01\x02");
    out.extend_from_slice(&20u16.to_le_bytes());
    fields(&mut out);
    out.extend_from_slice(&[0; 14]);
    out.extend_from_slice(name);
    let length = out.len() as u32 - directory;
    out.extend_from_slice(b"PK\x05\x06\0\0\0\0\x01\0\x01\0");
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(&directory.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

/// `true` when the entry was extracted with the expected content.
fn accepted(bytes: Vec<u8>, content: &[u8]) -> bool {
    let workspace = Workspace::new();
    let archive = workspace.0.join("t.zip");
    fs::write(&archive, bytes).unwrap();
    let out = workspace.0.join("out");
    let result = extract_archive(&archive, &out, None, false, &AtomicBool::new(false), |_| {});
    match result {
        Ok(_) => {
            assert_eq!(fs::read(out.join("a.bin")).unwrap(), content);
            true
        }
        Err(_) => {
            assert!(!out.join("a.bin").exists(), "a rejected entry must not be left behind");
            false
        }
    }
}

#[test]
fn accepts_and_rejects_the_same_entries() {
    let content: Vec<u8> = (0..300_000u32).map(|v| (v * 7 % 251) as u8).collect();
    let packed = deflate(&content);
    let crc = crc32(&content);
    let size = content.len() as u32;
    let with_tail = |extra: usize| {
        let mut bytes = packed.clone();
        bytes.extend(std::iter::repeat_n(0xAA, extra));
        bytes
    };
    let mut seen = Vec::new();
    let mut case = |name: &str, bytes: Vec<u8>| seen.push((name.to_string(), accepted(bytes, &content)));
    case("valid", zip(&packed, crc, size));
    for extra in [1, 2, 3, 4, 5, 8, 100, 100_000] {
        case(&format!("tail {extra}"), zip(&with_tail(extra), crc, size));
    }
    case("truncated", zip(&packed[..packed.len() - 10], crc, size));
    case("no final block", {
        let mut bytes = packed.clone();
        let last = (content.len() - 1) / 65_535 * 65_540;
        bytes[last] = 0;
        zip(&bytes, crc, size)
    });
    case("declared shorter", zip(&packed, crc, size - 1));
    case("declared longer", zip(&packed, crc, size + 1));
    case("wrong crc", zip(&packed, crc ^ 1, size));
    case("bad block length", {
        let mut bytes = packed.clone();
        bytes[3] ^= 0xFF;
        zip(&bytes, crc, size)
    });
    case("bad block type", zip(&[7, 0, 0, 0], crc, size));
    for (name, ok) in &seen {
        assert_eq!(*ok, name == "valid", "{name}");
    }
    assert!(accepted(zip(&deflate(b""), 0, 0), b""));
}
