//! The tracker itself: owns the clock, the offline queue and the server link.
//! Knows nothing about windows or Tauri, so the tests can run it against a
//! small fake server.
//!
//! Threads (started by `run`), so slow work never delays the clock:
//!  * clock    every second: count time, auto-pause, auto-resume, idle warning
//!  * capture  heartbeats, activity samples, screenshots
//!  * network  uploads, team settings, diagnostics
//!  * compliance  PC inventory

use std::{
    fs, io::Write, path::PathBuf,
    sync::{atomic::{AtomicBool, Ordering::Relaxed}, mpsc, Arc, Mutex, TryLockError},
    time::{Duration, Instant},
};

use chrono::{SecondsFormat, Utc};
use rand::RngExt;
use serde_json::{json, Value};

use crate::{
    api::{Api, ApiError, ApiResult},
    lock,
    queue::{Counts, Kind, Pending, Queue, WindowInfo},
    session::{activity_percent, Engine, Forgotten, IdleNotice, PauseReason, Session, Tick},
    store::{merge, Store},
    win::{collector, input, screen, startup, window},
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
const PLATFORM: &str = "win32"; // what the website already knows this platform as
const HEARTBEAT: Duration = Duration::from_secs(30);
const DRAIN: Duration = Duration::from_secs(15);
const SETTINGS: Duration = Duration::from_secs(120);
const FLUSH: Duration = Duration::from_secs(60);
const INVENTORY: Duration = Duration::from_secs(15 * 60);
const INVENTORY_GAP: Duration = Duration::from_secs(90);
/// An item the server keeps refusing is dropped after this many tries, so it
/// can never block everything behind it.
const MAX_ATTEMPTS: i64 = 25;

/// Sends an event to the screen: (name, payload).
pub type Emit = Box<dyn Fn(&str, Value) + Send + Sync>;

struct Schedule {
    heartbeat: Instant,
    sample: Instant,
    shot: Option<Instant>,
    drain: Instant,
    settings: Instant,
    flush: Instant,
    inventory: (Instant, &'static str),
}

pub struct Core {
    dir: PathBuf,
    pub store: Arc<Store>,
    api: Api,
    emit: Emit,
    engine: Mutex<Engine>,
    forgotten: Mutex<Forgotten>,
    queue: Mutex<Queue>,
    settings: Mutex<Value>,
    schedule: Mutex<Schedule>,
    /// Held for a whole upload pass. Signing in waits for it, so one person's
    /// items can never be sent with another person's token.
    drain_gate: Mutex<()>,
    last_counts: Mutex<Instant>,
    last_clock_action: Mutex<Option<String>>,
    reports: Mutex<Vec<Value>>,
    online: AtomicBool,
    epoch: Instant,
}

fn due(slot: &mut Instant, every: Duration) -> bool {
    let now = Instant::now();
    if now < *slot { return false; }
    *slot = now + every;
    true
}

fn now_iso() -> String { Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true) }

fn hostname() -> String { sysinfo::System::host_name().unwrap_or_else(|_| "Desktop".into()) }

fn note(text: impl Into<String>, tone: &str) -> Value { json!({ "text": text.into(), "tone": tone }) }

impl Core {
    pub fn new(dir: PathBuf, default_url: String, emit: Emit) -> Result<Arc<Self>, String> {
        let store = Arc::new(Store::open(&dir));
        let queue = Queue::open(&dir, store.user_id()).map_err(|e| format!("Could not open local storage: {e}"))?;
        let now = Instant::now();
        Ok(Arc::new(Self {
            api: Api::new(store.clone(), default_url),
            dir, store, emit,
            engine: Mutex::default(),
            forgotten: Mutex::default(),
            queue: Mutex::new(queue),
            settings: Mutex::new(json!({
                "screenshot_interval_min_seconds": 300, "screenshot_interval_max_seconds": 600,
                "activity_sample_interval_seconds": 60, "capture_enabled": true,
            })),
            schedule: Mutex::new(Schedule {
                heartbeat: now, sample: now, shot: None, drain: now, settings: now,
                flush: now + FLUSH, inventory: (now + Duration::from_secs(45), "launch"),
            }),
            drain_gate: Mutex::default(),
            last_counts: Mutex::new(now),
            last_clock_action: Mutex::default(),
            reports: Mutex::default(),
            online: AtomicBool::new(true),
            epoch: now,
        }))
    }

    pub fn run(self: &Arc<Self>) {
        self.report("info", "app_ready", "desktop app started", Value::Null);
        self.spawn("clock", 1000, Self::clock_step);
        self.spawn("capture", 500, Self::capture_step);
        self.spawn("network", 500, Self::network_step);
        let seen = Mutex::new((collector::fingerprint(), Instant::now(), None::<Instant>));
        self.spawn("compliance", 1000, move |c| c.compliance_step(&seen));
    }

    /// Run `step` forever. A crash in one step is reported and the loop carries
    /// on: a stray error must never take the tracker down.
    fn spawn(self: &Arc<Self>, name: &'static str, every_ms: u64, step: impl Fn(&Core) + Send + 'static) {
        let core = self.clone();
        let _ = std::thread::Builder::new().name(name.into()).spawn(move || loop {
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| step(&core))).is_err() {
                core.report("error", "thread_panic", name, Value::Null);
            }
            std::thread::sleep(Duration::from_millis(every_ms));
        });
    }

    // ---- Settings -------------------------------------------------------

    fn setting_f64(&self, key: &str) -> f64 {
        let v = lock(&self.settings)[key].clone();
        v.as_f64().or_else(|| v.as_str()?.parse().ok()).unwrap_or(0.0)
    }

    /// On unless the server explicitly says off.
    fn setting_on(&self, key: &str) -> bool {
        !matches!(&lock(&self.settings)[key], Value::Bool(false)) && lock(&self.settings)[key].as_i64() != Some(0)
    }

    fn screenshots_on(&self) -> bool { self.setting_on("capture_enabled") && self.setting_on("screenshots_per_hour") }

    fn refresh_settings(&self) -> Result<(), ApiError> {
        let fresh = self.call(|a| a.get("/settings"))?;
        let shots = |s: &Value| ["capture_enabled", "screenshots_per_hour", "screenshot_interval_min_seconds", "screenshot_interval_max_seconds"].map(|k| s[k].clone());
        let changed = {
            let mut s = lock(&self.settings);
            let before = shots(&s);
            merge(&mut s, &fresh["settings"]);
            before != shots(&s)
        };
        if changed && self.is_active() { self.schedule_shot(); }
        self.changed();
        Ok(())
    }

    fn schedule_shot(&self) {
        let next = self.screenshots_on().then(|| {
            let min = (self.setting_f64("screenshot_interval_min_seconds") as u64).max(1);
            let max = (self.setting_f64("screenshot_interval_max_seconds") as u64).max(min);
            Instant::now() + Duration::from_secs(rand::rng().random_range(min..=max))
        });
        lock(&self.schedule).shot = next;
    }

    // ---- Server ---------------------------------------------------------

    /// Every signed-in request goes through here, so an expired sign-in is
    /// always noticed and the screen can ask for a new one.
    fn call(&self, f: impl FnOnce(&Api) -> ApiResult) -> ApiResult {
        let token = self.store.token();
        let res = f(&self.api);
        let reached = res.as_ref().err().is_none_or(|e| e.status.is_some());
        if self.online.swap(reached, Relaxed) != reached { self.changed(); }
        if matches!(&res, Err(e) if e.status == Some(401)) && token.is_some() && self.store.token() == token {
            self.store.set_token(None);
            (self.emit)("auth:expired", Value::Null);
        }
        res
    }

    // ---- Tracking -------------------------------------------------------

    fn mono(&self) -> i64 { self.epoch.elapsed().as_millis() as i64 }
    pub fn is_running(&self) -> bool { lock(&self.engine).session.is_some() }
    fn is_active(&self) -> bool { lock(&self.engine).session.as_ref().is_some_and(|s| s.paused.is_none()) }

    pub fn status(&self) -> Value {
        let session = lock(&self.engine).session.as_ref().map(|s| json!({
            "id": s.id, "client_uuid": s.client_uuid, "started_at": s.started_at.to_rfc3339_opts(SecondsFormat::Millis, true),
            "total_seconds": s.seconds(), "pause_reason": s.paused, "activity_percent": s.activity_percent,
            "task_note": s.task_note, "client_id": s.client_id, "upwork_profile_id": s.upwork_profile_id, "work_type": s.work_type,
        }));
        json!({
            "running": session.is_some(),
            "paused": session.as_ref().is_some_and(|s| !s["pause_reason"].is_null()),
            "session": session,
            "pending": lock(&self.queue).counts(),
            "settings": *lock(&self.settings),
            "online": self.online.load(Relaxed),
        })
    }

    fn changed(&self) { (self.emit)("tracker:changed", self.status()); }
    fn warn(&self, text: impl Into<String>, tone: &str) { (self.emit)("tracker:notice", note(text, tone)); }

    pub fn start(&self, o: &Value) -> Result<(), String> {
        lock(&self.engine).begin_start()?;
        match self.open_session(o) {
            Ok(session) => {
                let id = session.id;
                lock(&self.engine).activate(session, self.mono());
                input::listen(true);
                *lock(&self.last_counts) = Instant::now();
                let now = Instant::now();
                {
                    let mut s = lock(&self.schedule);
                    s.heartbeat = now + HEARTBEAT;
                    s.sample = now + self.sample_every();
                }
                self.report("info", "session_start", &format!("session {id} started"), json!({ "capture_enabled": self.screenshots_on() }));
                // One capture straight away, so a blocked PC shows up in
                // seconds instead of after the first interval.
                if self.screenshots_on() { lock(&self.schedule).shot = Some(now); }
                self.changed();
                Ok(())
            }
            Err(e) => {
                lock(&self.engine).abort_start();
                Err(e)
            }
        }
    }

    fn open_session(&self, o: &Value) -> Result<Session, String> {
        let _ = self.refresh_settings();
        let started_at = Utc::now();
        let client_uuid = uuid::Uuid::new_v4().to_string();
        let text = |k: &str| o[k].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        let (task_note, work_type) = (text("task_note"), text("work_type"));
        let body = json!({
            "client_uuid": client_uuid, "started_at": started_at.to_rfc3339_opts(SecondsFormat::Millis, true),
            "client_id": o["client_id"], "upwork_profile_id": o["upwork_profile_id"],
            "work_type": work_type, "task_note": task_note,
            "device_name": self.device(), "platform": PLATFORM, "app_version": VERSION,
        });
        let res = self.call(|a| a.post("/sessions/start", &body)).map_err(|e| match e.status {
            None => "Could not reach the server, so tracking has not started. Check your connection and try again.".to_owned(),
            Some(_) => e.message,
        })?;
        if let Some(d) = res["stopped_other_devices"].as_array().and_then(|d| d.first()).and_then(Value::as_str) {
            self.warn(format!("Tracking on {d} was stopped, because you started here."), "info");
        }
        Ok(Session {
            id: res["id"].as_i64().ok_or("The server did not return a session. Please try again.")?,
            user_id: self.store.user_id().unwrap_or(0),
            client_uuid, started_at, active_ms: 0, paused: None, activity_percent: 0, task_note,
            client_id: o["client_id"].as_i64(), upwork_profile_id: o["upwork_profile_id"].as_i64(), work_type,
        })
    }

    /// Stop and tell the server. The stop is saved on disk first, so it still
    /// arrives later if the PC is offline or the app is closed mid-send.
    pub fn stop(&self, task_note: Option<String>) {
        let Some(s) = lock(&self.engine).take() else { return };
        input::listen(false);
        lock(&self.schedule).shot = None;
        let body = json!({
            "stopped_at": now_iso(), "total_seconds": s.seconds(), "activity_percent": s.activity_percent,
            "task_note": task_note.filter(|t| !t.trim().is_empty()).or_else(|| s.task_note.clone()),
        });
        if let Err(e) = lock(&self.queue).add_stop(s.id, &body) {
            self.report("error", "queue_write_failed", &e.to_string(), json!({ "kind": "stop" }));
        }
        self.report("info", "session_stop", &format!("session {} stopped", s.id), json!({ "total_seconds": s.seconds() }));
        match self.call(|a| a.post(&format!("/sessions/{}/stop", s.id), &body)) {
            Ok(_) => {
                let q = lock(&self.queue);
                let sent: Vec<i64> = q.next(Kind::Stop, 100).unwrap_or_default().iter().filter(|p| p.session_id == s.id).map(|p| p.id).collect();
                q.delete(Kind::Stop, &sent);
            }
            Err(_) => self.warn("Stopped. The server could not be reached, so this session is saved here and will be sent automatically.", "warn"),
        }
        (self.emit)("tracker:stopped", json!({ "id": s.id }));
        self.changed();
    }

    /// For quitting and Windows shutdown: stop, but never hold things up.
    pub fn stop_within(self: &Arc<Self>, limit: Duration) {
        if !self.is_running() { return; }
        let (tx, rx) = mpsc::channel();
        let core = self.clone();
        std::thread::spawn(move || { core.stop(None); let _ = tx.send(()); });
        let _ = rx.recv_timeout(limit);
    }

    pub fn pause(&self, reason: PauseReason) {
        if !lock(&self.engine).pause(reason) { return; }
        lock(&self.schedule).shot = None;
        self.report("info", "pause", "timer frozen", json!({ "pause_reason": reason }));
        self.changed();
    }

    pub fn resume(&self) {
        if !lock(&self.engine).resume(self.mono()) { return; }
        self.schedule_shot();
        self.report("info", "resume", "timer running again", Value::Null);
        self.changed();
    }

    /// Change what the running session is about. Sent with the stop.
    fn set_note(&self, text: &str) {
        let text: String = text.trim().chars().take(1000).collect();
        if text.is_empty() { return; }
        if let Some(s) = lock(&self.engine).session.as_mut() { s.task_note = Some(text); }
        self.changed();
    }

    // ---- Clock thread ---------------------------------------------------

    fn clock_step(&self) {
        let idle = input::idle_seconds();
        let limit = self.setting_f64("auto_pause_minutes");
        let (tick, idle_notice) = {
            let mut e = lock(&self.engine);
            let t = e.tick(self.mono(), idle, limit);
            (t, e.idle_notice(idle, limit))
        };
        match tick {
            Tick::Counted(secs) => (self.emit)("tracker:tick", json!(secs)),
            Tick::AutoPaused => {
                lock(&self.schedule).shot = None;
                self.report("info", "pause", "timer frozen (idle)", json!({ "pause_reason": "idle" }));
                self.warn(format!("Paused after {limit} min without activity. Tracking continues when you're back."), "warn");
                self.changed();
            }
            Tick::AutoResumed => {
                self.schedule_shot();
                self.report("info", "resume", "timer running again (was idle)", Value::Null);
                self.warn("Welcome back. Tracking again.", "good");
                self.changed();
            }
            Tick::Nothing => {}
        }
        match idle_notice {
            IdleNotice::Warn(min) => {
                let text = format!("Are you still there? Tracking pauses in about {min} min.");
                self.warn(text.clone(), "warn");
                if self.store.prefs()["idleNotifications"] != false { (self.emit)("notify", json!(text)); }
            }
            IdleNotice::Clear => self.warn("", "info"),
            IdleNotice::None => {}
        }
        self.remind(idle);
    }

    fn remind(&self, idle: u64) {
        let on_shift = matches!(lock(&self.last_clock_action).as_deref(), Some("clock_in" | "break_end"));
        let paused = lock(&self.engine).session.as_ref().map(|s| s.paused);
        let text = match paused {
            None => "You are clocked in but not tracking, so this time is not being counted.",
            Some(Some(PauseReason::Break)) => "Your break is over but tracking is still paused. Press Resume to continue.",
            _ => "",
        };
        let uncounted = on_shift && !text.is_empty() && self.store.token().is_some();
        if !lock(&self.forgotten).tick(self.mono(), uncounted, idle) { return; }
        if self.store.prefs()["remindToTrack"] == false { return; }
        self.warn(text, "warn");
        (self.emit)("notify", json!(text));
    }

    // ---- Capture thread -------------------------------------------------

    fn sample_every(&self) -> Duration {
        let s = self.setting_f64("activity_sample_interval_seconds") as u64;
        Duration::from_secs(if s == 0 { 60 } else { s.max(5) })
    }

    fn take_counts(&self) -> (Counts, u64) {
        let elapsed = std::mem::replace(&mut *lock(&self.last_counts), Instant::now()).elapsed().as_secs_f64().round().max(1.0) as u64;
        let (keys, mouse, clicks) = input::take();
        (Counts { keys, mouse, clicks, idle: input::idle_seconds().min(elapsed) as i64 }, elapsed)
    }

    fn window_info(&self) -> WindowInfo {
        if self.setting_on("app_url_tracking_enabled") { window::active() } else { WindowInfo::default() }
    }

    fn capture_step(&self) {
        let Some((id, paused)) = lock(&self.engine).session.as_ref().map(|s| (s.id, s.paused.is_some())) else { return };
        let (beat, sample, shot) = {
            let mut s = lock(&self.schedule);
            let shot = !paused && s.shot.is_some_and(|t| Instant::now() >= t);
            if shot { s.shot = None; }
            (due(&mut s.heartbeat, HEARTBEAT), due(&mut s.sample, self.sample_every()), shot)
        };
        // Heartbeats continue while paused, or the server would close the
        // session as abandoned during a long break.
        if beat { self.heartbeat(); }
        if sample && !paused { self.sample(id); }
        if sample && paused { self.take_counts(); }
        if shot {
            if let Err(e) = self.screenshot(id) {
                self.report("warn", "screenshot_capture_failed", &e, Value::Null);
            }
            if self.is_active() { self.schedule_shot(); }
        }
    }

    fn heartbeat(&self) {
        let Some((id, secs, activity)) = lock(&self.engine).session.as_ref().map(|s| (s.id, s.seconds(), s.activity_percent)) else { return };
        let _ = lock(&self.queue).add_heartbeat(id, secs, activity, &now_iso());
        lock(&self.schedule).drain = Instant::now();
        let weekly = self.setting_f64("weekly_time_limit_hours");
        if weekly > 0.0 && secs as f64 >= weekly * 3600.0 {
            self.stop(None);
            self.warn(format!("Weekly limit of {weekly} hours reached. Tracking stopped."), "warn");
        }
    }

    fn sample(&self, id: i64) {
        if !self.setting_on("activity_tracking_enabled") { return; }
        let (counts, elapsed) = self.take_counts();
        let w = self.window_info();
        if let Err(e) = lock(&self.queue).add_sample(id, &now_iso(), counts, &w) {
            self.report("warn", "queue_write_failed", &e.to_string(), json!({ "kind": "activity" }));
        }
        if let Some(s) = lock(&self.engine).session.as_mut() {
            s.roll_activity(activity_percent(counts.idle as u64, elapsed));
        }
        self.changed();
    }

    fn screenshot(&self, id: i64) -> Result<(), String> {
        let at = now_iso();
        let jpeg = screen::capture_jpeg()?;
        let w = self.window_info();
        // A break or stop may have landed while we were reading the screen.
        let Some(activity) = lock(&self.engine).session.as_ref().filter(|s| s.id == id && s.paused.is_none()).map(|s| s.activity_percent) else { return Ok(()) };
        let (counts, _) = self.take_counts();
        {
            let q = lock(&self.queue);
            let path = q.shots_dir.join(format!("{id}-{}.jpg", Utc::now().timestamp_millis()));
            fs::write(&path, jpeg).map_err(|e| e.to_string())?;
            q.add_screenshot(id, &at, &path, activity, counts, &w).map_err(|e| e.to_string())?;
        }
        let pref = self.store.prefs()["notifyScreenshot"].as_bool();
        if pref.unwrap_or_else(|| lock(&self.settings)["notify_on_screenshot"] == true) {
            (self.emit)("notify", json!("Screenshot taken"));
        }
        self.changed();
        Ok(())
    }

    // ---- Network thread -------------------------------------------------

    fn network_step(&self) {
        if self.store.token().is_none() { return; }
        let (drain, settings, flush) = {
            let mut s = lock(&self.schedule);
            (due(&mut s.drain, DRAIN), due(&mut s.settings, SETTINGS), due(&mut s.flush, FLUSH))
        };
        if settings { let _ = self.refresh_settings(); }
        if drain { self.drain(); }
        if flush { self.flush_reports(); }
    }

    /// Send everything waiting for this person. Being offline or a server fault
    /// ends the pass (try later); a single refused item never blocks the rest.
    pub fn drain(&self) {
        let _gate = match self.drain_gate.try_lock() {
            Ok(g) => g,
            Err(TryLockError::Poisoned(p)) => p.into_inner(),
            Err(TryLockError::WouldBlock) => return,
        };
        if self.store.token().is_none() { return; }
        let before = lock(&self.queue).counts();
        self.drain_pass();
        if lock(&self.queue).counts() != before { self.changed(); }
    }

    fn next(&self, kind: Kind, limit: i64) -> Vec<Pending> { lock(&self.queue).next(kind, limit).unwrap_or_default() }

    fn drain_pass(&self) {
        for h in self.next(Kind::Heartbeat, 50) {
            let mine = || lock(&self.engine).session.as_ref().is_some_and(|s| s.id == h.session_id);
            match self.call(|a| a.patch(&format!("/sessions/{}/heartbeat", h.session_id), &h.body)) {
                Ok(res) => {
                    lock(&self.queue).delete(Kind::Heartbeat, &[h.id]);
                    self.clock_seen(res["last_action"].as_str());
                    if res["on_break"] == true && mine() { self.pause(PauseReason::Break); }
                }
                // Closed on the server: clocked out, shift ended, or tracking
                // moved to another PC. Stop here too.
                Err(e) if e.status == Some(409) => {
                    lock(&self.queue).delete(Kind::Heartbeat, &[h.id]);
                    if mine() {
                        self.stop(None);
                        self.warn("Tracking stopped, because your session was closed on the website or another PC.", "warn");
                    }
                }
                Err(e) => if !self.refused(Kind::Heartbeat, &e, &[&h]) { return },
            }
        }

        for s in self.next(Kind::Stop, 50) {
            match self.call(|a| a.post(&format!("/sessions/{}/stop", s.session_id), &s.body)) {
                Ok(_) => {
                    lock(&self.queue).delete(Kind::Stop, &[s.id]);
                    (self.emit)("tracker:stopped", json!({ "id": s.session_id }));
                }
                Err(e) => if !self.refused(Kind::Stop, &e, &[&s]) { return },
            }
        }

        let samples = self.next(Kind::Activity, 100);
        let mut sessions: Vec<i64> = samples.iter().map(|s| s.session_id).collect();
        sessions.sort_unstable();
        sessions.dedup();
        for id in sessions {
            let rows: Vec<&Pending> = samples.iter().filter(|s| s.session_id == id).collect();
            let body = json!({ "tracking_session_id": id, "samples": rows.iter().map(|r| &r.body).collect::<Vec<_>>() });
            match self.call(|a| a.post("/activity/batch", &body)) {
                Ok(_) => lock(&self.queue).delete(Kind::Activity, &rows.iter().map(|r| r.id).collect::<Vec<_>>()),
                Err(e) => if !self.refused(Kind::Activity, &e, &rows) { return },
            }
        }

        for s in self.next(Kind::Screenshot, 10) {
            let Some(path) = &s.image else { continue };
            match self.call(|a| a.upload_screenshot(path, &s.body)) {
                Ok(_) => {
                    lock(&self.queue).delete(Kind::Screenshot, &[s.id]);
                    let _ = fs::remove_file(path);
                }
                Err(e) => if !self.refused(Kind::Screenshot, &e, &[&s]) { return },
            }
        }
    }

    /// Returns true to carry on with the next item, false to end this pass.
    fn refused(&self, kind: Kind, e: &ApiError, rows: &[&Pending]) -> bool {
        match e.status {
            None | Some(401 | 429 | 500..) => return false,
            Some(_) => {}
        }
        let ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
        if rows.iter().map(|r| r.attempts).max().unwrap_or(0) + 1 < MAX_ATTEMPTS {
            lock(&self.queue).mark_error(kind, &ids, &e.message);
            return true;
        }
        self.report("warn", "upload_discarded", &e.message, json!({ "kind": kind.name(), "status": e.status, "items": ids.len() }));
        lock(&self.queue).delete(kind, &ids);
        for path in rows.iter().filter_map(|r| r.image.as_ref()) { let _ = fs::remove_file(path); }
        true
    }

    /// Someone clocked in or out, or took a break, on the website: refresh the
    /// shift buttons now instead of at the next poll.
    fn clock_seen(&self, action: Option<&str>) {
        let action = action.map(str::to_owned);
        if std::mem::replace(&mut *lock(&self.last_clock_action), action.clone()) != action {
            (self.emit)("clock:changed", Value::Null);
        }
    }

    // ---- Diagnostics ----------------------------------------------------

    /// Local log plus a copy for the server, so a broken PC can be diagnosed
    /// from the Developer page.
    pub fn report(&self, level: &str, event: &str, message: &str, context: Value) {
        let path = self.dir.join("tracker.log");
        if fs::metadata(&path).is_ok_and(|m| m.len() > 1_000_000) { let _ = fs::rename(&path, self.dir.join("tracker.old.log")); }
        if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "[{}] [{level}] {event}: {message} {}", now_iso(), if context.is_null() { String::new() } else { context.to_string() });
        }
        let mut buf = lock(&self.reports);
        buf.push(json!({
            "level": level, "event": event, "message": message.chars().take(2000).collect::<String>(),
            "context": context, "at": now_iso(), "app_version": VERSION, "platform": PLATFORM,
        }));
        let extra = buf.len().saturating_sub(300);
        buf.drain(..extra);
    }

    fn flush_reports(&self) {
        let batch: Vec<Value> = lock(&self.reports).iter().take(50).cloned().collect();
        if batch.is_empty() { return; }
        if self.call(|a| a.post("/diagnostics", &json!({ "events": batch, "device_name": self.device() }))).is_ok() {
            let mut buf = lock(&self.reports);
            let n = batch.len().min(buf.len());
            buf.drain(..n);
        }
    }

    // ---- Compliance thread ----------------------------------------------

    fn inventory_soon(&self, secs: u64, why: &'static str) {
        lock(&self.schedule).inventory = (Instant::now() + Duration::from_secs(secs), why);
    }

    fn compliance_step(&self, seen: &Mutex<(u64, Instant, Option<Instant>)>) {
        let mut seen = lock(seen);
        if seen.1.elapsed() >= Duration::from_secs(60) {
            seen.1 = Instant::now();
            let now = collector::fingerprint();
            if now != seen.0 {
                seen.0 = now;
                self.inventory_soon(0, "extension_change");
            }
        }
        let (at, why) = lock(&self.schedule).inventory;
        if Instant::now() < at || self.store.token().is_none() { return; }
        // Too soon after the last one: wait, never skip.
        if let Some(wait) = seen.2.and_then(|t| INVENTORY_GAP.checked_sub(t.elapsed())) {
            self.inventory_soon(wait.as_secs() + 1, why);
            return;
        }
        seen.2 = Some(Instant::now());
        self.inventory_soon(INVENTORY.as_secs(), "timer");
        self.send_inventory(why);
    }

    fn send_inventory(&self, why: &str) {
        let inv = collector::collect();
        let totals = format!("sent ({why}): ext={}/{} prog={} proc={} net={}", inv.extensions.len(), inv.extensions_seen, inv.programs.len(), inv.processes.len(), inv.network.len());
        let at = now_iso();
        let reports: Vec<Value> = [("extensions", inv.extensions), ("programs", inv.programs), ("processes", inv.processes), ("network", inv.network)]
            .into_iter().filter(|(_, items)| !items.is_empty())
            .map(|(kind, items)| json!({ "kind": kind, "collected_at": at, "items": items })).collect();
        if reports.is_empty() {
            self.report("warn", "machine_report_empty", "nothing could be read on this PC", Value::Null);
            return;
        }
        match self.call(|a| a.post("/machine-report", &json!({ "device_name": self.device(), "app_version": VERSION, "platform": PLATFORM, "reports": reports }))) {
            Ok(_) => self.report("info", "machine_report", &totals, Value::Null),
            Err(e) => self.report("warn", "machine_report_failed", &e.message, Value::Null),
        }
    }

    // ---- Requests from the screen ---------------------------------------

    fn device(&self) -> String { self.store.text("deviceName").unwrap_or_else(hostname) }
    pub fn website(&self) -> String { self.api.base_url() }

    fn login(&self, a: &Value) -> Result<Value, String> {
        let text = |k: &str| a[k].as_str().unwrap_or_default().trim().to_owned();
        let url = text("apiBaseUrl");
        if !url.is_empty() {
            if !url::Url::parse(&url).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some()) {
                return Err("The server address should look like https://timetracker.sparkingasia.com".into());
            }
            self.store.set("apiBaseUrl", json!(url.trim_end_matches('/')));
        }
        let device = Some(text("deviceName")).filter(|d| !d.is_empty()).unwrap_or_else(hostname);
        let (email, password) = (text("email"), a["password"].as_str().unwrap_or_default());
        let res = self.api.login(&email, password, &device)?;
        let (Some(token), Some(user_id)) = (res["token"].as_str(), res["user"]["id"].as_i64()) else {
            return Err("Unexpected reply from the server. Check the server address under Advanced.".into());
        };
        {
            let _gate = lock(&self.drain_gate);
            // A session left running by someone else whose sign-in expired: it
            // is theirs, so it must not continue under this account.
            let mut e = lock(&self.engine);
            if e.session.as_ref().is_some_and(|s| s.user_id != user_id) { e.take(); input::listen(false); }
            drop(e);
            let queue = Queue::open(&self.dir, Some(user_id)).map_err(|e| format!("Could not open local storage: {e}"))?;
            *lock(&self.queue) = queue;
            self.store.set("user", res["user"].clone());
            self.store.set("deviceName", json!(device));
            self.store.set_token(Some(token));
        }
        if a["remember"] == true { self.store.save_login(&email, password); } else { self.store.set("savedLogin", Value::Null); }
        *lock(&self.last_clock_action) = None;
        let now = Instant::now();
        let mut s = lock(&self.schedule);
        (s.drain, s.settings) = (now, now);
        s.inventory = (now + Duration::from_secs(5), "login");
        Ok(res["user"].clone())
    }

    fn logout(&self) {
        self.stop(None);
        self.drain(); // hand the PC over with as little waiting as possible
        let _ = self.call(|a| a.post("/logout", &json!({})));
        self.store.set_token(None);
        self.store.set("user", Value::Null);
    }

    pub fn handle(&self, name: &str, a: &Value) -> Result<Value, String> {
        let read = |path: &str, key: &str| self.call(|api| api.get(path)).map(|v| v[key].clone()).map_err(|e| e.message);
        Ok(match name {
            "auth:state" => json!({
                "user": self.store.get("user"), "apiBaseUrl": self.api.base_url(), "deviceName": self.store.get("deviceName"),
                "hostname": hostname(), "hasToken": self.store.token().is_some(),
            }),
            "auth:saved" => self.store.saved_login(),
            "auth:login" => self.login(a)?,
            "auth:logout" => { self.logout(); Value::Null }

            "prefs:get" => self.store.prefs(),
            "prefs:set" => self.store.set_prefs(a),
            "startup:get" => json!(startup::enabled()),
            "startup:set" => { startup::set(a == &json!(true))?; json!(startup::enabled()) }

            "meta:clients" => read("/clients", "clients")?,
            "meta:today" => read("/sessions/today", "sessions")?,
            "meta:week" => read("/sessions/week", "days")?,
            "meta:recent" => read("/sessions/recent-clients", "clients")?,

            "clock:status" => {
                let res = self.call(|api| api.get("/time-clock")).map_err(|e| e.message)?;
                *lock(&self.last_clock_action) = res["last_action"].as_str().map(str::to_owned);
                res
            }
            "clock:act" => {
                let action = a.as_str().unwrap_or_default();
                let res = self.call(|api| api.post("/time-clock", &json!({ "action_type": action }))).map_err(|e| match e.status {
                    None => "Could not reach the server. Your shift has not changed.".to_owned(),
                    Some(_) => e.message,
                })?;
                *lock(&self.last_clock_action) = Some(action.to_owned());
                match action {
                    "break_start" => self.pause(PauseReason::Break),
                    "clock_in" => self.inventory_soon(3, "clock_in"),
                    // Otherwise the clock would run on until the next heartbeat.
                    "clock_out" => self.stop(None),
                    _ => {}
                }
                res
            }

            "tracker:status" => self.status(),
            "tracker:start" => { self.start(a)?; self.status() }
            "tracker:stop" => { self.stop(a["task_note"].as_str().map(str::to_owned)); self.status() }
            "tracker:note" => { self.set_note(a.as_str().unwrap_or_default()); self.status() }
            "tracker:resume" => { self.resume(); self.status() }
            _ => return Err(format!("Unknown request: {name}")),
        })
    }
}

#[cfg(test)]
#[path = "core_tests.rs"]
mod tests;
