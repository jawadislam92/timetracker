//! Which app, window title and website is in front. For browsers only the site's
//! domain is kept, never the full address.

use std::{path::Path, sync::{mpsc, Mutex, OnceLock}, time::Duration};

use windows::core::{Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId};

use super::wide;
use crate::{lock, queue::WindowInfo};

const BROWSERS: [(&str, &str); 6] = [
    ("chrome.exe", "Google Chrome"), ("msedge.exe", "Microsoft Edge"), ("firefox.exe", "Mozilla Firefox"),
    ("brave.exe", "Brave"), ("opera.exe", "Opera"), ("vivaldi.exe", "Vivaldi"),
];

pub fn active() -> WindowInfo {
    let (hwnd, title, exe) = unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_invalid() { return WindowInfo::default(); }
        let mut buf = [0u16; 1024];
        let n = GetWindowTextW(hwnd, &mut buf).max(0) as usize;
        (hwnd, String::from_utf16_lossy(&buf[..n]), process_path(hwnd))
    };
    let file = exe.as_deref().and_then(|p| Path::new(p).file_name()).map(|f| f.to_string_lossy().into_owned());
    let browser = file.as_deref().and_then(|f| BROWSERS.iter().find(|(e, _)| e.eq_ignore_ascii_case(f)));
    let app = match browser {
        Some((_, name)) => Some((*name).to_owned()),
        None => exe.as_deref().and_then(description).or_else(|| file.map(|f| f.trim_end_matches(".exe").to_owned())),
    };
    let domain = domain_in_title(&title).or_else(|| browser.and_then(|_| browser_domain(hwnd)));
    WindowInfo { app: app.and_then(|a| tidy(&a)), title: tidy(&title), domain }
}

/// Max 255 characters, and no angle brackets: the host's firewall rejects a
/// whole upload that contains them.
fn tidy(s: &str) -> Option<String> {
    let t: String = s.chars().map(|c| if c == '<' || c == '>' || c.is_control() { ' ' } else { c }).take(255).collect();
    let t = t.trim();
    (!t.is_empty()).then(|| t.to_owned())
}

unsafe fn process_path(hwnd: HWND) -> Option<String> {
    let mut pid = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
    let _ = CloseHandle(h);
    ok.then(|| String::from_utf16_lossy(&buf[..len as usize]))
}

/// The friendly name an .exe carries, e.g. "Visual Studio Code".
fn description(exe: &str) -> Option<String> {
    let path = wide(exe);
    unsafe {
        let size = GetFileVersionInfoSizeW(PCWSTR(path.as_ptr()), None);
        if size == 0 { return None; }
        let mut data = vec![0u8; size as usize];
        GetFileVersionInfoW(PCWSTR(path.as_ptr()), None, size, data.as_mut_ptr() as *mut _).ok()?;
        let query = |key: &str| -> Option<(*mut core::ffi::c_void, u32)> {
            let key = wide(key);
            let (mut ptr, mut len) = (std::ptr::null_mut(), 0u32);
            (VerQueryValueW(data.as_ptr() as *const _, PCWSTR(key.as_ptr()), &mut ptr, &mut len).as_bool() && len > 0).then_some((ptr, len))
        };
        let (lang, len) = query("\\VarFileInfo\\Translation")?;
        if len < 4 { return None; }
        let (a, b) = (*(lang as *const u16), *(lang as *const u16).add(1));
        let (text, len) = query(&format!("\\StringFileInfo\\{a:04x}{b:04x}\\FileDescription"))?;
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(text as *const u16, len as usize));
        let s = s.trim_end_matches('\0').trim();
        (!s.is_empty()).then(|| s.to_owned())
    }
}

fn domain_in_title(title: &str) -> Option<String> {
    let at = title.find("http://").or_else(|| title.find("https://"))?;
    let url = title[at..].split(|c: char| c.is_whitespace() || c == '"' || c == '\'').next()?;
    host(url)
}

/// Domain from address-bar text. Half-typed searches are not websites.
fn host(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() || text.contains(char::is_whitespace) { return None; }
    let full = if text.contains("://") { text.to_owned() } else { format!("https://{text}") };
    let url = url::Url::parse(&full).ok()?;
    if !matches!(url.scheme(), "http" | "https") { return None; }
    let h = url.host_str()?.trim_start_matches("www.").to_lowercase();
    (h.contains('.') || h == "localhost").then(|| h.chars().take(255).collect())
}

type Ask = (isize, mpsc::Sender<Option<String>>);

/// Reading the address bar talks to the browser, which may be busy, so it runs
/// on its own thread and we only wait a short time for the answer.
fn browser_domain(hwnd: HWND) -> Option<String> {
    static READER: OnceLock<Mutex<mpsc::Sender<Ask>>> = OnceLock::new();
    let reader = READER.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Ask>();
        std::thread::Builder::new().name("address-bar".into()).spawn(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let uia: Option<IUIAutomation> = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok();
            for (hwnd, reply) in rx {
                let found = uia.as_ref().and_then(|u| address_bar(u, HWND(hwnd as *mut _)));
                let _ = reply.send(found);
            }
        }).ok();
        Mutex::new(tx)
    });
    let (tx, rx) = mpsc::channel();
    lock(reader).send((hwnd.0 as isize, tx)).ok()?;
    rx.recv_timeout(Duration::from_secs(3)).ok().flatten()
}

/// Walk the browser's own toolbar. Page content is skipped, which keeps this
/// fast and means form fields on a page are never looked at.
unsafe fn address_bar(uia: &IUIAutomation, hwnd: HWND) -> Option<String> {
    let walker = uia.ControlViewWalker().ok()?;
    let mut queue = std::collections::VecDeque::from([uia.ElementFromHandle(hwnd).ok()?]);
    let mut seen = 0;
    while let Some(el) = queue.pop_front() {
        seen += 1;
        if seen > 600 { break; }
        let kind = el.CurrentControlType().unwrap_or_default();
        if kind == UIA_DocumentControlTypeId { continue; }
        if kind == UIA_EditControlTypeId {
            let value = el.GetCurrentPattern(UIA_ValuePatternId).ok()
                .and_then(|p| p.cast::<IUIAutomationValuePattern>().ok())
                .and_then(|p| p.CurrentValue().ok()).map(|v| String::from_utf16_lossy(&v)).unwrap_or_default();
            if let Some(h) = host(&value) { return Some(h); }
        }
        let mut child = walker.GetFirstChildElement(&el).ok();
        while let Some(c) = child {
            child = walker.GetNextSiblingElement(&c).ok();
            queue.push_back(c);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_real_domains_are_kept() {
        assert_eq!(host("https://www.Upwork.com/jobs?q=1").as_deref(), Some("upwork.com"));
        assert_eq!(host("docs.google.com/document/d/1").as_deref(), Some("docs.google.com"));
        assert_eq!(host("localhost:8000/x").as_deref(), Some("localhost"));
        assert_eq!(host("how to cook rice"), None);
        assert_eq!(host("recipes"), None);
        assert_eq!(host("chrome://settings"), None);
        assert_eq!(host(""), None);
        assert_eq!(domain_in_title("Docs - https://example.com/a b").as_deref(), Some("example.com"));
    }

    #[test]
    fn titles_are_made_safe() {
        assert_eq!(tidy("<script> hi\n").as_deref(), Some("script  hi"));
        assert_eq!(tidy(&"é".repeat(400)).unwrap().chars().count(), 255);
        assert_eq!(tidy("  "), None);
    }
}
