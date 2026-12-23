#[path = "src/doc_icons.rs"]
mod doc_icons;

fn main() {
    // Icons of the archive types, used by the file associations (src/file_assoc.rs).
    let folder = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("windows/doc-icons");
    println!("cargo:rerun-if-changed={}", folder.display());
    println!("cargo:rerun-if-changed=src/doc_icons.rs");
    let icons: String = doc_icons::DOC_ICONS
        .iter()
        .map(|(name, id)| {
            let file = folder.join(format!("{name}.ico"));
            assert!(file.is_file(), "missing icon {}", file.display());
            format!("{id} ICON \"{}\"\n", file.display().to_string().replace('\\', "/"))
        })
        .collect();
    let windows = tauri_build::WindowsAttributes::new().append_rc_content(icons);
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows)).expect("failed to run the Tauri build script");
}
