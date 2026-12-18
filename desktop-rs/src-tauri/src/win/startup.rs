//! "Open when Windows starts", for this Windows user only.

use winreg::{enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE}, RegKey};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const NAME: &str = "SATrackDesktop";

pub fn enabled() -> bool {
    RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(RUN, KEY_READ)
        .and_then(|k| k.get_value::<String, _>(NAME)).is_ok()
}

pub fn set(on: bool) -> Result<(), String> {
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(RUN, KEY_READ | KEY_WRITE).map_err(|e| e.to_string())?;
    if on {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        key.set_value(NAME, &format!("\"{}\"", exe.display())).map_err(|e| e.to_string())
    } else if enabled() {
        key.delete_value(NAME).map_err(|e| e.to_string())
    } else { Ok(()) }
}
