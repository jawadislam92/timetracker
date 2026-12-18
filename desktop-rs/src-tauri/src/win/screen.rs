//! Screenshot of every monitor, read in-process. Several monitors are placed
//! side by side, left to right, centred vertically, exactly like the Electron
//! tracker, so the website shows both kinds the same way.

use image::{codecs::jpeg::JpegEncoder, ExtendedColorType, RgbImage};
use windows::core::BOOL;
use windows::Win32::Foundation::{LPARAM, RECT};
use windows::Win32::Graphics::Gdi::*;

const GAP: u32 = 8;
const BACKDROP: image::Rgb<u8> = image::Rgb([0x0b, 0x12, 0x20]);
/// The server refuses images over 8 MB.
const MAX_BYTES: usize = 7_500_000;

pub fn capture_jpeg() -> Result<Vec<u8>, String> {
    let mut rects = monitors();
    rects.sort_by_key(|r| (r.left, r.top));
    let shots: Vec<RgbImage> = rects.iter().filter_map(|r| grab(*r)).collect();
    if shots.is_empty() {
        return Err(format!("Windows refused the screen read ({} monitor(s)); locked or blocked?", rects.len()));
    }
    let image = stitch(shots);
    let mut bytes = encode(&image, 70)?;
    for quality in [50, 30] {
        if bytes.len() <= MAX_BYTES { break; }
        bytes = encode(&image, quality)?;
    }
    Ok(bytes)
}

fn encode(image: &RgbImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(1 << 20);
    JpegEncoder::new_with_quality(&mut out, quality)
        .encode(image.as_raw(), image.width(), image.height(), ExtendedColorType::Rgb8)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn stitch(mut shots: Vec<RgbImage>) -> RgbImage {
    if shots.len() == 1 { return shots.remove(0); }
    let height = shots.iter().map(|s| s.height()).max().unwrap_or(1);
    let width = shots.iter().map(|s| s.width()).sum::<u32>() + GAP * (shots.len() as u32 - 1);
    let mut canvas = RgbImage::from_pixel(width, height, BACKDROP);
    let mut x = 0;
    for s in shots {
        image::imageops::replace(&mut canvas, &s, x as i64, ((height - s.height()) / 2) as i64);
        x += s.width() + GAP;
    }
    canvas
}

fn monitors() -> Vec<RECT> {
    unsafe extern "system" fn each(_: HMONITOR, _: HDC, rect: *mut RECT, list: LPARAM) -> BOOL {
        (*(list.0 as *mut Vec<RECT>)).push(*rect);
        true.into()
    }
    let mut list: Vec<RECT> = Vec::new();
    unsafe { let _ = EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut list as *mut _ as isize)); }
    list
}

fn grab(r: RECT) -> Option<RgbImage> {
    let (w, h) = (r.right - r.left, r.bottom - r.top);
    if w <= 0 || h <= 0 { return None; }
    unsafe {
        let screen = GetDC(None);
        let mem = CreateCompatibleDC(Some(screen));
        let bmp = CreateCompatibleBitmap(screen, w, h);
        let old = SelectObject(mem, bmp.into());
        let copied = BitBlt(mem, 0, 0, w, h, Some(screen), r.left, r.top, SRCCOPY | CAPTUREBLT).is_ok();
        SelectObject(mem, old);

        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h; // top row first
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        let mut px = vec![0u8; (w * h * 4) as usize];
        let rows = if copied { GetDIBits(mem, bmp, 0, h as u32, Some(px.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS) } else { 0 };

        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        if rows != h { return None; }
        let rgb: Vec<u8> = px.as_chunks::<4>().0.iter().flat_map(|p| [p[2], p[1], p[0]]).collect();
        RgbImage::from_raw(w as u32, h as u32, rgb)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_monitors_sit_side_by_side() {
        let a = RgbImage::from_pixel(10, 20, image::Rgb([255, 0, 0]));
        let b = RgbImage::from_pixel(30, 10, image::Rgb([0, 255, 0]));
        let s = stitch(vec![a, b]);
        assert_eq!((s.width(), s.height()), (48, 20));
        assert_eq!(s.get_pixel(0, 0).0, [255, 0, 0]);
        assert_eq!(*s.get_pixel(12, 10), BACKDROP);
        assert_eq!(s.get_pixel(20, 10).0, [0, 255, 0]);
        assert_eq!(*s.get_pixel(20, 0), BACKDROP);
    }
}
