use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub path: String,
    pub name: String,
    pub branch: String,
    unity: bool,
    unity_refs: Option<String>,
    github: Option<String>,
    git_auth: bool,
    offline: bool,
    watch: u32,
    watch_prs: u32,
    auto_fetch: u32,
    no_cache: bool,
    text_only: bool,
    #[serde(rename = "maxKiB")]
    max_kib: u32,
    includes: Vec<String>,
    excludes: Vec<String>,
    defines: Vec<String>,
}

impl Project {
    pub fn args(&self) -> Result<Vec<String>, String> {
        if !Path::new(&self.path).is_absolute() || !Path::new(&self.path).is_dir() {
            return Err(
                "Project folder not found. Open the repository at its new location.".into(),
            );
        }
        if self.branch.trim().is_empty()
            || self.branch.starts_with('-')
            || self.branch.contains(['\n', '\r', '\0'])
        {
            return Err("Choose a local branch or Git revision.".into());
        }
        let mut args = vec![
            "--desktop".into(),
            "--repo".into(),
            self.path.clone(),
            "--ref".into(),
            self.branch.clone(),
            "--watch".into(),
            self.watch.to_string(),
            "--max-kib".into(),
            self.max_kib.to_string(),
        ];
        if self.text_only {
            args.push("--text-only".into());
        } else if self.unity {
            if let Some(dir) = &self.unity_refs {
                if !Path::new(dir).is_absolute() || !Path::new(dir).is_dir() {
                    return Err(
                        "Unity references folder not found. Update the project settings.".into(),
                    );
                }
                args.extend(["--unity-refs".into(), dir.clone()]);
            } else {
                args.push("--unity".into());
            }
        }
        if self.no_cache {
            args.push("--no-cache".into());
        }
        if self.offline {
            args.push("--offline".into());
        } else {
            if self.github.is_some() && self.git_auth {
                args.push("--github-git-auth".into());
            }
            if self.github.is_some() && !self.no_cache && self.watch_prs > 0 {
                args.extend(["--watch-prs".into(), self.watch_prs.to_string()]);
            }
            if self.auto_fetch > 0 {
                args.extend(["--auto-fetch".into(), self.auto_fetch.to_string()]);
            }
        }
        for (flag, values) in [
            ("--include", &self.includes),
            ("--exclude", &self.excludes),
            ("--define", &self.defines),
        ] {
            for value in values {
                args.extend([flag.to_string(), value.clone()]);
            }
        }
        Ok(args)
    }
}

// Keep launcher settings outside the checkout and the read-only application bundle.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    Indigo,
    Graphite,
    Rider,
}

pub struct Projects {
    file: PathBuf,
    lock: Mutex<()>,
}
impl Projects {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            file: dir.join("projects.json"),
            lock: Mutex::new(()),
        }
    }
    pub fn read(&self) -> Result<Vec<Project>, String> {
        match fs::read(&self.file) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| format!("Invalid project settings. Check {}.", self.file.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
            Err(e) => Err(format!("Cannot read recent projects: {e}")),
        }
    }
    pub fn update(
        &self,
        path: &str,
        project: Option<&Project>,
        recent: bool,
    ) -> Result<(), String> {
        let _guard = self.lock.lock().map_err(|_| "Settings unavailable")?;
        let mut projects = self.read()?;
        let index = projects.iter().position(|p| p.path == path);
        if let Some(i) = index {
            projects.remove(i);
        }
        if let Some(project) = project {
            projects.insert(if recent { 0 } else { index.unwrap_or(0) }, project.clone());
        }
        self.write(&projects)
    }

    pub fn set_branch(&self, path: &str, branch: &str) -> Result<(), String> {
        if branch.is_empty()
            || branch.len() > 4096
            || branch.starts_with('-')
            || branch.contains("..")
            || branch.contains([' ', '~', '^', ':', '?', '*', '[', '\\'])
            || branch.chars().any(char::is_control)
        {
            return Err("Invalid branch name.".into());
        }
        let _guard = self.lock.lock().map_err(|_| "Settings unavailable")?;
        let mut projects = self.read()?;
        let project = projects
            .iter_mut()
            .find(|project| project.path == path)
            .ok_or("Project is no longer saved.")?;
        project.branch = branch.to_owned();
        self.write(&projects)
    }

    pub fn touch(&self, path: &str) -> Result<(), String> {
        let _guard = self.lock.lock().map_err(|_| "Settings unavailable")?;
        let mut projects = self.read()?;
        if let Some(index) = projects.iter().position(|project| project.path == path) {
            if index > 0 {
                let project = projects.remove(index);
                projects.insert(0, project);
                return self.write(&projects);
            }
        }
        Ok(())
    }

    pub fn theme(&self, choice: Option<Theme>) -> Result<Theme, String> {
        let _guard = self.lock.lock().map_err(|_| "Settings unavailable")?;
        let path = self.file.with_file_name("theme.json");
        if let Some(theme) = choice {
            Self::save(&path, &theme)?;
            return Ok(theme);
        }
        match fs::read(path) {
            Ok(data) => Ok(serde_json::from_slice(&data).unwrap_or_default()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Theme::default()),
            Err(_) => Err("Could not read desktop theme.".into()),
        }
    }

    fn write(&self, projects: &[Project]) -> Result<(), String> {
        Self::save(&self.file, projects)
    }

    fn save(file: &Path, value: &(impl Serialize + ?Sized)) -> Result<(), String> {
        let dir = file.parent().unwrap();
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        serde_json::to_writer_pretty(&mut temp, value).map_err(|e| e.to_string())?;
        temp.as_file().sync_all().map_err(|e| e.to_string())?;
        temp.persist(file)
            .map_err(|e| format!("Could not save settings: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_theme_survives_restart_independently_of_recent_projects() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Projects::new(dir.path().to_owned());
        assert_eq!(open().theme(None).unwrap(), Theme::Indigo);
        for choice in [Theme::Graphite, Theme::Rider, Theme::Indigo] {
            open().theme(Some(choice)).unwrap();
            assert_eq!(open().theme(None).unwrap(), choice);
        }
        assert!(open().read().unwrap().is_empty());
        fs::write(dir.path().join("theme.json"), "broken").unwrap();
        assert_eq!(open().theme(None).unwrap(), Theme::Indigo);
    }

    #[test]
    fn serialized_projects_and_arguments() {
        let root = tempfile::tempdir().unwrap();
        let project:Project=serde_json::from_value(serde_json::json!({
            "name":"Sample","path":root.path(),"branch":"origin/main","unity":true,"unityRefs":null,
            "github":"team/name","gitAuth":true,"offline":true,"autoFetch":60,"watch":60,"watchPrs":60,
            "noCache":false,"textOnly":false,"maxKiB":1024,"includes":["Assets/My Code"],"excludes":[],"defines":["DEMO"]
        })).unwrap();
        let args = project.args().unwrap();
        assert!(args.contains(&"Assets/My Code".to_owned()));
        assert!(args.contains(&"--offline".to_owned()));
        assert!(!args.iter().any(|a| matches!(
            a.as_str(),
            "--auto-fetch" | "--github-git-auth" | "--watch-prs"
        )));
        let store = Projects::new(root.path().to_owned());
        store.update(&project.path, Some(&project), true).unwrap();
        store.update(&project.path, Some(&project), false).unwrap();
        assert_eq!(store.read().unwrap(), vec![project.clone()]);
        let mut other = project.clone();
        other.path = root.path().join("Other").to_string_lossy().into_owned();
        store.update(&other.path, Some(&other), true).unwrap();
        store.touch(&project.path).unwrap();
        assert_eq!(store.read().unwrap(), vec![project.clone(), other.clone()]);
        assert!(store.set_branch(&project.path, "--bad").is_err());
        assert!(store.set_branch("unknown", "develop").is_err());
        store.set_branch(&project.path, "origin/develop").unwrap();
        let mut changed = project.clone();
        changed.branch = "origin/develop".into();
        assert_eq!(store.read().unwrap(), vec![changed, other.clone()]);
        store.set_branch(&project.path, &project.branch).unwrap();
        store.update(&other.path, None, false).unwrap();
        store.touch(&other.path).unwrap();
        assert_eq!(store.read().unwrap(), vec![project.clone()]);
        store.update(&project.path, None, false).unwrap();
        assert!(store.read().unwrap().is_empty());
        assert!(root.path().exists());
    }
}
