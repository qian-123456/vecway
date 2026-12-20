//! axum router for the mobile web app: pairing, cookie/Bearer auth, JSON API, SSE.

use std::collections::HashMap;
use std::convert::Infallible;
use std::io::Write as _;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, HttpBody as _};
use axum::extract::{Form, FromRequest, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::stream::{self, Stream, StreamExt as _};
use hyper::body::Incoming;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use hyper_util::service::TowerToHyperService;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, watch, Semaphore};
use tower::ServiceExt as _;

use super::auth;
use super::backend::Backend;
use crate::contracts::{PendingKind, SessionMeta, SessionStatus};
use crate::state::AppEvent;

pub struct Ctx<B> {
    pub backend: B,
    pub db: Arc<parking_lot::Mutex<rusqlite::Connection>>,
    /// Flips to true on server stop; ends SSE streams.
    pub shutdown: watch::Receiver<bool>,
}

#[derive(Debug)]
pub struct ApiError(pub StatusCode, pub String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

fn bad_gateway(e: String) -> ApiError {
    ApiError(StatusCode::BAD_GATEWAY, e)
}

type ApiResult<T> = Result<Json<T>, ApiError>;

/// Cap on concurrent SSE streams per router/listener, strictly below
/// `MAX_CONNECTIONS` so normal HTTP API and pairing requests always retain
/// reserved connection slots.
const MAX_SSE_CONNECTIONS: usize = 32;
/// Max simultaneous SSE streams a single paired device may hold open.
const MAX_SSE_PER_DEVICE: usize = 5;

/// Reserves listener connection capacity for non-SSE HTTP/pairing requests
/// and bounds per-device concurrent SSE streams.
struct SseLimiter {
    global: Arc<Semaphore>,
    per_device: parking_lot::Mutex<HashMap<String, usize>>,
    max_per_device: usize,
}

struct SseSlot {
    _global_permit: tokio::sync::OwnedSemaphorePermit,
    limiter: Arc<SseLimiter>,
    token_hash: String,
}

impl SseLimiter {
    fn new(max_total: usize, max_per_device: usize) -> Self {
        Self {
            global: Arc::new(Semaphore::new(max_total)),
            per_device: parking_lot::Mutex::new(HashMap::new()),
            max_per_device,
        }
    }

    fn try_acquire(self: &Arc<Self>, token_hash: String) -> Result<SseSlot, ApiError> {
        let permit = self.global.clone().try_acquire_owned().map_err(|_| {
            ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "实时事件流已达上限，请稍后重试".into(),
            )
        })?;
        {
            let mut map = self.per_device.lock();
            let count = map.entry(token_hash.clone()).or_insert(0);
            if *count >= self.max_per_device {
                return Err(ApiError(
                    StatusCode::TOO_MANY_REQUESTS,
                    "当前设备打开的实时连接过多，请关闭多余标签页后重试".into(),
                ));
            }
            *count += 1;
        }
        Ok(SseSlot {
            _global_permit: permit,
            limiter: Arc::clone(self),
            token_hash,
        })
    }
}

impl Drop for SseSlot {
    fn drop(&mut self) {
        let mut map = self.limiter.per_device.lock();
        if let Some(count) = map.get_mut(&self.token_hash) {
            *count -= 1;
            if *count == 0 {
                map.remove(&self.token_hash);
            }
        }
    }
}
pub fn router<B: Backend>(ctx: Arc<Ctx<B>>) -> Router {
    let sse_limiter = Arc::new(SseLimiter::new(MAX_SSE_CONNECTIONS, MAX_SSE_PER_DEVICE));
    let api = Router::new()
        .route("/sessions", get(sessions::<B>))
        .route("/todos", get(todos::<B>))
        .route("/todos/{id}/act", post(todo_act::<B>))
        .route("/sessions/{id}/pending-ui", get(pending_ui::<B>))
        .route("/sessions/{id}/ui-respond", post(ui_respond::<B>))
        .route("/sessions/{id}/prompt", post(prompt::<B>))
        .route("/sessions/{id}/resume", post(resume::<B>))
        .route("/sessions/{id}/last", get(last::<B>))
        .route("/sessions/{id}/transcript", get(transcript::<B>))
        .route("/events", get(events::<B>))
        .route("/device/name", post(rename_device::<B>))
        .route("/device", get(current_device::<B>))
        .merge(super::api::routes::<B>())
        .layer(axum::Extension(sse_limiter))
        .route_layer(middleware::from_fn_with_state(
            ctx.clone(),
            require_auth::<B>,
        ))
        // The rescue route has its own stricter authentication boundary.
        .route(
            "/lid",
            post(lid_control::<B>).layer(axum::extract::DefaultBodyLimit::max(1024)),
        );
    Router::new()
        .route("/", get(index))
        .route("/pair", get(pair_page).post(pair::<B>))
        .route("/static/{*path}", get(static_asset))
        .route("/sw.js", get(service_worker))
        .nest("/api", api)
        .with_state(ctx)
        .layer(middleware::from_fn(gzip_middleware))
}

/// Minimum payload size in bytes before applying gzip compression.
const GZIP_MIN_BYTES: usize = 1024;

/// True when `Accept-Encoding` advertises `gzip` with a positive quality value.
fn accepts_gzip(headers: &HeaderMap) -> bool {
    for raw in headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
    {
        for item in raw.split(',') {
            let mut parts = item.split(';');
            let coding = parts.next().map_or("", str::trim);
            if !coding.eq_ignore_ascii_case("gzip") {
                continue;
            }
            let mut allowed = true;
            for param in parts {
                let Some((k, v)) = param.split_once('=') else {
                    continue;
                };
                if k.trim().eq_ignore_ascii_case("q")
                    && !v.trim().parse::<f32>().is_ok_and(|q| q > 0.0)
                {
                    allowed = false;
                    break;
                }
            }
            if allowed {
                return true;
            }
        }
    }
    false
}

/// True for finite text/JSON/JS/CSS/SVG/manifest payloads; explicitly excludes SSE.
fn is_compressible_content_type(headers: &HeaderMap) -> bool {
    let Some(ct) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let mime = ct.split(';').next().map_or("", str::trim);
    if mime.eq_ignore_ascii_case("text/event-stream") {
        return false;
    }
    mime.eq_ignore_ascii_case("text/html")
        || mime.eq_ignore_ascii_case("text/css")
        || mime.eq_ignore_ascii_case("text/javascript")
        || mime.eq_ignore_ascii_case("application/javascript")
        || mime.eq_ignore_ascii_case("application/json")
        || mime.eq_ignore_ascii_case("image/svg+xml")
        || mime.eq_ignore_ascii_case("application/manifest+json")
        || mime.eq_ignore_ascii_case("text/plain")
}

fn append_vary_accept_encoding(headers: &mut HeaderMap) {
    let already_present = headers
        .get_all(header::VARY)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(str::trim)
        .any(|token| token == "*" || token.eq_ignore_ascii_case("accept-encoding"));
    if !already_present {
        headers.append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
}

pub(crate) async fn gzip_middleware(req: Request, next: Next) -> Response {
    let client_accepts_gzip = accepts_gzip(req.headers());
    let is_head = req.method() == axum::http::Method::HEAD;
    let mut res = next.run(req).await;

    if !is_compressible_content_type(res.headers()) {
        return res;
    }

    append_vary_accept_encoding(res.headers_mut());

    if is_head || !client_accepts_gzip || res.headers().contains_key(header::CONTENT_ENCODING) {
        return res;
    }

    if res
        .body()
        .size_hint()
        .exact()
        .is_some_and(|n| n < GZIP_MIN_BYTES as u64)
    {
        return res;
    }

    let (mut parts, body) = res.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, usize::MAX).await else {
        return Response::from_parts(parts, Body::empty());
    };
    if bytes.len() < GZIP_MIN_BYTES {
        return Response::from_parts(parts, Body::from(bytes));
    }

    let mut encoder = GzEncoder::new(Vec::with_capacity(bytes.len() / 2), Compression::fast());
    if encoder.write_all(&bytes).is_err() {
        return Response::from_parts(parts, Body::from(bytes));
    }
    let Ok(compressed) = encoder.finish() else {
        return Response::from_parts(parts, Body::from(bytes));
    };

    parts
        .headers
        .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    parts
        .headers
        .insert(header::CONTENT_LENGTH, HeaderValue::from(compressed.len()));
    Response::from_parts(parts, Body::from(compressed))
}

async fn static_asset(Path(path): Path<String>) -> Response {
    super::assets::static_file(&path)
}

async fn index() -> Response {
    super::assets::index()
}

async fn service_worker() -> Response {
    super::assets::service_worker()
}

/// (scheme, authority) of an absolute URL, cutting the authority at the first
/// path/query/fragment separator. `None` when the URL has no scheme.
fn split_scheme_authority(url: &str) -> Option<(&str, &str)> {
    let (scheme, rest) = url.trim().split_once("://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    Some((scheme, rest[..end].trim()))
}

pub(crate) fn split_host_port(authority: &str) -> (&str, Option<&str>) {
    let auth = authority.trim();
    if auth.starts_with('[') {
        if let Some(end) = auth.find(']') {
            let host = &auth[..=end];
            let rest = &auth[end + 1..];
            let port = rest.strip_prefix(':').map(str::trim);
            return (host, port);
        }
    }
    match auth.split_once(':') {
        Some((host, port)) => (host.trim(), Some(port.trim())),
        None => (auth, None),
    }
}

/// Default port for a scheme (https → 443, http → 80).
fn scheme_default_port(scheme: &str) -> Option<u16> {
    match scheme.to_ascii_lowercase().as_str() {
        "https" => Some(443),
        "http" => Some(80),
        _ => None,
    }
}

/// Effective port: the explicit one, or the scheme's default when omitted.
/// An explicit but unparseable port yields `None` (never matches).
fn effective_port(port: Option<&str>, scheme: &str) -> Option<u16> {
    match port {
        Some(p) => p.parse::<u16>().ok(),
        None => scheme_default_port(scheme),
    }
}

/// Exact host+port origin match. A missing port means the scheme's default
/// (https → 443, http → 80), and the scheme itself must match too.
/// Bracket-aware for IPv6 literals.
fn origin_matches(expected_auth: &str, expected_scheme: &str, url: &str) -> bool {
    let Some((scheme, actual_auth)) = split_scheme_authority(url) else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case(expected_scheme) {
        return false;
    }
    let (actual_host, actual_port) = split_host_port(actual_auth);
    let (exp_host, exp_port) = split_host_port(expected_auth);
    actual_host.eq_ignore_ascii_case(exp_host)
        && effective_port(actual_port, scheme) == effective_port(exp_port, expected_scheme)
}

/// True when the request arrived over native TLS or an HTTPS-terminating proxy
/// (`X-Forwarded-Proto: https` or Cloudflare `CF-Visitor: {"scheme":"https"}`).
fn is_https_request(headers: &HeaderMap, is_tls: bool) -> bool {
    if is_tls {
        return true;
    }
    if headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.split(',').next())
        .is_some_and(|p| p.trim().eq_ignore_ascii_case("https"))
    {
        return true;
    }
    headers
        .get("cf-visitor")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|v| v.get("scheme").and_then(|s| s.as_str()).map(str::to_owned))
        .is_some_and(|s| s.eq_ignore_ascii_case("https"))
}

pub(crate) fn verify_csrf(headers: &HeaderMap, is_tls: bool) -> Result<(), ApiError> {
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if site.eq_ignore_ascii_case("cross-site") {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "禁止跨站请求 (CSRF)".into(),
            ));
        }
    }

    // Only the real Host header: `X-Forwarded-Host` is attacker-controlled on a LAN.
    let expected_auth = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    // The expected side's scheme comes from the connection itself, not from a
    // spoofable header: TLS here, or a trusted proxy's forwarded proto.
    let expected_scheme = if is_https_request(headers, is_tls) {
        "https"
    } else {
        "http"
    };
    let untrusted = |what: &str| ApiError(StatusCode::FORBIDDEN, format!("{what} 来源不受信任"));

    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if let Some(exp) = expected_auth {
            if !origin_matches(exp, expected_scheme, origin) {
                return Err(untrusted("Origin"));
            }
        }
    } else if let Some(referer) = headers.get(header::REFERER).and_then(|v| v.to_str().ok()) {
        if let Some(exp) = expected_auth {
            if !origin_matches(exp, expected_scheme, referer) {
                return Err(untrusted("Referer"));
            }
        }
    }
    Ok(())
}

/// Session lookup shared by every id route: real sessions and live drafts.
async fn find_session<B: Backend>(ctx: &Ctx<B>, id: &str) -> Result<SessionMeta, ApiError> {
    super::api::draft::find_session(&ctx.backend, id)
        .await
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "会话不存在".into()))
}

fn validate_id(id: &str) -> Result<(), ApiError> {
    if id.is_empty()
        || id.len() > 128
        || id.contains("..")
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(ApiError(StatusCode::BAD_REQUEST, "非法标识符".into()));
    }
    Ok(())
}

async fn require_auth<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    mut req: Request,
    next: Next,
) -> Response {
    let Some(source) = auth::auth_from_headers(req.headers()) else {
        return ApiError(StatusCode::UNAUTHORIZED, "未配对或已被撤销".into()).into_response();
    };
    let device_id = {
        let db = ctx.db.lock();
        match auth::authenticate(&db, source.token(), chrono::Utc::now()) {
            Some(id) => id,
            None => {
                return ApiError(StatusCode::UNAUTHORIZED, "未配对或已被撤销".into())
                    .into_response()
            }
        }
    };
    // Every state-changing verb (the web app also uses PUT/PATCH/DELETE), not just POST.
    if !matches!(
        *req.method(),
        axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
    ) {
        let bearer_only =
            matches!(source, auth::AuthSource::Bearer(_)) && !auth::has_auth_cookie(req.headers());
        if bearer_only {
            if let Some(site) = req
                .headers()
                .get("sec-fetch-site")
                .and_then(|v| v.to_str().ok())
            {
                if site.eq_ignore_ascii_case("cross-site") {
                    return ApiError(StatusCode::FORBIDDEN, "禁止跨站请求 (CSRF)".into())
                        .into_response();
                }
            }
        } else {
            let is_tls = req.extensions().get::<TlsConnection>().is_some();
            if let Err(err) = verify_csrf(req.headers(), is_tls) {
                return err.into_response();
            }
        }
    }
    req.extensions_mut()
        .insert(auth::Token(source.into_token()));
    super::work::with_origin(device_id, next.run(req)).await
}

#[derive(Deserialize)]
struct PairQuery {
    code: Option<String>,
    name: Option<String>,
    #[serde(default, rename = "returnToken")]
    return_token: bool,
}

/// Link previews and prefetchers may GET this URL, but cannot consume a code.
async fn pair_page(Query(q): Query<PairQuery>) -> Response {
    let Some(code) = q.code.filter(|c| {
        !c.is_empty()
            && c.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }) else {
        return pair_failed_page();
    };
    let body = format!("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>配对</title><h3>连接此设备</h3><form method=post action=/pair><input type=hidden name=code value='{code}'><button type=submit>确认配对</button></form>");
    (
        [
            (header::CACHE_CONTROL, "no-store"),
            // A no-referrer policy makes form POSTs send an opaque/null Origin.
            (header::REFERRER_POLICY, "same-origin"),
        ],
        Html(body),
    )
        .into_response()
}

fn pair_failed_page() -> Response {
    let body = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>\
        <body style='background:#0a0a0a;color:#e5e5e5;font-family:system-ui;padding:2em'>\
        <h3>配对失败</h3><p>配对码无效、已使用或已过期（5 分钟有效）。请在电脑上重新生成二维码。</p></body>";
    (StatusCode::FORBIDDEN, Html(body)).into_response()
}

fn pair_error_response(err: ApiError, json: bool) -> Response {
    if json {
        return err.into_response();
    }
    let body =
        "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>\
        <body style='background:#0a0a0a;color:#e5e5e5;font-family:system-ui;padding:2em'>\
        <h3>配对失败</h3><p>配对请求未通过来源校验。\
        请重新打开电脑上的配对二维码，并在同一页面确认配对。</p></body>";
    (
        err.0,
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::REFERRER_POLICY, "same-origin"),
        ],
        Html(body),
    )
        .into_response()
}
#[derive(Clone, Copy, Debug)]
pub struct TlsConnection;

#[derive(Clone, Copy)]
struct LanPeer {
    peer: SocketAddr,
    local: SocketAddr,
}

impl LanPeer {
    fn is_on_link(self) -> bool {
        let (IpAddr::V4(peer), IpAddr::V4(local)) = (self.peer.ip(), self.local.ip()) else {
            return false;
        };
        if peer.is_loopback() || local.is_loopback() || peer == local {
            return false;
        }
        lan_interface_contains(local, peer)
    }
}

// Only the dedicated LAN TLS listener supplies this metadata. Match the local
// socket against a live broadcast interface, then verify the actual TCP peer
// belongs to its subnet. Proxy headers, private address ranges and interface
// addresses from a VPN alone are not evidence of a LAN connection.
#[cfg(target_os = "macos")]
fn lan_interface_contains(local: Ipv4Addr, peer: Ipv4Addr) -> bool {
    let mut head = std::ptr::null_mut();
    // SAFETY: libc initializes the list on success; all entries are valid until freed.
    unsafe {
        if libc::getifaddrs(&mut head) != 0 || head.is_null() {
            return false;
        }
        let mut found = false;
        let mut current = head;
        while let Some(ifa) = current.as_ref() {
            current = ifa.ifa_next;
            let flags = ifa.ifa_flags as libc::c_int;
            if flags & (libc::IFF_UP | libc::IFF_BROADCAST) != (libc::IFF_UP | libc::IFF_BROADCAST)
                || ifa.ifa_addr.is_null()
                || ifa.ifa_netmask.is_null()
                || i32::from((*ifa.ifa_addr).sa_family) != libc::AF_INET
            {
                continue;
            }
            let addr = &*ifa.ifa_addr.cast::<libc::sockaddr_in>();
            if Ipv4Addr::from(addr.sin_addr.s_addr.to_ne_bytes()) != local {
                continue;
            }
            let mask = &*ifa.ifa_netmask.cast::<libc::sockaddr_in>();
            let mask = u32::from_be(mask.sin_addr.s_addr);
            if mask != 0 && (u32::from(peer) & mask) == (u32::from(local) & mask) {
                found = true;
                break;
            }
        }
        libc::freeifaddrs(head);
        found
    }
}

#[cfg(not(target_os = "macos"))]
fn lan_interface_contains(_local: Ipv4Addr, _peer: Ipv4Addr) -> bool {
    false
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LidRequest {
    action: crate::lid::Action,
}

async fn lid_control<B: Backend>(State(ctx): State<Arc<Ctx<B>>>, req: Request) -> Response {
    let headers = req.headers();
    let Some(auth::AuthSource::Bearer(token)) = auth::auth_from_headers(headers) else {
        return ApiError(StatusCode::UNAUTHORIZED, "需要已配对 App 的令牌".into()).into_response();
    };
    if req.extensions().get::<TlsConnection>().is_none()
        || headers.contains_key(header::COOKIE)
        || headers.contains_key(header::ORIGIN)
        || headers.contains_key("sec-fetch-site")
    {
        return ApiError(
            StatusCode::FORBIDDEN,
            "合盖救援仅允许 App 通过 TLS 访问".into(),
        )
        .into_response();
    }
    if auth::authenticate(&ctx.db.lock(), &token, chrono::Utc::now()).is_none() {
        return ApiError(StatusCode::UNAUTHORIZED, "未配对或已被撤销".into()).into_response();
    }

    let peer = req.extensions().get::<LanPeer>().copied();
    let Json(body) = match Json::<LidRequest>::from_request(req, &ctx).await {
        Ok(body) => body,
        Err(err) => return ApiError(err.status(), err.body_text()).into_response(),
    };
    match crate::lid::remote(body.action, peer.is_some_and(LanPeer::is_on_link)).await {
        Ok(snapshot) => ([(header::CACHE_CONTROL, "no-store")], Json(snapshot)).into_response(),
        Err(err) => bad_gateway(err).into_response(),
    }
}

async fn pair<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    headers: HeaderMap,
    tls_ext: Option<axum::Extension<TlsConnection>>,
    req: Request,
) -> Response {
    let json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|v| v.starts_with("application/json"));
    if let Err(err) = verify_csrf(&headers, tls_ext.is_some()) {
        return pair_error_response(err, json);
    }
    let q = if json {
        match Json::<PairQuery>::from_request(req, &ctx).await {
            Ok(Json(q)) => q,
            Err(err) => return err.into_response(),
        }
    } else {
        match Form::<PairQuery>::from_request(req, &ctx).await {
            Ok(Form(q)) => q,
            Err(err) => return err.into_response(),
        }
    };
    let https = is_https_request(&headers, tls_ext.is_some());
    let return_token = json && q.return_token;
    if return_token && !https {
        return ApiError(
            StatusCode::FORBIDDEN,
            "App 令牌配对仅允许通过 HTTPS/TLS 连接".into(),
        )
        .into_response();
    }
    let pair_invalid = || {
        if return_token {
            ApiError(
                StatusCode::FORBIDDEN,
                "配对码无效、已使用或已过期（5 分钟有效）".into(),
            )
            .into_response()
        } else {
            pair_failed_page()
        }
    };
    let Some(code) = q.code.filter(|c| !c.is_empty()) else {
        return pair_invalid();
    };
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("unknown");
    let ua: String = ua.chars().take(120).collect();
    let name: String = q
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| auth::default_device_name(&ua))
        .chars()
        .take(120)
        .collect();
    let (token, device) = {
        let db = ctx.db.lock();
        let t = match auth::redeem(&db, &code, &name, chrono::Utc::now()) {
            Ok(Some(t)) => {
                if auth::set_user_agent(&db, &t, &ua).is_err() {
                    return pair_invalid();
                }
                t
            }
            _ => return pair_invalid(),
        };
        let device = if return_token {
            match auth::device_for_token(&db, &t) {
                Ok(Some(d)) => Some(d),
                Ok(None) => {
                    return ApiError(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "无法读取新配对设备信息".into(),
                    )
                    .into_response();
                }
                Err(e) => {
                    return ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                        .into_response();
                }
            }
        } else {
            None
        };
        (t, device)
    };
    if return_token {
        return (
            StatusCode::OK,
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({ "token": token, "device": device })),
        )
            .into_response();
    }
    let cookie = format!(
        "{}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000{}",
        auth::COOKIE,
        if https { "; Secure" } else { "" }
    );
    if json {
        (StatusCode::NO_CONTENT, [(header::SET_COOKIE, cookie)]).into_response()
    } else {
        (
            StatusCode::SEE_OTHER,
            [
                (header::SET_COOKIE, cookie),
                (header::LOCATION, "/".to_string()),
            ],
        )
            .into_response()
    }
}

async fn current_device<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    axum::extract::Extension(auth::Token(token)): axum::extract::Extension<auth::Token>,
) -> ApiResult<crate::contracts::MobileDevice> {
    let device = auth::device_for_token(&ctx.db.lock(), &token)
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| ApiError(StatusCode::UNAUTHORIZED, "未配对或已被撤销".into()))?;
    Ok(Json(device))
}

#[derive(Deserialize)]
struct DeviceNameBody {
    name: String,
}

async fn rename_device<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    axum::extract::Extension(auth::Token(token)): axum::extract::Extension<auth::Token>,
    Json(body): Json<DeviceNameBody>,
) -> Result<StatusCode, ApiError> {
    let db = ctx.db.lock();
    let id = auth::device_id_for_token(&db, &token)
        .ok_or_else(|| ApiError(StatusCode::UNAUTHORIZED, "未配对或已被撤销".into()))?;
    auth::rename_device(&db, &id, &body.name)
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSession {
    pub id: String,
    pub label: String,
    pub title: String,
    pub status: SessionStatus,
    pub pending: Option<PendingKind>,
    pub updated_at: String,
    pub cwd: String,
    pub live: bool,
    pub last_assistant: Option<String>,
}

impl From<SessionMeta> for MobileSession {
    fn from(m: SessionMeta) -> Self {
        Self {
            id: m.id,
            label: m.label,
            title: m.title,
            status: m.status,
            pending: m.pending,
            updated_at: m.updated_at,
            cwd: m.cwd,
            live: m.live,
            last_assistant: m.last_assistant,
        }
    }
}

async fn sessions<B: Backend>(State(ctx): State<Arc<Ctx<B>>>) -> Json<Vec<MobileSession>> {
    let mut list: Vec<SessionMeta> = ctx
        .backend
        .sessions()
        .await
        .into_iter()
        .filter(|s| !s.archived)
        .collect();
    list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    list.truncate(200);
    Json(list.into_iter().map(MobileSession::from).collect())
}

async fn todos<B: Backend>(State(ctx): State<Arc<Ctx<B>>>) -> Json<Value> {
    Json(json!(ctx.backend.todos().await))
}

#[derive(Deserialize)]
struct ActBody {
    action: String,
}

async fn todo_act<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Path(id): Path<String>,
    Json(body): Json<ActBody>,
) -> ApiResult<Value> {
    validate_id(&id)?;
    if body.action != "done" && body.action != "ignore" && body.action != "reopen" {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "action 必须是 done、ignore 或 reopen".into(),
        ));
    }
    ctx.backend
        .todo_act(&id, &body.action)
        .await
        .map_err(bad_gateway)?;
    Ok(Json(json!({ "ok": true })))
}

async fn pending_ui<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    validate_id(&id)?;
    let _ = find_session(&ctx, &id).await?;
    if super::api::draft::is_draft(&id) {
        return Ok(Json(json!([])));
    }
    Ok(Json(json!(ctx.backend.pending_ui(&id).await)))
}

#[derive(Deserialize)]
struct RespondBody {
    response: Value,
}

async fn ui_respond<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Path(id): Path<String>,
    Json(body): Json<RespondBody>,
) -> ApiResult<Value> {
    validate_id(&id)?;
    let meta = find_session(&ctx, &id).await?;
    if meta.archived {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "已归档的会话不可操作".into(),
        ));
    }
    let mut response = body.response;
    let Some(obj) = response.as_object_mut() else {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "response 必须是对象".into(),
        ));
    };
    let resp_id = match obj.get("id").and_then(|v| v.as_str()) {
        Some(id_str) if !id_str.is_empty() => id_str.to_string(),
        _ => return Err(ApiError(StatusCode::BAD_REQUEST, "response.id 缺失".into())),
    };
    let pending = if super::api::draft::is_draft(&id) {
        Vec::new()
    } else {
        ctx.backend.pending_ui(&id).await
    };
    let exists = pending
        .iter()
        .any(|p| p.request.get("id").and_then(|v| v.as_str()) == Some(&resp_id));
    if !exists {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "未找到对应的待处理 UI 请求".into(),
        ));
    }
    obj.entry("type")
        .or_insert_with(|| json!("extension_ui_response"));
    ctx.backend
        .ui_respond(&id, response)
        .await
        .map_err(bad_gateway)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct PromptBody {
    text: String,
}

async fn prompt<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Path(id): Path<String>,
    Json(body): Json<PromptBody>,
) -> ApiResult<Value> {
    validate_id(&id)?;
    let meta = find_session(&ctx, &id).await?;
    if meta.archived {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "已归档的会话不可操作".into(),
        ));
    }
    let text = body.text.trim();
    if text.is_empty() {
        return Err(ApiError(StatusCode::BAD_REQUEST, "内容为空".into()));
    }
    if super::api::draft::is_draft(&id) {
        let (real, _) = super::api::chat::send_prompt_ex(&ctx, &id, text, Vec::new(), None).await?;
        return Ok(Json(json!({ "ok": true, "sessionId": real })));
    }
    ctx.backend
        .send_prompt(&id, text)
        .await
        .map_err(bad_gateway)?;
    Ok(Json(json!({ "ok": true })))
}

async fn resume<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    validate_id(&id)?;
    let meta = find_session(&ctx, &id).await?;
    if meta.archived {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "已归档的会话不可操作".into(),
        ));
    }
    if super::api::draft::is_draft(&id) {
        // Nothing to resume: the process starts with the first prompt.
        return Ok(Json(
            json!({ "sessionId": id, "cwd": meta.cwd, "draft": true }),
        ));
    }
    Ok(Json(ctx.backend.resume(&id).await.map_err(bad_gateway)?))
}

async fn last<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    validate_id(&id)?;
    let meta = find_session(&ctx, &id).await?;
    if super::api::draft::is_draft(&id) {
        return Ok(Json(json!({ "text": null })));
    }
    let file = std::path::PathBuf::from(&meta.file);
    let text = tokio::task::spawn_blocking(move || super::last::last_assistant_text(&file))
        .await
        .ok()
        .flatten()
        .or(meta.last_assistant);
    Ok(Json(json!({ "text": text })))
}

#[derive(Deserialize)]
struct TranscriptQuery {
    from: Option<u64>,
    /// `tailId` of the previous page (see `read_page`).
    tail: Option<String>,
    /// Optional tail-window size (clamped to 1..=500); applies only when `from == 0`.
    limit: Option<usize>,
    /// Optional exclusive upper index into visible items for loading older pages.
    before: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptResponse {
    #[serde(flatten)]
    page: crate::contracts::TranscriptPage,
    #[serde(skip_serializing_if = "Option::is_none")]
    has_more: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    oldest_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_items: Option<usize>,
}

/// Cap on tool output / tool arguments sent to the phone; the desktop keeps the full text.
const MOBILE_TOOL_TEXT_CAP: usize = 4000;
const MOBILE_TOOL_DIFF_CAP: usize = 16_000;

fn cap_chars(s: &mut String, max: usize) {
    if let Some((idx, _)) = s.char_indices().nth(max) {
        s.truncate(idx);
        s.push('…');
    }
}

/// Re-link visible items' `parent_id` across dropped hidden entries so the
/// client tree does not break when hidden nodes (`custom_message` with
/// `display: false`, `custom` system-prompt-digest, etc.) are filtered out.
fn relink_hidden_parents(items: &mut [crate::contracts::TranscriptItem]) {
    let hidden_parents: HashMap<String, Option<String>> = items
        .iter()
        .filter(|i| i.hidden && !i.id.is_empty())
        .map(|i| (i.id.clone(), i.parent_id.clone()))
        .collect();
    if hidden_parents.is_empty() {
        return;
    }
    let max_steps = hidden_parents.len();
    for item in items.iter_mut().filter(|i| !i.hidden) {
        let Some(first_parent) = item
            .parent_id
            .as_deref()
            .and_then(|pid| hidden_parents.get(pid))
        else {
            continue;
        };
        let mut next = first_parent.as_deref();
        let mut steps = 1usize;
        while let Some(pid) = next {
            let Some(parent) = hidden_parents.get(pid) else {
                break;
            };
            steps += 1;
            if steps > max_steps {
                next = None;
                break;
            }
            next = parent.as_deref();
        }
        item.parent_id = next.map(str::to_string);
    }
}

/// Normalized transcript page (same shape as the desktop `get_transcript`),
/// with hidden items dropped and bulky tool payloads truncated.
fn trim_mobile_tool_result(r: &mut crate::contracts::ToolResultInfo) {
    cap_chars(&mut r.text, MOBILE_TOOL_TEXT_CAP);
    let mut next_details = serde_json::Map::new();
    if let Some(details) = r.details.as_ref() {
        crate::catalog::transcript::extract_privacy_restored_detail(details, &mut next_details);
        if let Some(diff) = details
            .get("diff")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            let mut owned = diff.to_string();
            cap_chars(&mut owned, MOBILE_TOOL_DIFF_CAP);
            next_details.insert("diff".into(), Value::String(owned));
        }
        let has_draft_id = details
            .get("draftId")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if r.tool_name == "vecway_automation" || has_draft_id {
            let mut auto = serde_json::Map::new();
            crate::catalog::transcript::extract_automation_details(details, &mut auto);
            for (key, val) in auto {
                if let Some(s) = val.as_str() {
                    let mut owned = s.to_string();
                    cap_chars(&mut owned, 256);
                    next_details.insert(key, Value::String(owned));
                }
            }
        }
    }
    r.details = (!next_details.is_empty()).then_some(Value::Object(next_details));
}
async fn transcript<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Path(id): Path<String>,
    Query(q): Query<TranscriptQuery>,
) -> ApiResult<TranscriptResponse> {
    validate_id(&id)?;
    let meta = find_session(&ctx, &id).await?;
    let file = std::path::PathBuf::from(&meta.file);
    let from = q.from.unwrap_or(0);
    let tail = q.tail;
    let sid = id.clone();
    let page = tokio::task::spawn_blocking(move || {
        if !file.exists() {
            return Ok(crate::contracts::TranscriptPage {
                session_id: sid,
                ..Default::default()
            });
        }
        crate::catalog::transcript::read_page_full(&file, &sid, from, tail.as_deref())
    })
    .await
    .map_err(|e| bad_gateway(e.to_string()))?
    .map_err(|e| bad_gateway(format!("读取记录失败: {e}")))?;
    let mut page = page;
    relink_hidden_parents(&mut page.items);
    page.items.retain(|i| !i.hidden);
    let (has_more, oldest_index, total_items) = match (from, q.limit) {
        (0, Some(raw_limit)) => {
            let limit = raw_limit.clamp(1, 500);
            let total = page.items.len();
            let end = q.before.map_or(total, |b| b.min(total));
            let start = end.saturating_sub(limit);
            page.items.truncate(end);
            if start > 0 {
                page.items.drain(..start);
            }
            (Some(start > 0), Some(start), Some(total))
        }
        _ => (None, None, None),
    };

    for item in &mut page.items {
        if let Some(r) = item.tool_result.as_mut() {
            trim_mobile_tool_result(r);
        }
        for c in &mut item.tool_calls {
            let mut s = c.args.to_string();
            if s.chars().count() > MOBILE_TOOL_TEXT_CAP {
                cap_chars(&mut s, MOBILE_TOOL_TEXT_CAP);
                c.args = Value::String(s);
            }
        }
        // usage/duration/ttft/completedAt are kept: the phone renders the same
        // per-request stats line as the desktop.
    }
    Ok(Json(TranscriptResponse {
        page,
        has_more,
        oldest_index,
        total_items,
    }))
}

/// Frame types the phone page renders (omp wire events, payloads passed
/// verbatim); everything else stays off the phone's event stream.
pub fn rpc_frame_allowed(ty: &str) -> bool {
    matches!(
        ty,
        "agent_start"
            | "agent_end"
            | "turn_start"
            | "turn_end"
            | "message_update"
            | "message_end"
            | "tool_execution_start"
            | "tool_execution_update"
            | "tool_execution_end"
            // Auto-retry / fallback progress (payloads mirror omp's wire events).
            | "auto_retry_start"
            | "auto_retry_end"
            | "retry_fallback_applied"
            | "retry_fallback_succeeded"
            // Context auto-compaction progress.
            | "auto_compaction_start"
            | "auto_compaction_end"
            // Steering / follow-up queue snapshot.
            | "queue_update"
    )
}

/// Full SSE RPC frame filter: allows `rpc_frame_allowed(ty)` plus read-only
/// `extension_ui_request` status updates for `ompws-plan` and `ompws-automation`.
pub fn rpc_frame_is_forwarded(frame: &Value) -> bool {
    let Some(ty) = frame.get("type").and_then(Value::as_str) else {
        return false;
    };
    if rpc_frame_allowed(ty) {
        return true;
    }
    ty == "extension_ui_request"
        && frame.get("method").and_then(Value::as_str) == Some("setStatus")
        && matches!(
            frame.get("statusKey").and_then(Value::as_str),
            Some("ompws-plan" | "ompws-automation")
        )
}

/// Map bus events to SSE events the mobile page cares about.
pub fn sse_event(ev: &AppEvent) -> Option<Event> {
    match ev {
        AppEvent::TodosChanged => Some(Event::default().event("todos").data("{}")),
        AppEvent::SchedulesChanged => Some(Event::default().event("schedules").data("{}")),
        AppEvent::SessionStatusChanged {
            session_id,
            old,
            new,
        } => Some(
            Event::default()
                .event("session")
                .data(json!({ "sessionId": session_id, "old": old, "new": new }).to_string()),
        ),
        AppEvent::RpcFrame { session_id, frame } => {
            if !rpc_frame_is_forwarded(frame) {
                return None;
            }
            #[derive(serde::Serialize)]
            #[serde(rename_all = "camelCase")]
            struct SseRpcFrame<'a> {
                session_id: &'a str,
                frame: &'a Value,
            }
            let payload = serde_json::to_string(&SseRpcFrame {
                session_id,
                frame: frame.as_ref(),
            })
            .ok()?;
            Some(Event::default().event("rpc").data(payload))
        }
        AppEvent::PromptSent { session_id } | AppEvent::UiResponded { session_id, .. } => Some(
            Event::default()
                .event("touch")
                .data(json!({ "sessionId": session_id }).to_string()),
        ),
        // A leaf move must refetch the transcript on every paired device.
        AppEvent::TreeNavigated { session_id } => Some(
            Event::default()
                .event("touch")
                .data(json!({ "sessionId": session_id }).to_string()),
        ),
        _ => None,
    }
}

async fn events<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    axum::extract::Extension(auth::Token(token)): axum::extract::Extension<auth::Token>,
    axum::extract::Extension(sse_limiter): axum::extract::Extension<Arc<SseLimiter>>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    let token_hash = auth::hash_token(&token);
    let sse_slot = sse_limiter.try_acquire(token_hash.clone())?;
    // While this stream lives the device sees events live; no web push for it.
    let sse_guard = super::push::SseGuard::new(token_hash.clone());
    let hello = stream::once(async { Ok(Event::default().event("hello").data("{}")) });
    let rx = ctx.backend.subscribe();
    let sd = ctx.shutdown.clone();
    let db = ctx.db.clone();
    let revoked = auth::subscribe_revocations();
    let mut interval = tokio::time::interval(std::time::Duration::from_secs(10));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let updates = stream::unfold(
        (rx, sd, db, token, interval, revoked, token_hash),
        |(mut rx, mut sd, db, token, mut interval, mut revoked, token_hash)| async move {
            loop {
                if *sd.borrow() {
                    return None;
                }
                tokio::select! {
                    biased;
                    changed = sd.changed() => {
                        if changed.is_err() { return None; }
                    }
                    revoked_result = revoked.recv() => {
                        match revoked_result {
                            Ok(hash) if hash == token_hash => return None,
                            Err(broadcast::error::RecvError::Lagged(_)) if !auth::is_valid(&db.lock(), &token) => return None,
                            Err(broadcast::error::RecvError::Closed) => return None,
                            _ => {}
                        }
                    }
                    _ = interval.tick() => {
                        if !auth::is_valid(&db.lock(), &token) {
                            return None;
                        }
                    }
                    r = rx.recv() => match r {
                        Ok(ev) => {
                            if let Some(e) = sse_event(&ev) {
                                if !auth::is_valid(&db.lock(), &token) {
                                    return None;
                                }
                                return Some((Ok(e), (rx, sd, db, token, interval, revoked, token_hash)));
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            if !auth::is_valid(&db.lock(), &token) {
                                return None;
                            }
                            return Some((Ok(Event::default().event("resync").data("{}")), (rx, sd, db, token, interval, revoked, token_hash)));
                        }
                        Err(broadcast::error::RecvError::Closed) => return None,
                    }
                }
            }
        },
    );
    let stream = hello.chain(updates).map(move |item| {
        let _live = (&sse_guard, &sse_slot);
        item
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

/// TLS handshake timeout for one accepted connection.
const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
/// Max wait for request headers; also bounds idle keep-alive connections
/// (hyper re-arms it each time the connection waits for the next request head).
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// Cap on concurrent connections per listener; excess peers wait in the kernel
/// backlog instead of holding process file descriptors.
const MAX_CONNECTIONS: usize = 64;
/// How long in-flight requests may finish after stop before force-close.
const STOP_GRACE: Duration = Duration::from_secs(3);

/// Resolves when the shutdown watch flips to true (or its sender disappears).
async fn shutdown_fired(sd: &mut watch::Receiver<bool>) {
    loop {
        if *sd.borrow() {
            return;
        }
        if sd.changed().await.is_err() {
            return;
        }
    }
}

/// The router with hyper's request body adapted to axum's `Body`.
type AppService = tower::util::MapRequest<Router, fn(Request<Incoming>) -> Request<Body>>;

fn into_body(req: Request<Incoming>) -> Request<Body> {
    req.map(Body::new)
}

fn app_service(router: Router) -> AppService {
    router.map_request(into_body as fn(Request<Incoming>) -> Request<Body>)
}

/// hyper builder shared by both listeners: HTTP/1 header timeout and HTTP/2
/// timer, so a silent client cannot hold a connection forever while TLS
/// clients negotiating ALPN `h2` speak HTTP/2 seamlessly.
fn conn_builder() -> auto::Builder<TokioExecutor> {
    let mut builder = auto::Builder::new(TokioExecutor::new());
    builder
        .http1()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_READ_TIMEOUT);
    builder.http2().timer(TokioTimer::new());
    builder
}

/// Serve one accepted connection; the permit is held for its whole lifetime
/// and bounds how many connections run at once.
async fn serve_conn<S>(
    stream: S,
    app: AppService,
    addr: std::net::SocketAddr,
    lan_peer: Option<LanPeer>,
    builder: auto::Builder<TokioExecutor>,
    _permit: tokio::sync::OwnedSemaphorePermit,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let app = app.map_request(move |mut req: Request<Incoming>| {
        if let Some(peer) = lan_peer {
            req.extensions_mut().insert(peer);
        }
        req
    });
    let service = TowerToHyperService::new(app);
    let conn = builder.serve_connection_with_upgrades(TokioIo::new(stream), service);
    if let Err(e) = conn.await {
        tracing::debug!("connection error from {addr}: {e}");
    }
}

/// Wait for the next accepted connection, reaping finished ones meanwhile
/// (an unjoined task keeps its result and memory until it is joined).
/// `None` once the shutdown watch fires.
async fn next_conn(
    listener: &tokio::net::TcpListener,
    sd: &mut watch::Receiver<bool>,
    permits: &Arc<Semaphore>,
    tasks: &mut tokio::task::JoinSet<()>,
) -> Option<(
    tokio::net::TcpStream,
    std::net::SocketAddr,
    tokio::sync::OwnedSemaphorePermit,
)> {
    loop {
        while tasks.try_join_next().is_some() {}
        tokio::select! {
            _ = shutdown_fired(sd) => return None,
            // acquire_owned: the permit owns an Arc clone, so it is 'static
            // and can move into the spawned connection task.
            permit = permits.clone().acquire_owned() => {
                let permit = permit.ok()?;
                let accepted = tokio::select! {
                    _ = shutdown_fired(sd) => return None,
                    accepted = listener.accept() => accepted,
                };
                match accepted {
                    Ok((tcp, addr)) => return Some((tcp, addr, permit)),
                    Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                }
            }
            _ = tasks.join_next(), if !tasks.is_empty() => {}
        }
    }
}

/// Grace period: let in-flight requests finish (SSE ends on the shutdown
/// watch), then force-close whatever is still open and join it.
async fn drain_connections(tasks: &mut tokio::task::JoinSet<()>) {
    let grace = tokio::time::sleep(STOP_GRACE);
    tokio::pin!(grace);
    while !tasks.is_empty() {
        tokio::select! {
            _ = &mut grace => {
                tasks.abort_all();
                break;
            }
            _ = tasks.join_next() => {}
        }
    }
    while tasks.join_next().await.is_some() {}
}

/// Serve until `shutdown` flips to true.
///
/// Same guards as the TLS listener (header-read timeout, connection cap, stop
/// grace) so a plain-HTTP client cannot stall the accept loop or pin sockets.
#[cfg(test)]
pub async fn serve<B: Backend>(listener: tokio::net::TcpListener, ctx: Arc<Ctx<B>>) {
    serve_notifying(listener, ctx, None).await;
}

pub(crate) async fn serve_notifying<B: Backend>(
    listener: tokio::net::TcpListener,
    ctx: Arc<Ctx<B>>,
    on_unbind: Option<tokio::sync::oneshot::Sender<()>>,
) {
    let mut sd = ctx.shutdown.clone();
    let app = app_service(router(ctx));
    let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let builder = conn_builder();
    let mut tasks: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();
    while let Some((tcp, addr, permit)) = next_conn(&listener, &mut sd, &permits, &mut tasks).await
    {
        let app = app.clone();
        let builder = builder.clone();
        tasks.spawn(serve_conn(tcp, app, addr, None, builder, permit));
    }
    drop(listener);
    if let Some(tx) = on_unbind {
        let _ = tx.send(());
    }
    drain_connections(&mut tasks).await;
}

/// Serve the same router over TLS until `shutdown` flips to true.
///
/// Unlike `axum::serve`, the TLS handshake runs inside the per-connection task
/// (a silent client cannot stall the accept loop), hyper timeouts are armed,
/// concurrent connections are capped, and stop force-closes stragglers after a
/// short grace period.
#[cfg(test)]
pub async fn serve_tls<B: Backend>(
    listener: tokio::net::TcpListener,
    acceptor: tokio_rustls::TlsAcceptor,
    ctx: Arc<Ctx<B>>,
) {
    serve_tls_notifying(listener, acceptor, ctx, None).await;
}

pub(crate) async fn serve_tls_notifying<B: Backend>(
    listener: tokio::net::TcpListener,
    acceptor: tokio_rustls::TlsAcceptor,
    ctx: Arc<Ctx<B>>,
    on_unbind: Option<tokio::sync::oneshot::Sender<()>>,
) {
    serve_tls_inner(listener, acceptor, ctx, on_unbind, None).await;
}

pub(super) async fn serve_lan_tls_notifying<B: Backend>(
    listener: tokio::net::TcpListener,
    acceptor: tokio_rustls::TlsAcceptor,
    ctx: Arc<Ctx<B>>,
    on_unbind: tokio::sync::oneshot::Sender<()>,
    port: u16,
) {
    serve_tls_inner(listener, acceptor, ctx, Some(on_unbind), Some(port)).await;
}

struct LanAdvertisement;

impl Drop for LanAdvertisement {
    fn drop(&mut self) {
        crate::lid::advertise(0);
    }
}

async fn serve_tls_inner<B: Backend>(
    listener: tokio::net::TcpListener,
    acceptor: tokio_rustls::TlsAcceptor,
    ctx: Arc<Ctx<B>>,
    on_unbind: Option<tokio::sync::oneshot::Sender<()>>,
    lan_port: Option<u16>,
) {
    let advertisement = lan_port.map(|port| {
        crate::lid::advertise(port);
        LanAdvertisement
    });
    let mut sd = ctx.shutdown.clone();
    let app = app_service(router(ctx).layer(axum::Extension(TlsConnection)));
    let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let builder = conn_builder();
    let mut tasks: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();
    while let Some((tcp, addr, permit)) = next_conn(&listener, &mut sd, &permits, &mut tasks).await
    {
        let lan_peer = if lan_port.is_some() {
            tcp.local_addr()
                .ok()
                .map(|local| LanPeer { peer: addr, local })
        } else {
            None
        };
        let app = app.clone();
        let acceptor = acceptor.clone();
        let builder = builder.clone();
        tasks.spawn(async move {
            // The permit is dropped on a failed handshake, freeing the slot.
            let stream =
                match tokio::time::timeout(TLS_HANDSHAKE_TIMEOUT, acceptor.accept(tcp)).await {
                    Ok(Ok(stream)) => stream,
                    Ok(Err(e)) => {
                        tracing::debug!("TLS handshake failed from {addr}: {e}");
                        return;
                    }
                    Err(_) => {
                        tracing::debug!("TLS handshake timed out from {addr}");
                        return;
                    }
                };
            serve_conn(stream, app, addr, lan_peer, builder, permit).await;
        });
    }
    drop(listener);
    drop(advertisement);
    if let Some(tx) = on_unbind {
        let _ = tx.send(());
    }
    drain_connections(&mut tasks).await;
}

#[cfg(test)]
mod sse_limit_tests {
    use super::*;

    #[test]
    fn sse_limiter_enforces_per_device_and_global_caps_and_releases_on_drop() {
        const {
            assert!(
                MAX_SSE_CONNECTIONS < MAX_CONNECTIONS,
                "SSE cap must leave reserved capacity for normal HTTP and pairing requests"
            );
        }
        let limiter = Arc::new(SseLimiter::new(4, 2));
        let a1 = limiter.try_acquire("dev-a".into()).unwrap();
        let a2 = limiter.try_acquire("dev-a".into()).unwrap();
        let err = limiter.try_acquire("dev-a".into()).err().unwrap();
        assert_eq!(err.0, StatusCode::TOO_MANY_REQUESTS);

        let b1 = limiter.try_acquire("dev-b".into()).unwrap();
        let b2 = limiter.try_acquire("dev-b".into()).unwrap();
        let err = limiter.try_acquire("dev-c".into()).err().unwrap();
        assert_eq!(err.0, StatusCode::SERVICE_UNAVAILABLE);

        drop(a1);
        let _c1 = limiter.try_acquire("dev-c".into()).unwrap();
        drop(a2);
        let _a3 = limiter.try_acquire("dev-a".into()).unwrap();
        drop(b1);
        drop(b2);
    }
    #[test]
    fn trim_mobile_tool_result_preserves_automation_proposal_metadata() {
        let mut info = crate::contracts::ToolResultInfo {
            tool_call_id: "c1".into(),
            tool_name: "vecway_automation".into(),
            text: "ok".into(),
            is_error: false,
            details: Some(json!({
                "draftId": "d-mobile-1",
                "draft": { "id": "sched-nested-1", "name": "Test" },
                "noise": "drop-me"
            })),
            images: Vec::new(),
            ..Default::default()
        };
        trim_mobile_tool_result(&mut info);
        assert_eq!(
            info.details,
            Some(json!({
                "draftId": "d-mobile-1",
                "action": "propose",
                "scheduleId": "sched-nested-1"
            }))
        );
    }

    #[test]
    fn trim_mobile_tool_result_preserves_only_strict_privacy_restored_metadata() {
        for (marker, expected) in [
            (json!(true), Some(json!({"vecwayPrivacyRestored": true}))),
            (json!(false), None),
            (json!("true"), None),
        ] {
            let mut info = crate::contracts::ToolResultInfo {
                tool_name: "task".into(),
                details: Some(json!({
                    "vecwayPrivacyRestored": marker,
                    "progress": [{"step": 1}],
                    "other": "drop-me"
                })),
                ..Default::default()
            };
            trim_mobile_tool_result(&mut info);
            assert_eq!(info.details, expected);
        }
    }
}
