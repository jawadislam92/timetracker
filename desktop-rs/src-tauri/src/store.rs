//! Small JSON settings file. The sign-in token and the remembered password are
//! encrypted for this Windows user (DPAPI) and never written in plain text.

use std::{fs, path::{Path, PathBuf}, sync::Mutex};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Map, Value};

use crate::{lock, win::dpapi};

pub struct Store {
    path: PathBuf,
    data: Mutex<Map<String, Value>>,
    token: Mutex<Option<String>>,
}

impl Store {
    pub fn open(dir: &Path) -> Self {
        let _ = fs::create_dir_all(dir);
        let path = dir.join("config.json");
        let data: Map<String, Value> = fs::read(&path).ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let token = data.get("token").and_then(unseal);
        Self { path, data: Mutex::new(data), token: Mutex::new(token) }
    }

    pub fn get(&self, key: &str) -> Value {
        lock(&self.data).get(key).cloned().unwrap_or(Value::Null)
    }

    pub fn text(&self, key: &str) -> Option<String> {
        self.get(key).as_str().filter(|s| !s.is_empty()).map(str::to_owned)
    }

    pub fn set(&self, key: &str, value: Value) {
        let mut data = lock(&self.data);
        if value.is_null() { data.remove(key); } else { data.insert(key.into(), value); }
        // Write beside, then swap: a crash mid-write can't wipe the settings.
        let tmp = self.path.with_extension("tmp");
        if let Ok(bytes) = serde_json::to_vec_pretty(&*data) {
            if fs::write(&tmp, bytes).is_ok() { let _ = fs::rename(&tmp, &self.path); }
        }
    }

    pub fn token(&self) -> Option<String> { lock(&self.token).clone() }

    pub fn set_token(&self, token: Option<&str>) {
        *lock(&self.token) = token.map(str::to_owned);
        self.set("token", token.and_then(seal).unwrap_or(Value::Null));
    }

    pub fn user_id(&self) -> Option<i64> { self.get("user")["id"].as_i64() }

    pub fn save_login(&self, email: &str, password: &str) {
        if let Some(sealed) = seal(password) {
            self.set("savedLogin", json!({ "email": email, "password": sealed }));
        }
    }

    pub fn saved_login(&self) -> Value {
        let saved = self.get("savedLogin");
        match (saved["email"].as_str(), unseal(&saved["password"])) {
            (Some(email), Some(password)) => json!({ "email": email, "password": password }),
            _ => Value::Null,
        }
    }

    pub fn prefs(&self) -> Value {
        let mut prefs = json!({
            "autoStartTracking": false,
            "notifyScreenshot": null, // null = follow the team setting
            "idleNotifications": true,
            "remindToTrack": true,
            "minimizeToTray": false,
            "theme": "cinematic",
        });
        merge(&mut prefs, &self.get("prefs"));
        prefs
    }

    pub fn set_prefs(&self, patch: &Value) -> Value {
        let mut prefs = self.prefs();
        merge(&mut prefs, patch);
        self.set("prefs", prefs.clone());
        prefs
    }
}

pub fn merge(into: &mut Value, from: &Value) {
    if let (Some(a), Some(b)) = (into.as_object_mut(), from.as_object()) {
        for (k, v) in b { a.insert(k.clone(), v.clone()); }
    }
}

fn seal(text: &str) -> Option<Value> {
    dpapi::protect(text.as_bytes()).map(|b| Value::String(B64.encode(b)))
}

fn unseal(value: &Value) -> Option<String> {
    let raw = B64.decode(value.as_str()?).ok()?;
    String::from_utf8(dpapi::unprotect(&raw)?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_survive_a_restart_but_are_not_readable_on_disk() {
        let dir = tempdir("store");
        let s = Store::open(&dir);
        s.set_token(Some("tok-123"));
        s.save_login("a@b.test", "hunter-two");
        let disk = fs::read_to_string(dir.join("config.json")).unwrap();
        assert!(!disk.contains("tok-123") && !disk.contains("hunter-two"));

        let again = Store::open(&dir);
        assert_eq!(again.token().as_deref(), Some("tok-123"));
        assert_eq!(again.saved_login()["password"], "hunter-two");
        again.set_token(None);
        assert_eq!(Store::open(&dir).token(), None);
    }

    #[test]
    fn prefs_keep_defaults_and_merge_changes() {
        let s = Store::open(&tempdir("prefs"));
        assert_eq!(s.prefs()["idleNotifications"], true);
        s.set_prefs(&json!({ "theme": "light" }));
        assert_eq!(s.prefs()["theme"], "light");
        assert_eq!(s.prefs()["idleNotifications"], true);
    }

    pub fn tempdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("satrack-test-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }
}
