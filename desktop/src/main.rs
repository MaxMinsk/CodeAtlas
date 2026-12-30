#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod backend;
mod diagnostics;
mod projects;
mod skill;

use backend::{command, executable, Server};
use projects::{Project, Projects};
mod updates;
use serde::{Deserialize, Serialize};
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
    ipc::CapabilityBuilder, webview::NewWindowResponse, AppHandle, Emitter, Manager, Url,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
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
fn desktop_theme(app: AppHandle, theme: Option<projects::Theme>) -> Reply<projects::Theme> {
    app.state::<Projects>().theme(theme)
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
async fn checkout_activity(app: AppHandle, path: String) -> Reply<Value> {
    blocking(move || backend::inspect_with(&executable(&app)?, &path, "--checkout-activity")).await
}

#[tauri::command]
async fn pick_folder(window: WebviewWindow) -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_parent(&window)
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

// Each repository gets its own .NET process. The launcher never receives Git credentials.
struct Editor {
    project: Project,
    running: bool,
}

#[derive(Default)]
struct Editors(Mutex<HashMap<String, Editor>>);

#[derive(Default)]
struct ProjectIds(Mutex<HashMap<String, String>>);

static NEXT: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize)]
struct ProjectSummary {
    id: String,
    name: String,
    branch: String,
    active: bool,
    running: bool,
}

#[derive(Serialize)]
struct ProjectSwitcher {
    projects: Vec<ProjectSummary>,
}

fn known_projects(app: &AppHandle) -> Reply<Vec<(Project, Option<(String, bool)>)>> {
    let recent = app
        .state::<Projects>()
        .read()
        .map_err(|_| "Saved projects unavailable. Open the project launcher for details.")?;
    let state = app.state::<Editors>();
    let editors = state.0.lock().map_err(|_| "Project windows unavailable.")?;
    let mut open: Vec<_> = editors.iter().collect();
    open.sort_unstable_by_key(|(label, _)| {
        std::cmp::Reverse(
            label
                .trim_start_matches("editor-")
                .parse::<u64>()
                .unwrap_or(0),
        )
    });
    let mut result = Vec::with_capacity(recent.len() + open.len());
    for project in recent {
        if let Some(index) = open
            .iter()
            .position(|(_, editor)| editor.project.path == project.path)
        {
            let (label, editor) = open.remove(index);
            result.push((
                editor.project.clone(),
                Some((label.clone(), editor.running)),
            ));
        } else {
            result.push((project, None));
        }
    }
    for (label, editor) in open {
        result.push((
            editor.project.clone(),
            Some((label.clone(), editor.running)),
        ));
    }
    Ok(result)
}

#[tauri::command]
fn save_default_branch(window: WebviewWindow, branch: String) -> Reply<()> {
    let app = window.app_handle();
    let state = app.state::<Editors>();
    let mut editors = state.0.lock().map_err(|_| "Project windows unavailable.")?;
    let editor = editors
        .get_mut(window.label())
        .ok_or("This project is no longer open.")?;
    app.state::<Projects>()
        .set_branch(&editor.project.path, &branch)?;
    editor.project.branch = branch;
    drop(editors);
    notify_recent_projects(app);
    Ok(())
}

#[tauri::command]
async fn project_switcher(window: WebviewWindow) -> Reply<ProjectSwitcher> {
    blocking(move || {
        let app = window.app_handle();
        let known = known_projects(app)?;
        let state = app.state::<ProjectIds>();
        let mut ids = state.0.lock().map_err(|_| "Project list unavailable.")?;
        let projects = known
            .into_iter()
            .map(|(project, editor)| {
                let id = ids
                    .entry(project.path)
                    .or_insert_with(|| format!("project-{}", NEXT.fetch_add(1, Ordering::Relaxed)))
                    .clone();
                ProjectSummary {
                    id,
                    name: project.name,
                    branch: project.branch,
                    active: editor
                        .as_ref()
                        .is_some_and(|(label, _)| label == window.label()),
                    running: editor.is_some_and(|(_, running)| running),
                }
            })
            .collect();
        Ok(ProjectSwitcher { projects })
    })
    .await
}

#[tauri::command]
async fn switch_project(app: AppHandle, id: String) -> Reply<()> {
    blocking(move || {
        let path = app
            .state::<ProjectIds>()
            .0
            .lock()
            .map_err(|_| "Project list unavailable.")?
            .iter()
            .find_map(|(path, project_id)| (project_id == &id).then(|| path.clone()))
            .ok_or("Project not found. Open the project list again.")?;
        let project = known_projects(&app)?
            .into_iter()
            .find_map(|(project, _)| (project.path == path).then_some(project))
            .ok_or("Project not found. Open the project list again.")?;
        open_editor(app.clone(), project, None).map_err(|error| {
            let _ = app.emit_to("main", "backend-error", error);
            "Could not open the project. Check its settings in the project launcher.".into()
        })
    })
    .await
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum LauncherAction {
    Folder,
    Clone,
    Projects,
}

#[tauri::command]
fn show_projects(
    window: WebviewWindow,
    action: LauncherAction,
    close_editor: Option<bool>,
) -> Reply<()> {
    let app = window.app_handle();
    let launcher = app
        .get_webview_window("main")
        .ok_or("Project launcher unavailable.")?;
    launcher.show().map_err(|e| e.to_string())?;
    launcher.unminimize().map_err(|e| e.to_string())?;
    launcher.set_focus().map_err(|e| e.to_string())?;
    app.emit_to("main", "project-launcher-action", action)
        .map_err(|e| e.to_string())?;
    if close_editor == Some(true) {
        // Close only the invoking editor. Destroyed releases its backend.
        window.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn show_launcher(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn notify_recent_projects(app: &AppHandle) {
    if let Ok(projects) = app.state::<Projects>().read() {
        let _ = app.emit_to("main", "recent-projects-changed", projects);
    }
}

fn editor_capability(label: &str, url: &Url) -> CapabilityBuilder {
    CapabilityBuilder::new(format!("{label}-ipc"))
        .local(false)
        .webview(label)
        .remote(format!("{}/*", url.origin().ascii_serialization()))
        .permission("editor-projects")
        .permission("desktop-theme")
        .permission("export-diagnostics")
}

fn supported_external_link(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && (url.host_str() == Some("github.com")
            || (url.port().is_none()
                && matches!(
                    (url.host_str(), url.path()),
                    (Some("cursor.com"), "/open" | "/agents" | "/bugbot")
                        | (Some("www.cursor.com"), "/dashboard/bugbot")
                )))
}

fn external_link(url: &Url) {
    if supported_external_link(url) {
        let _ = open::that_detached(url.as_str());
    }
}

fn open_editor(app: AppHandle, project: Project, route: Option<&str>) -> Reply<()> {
    let editors = app.state::<Editors>();
    let label = format!("editor-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    {
        let mut running = editors.0.lock().unwrap();
        if let Some((id, current)) = running
            .iter()
            .find(|(_, editor)| editor.project.path == project.path)
        {
            if current.project != project {
                return Err("Close the project window first to apply different settings.".into());
            }
            let id = id.clone();
            drop(running);
            let window = app
                .get_webview_window(&id)
                .ok_or("This project is starting. Try again shortly.")?;
            let _ = window.unminimize();
            if let Some(fragment) = route {
                let value = serde_json::to_string(fragment).map_err(|e| e.to_string())?;
                window
                    .eval(format!("window.atlasPendingRoute={value};window.dispatchEvent(new Event('atlas-route'))"))
                    .map_err(|e| e.to_string())?;
            }
            window.set_focus().map_err(|e| e.to_string())?;
            app.state::<Projects>().touch(&project.path)?;
            notify_recent_projects(&app);
            return Ok(());
        }
        running.insert(
            label.clone(),
            Editor {
                project: project.clone(),
                running: false,
            },
        );
    }
    diagnostics::event(&label, "opening", None);
    let opened = (|| {
        let (server, mut url) = Server::start(&executable(&app)?, &project, label.clone())?;
        url.set_fragment(route);
        diagnostics::event(&label, "backend-ready", None);
        app.state::<Projects>()
            .update(&project.path, Some(&project), true)?;
        let origin = url.origin();
        app.add_capability(editor_capability(&label, &url))
            .map_err(|e| format!("Cannot configure the editor: {e}"))?;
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
        if let Some(editor) = editors.0.lock().unwrap().get_mut(&label) {
            editor.running = true;
        }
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
        let _ = window.set_focus();
        notify_recent_projects(&app);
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
            if let Some(editor) = app.state::<Editors>().0.lock().unwrap().get_mut(&label) {
                editor.running = false;
            }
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
async fn open_project(app: AppHandle, project: Project, local: Option<bool>) -> Reply<()> {
    let route = local.map(|changes| if changes { "local" } else { "code" });
    blocking(move || open_editor(app, project, route)).await
}

fn main() {
    let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        environment,
        checkout_activity,
        desktop_theme,
        pick_folder,
        inspect,
        clone_repo,
        open_project,
        save_project,
        forget_project,
        skill::agent_skill,
        updates::update_accounts,
        updates::set_update_account,
        updates::check_update,
        updates::install_update,
        open_releases,
        project_switcher,
        save_default_branch,
        switch_project,
        show_projects,
        diagnostics::export_diagnostics
    ];
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !agent::dispatch(app, args) {
                show_launcher(app)
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            app.manage(Projects::new(app.path().app_config_dir()?));
            app.manage(Editors::default());
            app.manage(ProjectIds::default());
            diagnostics::event("main", "started", None);
            agent::dispatch(app.handle(), std::env::args().collect());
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
            let command = invoke.message.command();
            let editor_command = matches!(
                command,
                "project_switcher" | "switch_project" | "show_projects" | "save_default_branch"
            );
            let label = invoke.message.webview_ref().label();
            if (label == "main" && editor_command)
                || (label != "main"
                    && !(label.starts_with("editor-")
                        && (editor_command
                            || matches!(command, "export_diagnostics" | "desktop_theme"))))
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
    use tauri::ipc::RuntimeCapability;

    #[test]
    fn review_links_open_only_on_supported_destinations() {
        let allowed = |s| supported_external_link(&Url::parse(s).unwrap());
        assert!(allowed("https://github.com/example/project/pull/1"));
        assert!(allowed("https://cursor.com/open?link=sample"));
        assert!(allowed("https://cursor.com/agents?link=sample"));
        assert!(allowed("https://cursor.com/bugbot"));
        assert!(allowed("https://www.cursor.com/dashboard/bugbot"));
        assert!(!allowed("https://cursor.com/other"));
        assert!(!allowed("https://example.org/open"));
        assert!(!allowed("http://cursor.com/open"));
    }

    #[test]
    fn editor_capability_binds_only_the_editor_and_its_backend() {
        let url = Url::parse("http://127.0.0.1:48111/").unwrap();
        let tauri::utils::acl::capability::CapabilityFile::Capability(capability) =
            editor_capability("editor-7", &url).build()
        else {
            panic!("missing editor capability")
        };
        let acl = serde_json::to_value(capability).unwrap();
        assert_eq!(acl["webviews"], json!(["editor-7"]));
        assert_eq!(acl["remote"]["urls"], json!(["http://127.0.0.1:48111/*"]));
        assert_eq!(acl["local"], false);
        assert_eq!(
            acl["permissions"],
            json!(["editor-projects", "desktop-theme", "export-diagnostics"])
        );
    }

    #[test]
    fn switcher_response_exposes_only_project_metadata() {
        let entry = ProjectSummary {
            id: "project-4".into(),
            name: "Test".into(),
            branch: "develop".into(),
            active: true,
            running: true,
        };
        assert_eq!(
            serde_json::to_value(ProjectSwitcher {
                projects: vec![entry]
            })
            .unwrap(),
            json!({"projects":[{"id":"project-4","name":"Test","branch":"develop","active":true,"running":true}]})
        );
        assert!(serde_json::from_value::<LauncherAction>(json!("folder")).is_ok());
        assert!(serde_json::from_value::<LauncherAction>(json!({"folder":"C:/repo"})).is_err());
    }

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
