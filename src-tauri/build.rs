fn main() {
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    // rust-embed 在编译期需要 folder 路径存在，
    // dev 模式下可能未运行 pnpm build 导致 ../dist 不存在，创建占位目录避免编译失败
    let dist_dir = std::path::Path::new("../dist");
    if !dist_dir.exists() {
        let _ = std::fs::create_dir_all(dist_dir);
        let _ = std::fs::write(
            dist_dir.join("index.html"),
            "<!DOCTYPE html><html><body>Frontend not built. Run <code>pnpm build</code> first.</body></html>",
        );
    }
    // Embed the Common-Controls v6 manifest via linker args (instead of resource.lib) on Windows
    // so both the main binary and `cargo test` lib harnesses resolve `comctl32.dll!TaskDialogIndirect`
    // without duplicate RT_MANIFEST collisions.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        tauri_build::try_build(
            tauri_build::Attributes::new().windows_attributes(
                tauri_build::WindowsAttributes::new_without_app_manifest(),
            ),
        )
        .expect("failed to run tauri-build");
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    } else {
        tauri_build::build();
    }
}
