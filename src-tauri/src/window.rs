//! Placing and showing the panel window without taking focus from the game.

use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

pub const PANEL_LABEL: &str = "panel";
/// Logical size of the panel (same as tauri.conf.json).
pub const PANEL_WIDTH: f64 = 520.0;
pub const PANEL_HEIGHT: f64 = 640.0;
/// Gap between the cursor and the panel, in logical pixels.
pub const CURSOR_OFFSET_X: f64 = 24.0;
/// The panel top starts this far above the cursor, in logical pixels.
pub const CURSOR_OFFSET_Y: f64 = 40.0;
/// The window never gets shorter than this (logical pixels).
pub const MIN_PANEL_HEIGHT: f64 = 60.0;
/// Fixed position for the debug hook (physical pixels).
pub const DEBUG_POSITION: (i32, i32) = (100, 100);

/// A rectangle in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    pub fn right(&self) -> i32 {
        self.x + self.w
    }
    #[cfg(test)]
    pub fn bottom(&self) -> i32 {
        self.y + self.h
    }
}

/// Clamps `start..start+len` into `lo..lo+span`. If it does not fit, it starts at `lo`.
fn clamp_axis(start: i32, len: i32, lo: i32, span: i32) -> i32 {
    let hi = lo + span - len;
    if hi < lo {
        lo
    } else {
        start.clamp(lo, hi)
    }
}

/// Top-left position for a panel of size `w` x `h` next to the cursor.
///
/// The panel goes `offset_x` to the right of the cursor. If it does not fit,
/// it flips to the left of the cursor. Then it is clamped fully inside `work`.
pub fn place_panel(
    cursor: (i32, i32),
    w: i32,
    h: i32,
    work: Rect,
    offset_x: i32,
    offset_y: i32,
) -> (i32, i32) {
    let (cx, cy) = cursor;
    let mut x = cx + offset_x;
    if x + w > work.right() {
        x = cx - offset_x - w;
    }
    let x = clamp_axis(x, w, work.x, work.w);
    let y = clamp_axis(cy - offset_y, h, work.y, work.h);
    (x, y)
}

/// Physical panel size for a monitor scale factor.
pub fn panel_size(scale: f64) -> (i32, i32) {
    let s = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    (
        (PANEL_WIDTH * s).round() as i32,
        (PANEL_HEIGHT * s).round() as i32,
    )
}

/// Physical window height for content that is `css_height` CSS pixels tall, between a small
/// minimum and `max` (the height the panel was shown with).
pub fn fit_height(css_height: f64, scale: f64, max: i32) -> i32 {
    let s = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    if !css_height.is_finite() || css_height <= 0.0 {
        return max;
    }
    let min = ((MIN_PANEL_HEIGHT * s).round() as i32).min(max);
    ((css_height * s).ceil() as i32).clamp(min, max)
}

pub fn panel<R: Runtime>(app: &AppHandle<R>) -> Option<WebviewWindow<R>> {
    app.get_webview_window(PANEL_LABEL)
}

/// Computes where the panel should go: next to the cursor, inside the work
/// area of the monitor under the cursor. Returns (x, y, w, h) in physical pixels.
pub fn rect_near_cursor<R: Runtime>(app: &AppHandle<R>) -> (i32, i32, i32, i32) {
    let cursor = app
        .cursor_position()
        .map(|p| (p.x.round() as i32, p.y.round() as i32))
        .unwrap_or((DEBUG_POSITION.0, DEBUG_POSITION.1));
    let monitor = app
        .monitor_from_point(cursor.0 as f64, cursor.1 as f64)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        let (w, h) = panel_size(1.0);
        return (cursor.0 + CURSOR_OFFSET_X as i32, cursor.1, w, h);
    };
    let scale = monitor.scale_factor();
    let wa = monitor.work_area();
    let work = Rect {
        x: wa.position.x,
        y: wa.position.y,
        w: wa.size.width as i32,
        h: wa.size.height as i32,
    };
    // Never larger than the work area; the page scrolls inside.
    let (w, h) = panel_size(scale);
    let (w, h) = (w.min(work.w.max(1)), h.min(work.h.max(1)));
    let (x, y) = place_panel(
        cursor,
        w,
        h,
        work,
        (CURSOR_OFFSET_X * scale).round() as i32,
        (CURSOR_OFFSET_Y * scale).round() as i32,
    );
    (x, y, w, h)
}

pub fn debug_rect<R: Runtime>(app: &AppHandle<R>) -> (i32, i32, i32, i32) {
    let scale = app
        .monitor_from_point(DEBUG_POSITION.0 as f64, DEBUG_POSITION.1 as f64)
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    let (w, h) = panel_size(scale);
    (DEBUG_POSITION.0, DEBUG_POSITION.1, w, h)
}

#[cfg(windows)]
mod native {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, GetWindowRect, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE,
        HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE,
        SW_SHOWNOACTIVATE, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };

    /// Adds WS_EX_NOACTIVATE and WS_EX_TOOLWINDOW (and drops WS_EX_APPWINDOW).
    pub fn apply_overlay_style(hwnd: HWND) {
        // SAFETY: hwnd is our own live top-level window.
        unsafe {
            let old = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let new = (old | (WS_EX_NOACTIVATE.0 | WS_EX_TOOLWINDOW.0) as isize)
                & !(WS_EX_APPWINDOW.0 as isize);
            if new != old {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new);
            }
        }
    }

    fn current_rect(hwnd: HWND) -> Option<(i32, i32, i32, i32)> {
        let mut r = RECT::default();
        // SAFETY: hwnd is our own live window; r is a valid out pointer.
        unsafe { GetWindowRect(hwnd, &mut r) }.ok()?;
        Some((r.left, r.top, r.right - r.left, r.bottom - r.top))
    }

    /// Sets position and size (no z-order change, no activation). If Windows changed the size
    /// on the way (a DPI change while moving to another monitor makes tao rescale the window),
    /// sets it once more.
    pub fn set_rect(hwnd: HWND, x: i32, y: i32, w: i32, h: i32) {
        let flags = SWP_NOACTIVATE | SWP_NOZORDER;
        // SAFETY: hwnd is our own live top-level window.
        unsafe {
            if let Err(e) = SetWindowPos(hwnd, None, x, y, w, h, flags) {
                log::warn!("SetWindowPos failed: {e}");
            }
            if let Some(now) = current_rect(hwnd) {
                if now != (x, y, w, h) {
                    log::debug!(
                        "panel rect {now:?} != wanted {:?}; setting again",
                        (x, y, w, h)
                    );
                    let _ = SetWindowPos(hwnd, None, x, y, w, h, flags);
                }
            }
        }
    }

    pub fn show_no_activate(hwnd: HWND, x: i32, y: i32, w: i32, h: i32) {
        apply_overlay_style(hwnd);
        // SAFETY: hwnd is our own live top-level window.
        unsafe {
            // 1. Move only. If this crosses to a monitor with another DPI, WM_DPICHANGED comes
            //    now and tao rescales the window. 2. Then set the final size, which is already
            //    in physical pixels for the target monitor, so it is not scaled twice.
            let _ = SetWindowPos(
                hwnd,
                None,
                x,
                y,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE,
            );
            set_rect(hwnd, x, y, w, h);
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            // Showing can also bring a DPI change: check the size again.
            if current_rect(hwnd) != Some((x, y, w, h)) {
                set_rect(hwnd, x, y, w, h);
            }
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            );
            log::debug!(
                "panel shown at {x},{y} {w}x{h}, visible={}",
                windows::Win32::UI::WindowsAndMessaging::IsWindowVisible(hwnd).as_bool()
            );
        }
    }

    pub fn hide(hwnd: HWND) {
        // SAFETY: hwnd is our own live top-level window.
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    }
}

/// Sets the no-activate / tool-window styles. Call once at startup.
pub fn init_overlay<R: Runtime>(win: &WebviewWindow<R>) {
    #[cfg(windows)]
    match win.hwnd() {
        Ok(hwnd) => native::apply_overlay_style(hwnd),
        Err(e) => log::warn!("no HWND for panel: {e}"),
    }
    #[cfg(not(windows))]
    let _ = win;
}

/// Moves the panel to (x, y), sizes it and shows it without taking focus.
/// Must run on the main thread.
pub fn show_at<R: Runtime>(win: &WebviewWindow<R>, rect: (i32, i32, i32, i32)) {
    let (x, y, w, h) = rect;
    #[cfg(windows)]
    match win.hwnd() {
        Ok(hwnd) => native::show_no_activate(hwnd, x, y, w, h),
        Err(e) => log::warn!("no HWND for panel: {e}"),
    }
    #[cfg(not(windows))]
    {
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        let _ = win.set_size(tauri::PhysicalSize::new(w as u32, h as u32));
        let _ = win.show();
    }
}

/// Sets the panel position and size (physical pixels) without taking focus.
/// Must run on the main thread.
pub fn set_rect<R: Runtime>(win: &WebviewWindow<R>, rect: (i32, i32, i32, i32)) {
    let (x, y, w, h) = rect;
    #[cfg(windows)]
    match win.hwnd() {
        Ok(hwnd) => native::set_rect(hwnd, x, y, w, h),
        Err(e) => log::warn!("no HWND for panel: {e}"),
    }
    #[cfg(not(windows))]
    {
        let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        let _ = win.set_size(tauri::PhysicalSize::new(w as u32, h as u32));
    }
}

/// Hides the panel. Must run on the main thread.
pub fn hide<R: Runtime>(win: &WebviewWindow<R>) {
    #[cfg(windows)]
    match win.hwnd() {
        Ok(hwnd) => native::hide(hwnd),
        Err(e) => log::warn!("no HWND for panel: {e}"),
    }
    #[cfg(not(windows))]
    let _ = win.hide();
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORK: Rect = Rect {
        x: 0,
        y: 0,
        w: 1920,
        h: 1040,
    };

    #[test]
    fn places_right_of_cursor() {
        assert_eq!(place_panel((500, 300), 520, 640, WORK, 24, 40), (524, 260));
    }

    #[test]
    fn flips_left_near_right_edge() {
        // 1500 + 24 + 520 = 2044 > 1920, so flip: 1500 - 24 - 520 = 956
        assert_eq!(place_panel((1500, 300), 520, 640, WORK, 24, 40), (956, 260));
    }

    #[test]
    fn clamps_bottom_and_top() {
        assert_eq!(place_panel((100, 1000), 520, 640, WORK, 24, 40), (124, 400));
        assert_eq!(place_panel((100, 10), 520, 640, WORK, 24, 40), (124, 0));
    }

    #[test]
    fn clamps_left_after_flip_on_narrow_area() {
        let narrow = Rect {
            x: 0,
            y: 0,
            w: 800,
            h: 1040,
        };
        // Right: 400+24+520 = 944 > 800 -> flip to 400-24-520 = -144 -> clamp to 0
        assert_eq!(place_panel((400, 300), 520, 640, narrow, 24, 40), (0, 260));
    }

    #[test]
    fn panel_bigger_than_work_area_starts_at_origin() {
        let tiny = Rect {
            x: 10,
            y: 20,
            w: 300,
            h: 300,
        };
        assert_eq!(place_panel((50, 50), 520, 640, tiny, 24, 40), (10, 20));
    }

    #[test]
    fn second_monitor_with_negative_coordinates() {
        // Monitor left of the primary one, taskbar at top (work area starts at y=40).
        let left = Rect {
            x: -2560,
            y: 40,
            w: 2560,
            h: 1400,
        };
        assert_eq!(place_panel((-100, 60), 520, 640, left, 24, 40), (-644, 40));
        assert_eq!(
            place_panel((-2500, 700), 520, 640, left, 24, 40),
            (-2476, 660)
        );
    }

    #[test]
    fn result_always_inside_work_area() {
        for cx in (-50..2000).step_by(37) {
            for cy in (-50..1100).step_by(41) {
                let (x, y) = place_panel((cx, cy), 520, 640, WORK, 24, 40);
                assert!(
                    x >= WORK.x && x + 520 <= WORK.right(),
                    "x={x} for {cx},{cy}"
                );
                assert!(
                    y >= WORK.y && y + 640 <= WORK.bottom(),
                    "y={y} for {cx},{cy}"
                );
            }
        }
    }

    #[test]
    fn fit_height_clamps() {
        assert_eq!(fit_height(240.0, 1.0, 640), 240);
        assert_eq!(fit_height(240.4, 1.0, 640), 241);
        assert_eq!(fit_height(240.0, 1.5, 960), 360);
        assert_eq!(fit_height(5000.0, 1.0, 640), 640);
        assert_eq!(fit_height(10.0, 1.0, 640), 60);
        assert_eq!(fit_height(10.0, 2.0, 1280), 120);
        assert_eq!(fit_height(f64::NAN, 1.0, 640), 640);
        assert_eq!(fit_height(0.0, 1.0, 640), 640);
        assert_eq!(fit_height(100.0, 1.0, 40), 40);
    }

    #[test]
    fn panel_size_scales() {
        assert_eq!(panel_size(1.0), (520, 640));
        assert_eq!(panel_size(1.5), (780, 960));
        assert_eq!(panel_size(0.0), (520, 640));
        assert_eq!(panel_size(f64::NAN), (520, 640));
    }
}
