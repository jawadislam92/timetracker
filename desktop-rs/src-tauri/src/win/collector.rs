//! PC inventory for the Machine Compliance page: browser extensions, programs,
//! running processes and network adapters. Reads files, the registry and the
//! process list directly, without PowerShell.

use std::{collections::{BTreeMap, HashSet}, fs, path::{Path, PathBuf}, time::UNIX_EPOCH};

use serde_json::{json, Value};
use windows::Win32::NetworkManagement::IpHelper::{GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST, GAA_FLAG_SKIP_UNICAST, IP_ADAPTER_ADDRESSES_LH};
use winreg::{enums::*, RegKey};

pub struct Inventory {
    pub extensions: Vec<Value>,
    pub extensions_seen: usize,
    pub programs: Vec<Value>,
    pub processes: Vec<Value>,
    pub network: Vec<Value>,
}

pub fn collect() -> Inventory {
    let (extensions, extensions_seen) = extensions(&browsers());
    Inventory { extensions, extensions_seen, programs: programs(), processes: processes(), network: network() }
}

fn browsers() -> Vec<(&'static str, PathBuf)> {
    let local = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default());
    vec![
        ("Chrome", local.join(r"Google\Chrome\User Data")),
        ("Edge", local.join(r"Microsoft\Edge\User Data")),
        ("Brave", local.join(r"BraveSoftware\Brave-Browser\User Data")),
    ]
}

fn subdirs(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir).into_iter().flatten().flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    v.sort();
    v
}

fn read_json(path: PathBuf) -> Option<Value> { serde_json::from_slice(&fs::read(path).ok()?).ok() }

/// Chromium has changed how it records this. An unknown shape counts as enabled:
/// guessing "disabled" once hid every extension from the dashboard.
fn enabled(ext: &Value) -> bool {
    match &ext["disable_reasons"] {
        Value::Array(a) => a.is_empty(),
        Value::Number(n) => n.as_i64() == Some(0),
        _ => ext["state"].as_i64().is_none_or(|s| s == 1),
    }
}

/// Profile names are typed by people. Angle brackets would make the host's
/// firewall refuse the whole upload. Urdu and other scripts are kept.
fn safe_label(s: &str) -> String {
    let t: String = s.chars().map(|c| if matches!(c, '<' | '>') || c.is_control() { ' ' } else { c }).collect();
    t.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(60).collect()
}

fn extensions(browsers: &[(&str, PathBuf)]) -> (Vec<Value>, usize) {
    let (mut out, mut seen, mut raw) = (Vec::new(), HashSet::new(), 0);
    for (browser, root) in browsers {
        // Only the profile's display name is read. The neighbouring fields can
        // hold the person's Google account email and are never touched.
        let state = read_json(root.join("Local State")).unwrap_or_default();
        for dir in subdirs(root) {
            let label = state["profile"]["info_cache"][&dir]["name"].as_str().filter(|n| !n.trim().is_empty()).unwrap_or(&dir);
            let label = safe_label(label);
            let ext_dir = root.join(&dir).join("Extensions");
            // Synced from another PC but not installed here: not this PC's problem.
            let on_disk: Option<HashSet<String>> = ext_dir.is_dir().then(|| subdirs(&ext_dir).into_iter().collect());
            let settings = ["Secure Preferences", "Preferences"].iter().find_map(|f| {
                let v = read_json(root.join(&dir).join(f))?;
                v["extensions"]["settings"].as_object().cloned()
            });
            for (id, ext) in settings.into_iter().flatten() {
                let man = &ext["manifest"];
                let Some(mut name) = man["name"].as_str().filter(|n| !n.is_empty()) else { continue };
                if matches!(ext["location"].as_i64(), Some(5 | 10)) { continue; } // part of the browser
                raw += 1;
                if !enabled(&ext) || on_disk.as_ref().is_some_and(|d| !d.contains(&id)) { continue; }
                if name.starts_with("__MSG_") { name = ext["path"].as_str().unwrap_or(&id); }
                // The profile is part of the key: the same extension in two
                // profiles must be reported twice.
                if !seen.insert((browser.to_string(), label.clone(), id.clone())) { continue; }
                let permissions: Vec<&str> = ["permissions", "host_permissions", "optional_permissions"].iter()
                    .flat_map(|k| man[*k].as_array().into_iter().flatten()).filter_map(Value::as_str).take(40).collect();
                out.push(json!({
                    "browser": browser, "id": id,
                    // Never call this "profile": the host's firewall blocks that name.
                    "browser_profile": label,
                    "name": name.chars().take(160).collect::<String>(),
                    "version": man["version"], "enabled": true,
                    "from_webstore": ext["from_webstore"] == true, "permissions": permissions,
                }));
            }
        }
    }
    out.truncate(1200);
    (out, raw)
}

fn programs() -> Vec<Value> {
    const KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
    let mut found = BTreeMap::new();
    for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        for view in [KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let Ok(root) = RegKey::predef(hive).open_subkey_with_flags(KEY, KEY_READ | view) else { continue };
            for sub in root.enum_keys().flatten() {
                let Ok(k) = root.open_subkey_with_flags(&sub, KEY_READ | view) else { continue };
                let text = |n: &str| k.get_value::<String, _>(n).ok().map(|s| s.trim_end_matches('\0').trim().to_owned()).filter(|s| !s.is_empty());
                if let Some(name) = text("DisplayName") {
                    found.entry(name.to_lowercase()).or_insert_with(|| json!({ "name": name, "version": text("DisplayVersion"), "publisher": text("Publisher") }));
                }
            }
        }
    }
    found.into_values().take(600).collect()
}

fn processes() -> Vec<Value> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let Ok(mut sys) = System::new() else { return vec![] };
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_exe(UpdateKind::Always));
    let mut found = BTreeMap::new();
    for p in sys.processes().values() {
        let name = p.name().to_string_lossy().into_owned();
        if name.is_empty() { continue; }
        let path = p.exe().map(|e| e.display().to_string()).filter(|e| !e.is_empty());
        found.entry(name.to_lowercase()).or_insert_with(|| json!({ "process": name, "path": path }));
    }
    found.into_values().take(400).collect()
}

fn network() -> Vec<Value> {
    let flags = GAA_FLAG_SKIP_UNICAST | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size = 64 * 1024u32;
    for _ in 0..3 {
        // u64 storage keeps the returned structs correctly aligned.
        let mut buf = vec![0u64; size as usize / 8 + 1];
        let first = buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH;
        let code = unsafe { GetAdaptersAddresses(0, flags, None, Some(first), &mut size) };
        if code == 111 { continue; } // buffer too small; `size` now says how much
        if code != 0 { return vec![]; }
        let (mut out, mut at) = (Vec::new(), first as *const IP_ADAPTER_ADDRESSES_LH);
        while let Some(a) = unsafe { at.as_ref() } {
            if a.IfType != 24 { // loopback
                let text = |p: windows::core::PWSTR| unsafe { p.to_string() }.unwrap_or_default();
                out.push(json!({
                    "adapter": text(a.FriendlyName), "description": text(a.Description),
                    "status": if a.OperStatus.0 == 1 { "Up" } else { "Disconnected" },
                }));
            }
            at = a.Next;
        }
        out.truncate(60);
        return out;
    }
    vec![]
}

/// Changes whenever an extension is added, removed, enabled or disabled.
/// Browsers rewrite these files at that moment, so checking their times once a
/// minute is enough and cheap, even with dozens of profiles.
pub fn fingerprint() -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    for (browser, root) in browsers() {
        for dir in subdirs(&root) {
            for leaf in ["Secure Preferences", "Extensions"] {
                if let Ok(t) = fs::metadata(root.join(&dir).join(leaf)).and_then(|m| m.modified()) {
                    (browser, &dir, leaf, t.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis())).hash(&mut h);
                }
            }
        }
    }
    h.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_rules() {
        let root = std::env::temp_dir().join(format!("satrack-ext-{}", uuid::Uuid::new_v4()));
        for p in ["Default", "Profile 2"] {
            for id in ["aaa", "bbb"] { fs::create_dir_all(root.join(p).join("Extensions").join(id)).unwrap(); }
            fs::write(root.join(p).join("Secure Preferences"), json!({ "extensions": { "settings": {
                "aaa": { "manifest": { "name": "Scraper", "version": "1" }, "disable_reasons": [] },
                "bbb": { "manifest": { "name": "Off" }, "disable_reasons": [1] },
                "ccc": { "manifest": { "name": "Synced ghost" } },
                "ddd": { "manifest": { "name": "Built in" }, "location": 5 },
            }}}).to_string()).unwrap();
        }
        fs::write(root.join("Local State"), json!({ "profile": { "info_cache": {
            "Profile 2": { "name": "Upwork <اردو>", "user_name": "person@example.test" } } } }).to_string()).unwrap();

        let (list, seen) = extensions(&[("Chrome", root)]);
        assert_eq!(seen, 6);
        let found: Vec<_> = list.iter().map(|e| (e["name"].as_str().unwrap(), e["browser_profile"].as_str().unwrap())).collect();
        assert_eq!(found, [("Scraper", "Default"), ("Scraper", "Upwork اردو")]);
        assert!(!json!(list).to_string().contains("example.test"), "account emails are never collected");
        assert!(list[0].get("profile").is_none());
    }

    #[test]
    fn unknown_shapes_count_as_enabled() {
        assert!(enabled(&json!({})));
        assert!(enabled(&json!({ "disable_reasons": 0 })));
        assert!(!enabled(&json!({ "disable_reasons": 4 })));
        assert!(!enabled(&json!({ "state": 0 })));
        assert!(enabled(&json!({ "state": 0, "disable_reasons": [] })), "the newer field wins");
    }

    #[test]
    fn this_pc_reports_something() {
        let inv = collect();
        assert!(!inv.programs.is_empty() && !inv.processes.is_empty() && !inv.network.is_empty());
    }
}
