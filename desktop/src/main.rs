#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod diagnostics;
mod projects;

use backend::{command, executable, Server};
use projects::{Project, Projects};
use semver::Version;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

const RELEASES: &str = "https://github.com/MaxMinsk/CodeAtlas/releases";
const VERSION: &str = env!("CARGO_PKG_VERSION");
type Reply<T> = Result<T, String>;

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Reply<T> + Send + 'static) -> Reply<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| "Background task failed.")?
}

fn version(exe: &str) -> Option<String> {
    let result = command(exe).arg("--version").output().ok()?;
    if !result.status.success() {
        return None;
    }
    String::from_utf8_lossy(&result.stdout)
        .lines()
        .next()
        .map(str::to_owned)
}

#[tauri::command]
async fn environment(app: AppHandle) -> Reply<Value> {
    blocking(move || {
        let projects = app.state::<Projects>().read()?;
        Ok(json!({"version":VERSION,"git":version("git"),"gh":version("gh"),"projects":projects}))
    })
    .await
}

#[tauri::command]
async fn pick_folder() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Choose a folder")
        .pick_folder()
        .await
        .map(|file| file.path().to_string_lossy().into_owned())
}

#[tauri::command]
async fn inspect(app: AppHandle, path: String) -> Reply<Value> {
    let result = blocking(move || backend::inspect(&executable(&app)?, &path)).await;
    diagnostics::event(
        "main",
        if result.is_ok() {
            "inspect-ok"
        } else {
            "inspect-failed"
        },
        None,
    );
    result
}

fn repository_name(repository: &str) -> Reply<&str> {
    let (owner, name) = repository.split_once('/').ok_or("Use owner/repository.")?;
    if owner.len() > 39
        || owner.is_empty()
        || name.is_empty()
        || name.len() > 100
        || !owner.starts_with(|c: char| c.is_ascii_alphanumeric())
        || !owner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        || matches!(name, "." | "..")
        || name.ends_with('.')
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("Enter a GitHub repository as owner/repository.".into());
    }
    Ok(name)
}

#[tauri::command]
async fn clone_repo(repository: String, parent: String) -> Reply<String> {
    blocking(move||{
        let parent=Path::new(&parent);
        if !parent.is_absolute()||!parent.is_dir(){return Err("Choose a destination folder.".into());}
        let path=parent.join(repository_name(&repository)?);
        if path.try_exists().unwrap_or(true){return Err("The destination already exists. Choose Open folder or a different location.".into());}
        let result=command("git").args(["clone","--quiet","--", &format!("https://github.com/{repository}.git")])
            .arg(&path).output().map_err(|_|"Could not start Git.")?;
        if !result.status.success(){return Err("Clone failed. Check repository access, HTTPS sign-in in Git, and the destination folder.".into());}
        Ok(path.to_string_lossy().into_owned())
    }).await
}

#[tauri::command]
fn save_project(app: AppHandle, project: Project) -> Reply<()> {
    project.args()?;
    app.state::<Projects>()
        .update(&project.path, Some(&project), false)
}
#[tauri::command]
fn forget_project(app: AppHandle, path: String) -> Reply<()> {
    app.state::<Projects>().update(&path, None, false)
}

#[tauri::command]
fn open_releases() -> Reply<()> {
    open::that_detached(RELEASES)
        .map_err(|_| "Could not open GitHub Releases in the browser.".into())
}

#[tauri::command]
async fn check_update() -> Reply<String> {
    // Query only tags, using the same non-interactive Git access as clone.
    blocking(||{
        let result=command("git").args(["ls-remote","--tags","--refs","https://github.com/MaxMinsk/CodeAtlas.git","refs/tags/v*"])
            .output().map_err(|_|"Could not run Git.")?;
        if !result.status.success(){return Err("Could not check versions. Verify Git access to MaxMinsk/CodeAtlas or open Releases.".into());}
        let latest=String::from_utf8_lossy(&result.stdout).lines()
            .filter_map(|line|Version::parse(line.split_once("refs/tags/v")?.1).ok())
            .filter(|v|v.pre.is_empty()).max();
        Ok(match latest{
            Some(v) if v>Version::parse(VERSION).unwrap()=>format!("New version tag v{v}. Check GitHub Releases for the installer."),
            Some(_)=>"No newer stable version tag found.".into(),
            None=>"No stable version tags yet.".into(),
        })
    }).await
}

// Each repository gets its own .NET process. The launcher never receives Git credentials.
#[derive(Default)]
struct Editors(Mutex<HashMap<String, Project>>);
static NEXT: AtomicU64 = AtomicU64::new(1);

fn show_launcher(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn external_link(url: &Url) {
    if url.scheme() == "https"
        && url.host_str() == Some("github.com")
        && url.username().is_empty()
        && url.password().is_none()
    {
        let _ = open::that_detached(url.as_str());
    }
}

fn open_editor(app: AppHandle, project: Project) -> Reply<()> {
    let editors = app.state::<Editors>();
    let label = format!("editor-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    {
        let mut running = editors.0.lock().unwrap();
        if let Some((id, current)) = running.iter().find(|(_, p)| p.path == project.path) {
            if *current != project {
                return Err("Close the project window first to apply different settings.".into());
            }
            let id = id.clone();
            drop(running);
            let window = app
                .get_webview_window(&id)
                .ok_or("This project is starting. Try again shortly.")?;
            let _ = window.unminimize();
            window.set_focus().map_err(|e| e.to_string())?;
            return Ok(());
        }
        running.insert(label.clone(), project.clone());
    }
    diagnostics::event(&label, "opening", None);
    let opened = (|| {
        let (server, url) = Server::start(&executable(&app)?, &project, label.clone())?;
        diagnostics::event(&label, "backend-ready", None);
        app.state::<Projects>()
            .update(&project.path, Some(&project), true)?;
        let origin = url.origin();
        let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(url))
            .title(format!("{} — CodeAtlas", project.name))
            .inner_size(1380., 880.)
            .min_inner_size(760., 520.)
            .center()
            .on_navigation(move |next| {
                if next.origin() == origin {
                    return true;
                }
                external_link(next);
                false
            })
            .on_new_window(|next, _| {
                external_link(&next);
                NewWindowResponse::Deny
            })
            .on_document_title_changed(|window, title| {
                let _ = window.set_title(&title);
            })
            .build()
            .map_err(|e| format!("Cannot open the editor: {e}"))?;
        let handle = app.clone();
        let id = label.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                diagnostics::event(&id, "closed", None);
                handle.state::<Editors>().0.lock().unwrap().remove(&id);
                show_launcher(&handle);
            }
        });
        let handle = app.clone();
        let id = label.clone();
        thread::spawn(move || watch_server(handle, id, server));
        Ok(())
    })();
    if opened.is_err() {
        diagnostics::event(&label, "open-failed", None);
        editors.0.lock().unwrap().remove(&label);
        show_launcher(&app);
    }
    opened
}

fn watch_server(app: AppHandle, label: String, mut server: Server) {
    while app
        .state::<Editors>()
        .0
        .lock()
        .unwrap()
        .contains_key(&label)
    {
        if let Some(exit) = server.exited() {
            diagnostics::event(&label, "backend-stopped", exit.code());
            if let Some(window) = app.get_webview_window(&label) {
                // Keep the document available for unsaved draft recovery.
                let _=app.emit_to("main","backend-error","The local backend stopped. Copy any unsent comments, close the affected editor and reopen the project.");
                let _ = window.set_title("CodeAtlas · Backend stopped");
                show_launcher(&app);
            }
            break;
        }
        thread::sleep(Duration::from_millis(300));
    }
}

#[tauri::command]
async fn open_project(app: AppHandle, project: Project) -> Reply<()> {
    blocking(move || open_editor(app, project)).await
}

fn main() {
    let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        environment,
        pick_folder,
        inspect,
        clone_repo,
        open_project,
        save_project,
        forget_project,
        check_update,
        open_releases,
        diagnostics::export_diagnostics
    ];
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_launcher(app)
        }))
        .setup(|app| {
            app.manage(Projects::new(app.path().app_config_dir()?));
            app.manage(Editors::default());
            diagnostics::event("main", "started", None);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if !window.state::<Editors>().0.lock().unwrap().is_empty() {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(move |invoke| {
            if invoke.message.webview().label() != "main"
                && invoke.message.command() != "export_diagnostics"
            {
                return false;
            }
            handler(invoke)
        })
        .run(tauri::generate_context!())
        .expect("Cannot start CodeAtlas Desktop");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clone_only_uses_a_github_owner_and_a_single_directory() {
        assert_eq!(repository_name("org/Game.Tests").unwrap(), "Game.Tests");
        for invalid in [
            "--depth/1",
            "owner/..",
            "user/name/folder",
            "a///b",
            "file:///dir",
            "user/dir\\file",
            "user/x?query",
        ] {
            assert!(repository_name(invalid).is_err());
        }
    }
}
