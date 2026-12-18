use crate::{blocking, command, diagnostics, executable, Editors, Reply, RELEASES, VERSION};
use semver::Version;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{fs, path::Path, sync::Mutex};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::UpdaterExt;

static INSTALL: Mutex<()> = Mutex::new(());
const CLOSE: &str = "Close all project windows, then try again. Your saved projects will be kept.";
const ACCESS: &str =
    "Could not retrieve the release. Check GitHub CLI or Git HTTPS access to MaxMinsk/CodeAtlas.";
const INVALID: &str = "Could not verify the signed update for this version. No changes were made.";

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
    let mut cmd = command(executable(app)?);
    cmd.args(["--desktop-update", platform]);
    if let Some((version, path)) = download {
        cmd.arg(version).arg(path);
    }
    let output = cmd.output().map_err(|_| ACCESS)?;
    if !output.status.success() {
        return Err(ACCESS.into());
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
    fn updates_require_a_newer_stable_version() {
        for version in ["0.1.0", VERSION, "9.0.0-beta.1", "9.0.0+extra", "../9.0.0"] {
            assert!(!newer(version));
        }
        assert!(newer("9.0.0"));
    }
}
