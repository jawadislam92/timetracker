//! Counts key presses, clicks and mouse movement while tracking.
//!
//! Uses Raw Input on a hidden window instead of global hooks: Windows hands us
//! a copy of each event, so we can never slow down typing or the pointer.
//! Only totals are kept. Which key was pressed is never read.
//!
//! The same hidden window hears about Windows shutting down.

use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering::Relaxed};
use std::sync::OnceLock;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::Input::*;
use windows::Win32::UI::WindowsAndMessaging::*;

static KEYS: AtomicU32 = AtomicU32::new(0);
static MOUSE: AtomicU32 = AtomicU32::new(0);
static CLICKS: AtomicU32 = AtomicU32::new(0);
static WINDOW: AtomicIsize = AtomicIsize::new(0);
static ON_SHUTDOWN: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

const WM_LISTEN: u32 = WM_APP + 1;
// Press flags for left, right, middle and the two side buttons.
const BUTTON_DOWN: u16 = 0x0001 | 0x0004 | 0x0010 | 0x0040 | 0x0100;

/// Start the listener thread. Counting stays off until `listen(true)`.
pub fn init(on_shutdown: impl Fn() + Send + Sync + 'static) {
    if ON_SHUTDOWN.set(Box::new(on_shutdown)).is_err() { return; }
    std::thread::Builder::new().name("input".into()).spawn(|| unsafe { run() }).ok();
}

pub fn listen(on: bool) {
    take();
    let hwnd = WINDOW.load(Relaxed);
    if hwnd != 0 {
        unsafe { let _ = PostMessageW(Some(HWND(hwnd as *mut _)), WM_LISTEN, WPARAM(on as usize), LPARAM(0)); }
    }
}

/// (keys, all mouse events, clicks) since the last call.
pub fn take() -> (i64, i64, i64) {
    (KEYS.swap(0, Relaxed) as i64, MOUSE.swap(0, Relaxed) as i64, CLICKS.swap(0, Relaxed) as i64)
}

/// Seconds since the last keyboard or mouse input anywhere on the PC.
pub fn idle_seconds() -> u64 {
    let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    unsafe {
        if !GetLastInputInfo(&mut info).as_bool() { return 0; }
        // Both counters wrap after 49 days; wrapping_sub keeps that correct.
        (GetTickCount().wrapping_sub(info.dwTime) / 1000) as u64
    }
}

unsafe fn run() {
    let class = super::wide("SATrackInput");
    let Ok(module) = GetModuleHandleW(None) else { return };
    let wc = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: module.into(), lpszClassName: PCWSTR(class.as_ptr()), ..Default::default() };
    if RegisterClassW(&wc) == 0 { return; }
    // A normal (never shown) window, because message-only windows are not told
    // about a Windows shutdown.
    let Ok(hwnd) = CreateWindowExW(WS_EX_TOOLWINDOW, PCWSTR(class.as_ptr()), PCWSTR(class.as_ptr()), WS_POPUP, 0, 0, 0, 0, None, None, Some(module.into()), None) else { return };
    WINDOW.store(hwnd.0 as isize, Relaxed);
    let mut msg = MSG::default();
    while GetMessageW(&mut msg, None, 0, 0).as_bool() { DispatchMessageW(&msg); }
}

unsafe extern "system" fn proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_INPUT => {
            let mut raw = RAWINPUT::default();
            let mut size = std::mem::size_of::<RAWINPUT>() as u32;
            let got = GetRawInputData(HRAWINPUT(l.0 as *mut _), RID_INPUT, Some(&mut raw as *mut _ as *mut _), &mut size, std::mem::size_of::<RAWINPUTHEADER>() as u32);
            if got != u32::MAX && got != 0 { count(&raw); }
            DefWindowProcW(hwnd, msg, w, l)
        }
        WM_LISTEN => {
            register(hwnd, w.0 != 0);
            LRESULT(0)
        }
        WM_QUERYENDSESSION => LRESULT(1),
        WM_ENDSESSION => {
            if w.0 != 0 { if let Some(f) = ON_SHUTDOWN.get() { f(); } }
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, w, l),
    }
}

unsafe fn count(raw: &RAWINPUT) {
    if raw.header.dwType == RIM_TYPEKEYBOARD.0 {
        // Bit 0 set = key released.
        if raw.data.keyboard.Flags & 1 == 0 { KEYS.fetch_add(1, Relaxed); }
    } else if raw.header.dwType == RIM_TYPEMOUSE.0 {
        MOUSE.fetch_add(1, Relaxed);
        if raw.data.mouse.Anonymous.Anonymous.usButtonFlags & BUTTON_DOWN != 0 { CLICKS.fetch_add(1, Relaxed); }
    }
}

unsafe fn register(hwnd: HWND, on: bool) {
    let device = |usage| RAWINPUTDEVICE {
        usUsagePage: 1,
        usUsage: usage, // 6 = keyboard, 2 = mouse
        dwFlags: if on { RIDEV_INPUTSINK } else { RIDEV_REMOVE },
        hwndTarget: if on { hwnd } else { HWND::default() },
    };
    let _ = RegisterRawInputDevices(&[device(6), device(2)], std::mem::size_of::<RAWINPUTDEVICE>() as u32);
}
