//! Shell thumbnails (Windows): images, videos, PDFs and Office files, or the
//! file's icon when no thumbnail provider exists. Other platforms return None
//! and the UI falls back to loading images directly.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

struct ThumbnailCache {
    entries: HashMap<String, Option<String>>,
    order: VecDeque<String>,
    bytes: usize,
    byte_limit: usize,
    entry_limit: usize,
}

impl ThumbnailCache {
    fn new(byte_limit: usize, entry_limit: usize) -> Self {
        Self { entries: HashMap::new(), order: VecDeque::new(), bytes: 0, byte_limit, entry_limit }
    }
    fn weight(key: &str, value: &Option<String>) -> usize {
        key.len() * 2 + value.as_ref().map_or(0, String::len) + 128
    }
    fn get(&mut self, key: &str) -> Option<Option<String>> {
        let value = self.entries.get(key)?.clone();
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_owned());
        Some(value)
    }
    fn insert(&mut self, key: String, value: Option<String>) {
        let weight = Self::weight(&key, &value);
        if weight > self.byte_limit || self.entry_limit == 0 { return; }
        if let Some(old) = self.entries.remove(&key) {
            self.bytes -= Self::weight(&key, &old);
            self.order.retain(|k| k != &key);
        }
        while self.bytes + weight > self.byte_limit || self.entries.len() >= self.entry_limit {
            let Some(old_key) = self.order.pop_front() else { break; };
            if let Some(old) = self.entries.remove(&old_key) {
                self.bytes -= Self::weight(&old_key, &old);
            }
        }
        self.bytes += weight;
        self.order.push_back(key.clone());
        self.entries.insert(key, value);
    }
}
static CACHE: Mutex<Option<ThumbnailCache>> = Mutex::new(None);
fn new_cache() -> ThumbnailCache { ThumbnailCache::new(32 * 1024 * 1024, 512) }

/// `icon_only` asks for the icon Explorer shows (e.g. a folder's own icon,
/// including custom desktop.ini icons) rather than a content preview.
pub fn thumbnail(path: &str, size: i32, icon_only: bool) -> Option<String> {
    cached_thumbnail(path, size, icon_only, false)
}

pub fn content_thumbnail(path: &str, size: i32) -> Option<String> {
    cached_thumbnail(path, size, false, true)
}

fn cached_thumbnail(path: &str, size: i32, icon_only: bool, content_only: bool) -> Option<String> {
    let key = format!("{path}|{size}|{icon_only}|{content_only}");
    if let Some(hit) = CACHE.lock().unwrap().get_or_insert_with(new_cache).get(&key) {
        return hit;
    }
    let value = platform_thumbnail(path, size.clamp(16, 1024), icon_only, content_only);
    CACHE.lock().unwrap().get_or_insert_with(new_cache).insert(key, value.clone());
    value
}

#[cfg_attr(not(windows), allow(dead_code))]
fn encode_png(rgba: &[u8], w: u32, h: u32) -> Option<String> {
    use base64::Engine;
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header().ok()?;
        writer.write_image_data(rgba).ok()?;
    }
    Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(out)))
}

#[cfg(windows)]
fn platform_thumbnail(path: &str, size: i32, icon_only: bool, content_only: bool) -> Option<String> {
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HGDIOBJ,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY, SIIGBF_THUMBNAILONLY};

    struct ComLease(bool);
    impl Drop for ComLease {
        fn drop(&mut self) {
            if self.0 { unsafe { CoUninitialize(); } }
        }
    }
    unsafe {
        // Both S_OK and S_FALSE require a matching CoUninitialize.
        let _com = ComLease(CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok());
        let wide: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
        let factory: IShellItemImageFactory = SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None).ok()?;
        let flags = SIIGBF_BIGGERSIZEOK | if content_only {
            SIIGBF_THUMBNAILONLY
        } else if icon_only {
            SIIGBF_ICONONLY
        } else {
            Default::default()
        };
        let hbmp = factory.GetImage(SIZE { cx: size, cy: size }, flags).ok()?;
        let obj = HGDIOBJ(hbmp.0);

        let mut bm = BITMAP::default();
        let got = GetObjectW(obj, std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut c_void));
        let (w, h) = (bm.bmWidth, bm.bmHeight);
        if got == 0 || w <= 0 || h <= 0 || w > 2048 || h > 2048 {
            let _ = DeleteObject(obj);
            return None;
        }
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down rows
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let hdc = GetDC(None);
        let lines = GetDIBits(hdc, hbmp, 0, h as u32, Some(buf.as_mut_ptr() as *mut c_void), &mut info, DIB_RGB_COLORS);
        ReleaseDC(None, hdc);
        let _ = DeleteObject(obj);
        if lines == 0 {
            return None;
        }
        // BGRA -> RGBA. Opaque thumbnails often come back with alpha 0 everywhere.
        let all_clear = buf.chunks_exact(4).all(|p| p[3] == 0);
        for p in buf.chunks_exact_mut(4) {
            p.swap(0, 2);
            if all_clear {
                p[3] = 255;
            }
        }
        encode_png(&buf, w as u32, h as u32)
    }
}

#[cfg(not(windows))]
fn platform_thumbnail(_path: &str, _size: i32, _icon_only: bool, _content_only: bool) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn thumbnail_cache_stays_within_byte_and_entry_limits() {
        let mut cache = super::ThumbnailCache::new(4096, 4);
        for i in 0..1000 {
            cache.insert(i.to_string(), Some("x".repeat(1024)));
            assert!(cache.bytes <= 4096);
            assert!(cache.entries.len() <= 4);
        }
        assert!(cache.get("999").is_some());
        assert!(cache.get("0").is_none());
        cache.insert("huge".into(), Some("x".repeat(8192)));
        assert!(cache.get("huge").is_none());
    }

    #[test]
    fn encodes_png_data_url() {
        let url = super::encode_png(&[255, 0, 0, 255], 1, 1).unwrap();
        assert!(url.starts_with("data:image/png;base64,iVBOR"));
    }

    // Runs in the Windows CI job: the shell must produce a thumbnail for a real PNG.
    #[cfg(windows)]
    #[test]
    fn shell_thumbnail_for_png() {
        use base64::Engine;
        let url = super::encode_png(&[30, 144, 255, 255].repeat(64 * 64), 64, 64).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(url.split(',').nth(1).unwrap()).unwrap();
        let file = std::env::temp_dir().join(format!("winfinder-thumb-{}.png", std::process::id()));
        std::fs::write(&file, bytes).unwrap();
        let thumb = super::platform_thumbnail(file.to_str().unwrap(), 48, false, false);
        assert!(thumb.is_some_and(|t| t.starts_with("data:image/png;base64,")));
    }

    #[cfg(windows)]
    #[test]
    fn shell_icon_for_folder() {
        let dir = std::env::temp_dir();
        let icon = super::platform_thumbnail(dir.to_str().unwrap(), 64, true, false);
        assert!(icon.is_some_and(|t| t.starts_with("data:image/png;base64,")));
    }

    // An app's own icon, and a shell place (This PC) addressed by CLSID.
    #[cfg(windows)]
    #[test]
    fn shell_icon_for_app_and_this_pc() {
        let windir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".into());
        let app = super::platform_thumbnail(&format!(r"{windir}\explorer.exe"), 32, true, false);
        assert!(app.is_some_and(|t| t.starts_with("data:image/png;base64,")));
        let pc = super::platform_thumbnail("shell:::{20D04FE0-3AEA-1069-A2D8-08002B30309D}", 32, true, false);
        assert!(pc.is_some_and(|t| t.starts_with("data:image/png;base64,")));
    }
}
