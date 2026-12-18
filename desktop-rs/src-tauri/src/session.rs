//! The clock. Pure logic: no I/O, no threads, time is always passed in, so
//! every rule here is covered by the tests at the bottom of the file.
//!
//! Rules carried over from the Electron tracker:
//!  * Worked time is the real time elapsed between ticks while running, capped
//!    per tick, so sleep/hangs or a stray second timer can never inflate it.
//!  * Short quiet stretches count. Only the auto-pause stops the clock.
//!  * An idle pause resumes by itself. A break never does.

use chrono::{DateTime, Utc};
use serde::Serialize;

pub const MAX_TICK_MS: i64 = 5_000;
/// Input this recent means the person is back at the PC.
pub const ACTIVE_WITHIN_SECS: u64 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PauseReason {
    Idle,
    Break,
}

#[derive(Debug, Clone)]
pub struct Session {
    pub id: i64,
    pub user_id: i64,
    pub client_uuid: String,
    pub started_at: DateTime<Utc>,
    pub active_ms: i64,
    pub paused: Option<PauseReason>,
    pub activity_percent: i64,
    pub task_note: Option<String>,
    pub client_id: Option<i64>,
    pub upwork_profile_id: Option<i64>,
    pub work_type: Option<String>,
}

impl Session {
    pub fn seconds(&self) -> i64 {
        (self.active_ms / 1000).max(0)
    }

    /// Smoothed activity indicator: mostly history, partly the newest sample.
    pub fn roll_activity(&mut self, sample: i64) {
        let v = self.activity_percent as f64 * 0.7 + sample as f64 * 0.3;
        self.activity_percent = (v.round() as i64).clamp(0, 100);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Tick {
    Nothing,
    Counted(i64),
    AutoPaused,
    AutoResumed,
}

#[derive(Debug, PartialEq, Eq)]
pub enum IdleNotice {
    None,
    /// Minutes left before the auto-pause.
    Warn(u64),
    Clear,
}

#[derive(Default)]
pub struct Engine {
    pub session: Option<Session>,
    starting: bool,
    last_tick_ms: i64,
    idle_warned: bool,
}

impl Engine {
    /// Claim the right to start. Held across the server call, so two clicks (or
    /// auto-start plus a click) can never create two sessions.
    pub fn begin_start(&mut self) -> Result<(), &'static str> {
        if self.session.is_some() || self.starting {
            return Err("A session is already running");
        }
        self.starting = true;
        Ok(())
    }

    pub fn abort_start(&mut self) {
        self.starting = false;
    }

    pub fn activate(&mut self, session: Session, now_ms: i64) {
        self.session = Some(session);
        self.starting = false;
        self.last_tick_ms = now_ms;
        self.idle_warned = false;
    }

    /// Remove the session. Only the first caller gets it, so a stop can only
    /// ever be sent once however many paths ask for it.
    pub fn take(&mut self) -> Option<Session> {
        self.session.take()
    }

    pub fn tick(&mut self, now_ms: i64, idle_secs: u64, auto_pause_min: f64) -> Tick {
        let delta = (now_ms - self.last_tick_ms).clamp(0, MAX_TICK_MS);
        self.last_tick_ms = now_ms;
        let Some(s) = self.session.as_mut() else { return Tick::Nothing };

        match s.paused {
            Some(PauseReason::Idle) if idle_secs < ACTIVE_WITHIN_SECS => {
                s.paused = None;
                self.idle_warned = false;
                return Tick::AutoResumed;
            }
            Some(_) => return Tick::Nothing,
            None => {}
        }

        s.active_ms += delta;
        if auto_pause_min > 0.0 && idle_secs as f64 >= auto_pause_min * 60.0 {
            s.paused = Some(PauseReason::Idle);
            return Tick::AutoPaused;
        }
        Tick::Counted(s.seconds())
    }

    /// Returns true when something changed. A break replaces an idle pause:
    /// otherwise an idle pause that turns into a break would resume by itself at
    /// the first mouse move and count break time as work.
    pub fn pause(&mut self, reason: PauseReason) -> bool {
        let Some(s) = self.session.as_mut() else { return false };
        match s.paused {
            None => {
                s.paused = Some(reason);
                true
            }
            Some(current) if reason == PauseReason::Break && current != PauseReason::Break => {
                s.paused = Some(PauseReason::Break);
                true
            }
            Some(_) => false,
        }
    }

    pub fn resume(&mut self, now_ms: i64) -> bool {
        let Some(s) = self.session.as_mut() else { return false };
        if s.paused.take().is_none() {
            return false;
        }
        self.last_tick_ms = now_ms;
        self.idle_warned = false;
        true
    }

    /// Warn one minute before the auto-pause, once per idle stretch.
    pub fn idle_notice(&mut self, idle_secs: u64, auto_pause_min: f64) -> IdleNotice {
        let running = self.session.as_ref().is_some_and(|s| s.paused.is_none());
        let limit = (auto_pause_min * 60.0) as u64;
        if !running || limit == 0 {
            return IdleNotice::None;
        }
        if idle_secs < 30 {
            return if std::mem::take(&mut self.idle_warned) { IdleNotice::Clear } else { IdleNotice::None };
        }
        if !self.idle_warned && idle_secs >= limit.saturating_sub(60).max(30) {
            self.idle_warned = true;
            let left = limit.saturating_sub(idle_secs) as f64 / 60.0;
            return IdleNotice::Warn((left.round() as u64).max(1));
        }
        IdleNotice::None
    }
}

/// Notices someone working while the clock is not running: clocked in without
/// starting, or back from a break without pressing Resume.
#[derive(Default)]
pub struct Forgotten {
    working_ms: i64,
    last_ms: i64,
    reminded: bool,
}

pub const REMIND_AFTER_MS: i64 = 5 * 60_000;
pub const REMIND_AGAIN_MS: i64 = 15 * 60_000;

impl Forgotten {
    #[cfg(test)]
    pub fn nearly_due() -> Self { Self { working_ms: REMIND_AFTER_MS, ..Self::default() } }

    /// Call every second. `uncounted` = on shift with the clock not running.
    /// Returns true when it is time to remind. Only time at the PC counts, so
    /// nobody comes back to a pile of messages.
    pub fn tick(&mut self, now_ms: i64, uncounted: bool, idle_secs: u64) -> bool {
        let delta = (now_ms - self.last_ms).clamp(0, MAX_TICK_MS);
        self.last_ms = now_ms;
        if !uncounted {
            self.working_ms = 0;
            self.reminded = false;
            return false;
        }
        if idle_secs < 60 { self.working_ms += delta; }
        if self.working_ms < if self.reminded { REMIND_AGAIN_MS } else { REMIND_AFTER_MS } { return false; }
        self.working_ms = 0;
        self.reminded = true;
        true
    }
}

/// Share of the interval in which the person was not idle, 0 to 100.
pub fn activity_percent(idle_secs: u64, elapsed_secs: u64) -> i64 {
    if elapsed_secs == 0 {
        return 0;
    }
    let active = elapsed_secs.saturating_sub(idle_secs) as f64;
    ((active / elapsed_secs as f64) * 100.0).round().clamp(0.0, 100.0) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> Session {
        Session {
            id: 1, user_id: 7, client_uuid: "u".into(), started_at: Utc::now(), active_ms: 0,
            paused: None, activity_percent: 0, task_note: None, client_id: None,
            upwork_profile_id: None, work_type: None,
        }
    }
    fn running() -> Engine {
        let mut e = Engine::default();
        e.begin_start().unwrap();
        e.activate(session(), 0);
        e
    }
    fn secs(e: &Engine) -> i64 { e.session.as_ref().unwrap().seconds() }

    #[test]
    fn a_second_start_is_refused_while_the_first_is_still_talking_to_the_server() {
        let mut e = Engine::default();
        assert!(e.begin_start().is_ok());
        assert!(e.begin_start().is_err());
        e.abort_start();
        assert!(e.begin_start().is_ok(), "a failed start must not lock the tracker");
        e.activate(session(), 0);
        assert!(e.begin_start().is_err());
    }

    #[test]
    fn counts_real_elapsed_time_even_when_ticks_are_uneven() {
        let mut e = running();
        for t in [900, 2100, 2950, 4000] { e.tick(t, 0, 0.0); }
        assert_eq!(secs(&e), 4);
    }

    #[test]
    fn duplicate_ticks_do_not_inflate() {
        let mut e = running();
        for t in 1..=10 { e.tick(t * 1000, 0, 0.0); e.tick(t * 1000, 0, 0.0); }
        assert_eq!(secs(&e), 10);
    }

    #[test]
    fn sleep_gap_is_capped_and_a_clock_going_backwards_adds_nothing() {
        let mut e = running();
        e.tick(30 * 60_000, 0, 0.0);
        assert_eq!(secs(&e), 5);
        e.tick(1_000, 0, 0.0);
        assert_eq!(secs(&e), 5);
    }

    #[test]
    fn paused_time_is_excluded() {
        let mut e = running();
        e.tick(1000, 0, 0.0);
        assert!(e.pause(PauseReason::Break));
        for t in 2..=60 { e.tick(t * 1000, 0, 0.0); }
        assert_eq!(secs(&e), 1);
        assert!(e.resume(60_500));
        e.tick(61_500, 0, 0.0);
        assert_eq!(secs(&e), 2);
    }

    #[test]
    fn idle_pauses_at_the_limit_and_resumes_by_itself() {
        let mut e = running();
        assert_eq!(e.tick(1000, 179, 3.0), Tick::Counted(1));
        assert_eq!(e.tick(2000, 180, 3.0), Tick::AutoPaused);
        assert_eq!(e.tick(3000, 181, 3.0), Tick::Nothing);
        assert_eq!(e.tick(4000, 0, 3.0), Tick::AutoResumed);
        assert_eq!(e.tick(5000, 0, 3.0), Tick::Counted(3));
    }

    #[test]
    fn activity_never_ends_a_break() {
        let mut e = running();
        e.pause(PauseReason::Break);
        assert_eq!(e.tick(1000, 0, 3.0), Tick::Nothing);
        assert_eq!(e.session.as_ref().unwrap().paused, Some(PauseReason::Break));
    }

    #[test]
    fn a_break_taken_while_idle_paused_stays_a_break() {
        let mut e = running();
        e.tick(1000, 600, 3.0);
        assert!(e.pause(PauseReason::Break));
        assert_eq!(e.tick(2000, 0, 3.0), Tick::Nothing, "moving the mouse must not restart the clock");
        assert_eq!(secs(&e), 1);
        assert!(!e.pause(PauseReason::Idle), "nothing downgrades a break");
    }

    #[test]
    fn only_one_caller_gets_to_stop() {
        let mut e = running();
        assert!(e.take().is_some());
        assert!(e.take().is_none());
        assert_eq!(e.tick(1000, 0, 3.0), Tick::Nothing);
    }

    #[test]
    fn idle_warning_shows_once_and_clears() {
        let mut e = running();
        assert_eq!(e.idle_notice(60, 3.0), IdleNotice::None);
        assert_eq!(e.idle_notice(120, 3.0), IdleNotice::Warn(1));
        assert_eq!(e.idle_notice(135, 3.0), IdleNotice::None);
        assert_eq!(e.idle_notice(0, 3.0), IdleNotice::Clear);
        assert_eq!(e.idle_notice(0, 3.0), IdleNotice::None);
        assert_eq!(e.idle_notice(999, 0.0), IdleNotice::None, "auto-pause off means no warning");
    }

    #[test]
    fn reminds_after_five_minutes_of_work_then_every_fifteen() {
        let mut f = Forgotten::default();
        let at: Vec<i64> = (1..=2400).filter(|s| f.tick(s * 1000, true, 0)).collect();
        assert_eq!(at, [300, 1200, 2100]);
        assert!(!f.tick(2_401_000, false, 0));
        let again: Vec<i64> = (2402..=2800).filter(|s| f.tick(s * 1000, true, 0)).collect();
        assert_eq!(again, [2701], "starting the clock resets the wait");
    }

    #[test]
    fn never_reminds_an_empty_chair() {
        let mut f = Forgotten::default();
        assert!(!(1..=7200).any(|s| f.tick(s * 1000, true, 600)));
    }

    #[test]
    fn activity_percentages() {
        assert_eq!(activity_percent(0, 60), 100);
        assert_eq!(activity_percent(15, 60), 75);
        assert_eq!(activity_percent(90, 60), 0);
        assert_eq!(activity_percent(0, 0), 0);
    }
}
