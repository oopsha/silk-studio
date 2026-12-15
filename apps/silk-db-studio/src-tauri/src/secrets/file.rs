//! 앱 데이터 폴더의 암호화 파일 저장소.
//!
//! 암호화 키(`secrets.key`)가 데이터(`secrets.bin`) 옆에 있으므로, 이 계정의 파일을 읽을 수 있는
//! 프로그램은 복호화할 수 있다. 파일을 우연히 열어 보는 것을 막는 수준이며 키체인보다 약하다.

use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Key, Nonce};

const DATA_FILE: &str = "secrets.bin";
const KEY_FILE: &str = "secrets.key";
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;

/// 파일을 읽고 고쳐 쓰는 작업이 겹치지 않게 한다.
static LOCK: Mutex<()> = Mutex::new(());

/// `None`은 "지운 항목"이다. 남아 있는 옛 키체인 값이 다시 살아나지 않도록 기록해 둔다.
type Secrets = BTreeMap<String, Option<String>>;

pub struct FileStore {
    dir: PathBuf,
}

impl FileStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    /// 파일에 기록이 없는 항목은 `fallback`(키체인)에서 한 번 옮겨 온다. 원본은 지우지 않는다.
    pub fn get(
        &self,
        service: &str,
        account: &str,
        fallback: impl FnOnce() -> Result<Option<String>, String>,
    ) -> Result<Option<String>, String> {
        let _guard = lock();
        let mut secrets = self.load()?;
        let id = entry_id(service, account);
        if let Some(recorded) = secrets.get(&id) {
            return Ok(recorded.clone());
        }
        let Some(secret) = fallback()? else {
            return Ok(None);
        };
        secrets.insert(id, Some(secret.clone()));
        self.save(&secrets)?;
        Ok(Some(secret))
    }

    pub fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        self.record(service, account, Some(secret.to_string()))
    }

    pub fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        self.record(service, account, None)
    }

    fn record(&self, service: &str, account: &str, value: Option<String>) -> Result<(), String> {
        let _guard = lock();
        let mut secrets = self.load()?;
        secrets.insert(entry_id(service, account), value);
        self.save(&secrets)
    }

    /// 읽거나 복호화하지 못하면 오류를 돌려준다. 빈 목록으로 덮어써 기존 값을 잃지 않기 위해서다.
    fn load(&self) -> Result<Secrets, String> {
        let data = match fs::read(self.dir.join(DATA_FILE)) {
            Ok(data) => data,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Secrets::new()),
            Err(error) => return Err(file_error(error)),
        };
        if data.len() < NONCE_LEN {
            return Err(file_error("data file is truncated"));
        }
        let (nonce, encrypted) = data.split_at(NONCE_LEN);
        let key = read_key(&self.dir.join(KEY_FILE))?;
        let plain = Aes256Gcm::new(&key)
            .decrypt(Nonce::from_slice(nonce), encrypted)
            .map_err(|_| file_error("data file cannot be decrypted"))?;
        serde_json::from_slice(&plain).map_err(file_error)
    }

    fn save(&self, secrets: &Secrets) -> Result<(), String> {
        fs::create_dir_all(&self.dir).map_err(file_error)?;
        let key = self.load_or_create_key()?;
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let plain = serde_json::to_vec(secrets).map_err(file_error)?;
        let encrypted = Aes256Gcm::new(&key)
            .encrypt(&nonce, plain.as_slice())
            .map_err(|_| file_error("encryption failed"))?;
        let mut data = nonce.to_vec();
        data.extend_from_slice(&encrypted);
        write_private(&self.dir.join(DATA_FILE), &data)
    }

    fn load_or_create_key(&self) -> Result<Key<Aes256Gcm>, String> {
        let path = self.dir.join(KEY_FILE);
        if path.exists() {
            return read_key(&path);
        }
        let key = Aes256Gcm::generate_key(&mut OsRng);
        write_private(&path, key.as_slice())?;
        Ok(key)
    }
}

fn lock() -> MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn entry_id(service: &str, account: &str) -> String {
    format!("{service}/{account}")
}

fn file_error(error: impl std::fmt::Display) -> String {
    format!("Secret file error: {error}")
}

fn read_key(path: &Path) -> Result<Key<Aes256Gcm>, String> {
    let bytes = fs::read(path).map_err(file_error)?;
    if bytes.len() != KEY_LEN {
        return Err(file_error("key file is invalid"));
    }
    Ok(*Key::<Aes256Gcm>::from_slice(&bytes))
}

/// 본인 계정만 읽을 수 있는 임시 파일에 쓴 뒤 이름을 바꿔, 쓰다가 중단돼도 원본이 남게 한다.
fn write_private(path: &Path, data: &[u8]) -> Result<(), String> {
    let temp = path.with_extension("tmp");
    let _ = fs::remove_file(&temp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp).map_err(file_error)?;
    file.write_all(data).map_err(file_error)?;
    file.sync_all().map_err(file_error)?;
    drop(file);
    fs::rename(&temp, path).map_err(file_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("silk-secrets-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            Self(dir)
        }

        fn store(&self) -> FileStore {
            FileStore::new(self.0.clone())
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn no_fallback() -> Result<Option<String>, String> {
        panic!("keychain must not be read")
    }

    #[test]
    fn stores_encrypted_and_reads_back() {
        let dir = TempDir::new("roundtrip");
        dir.store().set("svc", "a", "p@ss-비밀").unwrap();

        let read = dir.store().get("svc", "a", no_fallback).unwrap();
        assert_eq!(read.as_deref(), Some("p@ss-비밀"));

        let raw = fs::read(dir.0.join(DATA_FILE)).unwrap();
        assert!(!raw.windows(4).any(|w| w == b"p@ss"));
    }

    #[test]
    fn migrates_from_fallback_only_once() {
        let dir = TempDir::new("migrate");
        let first = dir.store().get("svc", "a", || Ok(Some("old".into())));
        assert_eq!(first.unwrap().as_deref(), Some("old"));

        let second = dir.store().get("svc", "a", no_fallback).unwrap();
        assert_eq!(second.as_deref(), Some("old"));
    }

    #[test]
    fn failed_fallback_is_retried() {
        let dir = TempDir::new("denied");
        assert!(dir
            .store()
            .get("svc", "a", || Err("denied".into()))
            .is_err());

        let retried = dir.store().get("svc", "a", || Ok(Some("old".into())));
        assert_eq!(retried.unwrap().as_deref(), Some("old"));
    }

    #[test]
    fn deleted_entry_is_not_restored_from_fallback() {
        let dir = TempDir::new("delete");
        dir.store().set("svc", "a", "secret").unwrap();
        dir.store().delete("svc", "a").unwrap();

        assert_eq!(dir.store().get("svc", "a", no_fallback).unwrap(), None);
    }

    #[test]
    fn damaged_file_is_not_overwritten() {
        let dir = TempDir::new("damaged");
        dir.store().set("svc", "a", "secret").unwrap();
        fs::write(dir.0.join(DATA_FILE), b"not a secrets file").unwrap();

        assert!(dir.store().set("svc", "b", "other").is_err());
        assert_eq!(
            fs::read(dir.0.join(DATA_FILE)).unwrap(),
            b"not a secrets file"
        );
    }

    #[cfg(unix)]
    #[test]
    fn files_are_private_to_the_user() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new("mode");
        dir.store().set("svc", "a", "secret").unwrap();

        for name in [DATA_FILE, KEY_FILE] {
            let mode = fs::metadata(dir.0.join(name)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{name}");
        }
    }
}
