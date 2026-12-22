//! The program pkexec runs as root to install a Linux update
//! (`/usr/bin/sqlite-explorer-install-update`; the app's `install_with_dpkg` starts it).
//! It is the root side in src/update_root.rs and nothing else of the app: no
//! library of Tauri, GTK or WebKit is loaded as root. Linux packages carry it
//! beside the app (Cargo.toml's `[[bin]]`, tauri.linux.conf.json).

#[cfg(target_os = "linux")]
#[path = "../update_root.rs"]
mod update_root;

fn main() {
    // The update key the app's updater trusts, which build.rs reads from the
    // configuration (src/update_key.rs).
    #[cfg(target_os = "linux")]
    let code = update_root::install_as_root(&std::env::args_os().collect::<Vec<_>>(), env!("SQLX_UPDATE_PUBKEY"));
    #[cfg(not(target_os = "linux"))]
    let code = {
        eprintln!("sqlite-explorer: this program installs Linux updates only");
        64
    };
    std::process::exit(code);
}
