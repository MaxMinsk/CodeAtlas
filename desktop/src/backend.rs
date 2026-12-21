use crate::projects::Project;
use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, Url};

pub fn command(exe: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    #[cfg(target_os = "macos")]
    {
        let inherited = std::env::var_os("PATH").unwrap_or_default();
        let paths = ["/opt/homebrew/bin", "/usr/local/bin"]
            .into_iter()
            .map(PathBuf::from)
            .chain(std::env::split_paths(&inherited));
        if let Ok(path) = std::env::join_paths(paths) {
            cmd.env("PATH", path);
        }
    }
    cmd.env_remove("ATLAS_START_DIR")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

pub fn executable(app: &AppHandle) -> Result<PathBuf, String> {
    let path = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("backend")
        .join(if cfg!(windows) {
            "CodeAtlas.exe"
        } else {
            "CodeAtlas"
        });
    if !path.is_file() {
        return Err("Bundled CodeAtlas runtime missing. Reinstall CodeAtlas.".into());
    }
    Ok(path)
}

pub(crate) fn sidecar(exe: &Path) -> Command {
    let mut cmd = command(exe);
    cmd.current_dir(exe.parent().unwrap());
    cmd
}

pub fn inspect(exe: &Path, path: &str) -> Result<serde_json::Value, String> {
    inspect_with(exe, path, "--inspect-repo")
}

pub fn inspect_with(exe: &Path, path: &str, mode: &str) -> Result<serde_json::Value, String> {
    if !Path::new(path).is_absolute() {
        return Err("Choose an absolute folder path.".into());
    }
    let result = sidecar(exe)
        .args([mode, path])
        .output()
        .map_err(|e| format!("Cannot inspect this directory: {e}"))?;
    if !result.status.success() {
        return Err("Choose a local Git repository with at least one commit. Check Git and folder permissions.".into());
    }
    serde_json::from_slice(&result.stdout)
        .map_err(|_| "Could not read the repository details.".into())
}

fn ready_url(line: &str) -> Option<Url> {
    let port = line
        .strip_prefix("CODEATLAS_READY http://127.0.0.1:")?
        .trim_end_matches('/')
        .parse::<u16>()
        .ok()?;
    if port == 0 {
        return None;
    }
    Url::parse(&format!("http://127.0.0.1:{port}/")).ok()
}

// The editor window owns the child's stdin. A normal close, failed startup or
// desktop crash all close that pipe. Reap the process off the window thread.
pub struct Server(Option<Child>);
impl Server {
    pub fn start(exe: &Path, project: &Project, id: String) -> Result<(Self, Url), String> {
        let child = sidecar(exe)
            .args(project.args()?)
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Cannot start the bundled runtime: {e}"))?;
        let mut server = Self(Some(child));
        let child = server.0.as_mut().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (tx, rx) = mpsc::sync_channel(1);
        let scope = id.clone();
        thread::spawn(move || {
            let mut ready = false;
            for bytes in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
                let Ok(line) = std::str::from_utf8(&bytes) else {
                    continue;
                };
                if !ready {
                    if let Some(url) = ready_url(line.trim_end()) {
                        let _ = tx.send(url);
                        ready = true;
                    }
                }
                crate::diagnostics::receive(&scope, line);
            }
        });
        let errors = thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut first = String::new();
            let _ = reader.read_line(&mut first);
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
            first
        });
        match rx.recv_timeout(Duration::from_secs(45)){
            Ok(url)=>Ok((server,url)),
            Err(mpsc::RecvTimeoutError::Timeout)=>Err("The local backend did not start within 45 seconds. Check Git and repository access.".into()),
            Err(_)=>{
                let exit=server.exited().and_then(|s|s.code());
                crate::diagnostics::event(&id,"startup-exit",exit);
                let first=errors.join().unwrap_or_default();
                // Avoid exposing Git remote URLs or process output to the WebView.
                let detail=match first.trim(){
                    s if s.starts_with("--")&&!s.contains("://")=>s.chars().take(180).collect::<String>(),
                    _=>"Check the selected branch, Git installation and project settings.".to_owned(),
                };
                Err(format!("Could not open the repository. {detail}"))
            }
        }
    }
    pub fn exited(&mut self) -> Option<std::process::ExitStatus> {
        self.0.as_mut()?.try_wait().ok().flatten()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            drop(child.stdin.take());
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(6);
                while Instant::now() < deadline {
                    if matches!(child.try_wait(), Ok(Some(_))) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                let _ = child.kill();
                let _ = child.wait();
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_loopback_announcements() {
        assert_eq!(
            ready_url("CODEATLAS_READY http://127.0.0.1:48111")
                .unwrap()
                .port(),
            Some(48111)
        );
        for invalid in [
            "CODEATLAS_READY http://localhost:9090",
            "CODEATLAS_READY http://127.0.0.1:50@other.test",
            "http://127.0.0.1:5000",
            "CODEATLAS_READY http://127.0.0.1:0",
        ] {
            assert!(ready_url(invalid).is_none());
        }
    }
}
