use crate::{backend, executable, open_editor, show_launcher, Project, Projects, Reply};
use serde_json::json;
use std::{path::Path, thread};
use tauri::{AppHandle, Emitter, Manager};

fn target(args: &[String]) -> Option<(&str, &str)> {
    let [_, flag, path, route] = args else {
        return None;
    };
    if flag != "--atlas-open" || !Path::new(path).is_absolute() || route.len() > 32768 {
        return None;
    }
    // Accept only an encoded editor fragment, never a URL or a script.
    if !route
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"-._~%&=".contains(&b))
    {
        return None;
    }
    let allowed = [
        "file",
        "line",
        "col",
        "source",
        "endLine",
        "assemblies",
        "local",
        "base",
        "diff",
        "diffLine",
        "diffSide",
        "pr",
        "commit",
    ];
    if route != "project"
        && !route.split('&').all(|field| {
            field
                .split_once('=')
                .is_some_and(|(key, _)| allowed.contains(&key))
        })
    {
        return None;
    }
    Some((path, route))
}

fn project(app: &AppHandle, path: &str) -> Reply<Project> {
    let saved = app
        .state::<Projects>()
        .read()?
        .into_iter()
        .find(|item| item.path == path);
    if let Some(project) = saved {
        return Ok(project);
    }
    let meta = backend::inspect(&executable(app)?, path)?;
    serde_json::from_value(json!({
        "path":meta["path"],"name":meta["name"],"branch":"HEAD","unity":meta["unity"],
        "unityRefs":meta["unityRefs"],"github":meta["github"],"gitAuth":false,"offline":false,
        "watch":60,"watchPrs":0,"autoFetch":0,"noCache":false,"textOnly":false,"maxKiB":1024,
        "includes":[],"excludes":[],"defines":[]
    }))
    .map_err(|_| "Cannot load project settings.".into())
}

pub fn dispatch(app: &AppHandle, args: Vec<String>) -> bool {
    if target(&args).is_none() {
        return false;
    }
    let handle = app.clone();
    thread::spawn(move || {
        let Some((path, route)) = target(&args) else {
            return;
        };
        let result = project(&handle, path).and_then(|item| {
            open_editor(handle.clone(), item, (route != "project").then_some(route))
        });
        if let Err(error) = result {
            show_launcher(&handle);
            let _ = handle.emit_to("main", "backend-error", error);
        }
    });
    true
}

#[test]
fn only_accept_editor_fragments() {
    let args = |route: &str| {
        vec![
            "app".into(),
            "--atlas-open".into(),
            std::env::temp_dir().to_string_lossy().into_owned(),
            route.into(),
        ]
    };
    for route in [
        "project",
        "file=Assets%2FFoo%20Bar.cs&line=6",
        "local=branch&base=develop",
        "assemblies=Common.Foo",
        "pr=42",
    ] {
        assert!(target(&args(route)).is_some());
    }
    for route in [
        "https://github.com",
        "file=foo#bar",
        "unknown=x",
        "file=foo'",
    ] {
        assert!(target(&args(route)).is_none());
    }
}
