//! 연결 비밀번호와 AI API 키 저장. 저장 방식은 `USE_FILE_STORE`에서 고른다.

mod file;
mod keychain;

use tauri::{AppHandle, Manager};

use file::FileStore;

/// macOS는 정식 서명이 없어 빌드마다 키체인이 암호를 다시 묻기 때문에 파일에 저장한다.
///
/// 키체인으로 되돌리려면 이 값만 바꾸면 안 되고, 파일에서 바뀐 값을 키체인으로 옮기는 코드가
/// 먼저 필요하다.
const USE_FILE_STORE: bool = cfg!(target_os = "macos");

const CONNECTION_SERVICE_NAME: &str = "silk-db-studio.connection";
const AI_SERVICE_NAME: &str = "silk-db-studio.ai";

const AI_PROVIDERS: &[&str] = &["gemini", "openai", "anthropic", "custom"];

fn profile_account(profile_id: &str) -> Result<String, String> {
    let id = profile_id.trim();
    if id.is_empty() {
        return Err("profile_id is required.".into());
    }
    Ok(format!("profile:{id}"))
}

fn provider_account(provider: &str) -> Result<String, String> {
    Ok(format!("provider:{}", normalize_ai_provider(provider)?))
}

fn file_store(app: &AppHandle) -> Result<FileStore, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    Ok(FileStore::new(dir))
}

fn read_secret(app: &AppHandle, service: &str, account: &str) -> Result<String, String> {
    let secret = if USE_FILE_STORE {
        file_store(app)?.get(service, account, || keychain::get(service, account))?
    } else {
        keychain::get(service, account)?
    };
    Ok(secret.unwrap_or_default())
}

fn write_secret(app: &AppHandle, service: &str, account: &str, secret: &str) -> Result<(), String> {
    if USE_FILE_STORE {
        file_store(app)?.set(service, account, secret)
    } else {
        keychain::set(service, account, secret)
    }
}

fn remove_secret(app: &AppHandle, service: &str, account: &str) -> Result<(), String> {
    if USE_FILE_STORE {
        file_store(app)?.delete(service, account)
    } else {
        keychain::delete(service, account)
    }
}

fn normalize_ai_provider(provider: &str) -> Result<String, String> {
    let id = provider.trim().to_ascii_lowercase();
    if AI_PROVIDERS.contains(&id.as_str()) {
        Ok(id)
    } else {
        Err(format!("Unsupported AI provider: {provider}"))
    }
}

#[tauri::command]
pub fn secret_set(app: AppHandle, profile_id: String, password: String) -> Result<(), String> {
    let account = profile_account(&profile_id)?;
    write_secret(&app, CONNECTION_SERVICE_NAME, &account, &password)
}

#[tauri::command]
pub fn secret_get(app: AppHandle, profile_id: String) -> Result<String, String> {
    let account = profile_account(&profile_id)?;
    read_secret(&app, CONNECTION_SERVICE_NAME, &account)
}

#[tauri::command]
pub fn secret_delete(app: AppHandle, profile_id: String) -> Result<(), String> {
    let account = profile_account(&profile_id)?;
    remove_secret(&app, CONNECTION_SERVICE_NAME, &account)
}

#[tauri::command]
pub fn ai_secret_set(app: AppHandle, provider: String, api_key: String) -> Result<(), String> {
    let account = provider_account(&provider)?;
    let key = api_key.trim();
    if key.is_empty() {
        return Err("api_key is required.".into());
    }
    if key.len() > 2048 {
        return Err("api_key is too long.".into());
    }
    write_secret(&app, AI_SERVICE_NAME, &account, key)
}

#[tauri::command]
pub fn ai_secret_get(app: AppHandle, provider: String) -> Result<String, String> {
    let account = provider_account(&provider)?;
    read_secret(&app, AI_SERVICE_NAME, &account)
}

#[tauri::command]
pub fn ai_secret_delete(app: AppHandle, provider: String) -> Result<(), String> {
    let account = provider_account(&provider)?;
    remove_secret(&app, AI_SERVICE_NAME, &account)
}
