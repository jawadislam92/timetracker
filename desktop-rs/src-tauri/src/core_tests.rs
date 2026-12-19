//! Runs the real tracker against a tiny fake SA Track server on localhost.

use super::*;
use std::{collections::HashMap, io::Read, net::{TcpListener, TcpStream}};

type Replies = Arc<Mutex<HashMap<String, (u16, Value)>>>;

struct Server { url: String, seen: Arc<Mutex<Vec<(String, String)>>>, replies: Replies }

impl Server {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (seen, replies): (Arc<Mutex<Vec<_>>>, Replies) = Default::default();
        lock(&replies).insert("/sessions/start".into(), (201, json!({ "id": 500 })));
        lock(&replies).insert("/login".into(), (200, json!({ "token": "t", "user": { "id": 7, "name": "Sana" } })));
        let (s, r) = (seen.clone(), replies.clone());
        std::thread::spawn(move || for c in listener.incoming().flatten() {
            let (s, r) = (s.clone(), r.clone());
            std::thread::spawn(move || answer(c, &s, &r));
        });
        Self { url, seen, replies }
    }
    fn reply(&self, path: &str, status: u16, body: Value) { lock(&self.replies).insert(path.into(), (status, body)); }
    fn bodies(&self, path: &str) -> Vec<String> { lock(&self.seen).iter().filter(|(p, _)| p == path).map(|(_, b)| b.clone()).collect() }
}

fn answer(mut c: TcpStream, seen: &Mutex<Vec<(String, String)>>, replies: &Mutex<HashMap<String, (u16, Value)>>) {
    let (mut buf, mut chunk) = (Vec::new(), [0u8; 65536]);
    let (head, body_at) = loop {
        let n = c.read(&mut chunk).unwrap_or(0);
        if n == 0 { return; }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break (String::from_utf8_lossy(&buf[..i]).to_string(), i + 4); }
    };
    let header = |n: &str| head.lines().find_map(|l| l.to_lowercase().strip_prefix(&format!("{n}: ")).map(str::to_owned));
    let done = |b: &[u8]| match header("content-length") {
        Some(l) => b.len() >= l.parse().unwrap(),
        None => header("transfer-encoding").is_none() || b.ends_with(b"0\r\n\r\n"),
    };
    while !done(&buf[body_at..]) {
        let n = c.read(&mut chunk).unwrap_or(0);
        if n == 0 { break; }
        buf.extend_from_slice(&chunk[..n]);
    }
    let path = head.split_whitespace().nth(1).unwrap().trim_start_matches("/api/desktop").to_owned();
    let (status, body) = lock(replies).get(&path).cloned().unwrap_or((200, json!({})));
    lock(seen).push((path, String::from_utf8_lossy(&buf[body_at..]).to_string()));
    let body = body.to_string();
    let _ = write!(c, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
}

struct Rig { core: Arc<Core>, server: Server, events: Arc<Mutex<Vec<String>>> }

fn rig() -> Rig {
    let server = Server::start();
    let dir = std::env::temp_dir().join(format!("satrack-core-{}", uuid::Uuid::new_v4()));
    let events: Arc<Mutex<Vec<String>>> = Default::default();
    let e = events.clone();
    let core = Core::new(dir, server.url.clone(), Box::new(move |n, _| lock(&e).push(n.into()))).unwrap();
    core.handle("auth:login", &json!({ "email": "sana@x.test", "password": "pw", "deviceName": "PC-1" })).unwrap();
    Rig { core, server, events }
}

fn pending(core: &Core, what: &str) -> i64 { core.status()["pending"][what].as_i64().unwrap() }

#[test]
fn two_clicks_on_start_make_one_session() {
    let r = rig();
    let results: Vec<bool> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..4).map(|_| s.spawn(|| r.core.start(&json!({ "client_id": 1, "task_note": "x" })).is_ok())).collect();
        hs.into_iter().map(|h| h.join().unwrap()).collect()
    });
    assert_eq!(results.iter().filter(|ok| **ok).count(), 1);
    assert_eq!(r.server.bodies("/sessions/start").len(), 1);
}

#[test]
fn a_refused_start_shows_the_servers_reason_and_can_be_retried() {
    let r = rig();
    r.server.reply("/sessions/start", 409, json!({ "message": "You are clocked out for the day. Clock in before tracking." }));
    assert!(r.core.start(&json!({})).unwrap_err().contains("Clock in before tracking"));
    r.server.reply("/sessions/start", 201, json!({ "id": 501 }));
    assert!(r.core.start(&json!({})).is_ok());
}

#[test]
fn a_stop_pressed_offline_is_kept_and_sent_later() {
    let r = rig();
    r.core.start(&json!({ "task_note": "Design" })).unwrap();
    r.server.reply("/sessions/500/stop", 503, json!({}));
    r.core.stop(None);
    assert!(!r.core.is_running());
    assert_eq!(pending(&r.core, "stops"), 1);

    r.server.reply("/sessions/500/stop", 200, json!({}));
    r.core.drain();
    assert_eq!(pending(&r.core, "stops"), 0);
    let sent = r.server.bodies("/sessions/500/stop");
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0], sent[1], "the original stop time is sent, not the retry time");
    assert!(sent[0].contains("Design"));
}

#[test]
fn a_break_on_the_website_pauses_the_tracker() {
    let r = rig();
    r.core.start(&json!({})).unwrap();
    r.server.reply("/sessions/500/heartbeat", 200, json!({ "last_action": "break_start", "on_break": true }));
    r.core.heartbeat();
    r.core.drain();
    assert_eq!(r.core.status()["session"]["pause_reason"], "break");
    assert!(lock(&r.events).iter().any(|e| e == "clock:changed"));

    // Ending the break does not restart the clock; pressing Resume does.
    r.server.reply("/sessions/500/heartbeat", 200, json!({ "last_action": "break_end", "on_break": false }));
    r.core.heartbeat();
    r.core.drain();
    assert_eq!(r.core.status()["paused"], true);
    r.core.resume();
    assert_eq!(r.core.status()["paused"], false);
}

#[test]
fn a_session_closed_on_the_server_stops_here() {
    let r = rig();
    r.core.start(&json!({})).unwrap();
    r.server.reply("/sessions/500/heartbeat", 409, json!({}));
    r.core.heartbeat();
    r.core.drain();
    assert!(!r.core.is_running());
    assert_eq!(pending(&r.core, "heartbeats"), 0);
}

#[test]
fn one_refused_item_never_blocks_the_rest_and_is_dropped_in_the_end() {
    let r = rig();
    r.server.reply("/activity/batch", 422, json!({ "message": "bad" }));
    let shot = r.core.dir.join("a.jpg");
    fs::write(&shot, b"jpegbytes").unwrap();
    {
        let q = lock(&r.core.queue);
        q.add_sample(9, &now_iso(), Counts::default(), &WindowInfo::default()).unwrap();
        q.add_screenshot(9, &now_iso(), &shot, 50, Counts { keys: 3, ..Default::default() }, &WindowInfo { app: Some("Code".into()), ..Default::default() }).unwrap();
    }
    r.core.drain();
    assert_eq!((pending(&r.core, "activity"), pending(&r.core, "screenshots")), (1, 0));
    assert!(!shot.exists(), "uploaded screenshots are removed from the PC");
    let up = &r.server.bodies("/screenshots")[0];
    assert!(up.contains("name=\"keyboard_count\"\r\n\r\n3\r\n") && up.contains("filename=\"screen.jpg\"") && up.contains("jpegbytes"));
    assert!(!up.contains("url_domain"), "empty fields are left out");

    for _ in 0..MAX_ATTEMPTS { r.core.drain(); }
    assert_eq!(pending(&r.core, "activity"), 0);
}

#[test]
fn offline_items_wait_forever() {
    let r = rig();
    r.server.reply("/activity/batch", 503, json!({}));
    lock(&r.core.queue).add_sample(9, &now_iso(), Counts::default(), &WindowInfo::default()).unwrap();
    for _ in 0..MAX_ATTEMPTS + 5 { r.core.drain(); }
    assert_eq!(pending(&r.core, "activity"), 1);
}

#[test]
fn an_expired_sign_in_asks_again_and_keeps_the_work() {
    let r = rig();
    r.server.reply("/activity/batch", 401, json!({}));
    lock(&r.core.queue).add_sample(9, &now_iso(), Counts::default(), &WindowInfo::default()).unwrap();
    r.core.drain();
    assert_eq!(r.core.handle("auth:state", &Value::Null).unwrap()["hasToken"], false);
    assert_eq!(lock(&r.events).iter().filter(|e| *e == "auth:expired").count(), 1);
    assert_eq!(pending(&r.core, "activity"), 1);
}

#[test]
fn people_sharing_a_pc_never_mix() {
    let r = rig();
    r.core.start(&json!({})).unwrap();
    lock(&r.core.queue).add_sample(500, &now_iso(), Counts::default(), &WindowInfo::default()).unwrap();

    r.server.reply("/login", 200, json!({ "token": "t2", "user": { "id": 8, "name": "Omar" } }));
    r.core.handle("auth:login", &json!({ "email": "omar@x.test", "password": "pw" })).unwrap();
    assert!(!r.core.is_running(), "Sana's session must not run on under Omar");
    assert_eq!(pending(&r.core, "activity"), 0);
    r.core.drain();
    assert!(r.server.bodies("/activity/batch").is_empty());

    r.server.reply("/login", 200, json!({ "token": "t", "user": { "id": 7, "name": "Sana" } }));
    r.core.handle("auth:login", &json!({ "email": "sana@x.test", "password": "pw" })).unwrap();
    assert_eq!(pending(&r.core, "activity"), 1);
}

#[test]
fn sign_in_errors_are_readable() {
    let r = rig();
    let login = || r.core.handle("auth:login", &json!({ "email": "a@x.test", "password": "pw" })).unwrap_err();
    r.server.reply("/login", 422, json!({ "message": "The provided credentials are incorrect." }));
    assert_eq!(login(), "Incorrect email or password.");
    r.server.reply("/login", 422, json!({ "message": "Your account has been deactivated." }));
    assert_eq!(login(), "Your account has been deactivated.");
    r.server.reply("/login", 403, json!({ "message": "Owner accounts are not tracked." }));
    assert_eq!(login(), "Owner accounts are not tracked.");
    r.server.reply("/login", 429, json!({}));
    assert!(login().contains("Wait a minute"));
    let bad = r.core.handle("auth:login", &json!({ "email": "a", "password": "b", "apiBaseUrl": "javascript:1" })).unwrap_err();
    assert!(bad.contains("should look like"));
}

#[test]
fn a_note_changed_while_tracking_is_sent_with_the_stop() {
    let r = rig();
    r.core.start(&json!({ "task_note": "Design" })).unwrap();
    r.core.handle("tracker:note", &json!("  Contact form ")).unwrap();
    assert_eq!(r.core.handle("tracker:note", &json!("   ")).unwrap()["session"]["task_note"], "Contact form", "an empty note changes nothing");
    r.core.stop(None);
    assert!(r.server.bodies("/sessions/500/stop")[0].contains("Contact form"));
}

#[test]
fn working_while_clocked_in_without_tracking_gives_a_reminder() {
    let r = rig();
    let notified = || lock(&r.events).iter().filter(|e| *e == "notify").count();
    let five_minutes = || *lock(&r.core.forgotten) = Forgotten::nearly_due();
    r.server.reply("/time-clock", 200, json!({ "last_action": "clock_in" }));
    r.core.handle("clock:status", &Value::Null).unwrap();

    five_minutes();
    r.core.remind(0);
    assert_eq!(notified(), 1);

    r.core.start(&json!({})).unwrap();
    five_minutes();
    r.core.remind(0);
    assert_eq!(notified(), 1, "nothing to say while the clock runs");
    r.core.stop(None);

    r.core.handle("prefs:set", &json!({ "remindToTrack": false })).unwrap();
    five_minutes();
    r.core.remind(0);
    assert_eq!(notified(), 1, "can be switched off");

    r.core.handle("prefs:set", &json!({ "remindToTrack": true })).unwrap();
    r.core.handle("clock:act", &json!("clock_out")).unwrap();
    five_minutes();
    r.core.remind(0);
    assert_eq!(notified(), 1, "never after clocking out");
}
