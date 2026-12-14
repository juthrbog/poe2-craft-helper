//! Detects whether the foreground window is Path of Exile 2.
//!
//! We only look at the window title, the window class and the process file name.
//! We never read the game's memory.
//!
//! A title that only *starts* with "Path of Exile 2" is not enough on its own: a browser tab
//! ("Path of Exile 2 on Steam - Google Chrome") starts the same way, and we must not send
//! Ctrl+C to it.

pub const GAME_TITLE: &str = "Path of Exile 2";
/// Window class of the game window.
pub const GAME_WINDOW_CLASS: &str = "POEWindowClass";

/// True if the title is exactly the game title.
pub fn is_exact_game_title(title: &str) -> bool {
    title.trim() == GAME_TITLE
}

/// True if a window title starts with the game name (for example "Path of Exile 2 (DX12)").
pub fn is_game_title(title: &str) -> bool {
    title.trim_start().starts_with(GAME_TITLE)
}

/// True if a process file name (or full path) belongs to the game,
/// for example `PathOfExile_x64.exe`, `PathOfExileSteam.exe` or `PathOfExile.exe`.
pub fn is_game_process(exe: &str) -> bool {
    let name = exe
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(exe)
        .to_ascii_lowercase();
    name.starts_with("pathofexile") && name.ends_with(".exe")
}

/// The game is in front if:
/// - the process is the game, or
/// - the title starts with the game name and the window class is the game's window class, or
/// - the process is unknown (it could not be read) and the title is exactly the game title.
///
/// A known process that is not the game never counts: File Explorer showing the install folder
/// "Path of Exile 2" has exactly that title.
pub fn is_game(title: &str, exe: Option<&str>, class: &str) -> bool {
    match exe {
        Some(exe) if is_game_process(exe) => true,
        _ if is_game_title(title) && class == GAME_WINDOW_CLASS => true,
        Some(_) => false,
        None => is_exact_game_title(title),
    }
}

/// Checks the current foreground window.
#[cfg(windows)]
pub fn foreground_is_game() -> bool {
    let (title, exe, class) = native::foreground_info();
    let result = is_game(&title, exe.as_deref(), &class);
    log::debug!("foreground window: title={title:?} class={class:?} exe={exe:?} game={result}");
    result
}

#[cfg(not(windows))]
pub fn foreground_is_game() -> bool {
    false
}

#[cfg(windows)]
mod native {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId,
    };

    /// Returns the title, process path and window class of the foreground window.
    pub fn foreground_info() -> (String, Option<String>, String) {
        // SAFETY: plain Win32 calls with buffers we own; the process handle is closed below.
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.0.is_null() {
                return (String::new(), None, String::new());
            }
            let mut buf = [0u16; 512];
            let n = GetWindowTextW(hwnd, &mut buf).max(0) as usize;
            let title = String::from_utf16_lossy(&buf[..n.min(buf.len())]);
            let mut cbuf = [0u16; 256];
            let n = GetClassNameW(hwnd, &mut cbuf).max(0) as usize;
            let class = String::from_utf16_lossy(&cbuf[..n.min(cbuf.len())]);

            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 {
                return (title, None, class);
            }
            let exe = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                Ok(handle) => {
                    let mut path = [0u16; 1024];
                    let mut len = path.len() as u32;
                    let res = QueryFullProcessImageNameW(
                        handle,
                        PROCESS_NAME_WIN32,
                        PWSTR(path.as_mut_ptr()),
                        &mut len,
                    );
                    let _ = CloseHandle(handle);
                    res.ok()
                        .map(|_| String::from_utf16_lossy(&path[..(len as usize).min(path.len())]))
                }
                Err(_) => None,
            };
            (title, exe, class)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_matches() {
        assert!(is_game_title("Path of Exile 2"));
        assert!(is_game_title("Path of Exile 2 (DX12)"));
        assert!(is_game_title("  Path of Exile 2"));
        assert!(!is_game_title("Path of Exile"));
        assert!(!is_game_title("Path of Exile 1"));
        assert!(!is_game_title("Notepad - Path of Exile 2.txt"));
        assert!(!is_game_title(""));
    }

    #[test]
    fn process_matches() {
        assert!(is_game_process("PathOfExile.exe"));
        assert!(is_game_process("PathOfExile_x64.exe"));
        assert!(is_game_process("PathOfExileSteam.exe"));
        assert!(is_game_process(
            r"C:\Program Files (x86)\Steam\steamapps\common\Path of Exile 2\PathOfExileSteam.exe"
        ));
        assert!(is_game_process("C:/Games/PoE2/pathofexile_x64.EXE"));
        assert!(!is_game_process("notepad.exe"));
        assert!(!is_game_process(r"C:\PathOfExile\launcher.exe"));
        assert!(!is_game_process("PathOfExile.txt"));
    }

    #[test]
    fn game_detection() {
        assert!(is_game("Path of Exile 2", None, ""));
        assert!(!is_game(
            "Path of Exile 2",
            Some("explorer.exe"),
            "CabinetWClass"
        ));
        assert!(is_game(
            "Path of Exile 2",
            Some("unknown.exe"),
            GAME_WINDOW_CLASS
        ));
        assert!(is_game("", Some("PathOfExileSteam.exe"), ""));
        assert!(is_game("Path of Exile 2 (DX12)", None, GAME_WINDOW_CLASS));
        assert!(!is_game(
            "Path of Exile 2 (DX12)",
            None,
            "Chrome_WidgetWin_1"
        ));
        assert!(!is_game("Chrome", Some("chrome.exe"), "Chrome_WidgetWin_1"));
        assert!(!is_game("Chrome", None, ""));
    }

    #[test]
    fn browser_tabs_about_the_game_are_not_the_game() {
        let chrome = Some(r"C:\Program Files\Google\Chrome\Application\chrome.exe");
        assert!(!is_game(
            "Path of Exile 2 on Steam - Google Chrome",
            chrome,
            "Chrome_WidgetWin_1"
        ));
        assert!(!is_game(
            "Path of Exile 2 - Crafting guide - YouTube - Mozilla Firefox",
            Some("firefox.exe"),
            "MozillaWindowClass"
        ));
        assert!(!is_game(
            "Path of Exile 2 on Steam - Google Chrome",
            None,
            ""
        ));
    }
}
