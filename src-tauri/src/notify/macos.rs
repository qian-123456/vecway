use std::cell::OnceCell;
use std::ptr::NonNull;
use std::time::Duration;

use block2::{DynBlock, RcBlock};
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_foundation::{ns_string, NSArray, NSBundle, NSDictionary, NSError, NSSet, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNErrorCode, UNErrorDomain,
    UNMutableNotificationContent, UNNotification, UNNotificationAction,
    UNNotificationActionOptions, UNNotificationCategory, UNNotificationCategoryOptions,
    UNNotificationContent, UNNotificationDefaultActionIdentifier,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use parking_lot::Mutex;
use tauri::{Emitter as _, Manager as _};
use tokio::sync::oneshot;

use super::commands::{NotifyAuthStatus, NotifyTestError};

const AUTHORIZATION_TIMEOUT: Duration = Duration::from_secs(120);
const SUBMISSION_TIMEOUT: Duration = Duration::from_secs(5);
const SESSION_CATEGORY: &str = "vecway.session";
const SESSION_KEY: &str = "vecway.sessionId";
const OPEN_SESSION: &str = "vecway.open-session";

define_class!(
    // SAFETY: NSObject permits subclassing without any additional requirements.
    #[unsafe(super(NSObject))]
    #[name = "VecwayNotificationDelegate"]
    #[ivars = tauri::AppHandle]
    struct NotificationDelegate;

    // SAFETY: NSObject provides the NSObjectProtocol implementation.
    unsafe impl NSObjectProtocol for NotificationDelegate {}

    // SAFETY: Both methods match the protocol and invoke their completion handlers exactly once.
    unsafe impl UNUserNotificationCenterDelegate for NotificationDelegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            notification: &UNNotification,
            completion: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            completion.call((presentation_options(&notification.request().content()),));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion: &DynBlock<dyn Fn()>,
        ) {
            let content = response.notification().request().content();
            if let Some(target) = session_target(&response.actionIdentifier(), &content) {
                open_session(self.ivars(), target);
            }
            completion.call(());
        }
    }
);

fn presentation_options(content: &UNNotificationContent) -> UNNotificationPresentationOptions {
    let mut options =
        UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List;
    if content.sound().is_some() {
        options |= UNNotificationPresentationOptions::Sound;
    }
    options
}

fn session_target(action: &NSString, content: &UNNotificationContent) -> Option<String> {
    // SAFETY: This immutable identifier is provided by UserNotifications.
    if !action.isEqualToString(unsafe { UNNotificationDefaultActionIdentifier })
        && !action.isEqualToString(ns_string!(OPEN_SESSION))
    {
        return None;
    }
    let value = content.userInfo().objectForKey(ns_string!(SESSION_KEY))?;
    let id = value.downcast_ref::<NSString>()?;
    (!id.is_empty()).then(|| id.to_string())
}

fn open_session(app: &tauri::AppHandle, session_id: String) {
    // The delegate may run before the webview subscribes, or during a reload.
    let state = app.state::<crate::state::AppState>();
    *state.notification_session_target.lock() = Some(session_id);
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        let _ = handle.emit("notification:session-clicked", ());
    }) {
        tracing::warn!(?error, "could not present notification target");
    }
}

thread_local! {
    // Installed on the main thread during Tauri setup. The center's delegate property is weak.
    static DELEGATE: OnceCell<Retained<NotificationDelegate>> = const { OnceCell::new() };
}

pub(super) fn install_delegate(app: &tauri::AppHandle) {
    let Ok(center) = center() else { return };
    DELEGATE.with(|slot| {
        slot.get_or_init(|| {
            let delegate = NotificationDelegate::alloc().set_ivars(app.clone());
            // SAFETY: NSObject's init initializes the superclass after our ivars are set.
            let delegate: Retained<NotificationDelegate> =
                unsafe { msg_send![super(delegate), init] };
            center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            let open = UNNotificationAction::actionWithIdentifier_title_options(
                ns_string!(OPEN_SESSION),
                ns_string!("打开会话"),
                UNNotificationActionOptions::Foreground,
            );
            let category =
                UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
                    ns_string!(SESSION_CATEGORY),
                    &NSArray::from_retained_slice(&[open]),
                    &NSArray::new(),
                    UNNotificationCategoryOptions::empty(),
                );
            center.setNotificationCategories(&NSSet::setWithObject(&*category));
            delegate
        });
    });
}

pub(crate) async fn deliver(
    title: &str,
    body: &str,
    sound: bool,
    session_id: Option<&str>,
) -> Result<(), NotifyTestError> {
    // macOS prompts only on the first request. Later callbacks reflect the current system choice.
    let authorization = autoreleasepool(|_| request_authorization())?;
    wait_for(authorization, AUTHORIZATION_TIMEOUT, "authorization").await?;

    let submission = autoreleasepool(|_| submit(title, body, sound, session_id))?;
    wait_for(submission, SUBMISSION_TIMEOUT, "submission").await
}

/// Non-prompting delivery for headless background processes: check existing authorization
/// without triggering a system dialog (which would stall unattended runs until timeout).
pub(crate) async fn deliver_if_authorized(
    title: &str,
    body: &str,
    sound: bool,
) -> Result<(), NotifyTestError> {
    let authorization = autoreleasepool(|_| query_authorization_status())?;
    let status = wait_for(authorization, SUBMISSION_TIMEOUT, "authorization check").await?;
    if !is_authorized_status(status) {
        return Err(NotifyTestError::Denied);
    }

    let submission = autoreleasepool(|_| submit(title, body, sound, None))?;
    wait_for(submission, SUBMISSION_TIMEOUT, "submission").await
}

pub(crate) async fn authorization_status() -> Result<NotifyAuthStatus, String> {
    let rx = match autoreleasepool(|_| query_authorization_status()) {
        Ok(rx) => rx,
        Err(NotifyTestError::Unbundled) => return Ok(NotifyAuthStatus::Unbundled),
        Err(NotifyTestError::Denied) => return Ok(NotifyAuthStatus::Denied),
        Err(NotifyTestError::System { detail }) => return Err(detail),
    };
    match wait_for(rx, SUBMISSION_TIMEOUT, "authorization check").await {
        Ok(status) => Ok(map_authorization_status(status)),
        Err(NotifyTestError::Unbundled) => Ok(NotifyAuthStatus::Unbundled),
        Err(NotifyTestError::Denied) => Ok(NotifyAuthStatus::Denied),
        Err(NotifyTestError::System { detail }) => Err(detail),
    }
}

pub(crate) fn system_settings_url() -> String {
    const BASE: &str = "x-apple.systempreferences:com.apple.Notifications-Settings.extension";
    autoreleasepool(|_| {
        let bundle = NSBundle::mainBundle();
        match bundle.bundleIdentifier() {
            Some(id) if !id.is_empty() => format!("{BASE}?id={id}"),
            _ => BASE.to_string(),
        }
    })
}

pub(crate) fn open_system_settings() -> Result<(), String> {
    let url = system_settings_url();
    let status = std::process::Command::new("open")
        .arg(&url)
        .status()
        .map_err(|e| format!("Failed to launch System Settings: {e}"))?;
    if !status.success() {
        return Err(format!("open exited with status {status}"));
    }
    Ok(())
}

fn map_authorization_status(status: UNAuthorizationStatus) -> NotifyAuthStatus {
    match status {
        UNAuthorizationStatus::Authorized
        | UNAuthorizationStatus::Provisional
        | UNAuthorizationStatus::Ephemeral => NotifyAuthStatus::Authorized,
        UNAuthorizationStatus::NotDetermined => NotifyAuthStatus::NotDetermined,
        _ => NotifyAuthStatus::Denied,
    }
}

fn is_authorized_status(status: UNAuthorizationStatus) -> bool {
    map_authorization_status(status) == NotifyAuthStatus::Authorized
}

fn center() -> Result<Retained<UNUserNotificationCenter>, NotifyTestError> {
    let bundle = NSBundle::mainBundle();
    // A bare development executable has no app identity; currentNotificationCenter can raise
    // an Objective-C exception in that process. Do not send under another app's identity.
    if !bundle.bundlePath().hasSuffix(ns_string!(".app"))
        || !bundle.bundleIdentifier().is_some_and(|id| !id.is_empty())
    {
        return Err(NotifyTestError::Unbundled);
    }
    Ok(UNUserNotificationCenter::currentNotificationCenter())
}

type NotificationResult = Result<(), NotifyTestError>;

fn query_authorization_status(
) -> Result<oneshot::Receiver<Result<UNAuthorizationStatus, NotifyTestError>>, NotifyTestError> {
    let center = center()?;
    let (tx, rx) = oneshot::channel();
    let tx = Mutex::new(Some(tx));
    let completion = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
        if let Some(tx) = tx.lock().take() {
            // SAFETY: `settings` is a valid non-null system object for the duration of this callback.
            let status = unsafe { settings.as_ref().authorizationStatus() };
            let _ = tx.send(Ok(status));
        }
    });
    center.getNotificationSettingsWithCompletionHandler(&completion);
    Ok(rx)
}

// Build and drop Objective-C values in the synchronous helpers, not across a Tokio await.
fn request_authorization() -> Result<oneshot::Receiver<NotificationResult>, NotifyTestError> {
    let center = center()?;
    let (tx, rx) = oneshot::channel();
    let tx = Mutex::new(Some(tx));
    let completion = RcBlock::new(move |granted: Bool, error: *mut NSError| {
        if let Some(tx) = tx.lock().take() {
            // SAFETY: A non-null NSError belongs to the system and is valid during this callback.
            let result = match unsafe { error.as_ref() } {
                Some(error) => Err(map_error(error)),
                None if granted.as_bool() => Ok(()),
                None => Err(NotifyTestError::Denied),
            };
            let _ = tx.send(result);
        }
    });
    center.requestAuthorizationWithOptions_completionHandler(
        UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
        &completion,
    );
    Ok(rx)
}

fn notification_content(
    title: &str,
    body: &str,
    sound: bool,
    session_id: Option<&str>,
) -> Retained<UNMutableNotificationContent> {
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(title));
    content.setBody(&NSString::from_str(body));
    if sound {
        content.setSound(Some(&UNNotificationSound::defaultSound()));
    }
    if let Some(session_id) = session_id.filter(|id| !id.is_empty()) {
        content.setCategoryIdentifier(ns_string!(SESSION_CATEGORY));
        // SAFETY: Both the NSCopying key and value are NSStrings, valid property-list types.
        unsafe {
            let info = NSDictionary::<AnyObject, AnyObject>::dictionaryWithObject_forKey(
                &NSString::from_str(session_id),
                ProtocolObject::from_ref(ns_string!(SESSION_KEY)),
            );
            content.setUserInfo(&info);
        }
    }
    content
}

fn submit(
    title: &str,
    body: &str,
    sound: bool,
    session_id: Option<&str>,
) -> Result<oneshot::Receiver<NotificationResult>, NotifyTestError> {
    let center = center()?;
    let content = notification_content(title, body, sound, session_id);
    let mut uuid_buffer = uuid::Uuid::encode_buffer();
    let id = uuid::Uuid::new_v4()
        .hyphenated()
        .encode_lower(&mut uuid_buffer);
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
        &NSString::from_str(id),
        &content,
        None,
    );
    let (tx, rx) = oneshot::channel();
    let tx = Mutex::new(Some(tx));
    let completion = RcBlock::new(move |error: *mut NSError| {
        if let Some(tx) = tx.lock().take() {
            // SAFETY: A non-null NSError belongs to the system and is valid during this callback.
            let result = unsafe { error.as_ref() }.map_or(Ok(()), |error| Err(map_error(error)));
            let _ = tx.send(result);
        }
    });
    center.addNotificationRequest_withCompletionHandler(&request, Some(&completion));
    Ok(rx)
}

fn map_error(error: &NSError) -> NotifyTestError {
    // SAFETY: UNErrorDomain is an immutable framework constant.
    let domain = unsafe { UNErrorDomain };
    if error.code() == UNErrorCode::NotificationsNotAllowed.0
        && domain.is_some_and(|domain| error.domain().isEqualToString(domain))
    {
        return NotifyTestError::Denied;
    }
    NotifyTestError::System {
        detail: error.localizedDescription().to_string(),
    }
}

async fn wait_for<T>(
    rx: oneshot::Receiver<Result<T, NotifyTestError>>,
    timeout: Duration,
    operation: &str,
) -> Result<T, NotifyTestError> {
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(NotifyTestError::System {
            detail: format!("Notification {operation} callback was dropped"),
        }),
        Err(_) => Err(NotifyTestError::System {
            detail: format!("Notification {operation} timed out"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_content_routes_only_open_actions_and_respects_sound() {
        use objc2_user_notifications::UNNotificationDismissActionIdentifier;

        // SAFETY: Both identifiers are immutable UserNotifications constants.
        let (open, dismiss) = unsafe {
            (
                UNNotificationDefaultActionIdentifier,
                UNNotificationDismissActionIdentifier,
            )
        };
        let id = "project/会话:42";
        let content = notification_content("Title", "Body", true, Some(id));
        assert!(content.sound().is_some());
        assert!(presentation_options(&content).contains(UNNotificationPresentationOptions::Sound));
        assert_eq!(session_target(open, &content).as_deref(), Some(id));
        assert_eq!(
            session_target(ns_string!(OPEN_SESSION), &content).as_deref(),
            Some(id)
        );
        assert_eq!(session_target(dismiss, &content), None);
        assert_eq!(session_target(ns_string!("other"), &content), None);

        let silent = notification_content("Title", "Body", false, Some(id));
        assert!(silent.sound().is_none());
        assert!(!presentation_options(&silent).contains(UNNotificationPresentationOptions::Sound));
        assert_eq!(session_target(open, &silent).as_deref(), Some(id));

        let generic = notification_content("Title", "Body", true, None);
        assert_eq!(session_target(open, &generic), None);
        assert!(generic.categoryIdentifier().is_empty());
    }

    #[test]
    fn authorization_status_allows_only_granted_states() {
        assert!(is_authorized_status(UNAuthorizationStatus::Authorized));
        assert!(is_authorized_status(UNAuthorizationStatus::Provisional));
        assert!(is_authorized_status(UNAuthorizationStatus::Ephemeral));
        assert!(!is_authorized_status(UNAuthorizationStatus::NotDetermined));
        assert!(!is_authorized_status(UNAuthorizationStatus::Denied));
    }

    #[test]
    fn map_authorization_status_covers_all_variants() {
        assert_eq!(
            map_authorization_status(UNAuthorizationStatus::Authorized),
            NotifyAuthStatus::Authorized
        );
        assert_eq!(
            map_authorization_status(UNAuthorizationStatus::Provisional),
            NotifyAuthStatus::Authorized
        );
        assert_eq!(
            map_authorization_status(UNAuthorizationStatus::Ephemeral),
            NotifyAuthStatus::Authorized
        );
        assert_eq!(
            map_authorization_status(UNAuthorizationStatus::NotDetermined),
            NotifyAuthStatus::NotDetermined
        );
        assert_eq!(
            map_authorization_status(UNAuthorizationStatus::Denied),
            NotifyAuthStatus::Denied
        );
    }
}
