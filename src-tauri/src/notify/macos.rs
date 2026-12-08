use std::cell::OnceCell;
use std::ptr::NonNull;
use std::time::Duration;

use block2::{DynBlock, RcBlock};
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AllocAnyThread};
use objc2_foundation::{ns_string, NSBundle, NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNErrorCode, UNErrorDomain,
    UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions,
    UNNotificationRequest, UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use parking_lot::Mutex;
use tokio::sync::oneshot;

use super::commands::{NotifyAuthStatus, NotifyTestError};

const AUTHORIZATION_TIMEOUT: Duration = Duration::from_secs(120);
const SUBMISSION_TIMEOUT: Duration = Duration::from_secs(5);

define_class!(
    // SAFETY: NSObject permits subclassing without any additional requirements.
    #[unsafe(super(NSObject))]
    #[name = "VecwayNotificationDelegate"]
    struct NotificationDelegate;

    // SAFETY: NSObject provides the NSObjectProtocol implementation.
    unsafe impl NSObjectProtocol for NotificationDelegate {}

    // SAFETY: The method matches the protocol signature and calls the completion handler once.
    unsafe impl UNUserNotificationCenterDelegate for NotificationDelegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            notification: &UNNotification,
            completion: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            let mut options =
                UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List;
            if notification.request().content().sound().is_some() {
                options |= UNNotificationPresentationOptions::Sound;
            }
            completion.call((options,));
        }
    }
);

thread_local! {
    // Installed on the main thread during Tauri setup. The center's delegate property is weak.
    static DELEGATE: OnceCell<Retained<NotificationDelegate>> = const { OnceCell::new() };
}

pub(super) fn install_foreground_delegate() {
    let Ok(center) = center() else { return };
    DELEGATE.with(|slot| {
        slot.get_or_init(|| {
            let delegate = NotificationDelegate::alloc().set_ivars(());
            // SAFETY: NSObject's init initializes the superclass after our ivars are set.
            let delegate: Retained<NotificationDelegate> =
                unsafe { msg_send![super(delegate), init] };
            center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            delegate
        });
    });
}

pub(crate) async fn deliver(title: &str, body: &str, sound: bool) -> Result<(), NotifyTestError> {
    // macOS prompts only on the first request. Later callbacks reflect the current system choice.
    let authorization = autoreleasepool(|_| request_authorization())?;
    wait_for(authorization, AUTHORIZATION_TIMEOUT, "authorization").await?;

    let submission = autoreleasepool(|_| submit(title, body, sound))?;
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

    let submission = autoreleasepool(|_| submit(title, body, sound))?;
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

fn submit(
    title: &str,
    body: &str,
    sound: bool,
) -> Result<oneshot::Receiver<NotificationResult>, NotifyTestError> {
    let center = center()?;
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(title));
    content.setBody(&NSString::from_str(body));
    if sound {
        content.setSound(Some(&UNNotificationSound::defaultSound()));
    }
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
