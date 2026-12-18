//! Only the structured sidecar channel is collected. stdout, stderr and browser
//! messages can contain private repo data and must never be copied to the archive.
use crate::{blocking, version, Reply, VERSION};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{Seek, Write},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use zip::{write::SimpleFileOptions, ZipWriter};

#[derive(Default)]
struct Records {
    events: VecDeque<Value>,
    reports: HashMap<String, Value>,
    latest: Option<String>,
    failed: Option<String>,
}
static RECORDS: LazyLock<Mutex<Records>> = LazyLock::new(Default::default);

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn event(id: &str, kind: &'static str, code: Option<i32>) {
    let mut records = RECORDS.lock().unwrap();
    if records.events.len() >= 100 {
        records.events.pop_front();
    }
    records
        .events
        .push_back(json!({"timeUtcSeconds":now(),"window":id,"event":kind,"exitCode":code}));
    match kind {
        "backend-stopped" | "open-failed" => records.failed = Some(id.to_owned()),
        "opening" => records.failed = None,
        _ => {}
    }
    if kind == "closed"
        && records.latest.as_deref() != Some(id)
        && records.failed.as_deref() != Some(id)
    {
        records.reports.remove(id);
    }
}

pub fn receive(id: &str, line: &str) {
    let Some(data) = line.strip_prefix("CODEATLAS_DIAGNOSTICS ") else {
        return;
    };
    if data.len() > 256 * 1024 {
        return;
    }
    let Ok(report) = serde_json::from_str::<Value>(data) else {
        return;
    };
    if report["schemaVersion"] != 1 {
        return;
    }
    let mut records = RECORDS.lock().unwrap();
    // Hold one snapshot per editor, plus a bounded history for recently closed windows.
    if !records.reports.contains_key(id) && records.reports.len() >= 16 {
        if let Some(old) = records
            .reports
            .keys()
            .min_by_key(|id| {
                id.trim_start_matches("editor-")
                    .parse::<u64>()
                    .unwrap_or_default()
            })
            .cloned()
        {
            records.reports.remove(&old);
        }
    }
    records.reports.insert(id.to_owned(), report);
    records.latest = Some(id.to_owned());
}

fn numeric_version(value: Option<String>) -> Option<String> {
    let value = value?;
    let v = value
        .split_whitespace()
        .find(|part| part.as_bytes().first().is_some_and(u8::is_ascii_digit))?;
    Some(
        v.chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .take(32)
            .collect::<String>()
            .trim_end_matches('.')
            .to_string(),
    )
}

fn archive<W: Write + Seek>(
    output: W,
    desktop: &Value,
    backend: Option<&Value>,
) -> std::io::Result<()> {
    let mut zip = ZipWriter::new(output);
    if let Some(summary) = backend.and_then(|b| b["summary"].as_str()) {
        zip.start_file("summary.txt", SimpleFileOptions::default())?;
        zip.write_all(summary.as_bytes())?;
    }
    for (name, data) in [
        ("desktop.json", Some(desktop)),
        ("diagnostics.json", backend),
    ] {
        if let Some(data) = data {
            zip.start_file(name, SimpleFileOptions::default())?;
            serde_json::to_writer_pretty(&mut zip, data)?;
            zip.write_all(b"\n")?;
        }
    }
    zip.finish()?;
    Ok(())
}

#[tauri::command]
pub async fn export_diagnostics(
    window: tauri::WebviewWindow,
    errors: u32,
    rejected: u32,
) -> Reply<bool> {
    let id = window.label().to_owned();
    use tauri::Manager;
    let mut dialog = rfd::AsyncFileDialog::new();
    if let Ok(downloads) = window.path().download_dir() {
        dialog = dialog.set_directory(downloads);
    }
    let Some(file) = dialog
        .set_title("Save CodeAtlas diagnostics")
        .set_file_name(format!("CodeAtlas-diagnostics-{}.zip", now()))
        .add_filter("ZIP archive", &["zip"])
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let path = file.path().to_owned();
    blocking(move || {
        if !path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("zip"))
        {
            return Err("Choose a filename ending in .zip.".into());
        }
        let (events, report_id, backend) = {
            let records = RECORDS.lock().unwrap();
            let key = if id == "main" {
                records.failed.clone().or_else(|| records.latest.clone())
            } else {
                Some(id.clone())
            };
            let report = key.as_ref().and_then(|k| records.reports.get(k)).cloned();
            (records.events.clone(), key, report)
        };
        let report = json!({
            "schemaVersion":1, "capturedUtcSeconds":now(), "version":VERSION,
            "os":std::env::consts::OS, "architecture":std::env::consts::ARCH,
            "webview":numeric_version(tauri::webview_version().ok()),
            "git":numeric_version(version("git")), "gh":numeric_version(version("gh")),
            "window":id, "backendWindow":report_id, "backendAvailable":backend.is_some(),
            "ui":{"errors":errors,"unhandledRejections":rejected}, "events":events
        });
        let failure = "Could not save diagnostics. Check permissions and available disk space.";
        let mut temp =
            tempfile::NamedTempFile::new_in(path.parent().ok_or(failure)?).map_err(|_| failure)?;
        archive(&mut temp, &report, backend.as_ref()).map_err(|_| failure)?;
        temp.persist_noclobber(path).map_err(|e| {
            if e.error.kind() == std::io::ErrorKind::AlreadyExists {
                "This file already exists. Choose a new name."
            } else {
                failure
            }
        })?;
        Ok(true)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read};
    #[test]
    fn archive_follows_sidecar_through_index_completion() {
        use crate::{backend::Server, projects::Project};
        use std::{
            path::PathBuf,
            time::{Duration, Instant},
        };
        let exe = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("backend")
            .join(if cfg!(windows) {
                "CodeAtlas.exe"
            } else {
                "CodeAtlas"
            });
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("Demo · project");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("Private.cs"), "class PrivateSource {}").unwrap();
        for args in [
            &["init", "-q"][..],
            &["add", "Private.cs"],
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-qm",
                "fixture",
            ],
        ] {
            assert!(crate::command("git")
                .env("GIT_CONFIG_GLOBAL", temp.path().join("gitconfig"))
                .args(args)
                .current_dir(&path)
                .status()
                .unwrap()
                .success());
        }
        let project: Project = serde_json::from_value(json!({
            "name":"Demo","path":path,"branch":"HEAD","unity":false,"unityRefs":null,
            "github":null,"gitAuth":false,"offline":true,"autoFetch":0,"watch":0,"watchPrs":0,
            "noCache":true,"textOnly":false,"maxKiB":1024,"includes":[],"excludes":[],"defines":[]
        }))
        .unwrap();
        let id = "editor-77";
        let (_server, _url) = Server::start(&exe, &project, id.into()).unwrap();
        let start = Instant::now();
        let report = loop {
            let last = RECORDS.lock().unwrap().reports.get(id).cloned();
            if let Some(data) = last.as_ref().filter(|data| data["index"]["ready"] == true) {
                break data.clone();
            }
            assert!(
                start.elapsed() < Duration::from_secs(40),
                "Report stopped before index completion: {last:?}"
            );
            std::thread::sleep(Duration::from_millis(100));
        };
        let mut file = Cursor::new(Vec::new());
        archive(&mut file, &json!({"version":VERSION}), Some(&report)).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        assert!(zip.by_name("summary.txt").is_ok());
        let data: Value =
            serde_json::from_reader(zip.by_name("diagnostics.json").unwrap()).unwrap();
        assert_eq!(data["index"]["files"], 1);
        assert_eq!(data["index"]["errors"], 0);
        assert!(!data.to_string().contains("Private"));
    }

    #[test]
    fn only_structured_reports_are_archived() {
        let id = "editor-88";
        receive(id, "fatal: https://secret@example.invalid/repo");
        receive(id, "CODEATLAS_DIAGNOSTICS malformed");
        assert!(!RECORDS.lock().unwrap().reports.contains_key(id));
        receive(id, r#"CODEATLAS_DIAGNOSTICS {"schemaVersion":1,"count":5}"#);
        let report = RECORDS.lock().unwrap().reports.get(id).cloned().unwrap();
        for backend in [None, Some(&report)] {
            let mut file = Cursor::new(Vec::new());
            archive(&mut file, &json!({"version":VERSION}), backend).unwrap();
            let mut zip = zip::ZipArchive::new(file).unwrap();
            assert_eq!(zip.len(), if backend.is_some() { 2 } else { 1 });
            let mut buf = String::new();
            zip.by_name("desktop.json")
                .unwrap()
                .read_to_string(&mut buf)
                .unwrap();
            assert!(!buf.contains("secret"));
            if backend.is_some() {
                let data: Value =
                    serde_json::from_reader(zip.by_name("diagnostics.json").unwrap()).unwrap();
                assert_eq!(data["count"], 5);
            }
        }
        assert_eq!(
            numeric_version(Some("git version 2.48.0.windows.1".to_string()))
                .unwrap()
                .trim_end_matches('.'),
            "2.48.0"
        );
    }
}
