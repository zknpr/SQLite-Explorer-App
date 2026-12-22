//! The update key the build trusts, `plugins.updater.pubkey`, for the Linux
//! update helper (src/bin/sqlite-explorer-install-update.rs), which has no Tauri
//! context to read it from. build.rs reads it here as tauri's own
//! `generate_context!` reads the configuration (tauri-codegen `get_config`):
//! tauri.conf.json, merged with the target's platform file, then with the
//! `TAURI_CONFIG` the CLI sets for `--config`, each as a JSON merge patch
//! (RFC 7396, what json-patch's `merge` does), and hands it to every target of
//! the package as `SQLX_UPDATE_PUBKEY`. The app's tests hold it to the key in
//! the app's own context (`the_update_helper_trusts_the_key_the_plugin_does`).

/// The platform file tauri merges over tauri.conf.json when building for
/// `target_os` (tauri-utils `ConfigFormat::into_platform_file_name`, JSON).
pub fn platform_file(target_os: &str) -> Option<&'static str> {
    match target_os {
        "linux" => Some("tauri.linux.conf.json"),
        "macos" => Some("tauri.macos.conf.json"),
        "windows" => Some("tauri.windows.conf.json"),
        "android" => Some("tauri.android.conf.json"),
        "ios" => Some("tauri.ios.conf.json"),
        _ => None,
    }
}

/// `plugins.updater.pubkey` once tauri.conf.json, the platform file and
/// `merged` (the CLI's `TAURI_CONFIG`) are merged in that order, if it is a
/// string. `read` gives a configuration file's text, or `None` when there is no
/// such file.
pub fn configured_pubkey(
    read: impl Fn(&str) -> Result<Option<String>, String>,
    target_os: &str,
    merged: Option<&str>,
) -> Result<Option<String>, String> {
    let parse = |name: &str, text: &str| serde_json::from_str::<serde_json::Value>(text).map_err(|e| format!("{name}: {e}"));
    let base = read("tauri.conf.json")?.ok_or("there is no tauri.conf.json")?;
    let mut config = parse("tauri.conf.json", &base)?;
    if let Some(name) = platform_file(target_os) {
        if let Some(text) = read(name)? {
            merge(&mut config, &parse(name, &text)?);
        }
    }
    if let Some(text) = merged {
        merge(&mut config, &parse("TAURI_CONFIG", text)?);
    }
    Ok(config.pointer("/plugins/updater/pubkey").and_then(serde_json::Value::as_str).map(str::to_string))
}

/// RFC 7396: an object patches member by member, a null member removes the
/// member, and anything else replaces the value.
fn merge(target: &mut serde_json::Value, patch: &serde_json::Value) {
    let serde_json::Value::Object(members) = patch else {
        *target = patch.clone();
        return;
    };
    if !target.is_object() {
        *target = serde_json::Value::Object(serde_json::Map::new());
    }
    let serde_json::Value::Object(into) = target else { unreachable!("made an object above") };
    for (key, value) in members {
        if value.is_null() {
            into.remove(key);
        } else {
            merge(into.entry(key.clone()).or_insert(serde_json::Value::Null), value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each layer tauri merges can set the key, and the last one that does wins;
    /// a null removes it, as in tauri's own merge.
    #[test]
    fn the_update_key_is_read_as_tauri_merges_its_configuration() {
        let files = |platform: Option<&'static str>| {
            move |name: &str| -> Result<Option<String>, String> {
                Ok(match name {
                    "tauri.conf.json" => Some(r#"{"identifier":"x","plugins":{"updater":{"pubkey":"BASE","endpoints":["https://e"]}}}"#.to_string()),
                    "tauri.linux.conf.json" => platform.map(str::to_string),
                    _ => None,
                })
            }
        };
        let key = |platform, os, merged| configured_pubkey(files(platform), os, merged).unwrap();
        assert_eq!(key(None, "linux", None).as_deref(), Some("BASE"));
        let linux = Some(r#"{"bundle":{"targets":["deb"]},"plugins":{"updater":{"pubkey":"LINUX"}}}"#);
        assert_eq!(key(linux, "linux", None).as_deref(), Some("LINUX"));
        assert_eq!(key(linux, "macos", None).as_deref(), Some("BASE"), "another platform's file is not read");
        assert_eq!(key(linux, "linux", Some(r#"{"version":"0.4.2","plugins":{"updater":{"pubkey":"QA"}}}"#)).as_deref(), Some("QA"));
        assert_eq!(key(linux, "linux", Some(r#"{"plugins":{"updater":{"endpoints":[]}}}"#)).as_deref(), Some("LINUX"), "merged member by member");
        assert_eq!(key(linux, "linux", Some(r#"{"plugins":{"updater":{"pubkey":null}}}"#)), None);
        assert_eq!(key(None, "linux", Some(r#"{"plugins":null}"#)), None);
        assert_eq!(key(None, "linux", Some(r#"{"plugins":{"updater":{"pubkey":7}}}"#)), None, "not a key");
        assert!(configured_pubkey(files(None), "linux", Some("{")).is_err(), "an unreadable TAURI_CONFIG fails the build");
        assert!(configured_pubkey(|_: &str| Ok(None), "linux", None).is_err(), "no configuration fails the build");
        assert!(configured_pubkey(|_: &str| Err("unreadable".to_string()), "linux", None).is_err());
    }
}
