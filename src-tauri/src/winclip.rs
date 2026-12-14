//! Raw Win32 clipboard access: the sequence number, and saving and restoring
//! every clipboard format (text, rich text, HTML, images, copied files).
//!
//! arboard only handles text and images, so the copy uses these functions to
//! put back exactly what the user had.

use std::time::{Duration, Instant};

use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
    GetClipboardFormatNameW, GetClipboardSequenceNumber, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};

/// Saved formats bigger than this in total are dropped (a huge Excel copy, for example).
const MAX_SNAPSHOT_BYTES: usize = 64 << 20;

/// Every format on the clipboard, as raw bytes, in the order Windows listed them.
#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub formats: Vec<(u32, Vec<u8>)>,
}

/// The clipboard sequence number. Windows adds one every time the clipboard content changes.
pub fn sequence() -> u32 {
    // SAFETY: no arguments, no memory access.
    unsafe { GetClipboardSequenceNumber() }
}

/// Closes the clipboard when dropped.
struct OpenGuard;

impl Drop for OpenGuard {
    fn drop(&mut self) {
        // SAFETY: we opened the clipboard in `open`.
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

/// Opens the clipboard. Tries again for up to `wait` if another program has it open.
fn open(wait: Duration) -> Result<OpenGuard, String> {
    let start = Instant::now();
    loop {
        // SAFETY: plain Win32 call; closed by OpenGuard.
        match unsafe { OpenClipboard(None) } {
            Ok(()) => return Ok(OpenGuard),
            Err(e) if start.elapsed() >= wait => {
                return Err(format!("clipboard is in use by another program: {e}"))
            }
            Err(_) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

/// True if a clipboard format holds plain memory (an HGLOBAL) that we can copy byte by byte.
///
/// Skipped: GDI handle formats (CF_BITMAP, CF_METAFILEPICT, CF_PALETTE, CF_ENHMETAFILE;
/// Windows makes CF_BITMAP again from CF_DIB), owner-display and private formats, and the OLE
/// formats that point at the old data object.
pub fn is_copyable_format(format: u32, name: Option<&str>) -> bool {
    match format {
        0 | 2 | 3 | 9 | 14 => false,
        0x0080..=0x008F => false, // CF_OWNERDISPLAY, CF_DSP*
        0x0200..=0x03FF => false, // CF_PRIVATEFIRST..CF_GDIOBJLAST
        _ => !matches!(
            name,
            Some("DataObject" | "Ole Private Data" | "OleClipboardPersistOnFlush")
        ),
    }
}

fn format_name(format: u32) -> Option<String> {
    if format < 0xC000 {
        return None;
    }
    let mut buf = [0u16; 256];
    // SAFETY: buffer we own; the function writes at most buf.len() chars.
    let n = unsafe { GetClipboardFormatNameW(format, &mut buf) };
    (n > 0).then(|| String::from_utf16_lossy(&buf[..(n as usize).min(buf.len())]))
}

/// Saves every copyable format. Fails only if the clipboard cannot be opened.
pub fn snapshot(wait: Duration) -> Result<Snapshot, String> {
    let _guard = open(wait)?;
    let mut snap = Snapshot::default();
    let mut total = 0usize;
    let mut format = 0u32;
    loop {
        // SAFETY: the clipboard is open (guard above).
        format = unsafe { EnumClipboardFormats(format) };
        if format == 0 {
            break;
        }
        if !is_copyable_format(format, format_name(format).as_deref()) {
            continue;
        }
        // SAFETY: the clipboard is open; the handle stays owned by the clipboard and we only
        // read from it between GlobalLock and GlobalUnlock.
        unsafe {
            let Ok(handle) = GetClipboardData(format) else {
                continue;
            };
            let hglobal = HGLOBAL(handle.0);
            let size = GlobalSize(hglobal);
            if size == 0 || total + size > MAX_SNAPSHOT_BYTES {
                continue;
            }
            let ptr = GlobalLock(hglobal);
            if ptr.is_null() {
                continue;
            }
            let bytes = std::slice::from_raw_parts(ptr as *const u8, size).to_vec();
            let _ = GlobalUnlock(hglobal);
            total += size;
            snap.formats.push((format, bytes));
        }
    }
    Ok(snap)
}

/// Empties the clipboard and puts the saved formats back.
pub fn restore(snap: &Snapshot, wait: Duration) -> Result<(), String> {
    let _guard = open(wait)?;
    // SAFETY: the clipboard is open (guard above).
    unsafe { EmptyClipboard() }.map_err(|e| format!("EmptyClipboard failed: {e}"))?;
    let mut failed = 0;
    for (format, bytes) in &snap.formats {
        // SAFETY: we allocate a movable global block, fill it while locked, and hand it to the
        // clipboard (which then owns it). If SetClipboardData fails we free it ourselves.
        unsafe {
            let Ok(hglobal) = GlobalAlloc(GMEM_MOVEABLE, bytes.len()) else {
                failed += 1;
                continue;
            };
            let ptr = GlobalLock(hglobal);
            if ptr.is_null() {
                let _ = GlobalFree(Some(hglobal));
                failed += 1;
                continue;
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
            let _ = GlobalUnlock(hglobal);
            if SetClipboardData(*format, Some(HANDLE(hglobal.0))).is_err() {
                let _ = GlobalFree(Some(hglobal));
                failed += 1;
            }
        }
    }
    if failed > 0 {
        log::warn!(
            "clipboard restore: {failed} of {} formats failed",
            snap.formats.len()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copyable_formats() {
        assert!(is_copyable_format(13, None)); // CF_UNICODETEXT
        assert!(is_copyable_format(1, None)); // CF_TEXT
        assert!(is_copyable_format(8, None)); // CF_DIB
        assert!(is_copyable_format(15, None)); // CF_HDROP
        assert!(is_copyable_format(0xC123, Some("HTML Format")));
        assert!(!is_copyable_format(2, None)); // CF_BITMAP
        assert!(!is_copyable_format(3, None)); // CF_METAFILEPICT
        assert!(!is_copyable_format(14, None)); // CF_ENHMETAFILE
        assert!(!is_copyable_format(0x0081, None)); // CF_DSPTEXT
        assert!(!is_copyable_format(0x0300, None)); // CF_GDIOBJFIRST
        assert!(!is_copyable_format(0xC200, Some("Ole Private Data")));
        assert!(!is_copyable_format(0xC201, Some("DataObject")));
    }

    /// Uses the real clipboard: run with `cargo test -- --ignored real_clipboard`.
    /// It puts an image and HTML on the clipboard, saves, overwrites with text, restores,
    /// and checks that the image and the HTML are back. It puts back what you had at the end.
    #[test]
    #[ignore]
    fn real_clipboard_roundtrip_keeps_image_and_html() {
        let wait = Duration::from_millis(500);
        let user = snapshot(wait).expect("snapshot of user clipboard");

        let mut cb = arboard::Clipboard::new().unwrap();
        let pixels = vec![200u8; 20 * 20 * 4];
        cb.set().html("<b>bold</b>", Some("bold")).unwrap();
        let html_seq = sequence();
        let saved_html = snapshot(wait).unwrap();
        cb.set_image(arboard::ImageData {
            width: 20,
            height: 20,
            bytes: pixels.into(),
        })
        .unwrap();
        let saved_img = snapshot(wait).unwrap();
        assert!(sequence() != html_seq);

        cb.set_text("Item Class: Belts").unwrap();
        restore(&saved_img, wait).unwrap();
        let img = cb.get_image().expect("image is back");
        assert_eq!((img.width, img.height), (20, 20));

        cb.set_text("Item Class: Belts").unwrap();
        restore(&saved_html, wait).unwrap();
        assert_eq!(cb.get_text().unwrap(), "bold");
        let html_fmt = format_names_on_clipboard();
        assert!(html_fmt.iter().any(|n| n == "HTML Format"), "{html_fmt:?}");

        restore(&user, wait).unwrap();
    }

    fn format_names_on_clipboard() -> Vec<String> {
        let _g = open(Duration::from_millis(500)).unwrap();
        let mut out = Vec::new();
        let mut f = 0;
        loop {
            f = unsafe { EnumClipboardFormats(f) };
            if f == 0 {
                break;
            }
            out.push(format_name(f).unwrap_or_else(|| f.to_string()));
        }
        out
    }
}
