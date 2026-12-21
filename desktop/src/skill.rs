use crate::{backend::sidecar, blocking, executable, Reply};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

const FILES: [(&str, &[u8]); 3] = [
    (
        "SKILL.md",
        include_bytes!("../../skills/codeatlas/SKILL.md"),
    ),
    (
        "scripts/atlas.py",
        include_bytes!("../../skills/codeatlas/scripts/atlas.py"),
    ),
    (
        "scripts/navigate.py",
        include_bytes!("../../skills/codeatlas/scripts/navigate.py"),
    ),
];
static INSTALL: Mutex<()> = Mutex::new(());

fn destination(app: &AppHandle) -> Reply<PathBuf> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    let custom = std::env::var_os("CODEX_HOME")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from);
    let agents = home.join(".agents/skills/codeatlas");
    let root = custom
        .clone()
        .unwrap_or_else(|| home.join(".codex"))
        .join("skills/codeatlas");
    if !root.is_absolute() {
        return Err("CODEX_HOME must be an absolute path.".into());
    }
    if custom.is_none() && !root.join("SKILL.md").exists() && agents.join("SKILL.md").is_file() {
        return Ok(agents);
    }
    Ok(root)
}

fn state(root: &Path) -> Reply<&'static str> {
    for target in [
        root.to_owned(),
        root.join("scripts"),
        root.join("SKILL.md"),
        root.join("scripts/atlas.py"),
        root.join("scripts/navigate.py"),
    ] {
        if target.is_symlink() {
            return Err("Linked skill files must be updated manually.".into());
        }
    }
    if FILES.iter().all(|(name, _)| !root.join(name).exists()) {
        return Ok("missing");
    }
    for (name, data) in FILES {
        let path = root.join(name);
        if !path.is_file() || fs::read(path).map_err(|_| "Cannot read installed skill.")? != data {
            return Ok("different");
        }
    }
    Ok("current")
}

fn write_skill(root: &Path) -> Reply<Option<PathBuf>> {
    let _guard = INSTALL.lock().map_err(|_| "Cannot start installation.")?;
    let prior = state(root)?;
    if prior == "current" {
        return Ok(None);
    }
    let error = "Could not write the skill. Check folder permissions.";
    fs::create_dir_all(root.join("scripts")).map_err(|_| error)?;
    let backup = if prior == "different" {
        let parent = root
            .parent()
            .and_then(Path::parent)
            .ok_or(error)?
            .join("codeatlas-backups");
        fs::create_dir_all(&parent).map_err(|_| error)?;
        let temp = tempfile::Builder::new()
            .prefix("skill-")
            .tempdir_in(parent)
            .map_err(|_| error)?;
        fs::create_dir(temp.path().join("scripts")).map_err(|_| error)?;
        for (name, _) in FILES {
            if root.join(name).is_file() {
                fs::copy(root.join(name), temp.path().join(name)).map_err(|_| error)?;
            }
        }
        Some(temp.keep())
    } else {
        None
    };
    for (name, data) in FILES {
        let dest = root.join(name);
        let mut tmp =
            tempfile::NamedTempFile::new_in(dest.parent().ok_or(error)?).map_err(|_| error)?;
        tmp.write_all(data).map_err(|_| error)?;
        tmp.persist(dest).map_err(|_| error)?;
    }
    Ok(backup)
}

#[tauri::command]
pub async fn agent_skill(app: AppHandle, install: bool) -> Reply<Value> {
    blocking(move||{
        let root=destination(&app)?;
        let exe=executable(&app)?;
        let ready=sidecar(&exe).args(["agent","--help"]).output().is_ok_and(|out|out.status.success() && String::from_utf8_lossy(&out.stdout).contains("changed-symbols"));
        if install && !ready {return Err("Bundled CLI check failed.".into());}
        let backup=if install {write_skill(&root)?}else{None};
        Ok(json!({"cli":ready,"status":state(&root)?,"location":root,"backup":backup,
            "override":root.join("cli-path.txt").exists()||std::env::var_os("CODEATLAS_BIN").is_some()}))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn install_update_and_backup() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("skills/codeatlas");
        assert_eq!(state(&root).unwrap(), "missing");
        assert!(write_skill(&root).unwrap().is_none());
        fs::write(root.join("cli-path.txt"), "pin").unwrap();
        fs::remove_file(root.join("scripts/navigate.py")).unwrap();
        assert_eq!(state(&root).unwrap(), "different");
        fs::write(root.join("SKILL.md"), "original").unwrap();
        assert_eq!(state(&root).unwrap(), "different");
        let backup = write_skill(&root).unwrap().unwrap();
        assert_eq!(
            fs::read_to_string(backup.join("SKILL.md")).unwrap(),
            "original"
        );
        assert_eq!(
            fs::read_to_string(root.join("cli-path.txt")).unwrap(),
            "pin"
        );
        assert_eq!(state(&root).unwrap(), "current");
        assert!(write_skill(&root).unwrap().is_none());
    }
}
