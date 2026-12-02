//! [C] Guided macOS system permissions checks, System Settings deep links, and Finder reveal.

use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MacosPermissionState {
    Granted,
    Denied,
    NotDetermined,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionEntry {
    pub id: String,
    pub state: MacosPermissionState,
    pub can_prompt: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionsStatus {
    pub supported: bool,
    pub app_path: Option<String>,
    pub app_name: String,
    pub is_bundled: bool,
    pub permissions: Vec<MacosPermissionEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionActionResult {
    pub prompted: bool,
    pub granted: Option<bool>,
    pub opened_settings: bool,
}

const DEFAULT_APP_NAME: &str = "Vecway";

/// Resolve the enclosing `.app` bundle directory from `exe_path`, falling back
/// to `exe_path` itself for unpackaged dev builds.
pub(crate) fn resolve_app_bundle_or_exe(exe_path: &Path) -> (PathBuf, String) {
    for ancestor in exe_path.ancestors() {
        if ancestor.extension() == Some(OsStr::new("app")) {
            let name = ancestor
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_APP_NAME)
                .to_string();
            return (ancestor.to_path_buf(), name);
        }
    }
    (exe_path.to_path_buf(), DEFAULT_APP_NAME.to_string())
}

/// Whether a resolved application path points to a macOS `.app` bundle.
pub(crate) fn is_app_bundle_path(path: &Path) -> bool {
    path.extension() == Some(OsStr::new("app"))
}

/// Strict allowlist mapping permission ids to macOS System Settings Privacy deep links.
pub(crate) fn permission_pane_url(permission_id: &str) -> Result<&'static str, String> {
    match permission_id {
        "accessibility" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        }
        "screenRecording" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        }
        "fullDiskAccess" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
        }
        "localNetwork" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork")
        }
        "developerTools" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_DevTools")
        }
        "reminders" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders")
        }
        "calendars" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars")
        }
        "automation" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_Automation")
        }
        "contacts" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts")
        }
        "microphone" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        }
        "filesAndFolders" => {
            Ok("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders")
        }
        _ => Err(format!("unsupported permission id: {permission_id}")),
    }
}

#[cfg(any(target_os = "macos", test))]
fn classify_fda_probe<T>(result: std::io::Result<T>) -> Option<MacosPermissionState> {
    match result {
        Ok(_) => Some(MacosPermissionState::Granted),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            Some(MacosPermissionState::Denied)
        }
        Err(_) => None,
    }
}

/// Map `EKAuthorizationStatus` raw values (macOS 12–26):
/// 0 = NotDetermined, 1 = Restricted, 2 = Denied, 3 = FullAccess/Authorized, 4 = WriteOnly.
#[cfg(any(target_os = "macos", test))]
fn classify_eventkit_status(status: isize) -> MacosPermissionState {
    match status {
        0 => MacosPermissionState::NotDetermined,
        1 | 2 => MacosPermissionState::Denied,
        3 | 4 => MacosPermissionState::Granted,
        _ => MacosPermissionState::Unknown,
    }
}

/// Map `CNAuthorizationStatus` and `AVAuthorizationStatus` raw values:
/// 0 = NotDetermined, 1 = Restricted, 2 = Denied, 3 = Authorized.
#[cfg(any(target_os = "macos", test))]
fn classify_tcc_auth_status(status: isize) -> MacosPermissionState {
    match status {
        0 => MacosPermissionState::NotDetermined,
        1 | 2 => MacosPermissionState::Denied,
        3 => MacosPermissionState::Granted,
        _ => MacosPermissionState::Unknown,
    }
}

#[cfg(any(target_os = "macos", test))]
fn resolve_effective_state_with_set(
    id: &str,
    raw_state: MacosPermissionState,
    session_granted: &std::collections::HashSet<String>,
) -> MacosPermissionState {
    // EventKit may cache `NotDetermined` in-process even after TCC grants access.
    if raw_state == MacosPermissionState::NotDetermined && session_granted.contains(id) {
        MacosPermissionState::Granted
    } else {
        raw_state
    }
}

#[cfg(target_os = "macos")]
static SESSION_GRANTED_PERMISSIONS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashSet<String>>,
> = std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
fn session_granted_set() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    SESSION_GRANTED_PERMISSIONS
        .get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

#[cfg(target_os = "macos")]
fn record_session_grant(id: &str, granted: Option<bool>) {
    let Ok(mut set) = session_granted_set().lock() else {
        return;
    };
    match granted {
        Some(true) => {
            set.insert(id.to_string());
        }
        Some(false) => {
            set.remove(id);
        }
        None => {}
    }
}

#[cfg(target_os = "macos")]
fn resolve_effective_state(id: &str, raw_state: MacosPermissionState) -> MacosPermissionState {
    let Ok(set) = session_granted_set().lock() else {
        return raw_state;
    };
    resolve_effective_state_with_set(id, raw_state, &set)
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        classify_eventkit_status, classify_fda_probe, classify_tcc_auth_status,
        MacosPermissionState,
    };
    use block2::RcBlock;
    use core_foundation::base::TCFType;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::{CFString, CFStringRef};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{msg_send, sel};
    use objc2_foundation::{NSBundle, NSString};
    use std::fs::{self, File};
    use std::sync::{mpsc, Mutex};
    use std::time::Duration;

    const EK_ENTITY_TYPE_EVENT: usize = 0;
    const EK_ENTITY_TYPE_REMINDER: usize = 1;
    const CN_ENTITY_TYPE_CONTACTS: usize = 0;
    const PROMPT_WAIT_TIMEOUT: Duration = Duration::from_secs(60);

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        static kAXTrustedCheckOptionPrompt: CFStringRef;
        fn AXIsProcessTrusted() -> bool;
        fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    #[link(name = "EventKit", kind = "framework")]
    extern "C" {}

    #[link(name = "Contacts", kind = "framework")]
    extern "C" {}

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {}

    fn has_info_plist_key(key: &str) -> bool {
        let bundle = NSBundle::mainBundle();
        let ns_key = NSString::from_str(key);
        bundle.objectForInfoDictionaryKey(&ns_key).is_some()
    }

    fn eventkit_supports_full_access(is_reminders: bool) -> bool {
        let Some(cls) = AnyClass::get(c"EKEventStore") else {
            return false;
        };
        let selector = if is_reminders {
            sel!(requestFullAccessToRemindersWithCompletion:)
        } else {
            sel!(requestFullAccessToEventsWithCompletion:)
        };
        // SAFETY: `instancesRespondToSelector:` is a standard NSObject class query.
        let responds: Bool = unsafe { msg_send![cls, instancesRespondToSelector: selector] };
        responds.as_bool()
    }

    pub fn has_reminders_usage_description() -> bool {
        if eventkit_supports_full_access(true) {
            has_info_plist_key("NSRemindersFullAccessUsageDescription")
        } else {
            has_info_plist_key("NSRemindersUsageDescription")
        }
    }

    pub fn has_calendars_usage_description() -> bool {
        if eventkit_supports_full_access(false) {
            has_info_plist_key("NSCalendarsFullAccessUsageDescription")
        } else {
            has_info_plist_key("NSCalendarsUsageDescription")
        }
    }

    pub fn has_contacts_usage_description() -> bool {
        has_info_plist_key("NSContactsUsageDescription")
    }

    pub fn has_microphone_usage_description() -> bool {
        has_info_plist_key("NSMicrophoneUsageDescription")
    }

    pub fn accessibility_state() -> MacosPermissionState {
        // SAFETY: Pure query with no arguments or out-pointers.
        if unsafe { AXIsProcessTrusted() } {
            MacosPermissionState::Granted
        } else {
            MacosPermissionState::Denied
        }
    }

    pub fn prompt_accessibility() {
        // SAFETY: `kAXTrustedCheckOptionPrompt` is an immutable framework CFStringRef;
        // `CFDictionary` retains keys/values for the duration of the call.
        unsafe {
            if kAXTrustedCheckOptionPrompt.is_null() {
                let _ = AXIsProcessTrusted();
                return;
            }
            let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
            let val = CFBoolean::true_value();
            let dict = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), val.as_CFType())]);
            let _ = AXIsProcessTrustedWithOptions(dict.as_concrete_TypeRef());
        }
    }

    pub fn screen_recording_state() -> MacosPermissionState {
        // SAFETY: Non-prompting CoreGraphics preflight check.
        if unsafe { CGPreflightScreenCaptureAccess() } {
            MacosPermissionState::Granted
        } else {
            MacosPermissionState::Denied
        }
    }

    pub fn prompt_screen_recording() {
        // SAFETY: Standard CoreGraphics request call; triggers system prompt at most once.
        unsafe {
            let _ = CGRequestScreenCaptureAccess();
        }
    }

    /// Silent Full Disk Access check via TCC-protected files/dirs (never pops a TCC prompt).
    pub fn full_disk_access_state() -> MacosPermissionState {
        // System TCC.db exists on every macOS version and reliably returns EPERM without FDA.
        const SYSTEM_TCC_DB: &str = "/Library/Application Support/com.apple.TCC/TCC.db";
        if let Some(state) = classify_fda_probe(File::open(SYSTEM_TCC_DB)) {
            return state;
        }
        let Some(home) = dirs::home_dir() else {
            return MacosPermissionState::Unknown;
        };
        let user_tcc_db = home.join("Library/Application Support/com.apple.TCC/TCC.db");
        if let Some(state) = classify_fda_probe(File::open(&user_tcc_db)) {
            return state;
        }
        for dir in ["Library/Mail", "Library/Safari", "Library/Messages"] {
            if let Some(state) = classify_fda_probe(fs::read_dir(home.join(dir))) {
                return state;
            }
        }
        MacosPermissionState::Unknown
    }

    /// Silent EventKit authorization query (never prompts).
    fn eventkit_state(entity_type: usize) -> MacosPermissionState {
        let Some(cls) = AnyClass::get(c"EKEventStore") else {
            return MacosPermissionState::Unknown;
        };
        // SAFETY: Pure class method returning `EKAuthorizationStatus` (`NSInteger`).
        let status: isize =
            unsafe { msg_send![cls, authorizationStatusForEntityType: entity_type] };
        classify_eventkit_status(status)
    }

    pub fn reminders_state() -> MacosPermissionState {
        eventkit_state(EK_ENTITY_TYPE_REMINDER)
    }

    pub fn calendars_state() -> MacosPermissionState {
        eventkit_state(EK_ENTITY_TYPE_EVENT)
    }

    /// Silent Contacts authorization query (never prompts).
    pub fn contacts_state() -> MacosPermissionState {
        let Some(cls) = AnyClass::get(c"CNContactStore") else {
            return MacosPermissionState::Unknown;
        };
        // SAFETY: Pure class method returning `CNAuthorizationStatus` (`NSInteger`).
        let status: isize =
            unsafe { msg_send![cls, authorizationStatusForEntityType: CN_ENTITY_TYPE_CONTACTS] };
        classify_tcc_auth_status(status)
    }

    /// Silent AVFoundation microphone authorization query (never prompts).
    pub fn microphone_state() -> MacosPermissionState {
        let Some(cls) = AnyClass::get(c"AVCaptureDevice") else {
            return MacosPermissionState::Unknown;
        };
        let media_type = NSString::from_str("soun");
        // SAFETY: Pure class method returning `AVAuthorizationStatus` (`NSInteger`).
        let status: isize =
            unsafe { msg_send![cls, authorizationStatusForMediaType: &*media_type] };
        classify_tcc_auth_status(status)
    }

    fn send_prompt_result(tx: &Mutex<Option<mpsc::SyncSender<bool>>>, granted: Bool) {
        if let Ok(mut guard) = tx.lock() {
            if let Some(sender) = guard.take() {
                let _ = sender.send(granted.as_bool());
            }
        }
    }

    /// On-demand EventKit authorization prompt. Returns `(prompted, granted)`.
    /// Guarded by `NotDetermined` + Info.plist key presence so unpackaged dev builds never abort.
    fn prompt_eventkit(is_reminders: bool) -> (bool, Option<bool>) {
        let (entity_type, current_state, has_plist_key) = if is_reminders {
            (
                EK_ENTITY_TYPE_REMINDER,
                reminders_state(),
                has_reminders_usage_description(),
            )
        } else {
            (
                EK_ENTITY_TYPE_EVENT,
                calendars_state(),
                has_calendars_usage_description(),
            )
        };
        if current_state != MacosPermissionState::NotDetermined || !has_plist_key {
            return (false, None);
        }
        let Some(cls) = AnyClass::get(c"EKEventStore") else {
            return (false, None);
        };
        // SAFETY: `+[EKEventStore new]` returns a retained instance (or nil).
        let store: Option<Retained<AnyObject>> = unsafe { msg_send![cls, new] };
        let Some(store) = store else {
            return (false, None);
        };

        let (tx, rx) = mpsc::sync_channel::<bool>(1);
        let tx = Mutex::new(Some(tx));
        let block = RcBlock::new(move |granted: Bool, _err: *mut AnyObject| {
            send_prompt_result(&tx, granted);
        });

        let use_full_access = eventkit_supports_full_access(is_reminders);
        // SAFETY: Selector matches `void (^)(BOOL, NSError *)` completion block signature;
        // `store` and `block` remain alive until `rx.recv_timeout` returns.
        unsafe {
            if use_full_access {
                if is_reminders {
                    let _: () =
                        msg_send![&store, requestFullAccessToRemindersWithCompletion: &*block];
                } else {
                    let _: () = msg_send![&store, requestFullAccessToEventsWithCompletion: &*block];
                }
            } else {
                let _: () = msg_send![
                    &store,
                    requestAccessToEntityType: entity_type,
                    completion: &*block
                ];
            }
        }
        (true, rx.recv_timeout(PROMPT_WAIT_TIMEOUT).ok())
    }

    pub fn prompt_reminders() -> (bool, Option<bool>) {
        prompt_eventkit(true)
    }

    pub fn prompt_calendars() -> (bool, Option<bool>) {
        prompt_eventkit(false)
    }

    /// On-demand Contacts authorization prompt. Guarded against missing Info.plist key.
    pub fn prompt_contacts() -> (bool, Option<bool>) {
        if contacts_state() != MacosPermissionState::NotDetermined
            || !has_contacts_usage_description()
        {
            return (false, None);
        }
        let Some(cls) = AnyClass::get(c"CNContactStore") else {
            return (false, None);
        };
        // SAFETY: `+[CNContactStore new]` returns a retained instance (or nil).
        let store: Option<Retained<AnyObject>> = unsafe { msg_send![cls, new] };
        let Some(store) = store else {
            return (false, None);
        };

        let (tx, rx) = mpsc::sync_channel::<bool>(1);
        let tx = Mutex::new(Some(tx));
        let block = RcBlock::new(move |granted: Bool, _err: *mut AnyObject| {
            send_prompt_result(&tx, granted);
        });

        // SAFETY: Selector matches `void (^)(BOOL, NSError *)` completion handler signature.
        unsafe {
            let _: () = msg_send![
                &store,
                requestAccessForEntityType: CN_ENTITY_TYPE_CONTACTS,
                completionHandler: &*block
            ];
        }
        (true, rx.recv_timeout(PROMPT_WAIT_TIMEOUT).ok())
    }

    /// On-demand Microphone authorization prompt. Guarded against missing Info.plist key.
    pub fn prompt_microphone() -> (bool, Option<bool>) {
        if microphone_state() != MacosPermissionState::NotDetermined
            || !has_microphone_usage_description()
        {
            return (false, None);
        }
        let Some(cls) = AnyClass::get(c"AVCaptureDevice") else {
            return (false, None);
        };
        let media_type = NSString::from_str("soun");
        let (tx, rx) = mpsc::sync_channel::<bool>(1);
        let tx = Mutex::new(Some(tx));
        let block = RcBlock::new(move |granted: Bool| {
            send_prompt_result(&tx, granted);
        });

        // SAFETY: Selector matches `void (^)(BOOL)` completion handler signature.
        unsafe {
            let _: () = msg_send![
                cls,
                requestAccessForMediaType: &*media_type,
                completionHandler: &*block
            ];
        }
        (true, rx.recv_timeout(PROMPT_WAIT_TIMEOUT).ok())
    }
}

#[tauri::command]
pub async fn macos_permissions_status() -> Result<MacosPermissionsStatus, String> {
    #[cfg(not(target_os = "macos"))]
    {
        Ok(MacosPermissionsStatus {
            supported: false,
            app_path: None,
            app_name: DEFAULT_APP_NAME.to_string(),
            is_bundled: false,
            permissions: Vec::new(),
        })
    }

    #[cfg(target_os = "macos")]
    {
        let (app_path, app_name, is_bundled) = match std::env::current_exe() {
            Ok(exe) => {
                let (path, name) = resolve_app_bundle_or_exe(&exe);
                let bundled = is_app_bundle_path(&path);
                (Some(path.to_string_lossy().into_owned()), name, bundled)
            }
            Err(_) => (None, DEFAULT_APP_NAME.to_string(), false),
        };

        let reminders_state = resolve_effective_state("reminders", macos::reminders_state());
        let calendars_state = resolve_effective_state("calendars", macos::calendars_state());
        let contacts_state = resolve_effective_state("contacts", macos::contacts_state());
        let microphone_state = resolve_effective_state("microphone", macos::microphone_state());

        let permissions = vec![
            MacosPermissionEntry {
                id: "accessibility".to_string(),
                state: macos::accessibility_state(),
                can_prompt: false,
            },
            MacosPermissionEntry {
                id: "screenRecording".to_string(),
                state: macos::screen_recording_state(),
                can_prompt: false,
            },
            MacosPermissionEntry {
                id: "fullDiskAccess".to_string(),
                state: macos::full_disk_access_state(),
                can_prompt: false,
            },
            MacosPermissionEntry {
                id: "localNetwork".to_string(),
                state: MacosPermissionState::Unknown,
                can_prompt: false,
            },
            MacosPermissionEntry {
                id: "developerTools".to_string(),
                state: MacosPermissionState::Unknown,
                can_prompt: false,
            },
            MacosPermissionEntry {
                id: "reminders".to_string(),
                state: reminders_state,
                can_prompt: reminders_state == MacosPermissionState::NotDetermined
                    && macos::has_reminders_usage_description(),
            },
            MacosPermissionEntry {
                id: "calendars".to_string(),
                state: calendars_state,
                can_prompt: calendars_state == MacosPermissionState::NotDetermined
                    && macos::has_calendars_usage_description(),
            },
            MacosPermissionEntry {
                id: "automation".to_string(),
                state: MacosPermissionState::Unknown,
                can_prompt: false,
            },
            MacosPermissionEntry {
                id: "contacts".to_string(),
                state: contacts_state,
                can_prompt: contacts_state == MacosPermissionState::NotDetermined
                    && macos::has_contacts_usage_description(),
            },
            MacosPermissionEntry {
                id: "microphone".to_string(),
                state: microphone_state,
                can_prompt: microphone_state == MacosPermissionState::NotDetermined
                    && macos::has_microphone_usage_description(),
            },
            MacosPermissionEntry {
                id: "filesAndFolders".to_string(),
                state: MacosPermissionState::Unknown,
                can_prompt: false,
            },
        ];

        Ok(MacosPermissionsStatus {
            supported: true,
            app_path,
            app_name,
            is_bundled,
            permissions,
        })
    }
}

#[tauri::command]
pub async fn macos_open_permission_pane(
    permission_id: String,
    prompt: Option<bool>,
) -> Result<MacosPermissionActionResult, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (permission_id, prompt);
        Err("macOS permissions are only available on macOS".to_string())
    }

    #[cfg(target_os = "macos")]
    {
        let url = permission_pane_url(&permission_id)?;
        let mut prompted = false;
        let mut granted = None;

        if prompt == Some(true) {
            match permission_id.as_str() {
                "accessibility" => {
                    macos::prompt_accessibility();
                    return Ok(MacosPermissionActionResult {
                        prompted: true,
                        granted: None,
                        opened_settings: false,
                    });
                }
                "screenRecording" => {
                    prompted = true;
                    macos::prompt_screen_recording();
                }
                "reminders" | "calendars" | "contacts" | "microphone" => {
                    let id = permission_id.clone();
                    let (did_prompt, did_grant) =
                        tokio::task::spawn_blocking(move || match id.as_str() {
                            "reminders" => macos::prompt_reminders(),
                            "calendars" => macos::prompt_calendars(),
                            "contacts" => macos::prompt_contacts(),
                            "microphone" => macos::prompt_microphone(),
                            _ => (false, None),
                        })
                        .await
                        .map_err(|e| format!("permission prompt task failed: {e}"))?;
                    prompted = did_prompt;
                    granted = did_grant;
                    record_session_grant(&permission_id, did_grant);
                    if did_prompt {
                        return Ok(MacosPermissionActionResult {
                            prompted: true,
                            granted: did_grant,
                            opened_settings: false,
                        });
                    }
                }
                _ => {}
            }
        }
        let status = std::process::Command::new("open")
            .arg(url)
            .status()
            .map_err(|e| format!("failed to open System Settings: {e}"))?;
        if !status.success() {
            return Err(format!("open exited with status {status}"));
        }
        Ok(MacosPermissionActionResult {
            prompted,
            granted,
            opened_settings: true,
        })
    }
}

#[tauri::command]
pub async fn macos_reveal_current_app() -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        Err("macOS permissions are only available on macOS".to_string())
    }

    #[cfg(target_os = "macos")]
    {
        let exe = std::env::current_exe()
            .map_err(|e| format!("failed to resolve current executable: {e}"))?;
        let (target, _) = resolve_app_bundle_or_exe(&exe);
        let status = std::process::Command::new("open")
            .arg("-R")
            .arg(&target)
            .status()
            .map_err(|e| format!("failed to reveal app in Finder: {e}"))?;
        if !status.success() {
            return Err(format!("open -R exited with status {status}"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    #[test]
    fn test_permission_pane_url_allowlist() {
        assert_eq!(
            permission_pane_url("accessibility").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        );
        assert_eq!(
            permission_pane_url("screenRecording").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        );
        assert_eq!(
            permission_pane_url("fullDiskAccess").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        );
        assert_eq!(
            permission_pane_url("localNetwork").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork"
        );
        assert_eq!(
            permission_pane_url("developerTools").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_DevTools"
        );
        assert_eq!(
            permission_pane_url("reminders").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders"
        );
        assert_eq!(
            permission_pane_url("calendars").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars"
        );
        assert_eq!(
            permission_pane_url("automation").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"
        );
        assert_eq!(
            permission_pane_url("contacts").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts"
        );
        assert_eq!(
            permission_pane_url("microphone").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
        );
        assert_eq!(
            permission_pane_url("filesAndFolders").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders"
        );
    }

    #[test]
    fn test_permission_pane_url_rejects_unknown() {
        assert!(permission_pane_url("").is_err());
        assert!(permission_pane_url("camera").is_err());
        assert!(permission_pane_url("accessibility&extra=1").is_err());
    }

    #[test]
    fn test_resolve_app_bundle_or_exe() {
        let (path, name) =
            resolve_app_bundle_or_exe(Path::new("/Applications/Vecway.app/Contents/MacOS/vecway"));
        assert_eq!(path, PathBuf::from("/Applications/Vecway.app"));
        assert_eq!(name, "Vecway");
        assert!(is_app_bundle_path(&path));

        let (custom_path, custom_name) = resolve_app_bundle_or_exe(Path::new(
            "/Users/dev/Applications/Vecway Dev.app/Contents/MacOS/vecway",
        ));
        assert_eq!(
            custom_path,
            PathBuf::from("/Users/dev/Applications/Vecway Dev.app")
        );
        assert_eq!(custom_name, "Vecway Dev");
        assert!(is_app_bundle_path(&custom_path));

        let (dev_path, dev_name) =
            resolve_app_bundle_or_exe(Path::new("/Users/dev/Vecway/target/debug/vecway"));
        assert_eq!(
            dev_path,
            PathBuf::from("/Users/dev/Vecway/target/debug/vecway")
        );
        assert_eq!(dev_name, "Vecway");
        assert!(!is_app_bundle_path(&dev_path));
    }

    #[test]
    fn test_classify_fda_probe() {
        assert_eq!(
            classify_fda_probe(Ok(())),
            Some(MacosPermissionState::Granted)
        );
        assert_eq!(
            classify_fda_probe::<()>(Err(io::Error::from(io::ErrorKind::PermissionDenied))),
            Some(MacosPermissionState::Denied)
        );
        assert_eq!(
            classify_fda_probe::<()>(Err(io::Error::from(io::ErrorKind::NotFound))),
            None
        );
    }

    #[test]
    fn test_classify_eventkit_and_tcc_status() {
        assert_eq!(
            classify_eventkit_status(0),
            MacosPermissionState::NotDetermined
        );
        assert_eq!(classify_eventkit_status(1), MacosPermissionState::Denied);
        assert_eq!(classify_eventkit_status(2), MacosPermissionState::Denied);
        assert_eq!(classify_eventkit_status(3), MacosPermissionState::Granted);
        assert_eq!(classify_eventkit_status(4), MacosPermissionState::Granted);
        assert_eq!(classify_eventkit_status(99), MacosPermissionState::Unknown);

        assert_eq!(
            classify_tcc_auth_status(0),
            MacosPermissionState::NotDetermined
        );
        assert_eq!(classify_tcc_auth_status(1), MacosPermissionState::Denied);
        assert_eq!(classify_tcc_auth_status(2), MacosPermissionState::Denied);
        assert_eq!(classify_tcc_auth_status(3), MacosPermissionState::Granted);
        assert_eq!(classify_tcc_auth_status(4), MacosPermissionState::Unknown);
    }

    #[test]
    fn test_macos_bundle_plist_and_entitlements_cover_host_capabilities() {
        let info_plist = include_str!("../../Info.plist");
        for key in [
            "NSAppleEventsUsageDescription",
            "NSAudioCaptureUsageDescription",
            "NSBluetoothAlwaysUsageDescription",
            "NSCalendarsFullAccessUsageDescription",
            "NSCalendarsUsageDescription",
            "NSCalendarsWriteOnlyAccessUsageDescription",
            "NSCameraUsageDescription",
            "NSContactsUsageDescription",
            "NSDesktopFolderUsageDescription",
            "NSDocumentsFolderUsageDescription",
            "NSDownloadsFolderUsageDescription",
            "NSLocalNetworkUsageDescription",
            "NSLocationUsageDescription",
            "NSMicrophoneUsageDescription",
            "NSNetworkVolumesUsageDescription",
            "NSPhotoLibraryAddUsageDescription",
            "NSPhotoLibraryUsageDescription",
            "NSRemindersFullAccessUsageDescription",
            "NSRemindersUsageDescription",
            "NSRemovableVolumesUsageDescription",
            "NSSpeechRecognitionUsageDescription",
            "NSSystemAdministrationUsageDescription",
        ] {
            assert!(
                info_plist.contains(&format!("<key>{key}</key>")),
                "Info.plist is missing privacy usage description key: {key}"
            );
        }

        let entitlements = include_str!("../../Entitlements.plist");
        for key in [
            "com.apple.security.automation.apple-events",
            "com.apple.security.device.audio-input",
            "com.apple.security.device.camera",
            "com.apple.security.personal-information.addressbook",
            "com.apple.security.personal-information.calendars",
            "com.apple.security.personal-information.location",
            "com.apple.security.personal-information.photos-library",
        ] {
            assert!(
                entitlements.contains(&format!("<key>{key}</key>")),
                "Entitlements.plist is missing Hardened Runtime entitlement: {key}"
            );
        }
        assert!(
            !entitlements.contains("com.apple.security.app-sandbox"),
            "Entitlements.plist must not enable App Sandbox for a terminal/agent host"
        );
    }

    #[test]
    fn test_resolve_effective_state_overrides_cached_not_determined() {
        let mut granted = std::collections::HashSet::new();
        granted.insert("reminders".to_string());

        assert_eq!(
            resolve_effective_state_with_set(
                "reminders",
                MacosPermissionState::NotDetermined,
                &granted
            ),
            MacosPermissionState::Granted
        );
        // Real system Denied/Granted still takes precedence over session cache.
        assert_eq!(
            resolve_effective_state_with_set("reminders", MacosPermissionState::Denied, &granted),
            MacosPermissionState::Denied
        );
        assert_eq!(
            resolve_effective_state_with_set(
                "calendars",
                MacosPermissionState::NotDetermined,
                &granted
            ),
            MacosPermissionState::NotDetermined
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_silent_status_queries_do_not_panic() {
        // Verifies silent status checks work safely even in an unpackaged test binary
        // without Info.plist and never abort via TCC.
        let _ = macos::reminders_state();
        let _ = macos::calendars_state();
        let _ = macos::contacts_state();
        let _ = macos::microphone_state();
    }
}
