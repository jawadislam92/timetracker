pub mod collector;
pub mod dpapi;
pub mod input;
pub mod screen;
pub mod startup;
pub mod window;

/// NUL-terminated UTF-16 for Win32 calls.
pub fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() }
