use crate::{
    backend::sidecar, blocking, diagnostics, executable, Editors, Reply, RELEASES, VERSION,
};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::UpdaterExt;

static INSTALL: Mutex<()> = Mutex::new(());
const CLOSE: &str = "Close all project windows, then try again. Your saved projects will be kept.";
const ACCESS: &str =
    "Could not retrieve the release. In Desktop settings → Updates, choose an account with access to MaxMinsk/CodeAtlas.";
const INVALID: &str = "Could not verify the signed update for this version. No changes were made.";
const SETTINGS: &str =
    "Cannot read the update account. Choose an account again in Desktop settings → Updates.";
const LIST: &str =
    "Cannot list saved GitHub accounts. Check gh or Git Credential Manager and refresh.";

// Only a profile name is stored. The sidecar resolves credentials at request time.
#[derive(Serialize, Deserialize, PartialEq, Debug)]
#[serde(deny_unknown_fields)]
pub(crate) struct Account {
    mode: String,
    login: String,
}

impl Account {
    fn valid(&self) -> bool {
        matches!(self.mode.as_str(), "gh" | "git")
            && (1..=39).contains(&self.login.len())
            && self.login.as_bytes()[0].is_ascii_alphanumeric()
            && self
                .login
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    }
}

fn preference(app: &AppHandle) -> Reply<PathBuf> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|_| SETTINGS)?
        .join("update-account.json"))
}

fn read_account(file: &Path) -> Reply<Option<Account>> {
    match fs::read(file) {
        Ok(bytes) => {
            let account: Option<Account> = serde_json::from_slice(&bytes).map_err(|_| SETTINGS)?;
            if account.as_ref().is_some_and(|a| !a.valid()) {
                return Err(SETTINGS.into());
            }
            Ok(account)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(SETTINGS.into()),
    }
}

fn save_account(file: &Path, account: Option<Account>) -> Reply<()> {
    const SAVE: &str = "Cannot save your update account.";
    if account.as_ref().is_some_and(|a| !a.valid()) {
        return Err(SETTINGS.into());
    }
    let dir = file.parent().ok_or(SAVE)?;
    fs::create_dir_all(dir).map_err(|_| SAVE)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| SAVE)?;
    serde_json::to_writer(&mut temp, &account).map_err(|_| SAVE)?;
    temp.as_file().sync_all().map_err(|_| SAVE)?;
    temp.persist(file).map_err(|_| SAVE)?;
    Ok(())
}

#[tauri::command]
pub async fn update_accounts(app: AppHandle) -> Reply<Value> {
    blocking(move || {
        let output = sidecar(&executable(&app)?)
            .arg("--desktop-update-accounts")
            .output()
            .map_err(|_| LIST)?;
        if !output.status.success() {
            return Err(LIST.into());
        }
        let accounts: Vec<Account> = serde_json::from_slice(&output.stdout).map_err(|_| LIST)?;
        if accounts.iter().any(|a| !a.valid()) {
            return Err(LIST.into());
        }
        // Keep the picker usable even if the saved setting needs to be replaced.
        let selected = read_account(&preference(&app)?);
        let invalid = selected.is_err();
        Ok(json!({"accounts":accounts,"selected":selected.ok().flatten(),"invalid":invalid}))
    })
    .await
}

#[tauri::command]
pub async fn set_update_account(app: AppHandle, account: Option<Account>) -> Reply<()> {
    blocking(move || {
        let _guard = INSTALL
            .try_lock()
            .map_err(|_| "An update is being installed.")?;
        save_account(&preference(&app)?, account)
    })
    .await
}

#[derive(Deserialize)]
struct Release {
    version: String,
    signed: bool,
}

fn newer(version: &str) -> bool {
    Version::parse(version).is_ok_and(|v| {
        v.pre.is_empty() && v.build.is_empty() && v > Version::parse(VERSION).unwrap()
    })
}

fn release(app: &AppHandle, download: Option<(&str, &Path)>) -> Reply<Release> {
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "macos-arm64",
        ("macos", "x86_64") => "macos-x64",
        ("windows", "x86_64") => "windows-x64",
        _ => return Err("No update channel for this platform.".into()),
    };
    // Finder can start the launcher in /. Run from the backend directory so
    // repository-local executable filtering doesn't exclude all of PATH.
    let mut cmd = sidecar(&executable(app)?);
    cmd.args(["--desktop-update", platform]);
    if let Some((version, path)) = download {
        cmd.arg(version).arg(path);
    }
    let account = read_account(&preference(app)?)?;
    if let Some(profile) = &account {
        cmd.args(["--account", &profile.mode, &profile.login]);
    }
    let output = cmd.output().map_err(|_| ACCESS)?;
    if !output.status.success() {
        let mode = match account.as_ref().map(|a| a.mode.as_str()) {
            Some("gh") => "update-gh-failed",
            Some("git") => "update-git-failed",
            _ => "update-auto-failed",
        };
        diagnostics::event("main", mode, output.status.code());
        return Err(match output.status.code(){
            Some(3)=>"GitHub sign-in unavailable. Choose an account in Desktop settings → Updates.",
            Some(4)=>"This account cannot read MaxMinsk/CodeAtlas releases. Choose another account in Desktop settings → Updates.",
            Some(5)=>"Could not reach GitHub. Check your connection and try again.",
            Some(6)=>INVALID,
            _=>ACCESS,
        }.into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| INVALID.into())
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Reply<Value> {
    blocking(move || {
        let result = release(&app, None);
        diagnostics::event("main", if result.is_ok() {"update-checked"} else {"update-check-failed"}, None);
        let latest = result?;
        Ok(json!({"version":latest.version,"available":newer(&latest.version),"signed":latest.signed}))
    }).await
}

#[tauri::command]
pub async fn install_update(app: AppHandle, version: String) -> Reply<()> {
    blocking(move || {
        let _install = INSTALL
            .try_lock()
            .map_err(|_| "Already installing an update.")?;
        let editors = app.state::<Editors>();
        if !editors.0.lock().unwrap().is_empty() {
            return Err(CLOSE.into());
        }
        if !newer(&version) {
            return Err(INVALID.into());
        }
        let temp = tempfile::tempdir().map_err(|_| "Cannot create a temporary update folder.")?;
        let latest = release(&app, Some((&version, temp.path())))?;
        if !latest.signed || latest.version != version {
            return Err(INVALID.into());
        }
        let signature = fs::read_to_string(temp.path().join("signature")).map_err(|_| INVALID)?;
        let bytes = fs::read(temp.path().join("package")).map_err(|_| INVALID)?;
        // The private download has already completed. Tauri verifies the embedded
        // public key and the signed version again immediately before installation.
        let update = app
            .updater()
            .map_err(|_| INVALID)?
            .restore_update(json!({"version":version,"signature":signature.trim(),"url":RELEASES}))
            .map_err(|_| INVALID)?
            .ok_or(INVALID)?;
        drop(temp);
        let windows = editors.0.lock().unwrap();
        if !windows.is_empty() {
            return Err(CLOSE.into());
        }
        update.verify(&bytes).map_err(|_| INVALID)?;
        diagnostics::event("main", "update-verified", None);
        update
            .install(bytes)
            .map_err(|_| "Installation failed. Check disk space and app folder permissions.")?;
        drop(windows);
        app.restart()
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn update_identity_is_independent_and_persistent() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("update-account.json");
        assert_eq!(read_account(&file).unwrap(), None);
        for mode in ["gh", "git"] {
            let account = || Account {
                mode: mode.into(),
                login: "one_user-2".into(),
            };
            save_account(&file, Some(account())).unwrap();
            assert!(save_account(
                &file,
                Some(Account {
                    login: "--help".into(),
                    ..account()
                })
            )
            .is_err());
            assert_eq!(read_account(&file).unwrap(), Some(account()));
        }
        fs::write(&file, br#"{"mode":"other","login":"bad"}"#).unwrap();
        assert!(read_account(&file).is_err());
        save_account(&file, None).unwrap();
        assert_eq!(read_account(&file).unwrap(), None);
    }
    #[test]
    fn updates_require_a_newer_stable_version() {
        for version in ["0.1.0", VERSION, "9.0.0-beta.1", "9.0.0+extra", "../9.0.0"] {
            assert!(!newer(version));
        }
        assert!(newer("9.0.0"));
    }
}
