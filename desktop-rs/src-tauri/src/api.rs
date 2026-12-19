//! Talks to the SA Track server's /api/desktop endpoints.
//! Uses the Windows certificate store, so it works behind antivirus that
//! inspects HTTPS with its own certificate.

use std::{fs, path::Path, sync::Arc, time::Duration};

use serde_json::{json, Value};
use ureq::{tls::{RootCerts, TlsConfig, TlsProvider}, Agent};

use crate::store::Store;

#[derive(Debug, Clone)]
pub struct ApiError {
    /// None = the server was never reached.
    pub status: Option<u16>,
    pub message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str(&self.message) }
}

pub type ApiResult = Result<Value, ApiError>;

pub struct Api {
    agent: Agent,
    store: Arc<Store>,
    default_url: String,
}

impl Api {
    pub fn new(store: Arc<Store>, default_url: String) -> Self {
        let tls = TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build();
        let agent: Agent = Agent::config_builder()
            .tls_config(tls)
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_global(Some(Duration::from_secs(20)))
            .build().into();
        Self { agent, store, default_url }
    }

    pub fn base_url(&self) -> String {
        self.store.text("apiBaseUrl").unwrap_or_else(|| self.default_url.clone()).trim_end_matches('/').to_owned()
    }

    pub fn get(&self, path: &str) -> ApiResult { self.send("GET", path, None) }
    pub fn post(&self, path: &str, body: &Value) -> ApiResult { self.send("POST", path, Some(body)) }
    pub fn patch(&self, path: &str, body: &Value) -> ApiResult { self.send("PATCH", path, Some(body)) }

    fn send(&self, method: &str, path: &str, body: Option<&Value>) -> ApiResult {
        let url = format!("{}/api/desktop{path}", self.base_url());
        let auth = self.store.token().map(|t| format!("Bearer {t}")).unwrap_or_default();
        let res = match (method, body) {
            ("GET", _) => {
                let mut r = self.agent.get(&url).header("Accept", "application/json");
                if !auth.is_empty() { r = r.header("Authorization", &auth); }
                r.call()
            }
            (m, body) => {
                let mut r = if m == "PATCH" { self.agent.patch(&url) } else { self.agent.post(&url) };
                r = r.header("Accept", "application/json");
                if !auth.is_empty() { r = r.header("Authorization", &auth); }
                r.send_json(body.unwrap_or(&Value::Null))
            }
        };
        finish(res)
    }

    pub fn upload_screenshot(&self, image: &Path, fields: &Value) -> ApiResult {
        let bytes = fs::read(image).map_err(|e| ApiError { status: Some(404), message: format!("Screenshot file missing: {e}") })?;
        let boundary = format!("----satrack{}", uuid::Uuid::new_v4().simple());
        let body = multipart(&boundary, fields, &bytes);
        let mut r = self.agent.post(format!("{}/api/desktop/screenshots", self.base_url()))
            .config().timeout_global(Some(Duration::from_secs(60))).build()
            .header("Accept", "application/json")
            .header("Content-Type", format!("multipart/form-data; boundary={boundary}"));
        if let Some(t) = self.store.token() { r = r.header("Authorization", format!("Bearer {t}")); }
        finish(r.send(&body[..]))
    }

    /// Sign in. Every failure becomes a sentence a person can act on.
    pub fn login(&self, email: &str, password: &str, device: &str) -> Result<Value, String> {
        self.post("/login", &json!({ "email": email, "password": password, "device_name": device })).map_err(|e| match e.status {
            None if e.message.contains("timeout") => "The server took too long to respond. Check your connection and try again.".into(),
            None => "Could not reach the server. Check your internet connection, and the server address under Advanced.".into(),
            Some(429) => "Too many sign-in attempts. Wait a minute and try again.".into(),
            // The server explains deactivated and Owner accounts: show that.
            Some(401 | 422) if e.message.is_empty() || e.message.contains("credentials") => "Incorrect email or password.".into(),
            Some(401 | 403 | 422) => e.message,
            Some(s) => format!("Sign-in failed (server error {s}). Please try again."),
        })
    }
}

fn finish(res: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> ApiResult {
    let mut res = res.map_err(|e| ApiError { status: None, message: e.to_string() })?;
    let status = res.status().as_u16();
    let text = res.body_mut().with_config().limit(32 * 1024 * 1024).read_to_string()
        .map_err(|e| ApiError { status: None, message: e.to_string() })?;
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        // A login page or proxy notice with a 200 is not our server talking.
        return if body.is_null() && !text.trim().is_empty() {
            Err(ApiError { status: None, message: "Unexpected reply from the server".into() })
        } else { Ok(body) };
    }
    let message = body["message"].as_str().map(str::to_owned).unwrap_or_else(|| format!("Server error {status}"));
    Err(ApiError { status: Some(status), message })
}

fn multipart(boundary: &str, fields: &Value, image: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(image.len() + 2048);
    for (name, value) in fields.as_object().into_iter().flatten() {
        let text = match value {
            Value::Null => continue,
            Value::String(s) if s.is_empty() => continue,
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        out.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{text}\r\n").as_bytes());
    }
    out.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"screen.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n").as_bytes());
    out.extend_from_slice(image);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    out
}
