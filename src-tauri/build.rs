// The update key the Linux update helper trusts (src/update_key.rs).
#[path = "src/update_key.rs"]
mod update_key;

fn main() {
    let dir = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").expect("cargo sets CARGO_CFG_TARGET_OS");
    let read = |name: &str| {
        let path = dir.join(name);
        match std::fs::read_to_string(&path) {
            Ok(text) => {
                println!("cargo:rerun-if-changed={}", path.display());
                Ok(Some(text))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    };
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    let merged = std::env::var("TAURI_CONFIG").ok();
    let pubkey = update_key::configured_pubkey(read, &target_os, merged.as_deref())
        .unwrap_or_else(|why| panic!("the update key could not be read from the configuration: {why}"));
    if std::env::var_os("CARGO_FEATURE_LINUX_UPDATE_HELPER").is_some() && pubkey.as_deref().is_none_or(str::is_empty) {
        panic!("the Linux update helper is built, but the configuration trusts no update key (plugins.updater.pubkey)");
    }
    println!("cargo:rustc-env=SQLX_UPDATE_PUBKEY={}", pubkey.unwrap_or_default());
    // An integration test that opens a window links tao, which imports Common
    // Controls 6 (SetWindowSubclass); the app's own manifest, which asks for it,
    // goes into the app binary only. Without one a test binary does not load
    // (STATUS_ENTRYPOINT_NOT_FOUND). Integration tests only: link args never
    // reach a crate's unit tests, and the app binary has its manifest.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-tests=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg-tests=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }
    tauri_build::build()
}
