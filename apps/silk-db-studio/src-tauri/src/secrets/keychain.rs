//! OS 자격 증명 저장소(macOS Keychain, Windows Credential Manager 등).

use keyring::{Entry, Error as KeyringError};

fn entry(service: &str, account: &str) -> Result<Entry, String> {
    Entry::new(service, account).map_err(map_error)
}

fn map_error(error: KeyringError) -> String {
    match error {
        KeyringError::NoEntry => "Secret not found.".into(),
        other => format!("OS credential store error: {other}"),
    }
}

pub fn get(service: &str, account: &str) -> Result<Option<String>, String> {
    match entry(service, account)?.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(error) => Err(map_error(error)),
    }
}

pub fn set(service: &str, account: &str, secret: &str) -> Result<(), String> {
    entry(service, account)?
        .set_password(secret)
        .map_err(map_error)
}

pub fn delete(service: &str, account: &str) -> Result<(), String> {
    match entry(service, account)?.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(map_error(error)),
    }
}
