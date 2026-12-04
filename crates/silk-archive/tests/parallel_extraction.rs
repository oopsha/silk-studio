//! ZIP archives with many entries are extracted by several threads.
use silk_archive::{
    create_archive_entries, extract_archive, extract_entries, extract_entries_ask, test_archive,
    ArchiveFormat, ConflictAnswer, ConflictQuery, CreateInput,
};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc,
    },
};

const FILES: usize = 700;

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!(
            "silk-parallel-{}-{}",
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

fn name(index: usize) -> String {
    format!("d{}/s{}/파일{index}.txt", index % 9, index % 4)
}

fn content(index: usize) -> String {
    format!("{index} ").repeat(index % 200 + 1)
}

fn archive(workspace: &Workspace, password: Option<&str>) -> PathBuf {
    let sources = workspace.0.join("sources");
    fs::create_dir_all(&sources).unwrap();
    let inputs: Vec<CreateInput> = (0..FILES)
        .map(|index| {
            let source = sources.join(index.to_string());
            fs::write(&source, content(index)).unwrap();
            CreateInput { source_path: Some(source), archive_path: name(index) }
        })
        .collect();
    let path = workspace.0.join("many.zip");
    let cancelled = Arc::new(AtomicBool::new(false));
    create_archive_entries(ArchiveFormat::Zip, &inputs, &path, 6, password, None, &cancelled, |_| {}, None).unwrap();
    path
}

fn check(out: &Path) {
    for index in 0..FILES {
        assert_eq!(fs::read_to_string(out.join(name(index))).unwrap(), content(index), "{index}");
    }
}

#[test]
fn writes_every_entry_and_reports_progress_in_order() {
    let workspace = Workspace::new();
    let archive = archive(&workspace, None);
    let cancelled = AtomicBool::new(false);
    let out = workspace.0.join("out");
    let mut seen = Vec::new();
    let result = extract_archive(&archive, &out, None, false, &cancelled, |progress| {
        if progress.phase == "writing" {
            seen.push((progress.completed_entries, progress.completed_bytes, progress.total_bytes));
        }
    })
    .unwrap();
    assert_eq!((result.extracted, result.skipped), (FILES, 0));
    check(&out);
    let total: u64 = (0..FILES).map(|index| content(index).len() as u64).sum();
    assert!(seen.windows(2).all(|pair| pair[0].0 <= pair[1].0 && pair[0].1 <= pair[1].1));
    assert!(seen.iter().all(|step| step.1 <= total && step.2 == total));
    assert_eq!(seen.last().unwrap().0, FILES);
    assert_eq!(test_archive(&archive, None, &cancelled, |_| {}).unwrap().tested, FILES);
}

#[test]
fn asks_about_existing_files_one_at_a_time_and_can_cancel() {
    let workspace = Workspace::new();
    let archive = archive(&workspace, None);
    let cancelled = AtomicBool::new(false);
    let out = workspace.0.join("out");
    extract_archive(&archive, &out, None, false, &cancelled, |_| {}).unwrap();

    let skipped = extract_archive(&archive, &out, None, false, &cancelled, |_| {}).unwrap();
    assert_eq!((skipped.extracted, skipped.skipped), (0, FILES));

    let mut asked = 0;
    let mut rename = |_: &ConflictQuery| {
        asked += 1;
        ConflictAnswer::Rename
    };
    let renamed = extract_entries_ask(&archive, &out, None, false, &[], &cancelled, |_| {}, Some(&mut rename)).unwrap();
    assert_eq!((renamed.extracted, asked), (FILES, FILES));
    assert_eq!(fs::read_to_string(out.join("d0/s0/파일0 (2).txt")).unwrap(), content(0));

    let mut asked = 0;
    let mut cancel = |_: &ConflictQuery| {
        asked += 1;
        ConflictAnswer::Cancel
    };
    assert!(extract_entries_ask(&archive, &out, None, false, &[], &cancelled, |_| {}, Some(&mut cancel)).is_err());
    assert_eq!(asked, 1);
}

#[test]
fn stops_when_cancelled() {
    let workspace = Workspace::new();
    let archive = archive(&workspace, None);
    let cancelled = AtomicBool::new(false);
    let out = workspace.0.join("out");
    let error = extract_archive(&archive, &out, None, false, &cancelled, |progress| {
        if progress.completed_entries >= 20 {
            cancelled.store(true, Ordering::Relaxed);
        }
    })
    .unwrap_err();
    assert!(error.contains("취소"), "{error}");
    let written = (0..FILES).filter(|index| out.join(name(*index)).exists()).count();
    assert!(written < FILES, "{written}");
}

#[test]
fn handles_passwords_and_selections() {
    let workspace = Workspace::new();
    let archive = archive(&workspace, Some("pw"));
    let cancelled = AtomicBool::new(false);
    let missing = extract_archive(&archive, &workspace.0.join("none"), None, false, &cancelled, |_| {}).unwrap_err();
    assert!(missing.contains("암호가 필요"), "{missing}");
    let wrong = extract_archive(&archive, &workspace.0.join("wrong"), Some("no"), false, &cancelled, |_| {}).unwrap_err();
    assert!(wrong.contains("암호"), "{wrong}");
    let out = workspace.0.join("out");
    extract_archive(&archive, &out, Some("pw"), false, &cancelled, |_| {}).unwrap();
    check(&out);

    let some = workspace.0.join("some");
    let result = extract_entries(&archive, &some, Some("pw"), false, &["d1".into()], &cancelled, |_| {}).unwrap();
    assert_eq!(result.extracted, (0..FILES).filter(|index| index % 9 == 1).count());
    assert_eq!(fs::read_to_string(some.join("d1/s1/파일1.txt")).unwrap(), content(1));
}

/// Workers that start in the same new folder chain must not lose a file to each other.
#[test]
fn creates_shared_new_folders_from_several_workers() {
    let workspace = Workspace::new();
    let source = workspace.0.join("source");
    fs::write(&source, "x").unwrap();
    // Neighbouring batches (64 entries each) share every folder level.
    let inputs: Vec<CreateInput> = (0..1600)
        .map(|index| CreateInput {
            source_path: Some(source.clone()),
            archive_path: format!("g{}/a/b/c/d/e/{}/f{index}", index % 64 / 8, index % 64),
        })
        .collect();
    let archive = workspace.0.join("deep.zip");
    let cancelled = Arc::new(AtomicBool::new(false));
    create_archive_entries(ArchiveFormat::Zip, &inputs, &archive, 1, None, None, &cancelled, |_| {}, None).unwrap();
    for round in 0..10 {
        let out = workspace.0.join(format!("out{round}"));
        let result = extract_archive(&archive, &out, None, false, &cancelled, |_| {}).unwrap();
        assert_eq!(result.extracted, inputs.len());
    }
}
