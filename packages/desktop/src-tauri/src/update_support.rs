//! In-app updater platform & bundle-format policy (#457).
//!
//! PathBlender's updater feeds (`latest.json` / `latest-beta.json`, produced by
//! `scripts/gen-latest-json.mjs`) publish a single `linux-x86_64` entry that
//! points to the signed AppImage artifact. In the locked `tauri-plugin-updater`
//! 2.14.1 (`src/updater.rs::Update::install_inner`), Linux installs dispatch on
//! `tauri::utils::platform::bundle_type()`:
//! - `Some(BundleType::Deb)` → `install_deb`, which rejects AppImage bytes with
//!   `InvalidUpdaterFormat` only AFTER downloading the full ~127 MB payload.
//! - `Some(BundleType::Rpm)` → `install_rpm`, which likewise rejects AppImage
//!   bytes after a full download.
//! - `Some(BundleType::AppImage)` (or unpatched fallback) → `install_appimage`.
//!
//! Therefore DEB and RPM installations must refuse in-app update checks and
//! installs up front, drop any stale `PendingUpdate`, make zero download or
//! install calls, and steer the user to the official GitHub Releases page to
//! download the matching distribution package.
//!
//! Limitation (evidenced by `tauri-utils` 2.10.2 `src/platform.rs::bundle_type`):
//! Tauri detects `Deb` / `Rpm` / `AppImage` from the `__TAURI_BUNDLE_TYPE`
//! symbol binary-patched by `tauri-bundler` during official builds. If a Linux
//! binary were repackaged outside `tauri-bundler` without patching that symbol,
//! `bundle_type()` returns `None`, matching `tauri-plugin-updater`'s own
//! fallback rather than disabling all Linux installations.

use std::future::Future;
use std::sync::Mutex;
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;

/// Official GitHub Releases URL for downloading matching Linux DEB/RPM packages.
/// Allowed by `lib.rs::is_allowed_external_url`.
pub const RELEASES_URL: &str = "https://github.com/LYT259/pathblender/releases";

/// Exact error prefix matched by `packages/web/src/update-check.ts`
/// (`UPDATE_UNSUPPORTED_MARKER`). Rewording either side silently degrades
/// unsupported-package refusals into generic network failures.
pub const UPDATE_UNSUPPORTED_ERR_PREFIX: &str = "update unsupported: linux package ";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostPlatform {
    MacOS,
    Windows,
    Linux,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LinuxPackageFormat {
    Deb,
    Rpm,
}

impl LinuxPackageFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Deb => "deb",
            Self::Rpm => "rpm",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InAppUpdateSupport {
    pub supported: bool,
    pub package_format: Option<LinuxPackageFormat>,
    pub releases_url: &'static str,
}

impl InAppUpdateSupport {
    pub const fn supported() -> Self {
        Self {
            supported: true,
            package_format: None,
            releases_url: RELEASES_URL,
        }
    }

    pub const fn unsupported_linux(format: LinuxPackageFormat) -> Self {
        Self {
            supported: false,
            package_format: Some(format),
            releases_url: RELEASES_URL,
        }
    }

    pub fn unsupported_error(&self) -> Option<String> {
        if self.supported {
            return None;
        }
        let kind = self
            .package_format
            .map(LinuxPackageFormat::as_str)
            .unwrap_or("unknown");
        Some(format!("{UPDATE_UNSUPPORTED_ERR_PREFIX}{kind}"))
    }
}

pub const fn current_host_platform() -> HostPlatform {
    if cfg!(target_os = "macos") {
        HostPlatform::MacOS
    } else if cfg!(target_os = "windows") {
        HostPlatform::Windows
    } else if cfg!(target_os = "linux") {
        HostPlatform::Linux
    } else {
        HostPlatform::Other
    }
}

/// Pure policy resolver so every platform × `BundleType` combination can be
/// unit-tested offline on any host OS.
pub fn resolve_in_app_update_support(
    platform: HostPlatform,
    bundle: Option<BundleType>,
) -> InAppUpdateSupport {
    match (platform, bundle) {
        (HostPlatform::Linux, Some(BundleType::Deb)) => {
            InAppUpdateSupport::unsupported_linux(LinuxPackageFormat::Deb)
        }
        (HostPlatform::Linux, Some(BundleType::Rpm)) => {
            InAppUpdateSupport::unsupported_linux(LinuxPackageFormat::Rpm)
        }
        // Linux AppImage (and unpatched Linux builds where bundle_type() is None),
        // plus macOS and Windows, keep normal in-app updates.
        _ => InAppUpdateSupport::supported(),
    }
}

pub fn current_in_app_update_support() -> InAppUpdateSupport {
    resolve_in_app_update_support(current_host_platform(), bundle_type())
}

/// Policy-gated update check. On unsupported Linux DEB/RPM installations,
/// clears any stale pending update and returns the pinned unsupported error
/// BEFORE invoking `check_fn` (zero network/feed/download calls).
pub async fn check_update_with_policy<U, M, CheckFn, CheckFut, MetaFn>(
    support: &InAppUpdateSupport,
    pending: &Mutex<Option<U>>,
    check_fn: CheckFn,
    meta_fn: MetaFn,
) -> Result<Option<M>, String>
where
    CheckFn: FnOnce() -> CheckFut,
    CheckFut: Future<Output = Result<Option<U>, String>>,
    MetaFn: FnOnce(&U) -> M,
{
    if let Some(err) = support.unsupported_error() {
        *pending.lock().map_err(|e| e.to_string())? = None;
        return Err(err);
    }
    let update = check_fn().await?;
    let meta = update.as_ref().map(meta_fn);
    *pending.lock().map_err(|e| e.to_string())? = update;
    Ok(meta)
}

/// Policy-gated update install. On unsupported Linux DEB/RPM installations,
/// clears any pre-existing `PendingUpdate` and refuses BEFORE `gate_fn` or
/// `install_fn` can run — an already-stashed update object can never bypass
/// the package guard, and download/install calls stay strictly zero.
/// On supported platforms, `gate_fn` runs first under the lock so the session
/// dirty guard and retry semantics stay unchanged.
pub async fn install_update_with_policy<U, GateFn, InstallFn, InstallFut>(
    support: &InAppUpdateSupport,
    dirty: bool,
    pending: &Mutex<Option<U>>,
    gate_fn: GateFn,
    install_fn: InstallFn,
) -> Result<(), String>
where
    GateFn: FnOnce(bool, &mut Option<U>) -> Result<U, &'static str>,
    InstallFn: FnOnce(U) -> InstallFut,
    InstallFut: Future<Output = Result<(), String>>,
{
    if let Some(err) = support.unsupported_error() {
        *pending.lock().map_err(|e| e.to_string())? = None;
        return Err(err);
    }
    let update = {
        let mut guard = pending.lock().map_err(|e| e.to_string())?;
        gate_fn(dirty, &mut *guard).map_err(|e| e.to_string())?
    };
    install_fn(update).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{gate_then_take, is_allowed_external_url, UPDATE_BLOCKED_ERR};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn linux_deb_and_rpm_are_unsupported_while_appimage_macos_and_windows_stay_supported() {
        let deb = resolve_in_app_update_support(HostPlatform::Linux, Some(BundleType::Deb));
        assert!(!deb.supported);
        assert_eq!(deb.package_format, Some(LinuxPackageFormat::Deb));
        assert_eq!(deb.releases_url, RELEASES_URL);
        assert!(is_allowed_external_url(deb.releases_url));

        let rpm = resolve_in_app_update_support(HostPlatform::Linux, Some(BundleType::Rpm));
        assert!(!rpm.supported);
        assert_eq!(rpm.package_format, Some(LinuxPackageFormat::Rpm));
        assert_eq!(rpm.releases_url, RELEASES_URL);

        // Positive controls: AppImage, macOS, Windows, and unpatched Linux fallback.
        for (platform, bundle) in [
            (HostPlatform::Linux, Some(BundleType::AppImage)),
            (HostPlatform::Linux, None),
            (HostPlatform::MacOS, Some(BundleType::App)),
            (HostPlatform::MacOS, Some(BundleType::Dmg)),
            (HostPlatform::MacOS, None),
            (HostPlatform::Windows, Some(BundleType::Nsis)),
            (HostPlatform::Windows, Some(BundleType::Msi)),
            (HostPlatform::Windows, None),
        ] {
            let resolved = resolve_in_app_update_support(platform, bundle.clone());
            assert!(resolved.supported, "{platform:?} / {bundle:?} must stay supported");
            assert_eq!(resolved.package_format, None);
            assert_eq!(resolved.unsupported_error(), None);
        }

        // JSON wire shape expected by packages/web/src/update-check.ts.
        let json = serde_json::to_value(&deb).expect("serialize InAppUpdateSupport");
        assert_eq!(
            json,
            serde_json::json!({
                "supported": false,
                "packageFormat": "deb",
                "releasesUrl": RELEASES_URL,
            })
        );
    }

    #[test]
    fn unsupported_error_strings_are_pinned_to_js_marker() {
        assert_eq!(
            InAppUpdateSupport::unsupported_linux(LinuxPackageFormat::Deb)
                .unsupported_error()
                .as_deref(),
            Some("update unsupported: linux package deb")
        );
        assert_eq!(
            InAppUpdateSupport::unsupported_linux(LinuxPackageFormat::Rpm)
                .unsupported_error()
                .as_deref(),
            Some("update unsupported: linux package rpm")
        );
    }

    #[tokio::test]
    async fn deb_and_rpm_check_never_queries_source_and_clears_stale_pending() {
        for (bundle, expected_err) in [
            (BundleType::Deb, "update unsupported: linux package deb"),
            (BundleType::Rpm, "update unsupported: linux package rpm"),
        ] {
            let support = resolve_in_app_update_support(HostPlatform::Linux, Some(bundle));
            let pending = Mutex::new(Some("stale-appimage-update".to_string()));
            let check_calls = AtomicUsize::new(0);

            let res: Result<Option<String>, String> = check_update_with_policy(
                &support,
                &pending,
                || {
                    check_calls.fetch_add(1, Ordering::SeqCst);
                    async { Ok(Some("0.2.0".to_string())) }
                },
                |u| u.clone(),
            )
            .await;

            assert_eq!(res, Err(expected_err.to_string()));
            assert_eq!(check_calls.load(Ordering::SeqCst), 0);
            assert_eq!(*pending.lock().unwrap(), None);
        }
    }

    #[tokio::test]
    async fn deb_and_rpm_install_blocks_even_with_stale_pending_and_clean_or_dirty_session() {
        for (bundle, expected_err) in [
            (BundleType::Deb, "update unsupported: linux package deb"),
            (BundleType::Rpm, "update unsupported: linux package rpm"),
        ] {
            let support = resolve_in_app_update_support(HostPlatform::Linux, Some(bundle));
            for dirty in [false, true] {
                let pending = Mutex::new(Some("stale-appimage-update".to_string()));
                let download_and_install_calls = AtomicUsize::new(0);

                let res = install_update_with_policy(
                    &support,
                    dirty,
                    &pending,
                    gate_then_take,
                    |_u| {
                        download_and_install_calls.fetch_add(1, Ordering::SeqCst);
                        async { Ok(()) }
                    },
                )
                .await;

                assert_eq!(res, Err(expected_err.to_string()));
                assert_eq!(download_and_install_calls.load(Ordering::SeqCst), 0);
                assert_eq!(*pending.lock().unwrap(), None);
            }
        }
    }

    #[tokio::test]
    async fn deb_and_rpm_concurrent_checks_and_installs_have_zero_download_and_install_calls() {
        for (bundle, expected_err) in [
            (BundleType::Deb, "update unsupported: linux package deb"),
            (BundleType::Rpm, "update unsupported: linux package rpm"),
        ] {
            let support = Arc::new(resolve_in_app_update_support(
                HostPlatform::Linux,
                Some(bundle),
            ));
            let pending = Arc::new(Mutex::new(Some("stale-appimage-update".to_string())));
            let check_calls = Arc::new(AtomicUsize::new(0));
            let install_calls = Arc::new(AtomicUsize::new(0));

            let mut tasks = Vec::new();
            for _ in 0..4 {
                let s = Arc::clone(&support);
                let p = Arc::clone(&pending);
                let c = Arc::clone(&check_calls);
                tasks.push(tokio::spawn(async move {
                    let r: Result<Option<String>, String> = check_update_with_policy(
                        &s,
                        &p,
                        || {
                            c.fetch_add(1, Ordering::SeqCst);
                            async { Ok(Some("0.2.0".to_string())) }
                        },
                        |u| u.clone(),
                    )
                    .await;
                    assert_eq!(r, Err(expected_err.to_string()));
                }));

                let s2 = Arc::clone(&support);
                let p2 = Arc::clone(&pending);
                let i = Arc::clone(&install_calls);
                tasks.push(tokio::spawn(async move {
                    let r = install_update_with_policy(&s2, false, &p2, gate_then_take, |_u| {
                        i.fetch_add(1, Ordering::SeqCst);
                        async { Ok(()) }
                    })
                    .await;
                    assert_eq!(r, Err(expected_err.to_string()));
                }));
            }

            for handle in tasks {
                handle.await.expect("task completed");
            }
            assert_eq!(check_calls.load(Ordering::SeqCst), 0);
            assert_eq!(install_calls.load(Ordering::SeqCst), 0);
            assert_eq!(*pending.lock().unwrap(), None);
        }
    }

    #[tokio::test]
    async fn supported_appimage_macos_and_windows_keep_check_guard_retry_and_install_working() {
        for (platform, bundle) in [
            (HostPlatform::Linux, Some(BundleType::AppImage)),
            (HostPlatform::MacOS, Some(BundleType::App)),
            (HostPlatform::Windows, Some(BundleType::Nsis)),
        ] {
            let support = resolve_in_app_update_support(platform, bundle);
            let pending: Mutex<Option<String>> = Mutex::new(None);
            let check_calls = AtomicUsize::new(0);
            let install_calls = AtomicUsize::new(0);

            // 1. Check queries the mock update source and stashes the pending update.
            let found = check_update_with_policy(
                &support,
                &pending,
                || {
                    check_calls.fetch_add(1, Ordering::SeqCst);
                    async { Ok(Some("0.2.0".to_string())) }
                },
                |u| u.clone(),
            )
            .await;
            assert_eq!(found, Ok(Some("0.2.0".to_string())));
            assert_eq!(check_calls.load(Ordering::SeqCst), 1);
            assert_eq!(*pending.lock().unwrap(), Some("0.2.0".to_string()));

            // 2. Dirty session still blocks without consuming pending (retry preserved).
            let blocked = install_update_with_policy(
                &support,
                true,
                &pending,
                gate_then_take,
                |_u| {
                    install_calls.fetch_add(1, Ordering::SeqCst);
                    async { Ok(()) }
                },
            )
            .await;
            assert_eq!(blocked, Err(UPDATE_BLOCKED_ERR.to_string()));
            assert_eq!(install_calls.load(Ordering::SeqCst), 0);
            assert_eq!(*pending.lock().unwrap(), Some("0.2.0".to_string()));

            // 3. Retry once clean succeeds and runs download+install exactly once.
            let mut installed_version = None;
            let installed = install_update_with_policy(
                &support,
                false,
                &pending,
                gate_then_take,
                |u| {
                    install_calls.fetch_add(1, Ordering::SeqCst);
                    installed_version = Some(u);
                    async { Ok(()) }
                },
            )
            .await;
            assert_eq!(installed, Ok(()));
            assert_eq!(installed_version.as_deref(), Some("0.2.0"));
            assert_eq!(install_calls.load(Ordering::SeqCst), 1);
            assert_eq!(*pending.lock().unwrap(), None);

            // 4. Repeat install with empty pending fails cleanly with no extra install call.
            let empty = install_update_with_policy(
                &support,
                false,
                &pending,
                gate_then_take,
                |_u| {
                    install_calls.fetch_add(1, Ordering::SeqCst);
                    async { Ok(()) }
                },
            )
            .await;
            assert_eq!(empty, Err("no update was checked".to_string()));
            assert_eq!(install_calls.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn supported_channel_switch_replaces_pending_and_preserves_feed_error() {
        let support = resolve_in_app_update_support(HostPlatform::Linux, Some(BundleType::AppImage));
        let pending: Mutex<Option<String>> = Mutex::new(None);

        let stable = check_update_with_policy(
            &support,
            &pending,
            || async { Ok(Some("0.1.10".to_string())) },
            |u| u.clone(),
        )
        .await;
        assert_eq!(stable, Ok(Some("0.1.10".to_string())));

        let beta = check_update_with_policy(
            &support,
            &pending,
            || async { Ok(Some("0.2.0-beta.1".to_string())) },
            |u| u.clone(),
        )
        .await;
        assert_eq!(beta, Ok(Some("0.2.0-beta.1".to_string())));
        assert_eq!(*pending.lock().unwrap(), Some("0.2.0-beta.1".to_string()));

        let offline: Result<Option<String>, String> = check_update_with_policy(
            &support,
            &pending,
            || async { Err("network unreachable".to_string()) },
            |u| u.clone(),
        )
        .await;
        assert_eq!(offline, Err("network unreachable".to_string()));
    }
}
