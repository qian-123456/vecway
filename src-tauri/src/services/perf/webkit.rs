//! Read-only, best-effort WebKit SPI. Only used when process ownership alone
//! cannot distinguish this window's launchd helpers. No Objective-C objects or
//! cached PIDs escape the main-thread callback.

use std::sync::mpsc;
use std::time::Duration;

use objc2::encode::EncodeReturn;
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{AnyObject, Bool, Sel};
use objc2::{msg_send, sel};

use super::WebKitPids;

/// Called on the blocking collector thread, never the main thread. A closing
/// webview may drop the callback, or the event loop may be busy.
pub(super) fn lookup(webview: &tauri::Webview) -> WebKitPids {
    let (tx, rx) = mpsc::channel();
    let dispatched = webview.with_webview(move |platform| {
        let pids = autoreleasepool(|_| {
            // SAFETY: on macOS Tauri lends this WKWebView for the duration of
            // the callback, dispatched on its owning main thread.
            let view = unsafe { platform.inner().cast::<AnyObject>().as_ref() };
            view.map(read_pids).unwrap_or_default()
        });
        let _ = tx.send(pids);
    });
    if dispatched.is_err() {
        return WebKitPids::default();
    }
    rx.recv_timeout(Duration::from_millis(250))
        .unwrap_or_default()
}

fn supports<R: EncodeReturn>(object: &AnyObject, selector: Sel) -> bool {
    // SAFETY: NSObject query; additionally verify the private method's ABI in
    // release builds in case WebKit changes a selector's signature.
    let responds: Bool = unsafe { msg_send![object, respondsToSelector: selector] };
    responds.as_bool() && object.class().verify_sel::<(), R>(selector).is_ok()
}

fn read_pids(view: &AnyObject) -> WebKitPids {
    // SAFETY: both WKWebView getters read the current process (or 0) without
    // creating one. Guard the selectors and their pid_t return types first.
    let web = supports::<libc::pid_t>(view, sel!(_webProcessIdentifier))
        .then(|| unsafe { msg_send![view, _webProcessIdentifier] });
    let gpu = supports::<libc::pid_t>(view, sel!(_gpuProcessIdentifier))
        .then(|| unsafe { msg_send![view, _gpuProcessIdentifier] });
    WebKitPids {
        web,
        gpu,
        network: network_pid(view),
    }
}

fn network_pid(view: &AnyObject) -> Option<libc::pid_t> {
    // SAFETY: public WKWebView.configuration and WKWebViewConfiguration.
    // websiteDataStore getters return objects owned by WebKit.
    let configuration: Option<Retained<AnyObject>> = unsafe { msg_send![view, configuration] };
    let configuration = configuration?;
    let store: Option<Retained<AnyObject>> =
        unsafe { msg_send![&*configuration, websiteDataStore] };
    let store = store?;
    if !supports::<Bool>(&store, sel!(_networkProcessExists))
        || !supports::<libc::pid_t>(&store, sel!(_networkProcessIdentifier))
    {
        return None;
    }
    // SAFETY: verified above. WKWebsiteDataStore's identifier calls
    // networkProcess(), which can launch a service; _networkProcessExists
    // checks networkProcessIfExists(). Keep the two reads on the same turn.
    let exists: Bool = unsafe { msg_send![&*store, _networkProcessExists] };
    exists
        .as_bool()
        .then(|| unsafe { msg_send![&*store, _networkProcessIdentifier] })
}
