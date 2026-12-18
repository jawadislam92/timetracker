//! Offline queue. One SQLite file and screenshot folder per employee, so on a
//! shared PC nobody can read, upload or jam another person's items.
//! Table layout matches the Electron tracker, plus `pending_stops`.

use std::{fs, path::{Path, PathBuf}};

use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS pending_screenshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tracking_session_id INTEGER NOT NULL,
  captured_at TEXT NOT NULL, image_path TEXT NOT NULL, activity_percent INTEGER,
  keyboard_count INTEGER, mouse_count INTEGER, mouse_clicks INTEGER,
  active_app TEXT, active_window_title TEXT, url_domain TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS pending_activity_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tracking_session_id INTEGER NOT NULL,
  captured_at TEXT NOT NULL, keyboard_count INTEGER NOT NULL DEFAULT 0,
  mouse_count INTEGER NOT NULL DEFAULT 0, mouse_clicks INTEGER NOT NULL DEFAULT 0,
  idle_seconds INTEGER NOT NULL DEFAULT 0, active_app TEXT, active_window_title TEXT,
  url_domain TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS pending_heartbeats (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tracking_session_id INTEGER NOT NULL,
  total_seconds INTEGER NOT NULL, activity_percent INTEGER, heartbeat_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS pending_stops (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tracking_session_id INTEGER NOT NULL UNIQUE,
  payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT);
";

#[derive(Clone, Copy)]
pub enum Kind { Heartbeat, Activity, Screenshot, Stop }

impl Kind {
    fn table(self) -> &'static str {
        match self {
            Kind::Heartbeat => "pending_heartbeats",
            Kind::Activity => "pending_activity_samples",
            Kind::Screenshot => "pending_screenshots",
            Kind::Stop => "pending_stops",
        }
    }
    pub fn name(self) -> &'static str {
        match self { Kind::Heartbeat => "heartbeat", Kind::Activity => "activity", Kind::Screenshot => "screenshot", Kind::Stop => "stop" }
    }
}

/// Where the person was working when a sample or screenshot was taken.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WindowInfo {
    pub app: Option<String>,
    pub title: Option<String>,
    pub domain: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Counts { pub keys: i64, pub mouse: i64, pub clicks: i64, pub idle: i64 }

pub struct Pending { pub id: i64, pub session_id: i64, pub attempts: i64, pub body: Value, pub image: Option<PathBuf> }

pub struct Queue { db: Connection, pub shots_dir: PathBuf }

impl Queue {
    pub fn open(root: &Path, user_id: Option<i64>) -> rusqlite::Result<Self> {
        let who = user_id.map_or_else(|| "anonymous".to_string(), |id| id.to_string());
        let base = root.join("users").join(who);
        let shots_dir = base.join("pending-screenshots");
        let _ = fs::create_dir_all(&shots_dir);
        let db = Connection::open(base.join("queue.sqlite"))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.execute_batch(SCHEMA)?;
        Ok(Self { db, shots_dir })
    }

    pub fn add_screenshot(&self, session: i64, at: &str, image: &Path, activity: i64, c: Counts, w: &WindowInfo) -> rusqlite::Result<()> {
        self.db.execute(
            "INSERT INTO pending_screenshots (tracking_session_id, captured_at, image_path, activity_percent, keyboard_count, mouse_count, mouse_clicks, active_app, active_window_title, url_domain) VALUES (?,?,?,?,?,?,?,?,?,?)",
            params![session, at, image.to_string_lossy(), activity, c.keys, c.mouse, c.clicks, w.app, w.title, w.domain])?;
        Ok(())
    }

    pub fn add_sample(&self, session: i64, at: &str, c: Counts, w: &WindowInfo) -> rusqlite::Result<()> {
        self.db.execute(
            "INSERT INTO pending_activity_samples (tracking_session_id, captured_at, keyboard_count, mouse_count, mouse_clicks, idle_seconds, active_app, active_window_title, url_domain) VALUES (?,?,?,?,?,?,?,?,?)",
            params![session, at, c.keys, c.mouse, c.clicks, c.idle, w.app, w.title, w.domain])?;
        Ok(())
    }

    /// Only the newest heartbeat per session matters.
    pub fn add_heartbeat(&self, session: i64, seconds: i64, activity: i64, at: &str) -> rusqlite::Result<()> {
        self.db.execute("DELETE FROM pending_heartbeats WHERE tracking_session_id = ?", [session])?;
        self.db.execute(
            "INSERT INTO pending_heartbeats (tracking_session_id, total_seconds, activity_percent, heartbeat_at) VALUES (?,?,?,?)",
            params![session, seconds, activity, at])?;
        Ok(())
    }

    /// Saved before it is sent, so a stop pressed offline still reaches the
    /// server later. Its total replaces any heartbeat still waiting.
    pub fn add_stop(&self, session: i64, payload: &Value) -> rusqlite::Result<()> {
        self.db.execute("DELETE FROM pending_heartbeats WHERE tracking_session_id = ?", [session])?;
        self.db.execute("INSERT OR REPLACE INTO pending_stops (tracking_session_id, payload) VALUES (?,?)",
            params![session, payload.to_string()])?;
        Ok(())
    }

    pub fn next(&self, kind: Kind, limit: i64) -> rusqlite::Result<Vec<Pending>> {
        let sql = format!("SELECT * FROM {} ORDER BY id LIMIT ?", kind.table());
        let mut st = self.db.prepare(&sql)?;
        let rows = st.query_map([limit], |r| read(kind, r))?;
        rows.collect()
    }

    pub fn delete(&self, kind: Kind, ids: &[i64]) {
        for id in ids {
            let _ = self.db.execute(&format!("DELETE FROM {} WHERE id = ?", kind.table()), [id]);
        }
    }

    pub fn mark_error(&self, kind: Kind, ids: &[i64], err: &str) {
        for id in ids {
            let _ = self.db.execute(
                &format!("UPDATE {} SET attempts = attempts + 1, last_error = ? WHERE id = ?", kind.table()), params![err, id]);
        }
    }

    pub fn counts(&self) -> Value {
        let n = |k: Kind| self.db.query_row(&format!("SELECT COUNT(*) FROM {}", k.table()), [], |r| r.get::<_, i64>(0)).unwrap_or(0);
        json!({ "screenshots": n(Kind::Screenshot), "activity": n(Kind::Activity), "heartbeats": n(Kind::Heartbeat), "stops": n(Kind::Stop) })
    }
}

fn read(kind: Kind, r: &Row) -> rusqlite::Result<Pending> {
    let window = |r: &Row| -> rusqlite::Result<(Option<String>, Option<String>, Option<String>)> {
        Ok((r.get("active_app")?, r.get("active_window_title")?, r.get("url_domain")?))
    };
    let (body, image) = match kind {
        Kind::Heartbeat => (json!({
            "total_seconds": r.get::<_, i64>("total_seconds")?,
            "activity_percent": r.get::<_, Option<i64>>("activity_percent")?,
            "heartbeat_at": r.get::<_, String>("heartbeat_at")?,
        }), None),
        Kind::Stop => (serde_json::from_str(&r.get::<_, String>("payload")?).unwrap_or(Value::Null), None),
        Kind::Activity => {
            let (app, title, domain) = window(r)?;
            (json!({
                "captured_at": r.get::<_, String>("captured_at")?,
                "keyboard_count": r.get::<_, i64>("keyboard_count")?,
                "mouse_count": r.get::<_, i64>("mouse_count")?,
                "mouse_clicks": r.get::<_, i64>("mouse_clicks")?,
                "idle_seconds": r.get::<_, i64>("idle_seconds")?,
                "active_app": app, "active_window_title": title, "url_domain": domain,
            }), None)
        }
        Kind::Screenshot => {
            let (app, title, domain) = window(r)?;
            (json!({
                "tracking_session_id": r.get::<_, i64>("tracking_session_id")?,
                "captured_at": r.get::<_, String>("captured_at")?,
                "activity_percent": r.get::<_, Option<i64>>("activity_percent")?,
                "keyboard_count": r.get::<_, Option<i64>>("keyboard_count")?,
                "mouse_count": r.get::<_, Option<i64>>("mouse_count")?,
                "mouse_clicks": r.get::<_, Option<i64>>("mouse_clicks")?,
                "active_app": app, "active_window_title": title, "url_domain": domain,
            }), Some(PathBuf::from(r.get::<_, String>("image_path")?)))
        }
    };
    Ok(Pending { id: r.get("id")?, session_id: r.get("tracking_session_id")?, attempts: r.get("attempts")?, body, image })
}
