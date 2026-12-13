use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    // The mobile web bundle is embedded from `mobile-dist`; the folder must
    // exist for cargo check/clippy/test before the frontend has been built.
    let dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("mobile-dist");
    std::fs::create_dir_all(&dist).expect("create mobile-dist");
    println!("cargo:rerun-if-changed=mobile-dist");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_lid();
    }
    tauri_build::build()
}

fn xcrun(args: &[&str]) -> PathBuf {
    let output = Command::new("xcrun")
        .args(args)
        .output()
        .expect("run xcrun");
    assert!(
        output.status.success(),
        "xcrun {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    PathBuf::from(
        String::from_utf8(output.stdout)
            .expect("UTF-8 xcrun path")
            .trim(),
    )
}

fn build_lid() {
    println!("cargo:rerun-if-changed=lid");
    for key in [
        "DEVELOPER_DIR",
        "SDKROOT",
        "TOOLCHAINS",
        "MACOSX_DEPLOYMENT_TARGET",
    ] {
        println!("cargo:rerun-if-env-changed={key}");
    }

    let swift = xcrun(&["--find", "swiftc"]);
    let sdk = xcrun(&["--sdk", "macosx", "--show-sdk-path"]);
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("cargo OUT_DIR"));
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        other => panic!("unsupported macOS architecture: {other:?}"),
    };
    // Keep the default aligned with bundle.macOS.minimumSystemVersion.
    let deployment = std::env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "12.0".into());
    let target = format!("{arch}-apple-macosx{deployment}");

    let header = out.join("VecwayLidBridge.h");
    std::fs::write(
        &header,
        r#"
        #include <stdbool.h>
        #include <stdint.h>
        typedef void (*VecwayLidBytes)(const uint8_t *, intptr_t, void *);
        typedef void (*VecwayLidResult)(bool, const uint8_t *, intptr_t, void *);
        void vecway_lid_copy_keys(VecwayLidBytes receive, void *context);
        bool vecway_lid_agents_busy(void);
        void vecway_lid_session_active(bool active);
        void vecway_lid_notify(const uint8_t *note, intptr_t count);
    "#,
    )
    .expect("write Swift C bridge header");

    let mut sources: Vec<_> = std::fs::read_dir("lid")
        .expect("read lid sources")
        .map(|entry| entry.expect("read lid source entry").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "swift"))
        .collect();
    sources.sort_unstable();

    let mut command = Command::new("xcrun");
    command
        .args([
            "--sdk",
            "macosx",
            "swiftc",
            "-swift-version",
            "5",
            "-parse-as-library",
        ])
        .args([
            "-emit-library",
            "-static",
            "-whole-module-optimization",
            "-module-name",
            "VecwayLid",
        ])
        .arg("-target")
        .arg(target)
        .arg("-sdk")
        .arg(&sdk)
        .arg("-import-objc-header")
        .arg(header)
        .arg("-o")
        .arg(out.join("libvecway_lid.a"))
        .args(sources);
    if std::env::var("OPT_LEVEL").as_deref() != Ok("0") {
        command.arg("-O");
    }
    assert!(
        command.status().expect("launch Swift compiler").success(),
        "compile lid Swift sources"
    );

    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=vecway_lid");
    let toolchain_lib = swift
        .parent()
        .and_then(Path::parent)
        .expect("Swift toolchain directory")
        .join("lib");
    for path in [
        toolchain_lib.join("swift/macosx"),
        toolchain_lib.join("swift_static/macosx"),
        sdk.join("usr/lib/swift"),
    ] {
        println!("cargo:rustc-link-search=native={}", path.display());
    }
    println!("cargo:rustc-link-lib=dylib=swiftCore");
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    for framework in [
        "AppKit",
        "CoreAudio",
        "CoreBluetooth",
        "CoreLocation",
        "CoreWLAN",
        "CryptoKit",
        "Foundation",
        "IOKit",
        "Network",
        "Security",
        "SystemConfiguration",
        "UserNotifications",
    ] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
