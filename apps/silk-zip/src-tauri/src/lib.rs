mod archive;
mod clipboard;
#[cfg(any(windows, test))]
mod doc_icons;
mod file_assoc;
mod folder_picker;
mod language;
mod launch;
#[cfg(windows)]
mod shell_menu;
mod settings;
mod store;
mod window_layout;
#[cfg(windows)]
mod webview2;

use tauri::Manager;
#[cfg(target_os = "windows")]
use tauri_plugin_window_controls::{TitleBarColors, WindowControlsExt};

fn configure_main_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    #[cfg(target_os = "windows")]
    {
        let colors = TitleBarColors {
            default: Some("transparent".into()),
            symbol: Some("#8c8c8c".into()),
            hover: Some("#323233".into()),
            pressed: Some("#3c3c3d".into()),
            inactive: Some("transparent".into()),
            ..Default::default()
        };
        window.set_title_bar_height(32)?;
        window.set_title_bar_colors(colors.clone(), colors)?;
        window.set_title_bar_overlay(true)?;
        window.eval("document.documentElement.dataset.wco = 'true'")?;
    }
    #[cfg(not(target_os = "windows"))]
    let _ = window;
    Ok(())
}

/// A layout saved by an earlier version can be smaller than the window's minimum, which
/// restoring it would not respect. Keep equal to `minWidth`/`minHeight` in `tauri.conf.json`.
fn grow_to_minimum(window: &tauri::WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        return;
    }
    let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) else {
        return;
    };
    let size = size.to_logical::<f64>(scale);
    if size.width < 988.0 || size.height < 628.0 {
        let _ = window.set_size(tauri::LogicalSize::new(size.width.max(988.0), size.height.max(628.0)));
    }
}

/// Moves a second window down and to the right of the saved position so it does not
/// cover the first one; near the screen edge it moves up and to the left instead.
fn cascade_window(window: &tauri::WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        return;
    }
    let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return;
    };
    let offset = (32.0 * window.scale_factor().unwrap_or(1.0)) as i32;
    let mut direction = 1;
    if let Ok(Some(monitor)) = window.current_monitor() {
        let area = monitor.position();
        let extent = monitor.size();
        let right = area.x + extent.width as i32;
        let bottom = area.y + extent.height as i32;
        if position.x + size.width as i32 + offset > right || position.y + size.height as i32 + offset > bottom {
            direction = -1;
        }
    }
    let _ = window.set_position(tauri::PhysicalPosition::new(
        position.x + direction * offset,
        position.y + direction * offset,
    ));
}

#[tauri::command]
fn ensure_title_bar_overlay(window: tauri::WebviewWindow, quick: tauri::State<'_, launch::QuickMode>) -> Result<(), String> {
    if quick.0 {
        return Ok(());
    }
    configure_main_window(&window).map_err(|error| error.to_string())
}

/// The shared update flow calls this before it installs. Silk Zip has no background runtime to stop.
#[tauri::command]
fn update_prepare_install() {}

#[tauri::command]
fn file_sizes(paths: Vec<String>) -> Vec<(String, Option<u64>, bool)> {
    paths
        .into_iter()
        .filter_map(|path| {
            std::fs::metadata(&path).ok().map(|metadata| {
                let is_directory = metadata.is_dir();
                let size = metadata.is_file().then(|| metadata.len());
                (path, size, is_directory)
            })
        })
        .collect()
}

#[tauri::command]
async fn draft_scan(
    paths: Vec<String>,
    on_progress: tauri::ipc::Channel<usize>,
) -> Result<Vec<(String, String, Option<u64>, bool, i64)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use silk_archive::create::{follow_link, LinkTarget, MAX_ENTRIES};
        use std::{path::PathBuf, rc::Rc};
        let mut result = Vec::new();
        // (path, name in the archive, real path, real paths of the folders holding the links followed)
        let mut pending = Vec::new();
        for path in paths {
            let path = PathBuf::from(path);
            let name = path
                .file_name()
                .and_then(|v| v.to_str())
                .ok_or("항목 이름을 읽을 수 없습니다.")?
                .to_string();
            // A chosen item that is itself a link stands for what it points to.
            let real = std::fs::canonicalize(&path).map_err(|error| format!("{}: {error}", path.display()))?;
            pending.push((path, name, real, Rc::new(Vec::<PathBuf>::new())));
        }
        while let Some((path, name, real, earlier)) = pending.pop() {
            if result.len() % 1000 == 0 && result.len() > 0 {
                let _ = on_progress.send(result.len());
            }
            if result.len() >= MAX_ENTRIES {
                return Err("최대 100만 개 항목까지 추가할 수 있습니다.".to_string());
            }
            // Links inside folders were resolved when they were met, so follow them here.
            let metadata = std::fs::metadata(&real)
                .map_err(|error| format!("{}: {error}", path.display()))?;
            if !metadata.is_file() && !metadata.is_dir() {
                return Err("일반 파일과 폴더만 추가할 수 있습니다.".to_string());
            }
            if metadata.is_dir() {
                for child in std::fs::read_dir(&path).map_err(|error| error.to_string())? {
                    let child = child.map_err(|error| error.to_string())?;
                    let child_name = child
                        .file_name()
                        .into_string()
                        .map_err(|_| "파일 이름을 읽을 수 없습니다.")?;
                    let child_path = child.path();
                    let mut child_real = real.join(&child_name);
                    let mut child_earlier = earlier.clone();
                    if child.file_type().map_err(|error| error.to_string())?.is_symlink() {
                        match follow_link(&child_path, &real, &earlier) {
                            LinkTarget::File(_) => child_real = std::fs::canonicalize(&child_path).map_err(|error| error.to_string())?,
                            LinkTarget::Directory { real: target, .. } => {
                                child_real = target;
                                let mut chain = (*earlier).clone();
                                chain.push(real.clone());
                                child_earlier = Rc::new(chain);
                            }
                            LinkTarget::Skip => continue,
                        }
                    }
                    pending.push((child_path, format!("{name}/{child_name}"), child_real, child_earlier));
                }
            }
            result.push((
                path.to_string_lossy().into_owned(),
                name,
                metadata.is_file().then(|| metadata.len()),
                metadata.is_dir(),
                // Modified time in seconds, kept so compressing does not have to read the file again.
                metadata
                    .modified()
                    .ok()
                    .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |value| value.as_secs().min(i64::MAX as u64) as i64),
            ));
        }
        Ok(result)
    })
    .await
    .map_err(|_| "추가할 항목을 읽지 못했습니다.".to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    if shell_menu::handle_args() {
        return;
    }
    #[cfg(windows)]
    if !webview2::available() {
        return;
    }
    let request = launch::from_environment();
    // The folder dialog opens at once; the app starts hidden behind it meanwhile.
    let mut pending = folder_picker::PendingFolder::default();
    #[cfg(windows)]
    if let Some(job) = request.as_ref().filter(|job| job.action == "extract-dialog") {
        pending = folder_picker::pick_in_background(&job.paths[0], job.paths.len(), settings::extract_named_folder());
    }
    let quick = request.as_ref().is_some_and(|request| launch::is_quick(&request.action));
    let builder = tauri::Builder::default();
    // The page hides what the Store build cannot do; set before its scripts run (src/adminWindow.ts).
    #[cfg(windows)]
    let builder = if store::is_packaged() {
        builder.plugin(tauri::plugin::Builder::<tauri::Wry>::new("store-flag").js_init_script("window.__SILK_ZIP_STORE__ = true;").build())
    } else {
        builder
    };
    #[cfg(target_os = "macos")]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_controls::init())
        .manage(archive::CreateTasks::default())
        .manage(archive::ConflictWaiters::default())
        .manage(launch::QuickMode(quick, quick.into()))
        .manage(pending)
        .manage(launch::OpenedFiles::default())
        .manage(launch::LaunchState(std::sync::Mutex::new(request)))
        .invoke_handler(tauri::generate_handler![
            archive::archive_list,
            archive::archive_create,
            archive::archive_extract,
            archive::archive_resolve_conflict,
            archive::archive_test,
            archive::archive_update,
            archive::archive_repair,
            archive::archive_progress_diagnostic,
            archive::archive_cancel,
            archive::open_output_folder,
            archive::open_install_folder,
            archive::open_website,
            launch::take_launch_request,
            launch::take_opened_files,
            launch::unique_path,
            launch::unique_folder,
            language::set_native_language,
            folder_picker::pick_extract_folder,
            folder_picker::wait_extract_folder,
            file_assoc::file_associations,
            file_assoc::set_file_associations,
            file_assoc::open_default_apps_settings,
            file_assoc::default_apps_by_file_type,
            archive::new_window,
            archive::exit_app,
            archive::archive_save_as,
            settings::settings_load,
            settings::settings_save,
            clipboard::clipboard_prepare_dir,
            clipboard::clipboard_copy_dir,
            clipboard::clipboard_read_files,
            clipboard::native_text_edit,
            archive::is_elevated,
            archive::reveal_in_folder,
            file_sizes,
            draft_scan,
            update_prepare_install,
            ensure_title_bar_overlay,
            window_layout::window_layout_save,
            window_layout::window_layout_apply_and_show,
            window_layout::window_layout_show,
            window_layout::show_job_window,
            window_layout::window_layout_file_exists,
            window_layout::window_layout_load,
        ])
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                // The small job window has no title bar buttons; the dialog's own close button is enough.
                if !quick {
                    configure_main_window(&window)?;
                }
                if archive::is_elevated() {
                    #[cfg(windows)]
                    let _ = window.set_title(language::pick("Silk Zip (관리자)", "Silk Zip (Administrator)"));
                }
                if quick {
                    let _ = window.set_min_size(None::<tauri::Size>);
                    let _ = window.set_size(tauri::LogicalSize::new(460.0, 230.0));
                    let _ = window.center();
                    // No fade when the job window closes; it would linger on screen for a moment.
                    #[cfg(windows)]
                    if let Ok(handle) = window.hwnd() {
                        let disable: windows::core::BOOL = true.into();
                        unsafe {
                            let _ = windows::Win32::Graphics::Dwm::DwmSetWindowAttribute(
                                windows::Win32::Foundation::HWND(handle.0 as *mut _),
                                windows::Win32::Graphics::Dwm::DWMWA_TRANSITIONS_FORCEDISABLED,
                                &disable as *const _ as *const _,
                                std::mem::size_of_val(&disable) as u32,
                            );
                        }
                    }
                } else {
                    silk_window_state::restore_main_window(app.handle(), &window);
                    grow_to_minimum(&window);
                }
                if !quick && std::env::args().any(|arg| arg == archive::NEW_WINDOW_ARG) {
                    cascade_window(&window);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running Silk Zip")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let paths = urls.iter().filter_map(|url| url.to_file_path().ok());
                launch::files_opened(_app, paths.map(|path| path.to_string_lossy().into_owned()).collect());
            }
        });
}
