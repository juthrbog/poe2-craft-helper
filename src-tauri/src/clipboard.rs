//! Clipboard access and the one-key-press item copy.
//!
//! GGG policy: one action per key press. `copy_item_from_game` sends exactly
//! one Ctrl+C key press (one SendInput call) and nothing else.
//!
//! We do not clear the clipboard. Instead we read the clipboard sequence number
//! (Windows adds one each time the content changes) before the key press, and
//! accept only item text that arrived after it changed. We save every clipboard
//! format first and put them back only when the game really wrote.

use std::time::{Duration, Instant};

pub const POLL_INTERVAL: Duration = Duration::from_millis(25);
pub const POLL_TIMEOUT: Duration = Duration::from_millis(600);
/// After a timeout, keep watching this long for a late write from the game, so we can
/// still put the user's clipboard back.
pub const LATE_GRACE: Duration = Duration::from_millis(1500);
/// How long to wait for another program to let go of the clipboard.
pub const OPEN_WAIT: Duration = Duration::from_millis(250);

/// True if the text looks like an item copied from the game.
pub fn is_item_text(text: &str) -> bool {
    text.trim_start_matches('\u{feff}')
        .trim_start()
        .starts_with("Item Class:")
}

/// The clipboard operations the copy needs. The real one is `WinBackend`; tests use a fake.
pub trait Backend {
    type Snapshot;
    fn sequence(&mut self) -> u32;
    fn read_text(&mut self) -> Option<String>;
    /// Saves the whole clipboard. Err if it cannot be opened (another program holds it).
    fn snapshot(&mut self) -> Result<Self::Snapshot, String>;
    fn restore(&mut self, snap: &Self::Snapshot) -> Result<(), String>;
    /// Sends the single Ctrl+C key press.
    fn send_copy(&mut self);
}

/// Result of one copy attempt.
#[derive(Debug)]
pub enum CopyOutcome<S> {
    /// The game wrote item text. The user's clipboard is already put back.
    Item(String),
    /// The clipboard could not be opened. No key was sent.
    Locked(String),
    /// Nothing new arrived in time. `seq` is the sequence number before the key press;
    /// `snapshot` is the user's clipboard, for `watch_late_write`.
    Timeout { seq: u32, snapshot: S },
    /// Some other program wrote non-item content. We leave it alone.
    OtherWrite,
}

/// Saves the clipboard, sends one Ctrl+C, and waits for new item text.
pub fn copy_with<B: Backend>(
    b: &mut B,
    interval: Duration,
    timeout: Duration,
) -> CopyOutcome<B::Snapshot> {
    let snapshot = match b.snapshot() {
        Ok(s) => s,
        Err(e) => return CopyOutcome::Locked(e),
    };
    let seq = b.sequence();
    b.send_copy();
    let start = Instant::now();
    loop {
        std::thread::sleep(interval);
        if b.sequence() != seq {
            if let Some(text) = b.read_text().filter(|t| is_item_text(t)) {
                if let Err(e) = b.restore(&snapshot) {
                    log::warn!("clipboard restore failed: {e}");
                }
                return CopyOutcome::Item(text);
            }
        }
        if start.elapsed() >= timeout {
            break;
        }
    }
    if b.sequence() != seq {
        // Something changed, but it is not item text: maybe the user copied something.
        return CopyOutcome::OtherWrite;
    }
    CopyOutcome::Timeout { seq, snapshot }
}

/// After a timeout: if the game writes item text late (within `grace`), put the user's
/// clipboard back. Stops at the first change. Returns true if it restored.
pub fn watch_late_write<B: Backend>(
    b: &mut B,
    seq: u32,
    snapshot: &B::Snapshot,
    interval: Duration,
    grace: Duration,
) -> bool {
    let start = Instant::now();
    while start.elapsed() < grace {
        std::thread::sleep(interval);
        if b.sequence() == seq {
            continue;
        }
        if b.read_text().is_some_and(|t| is_item_text(&t)) {
            if let Err(e) = b.restore(snapshot) {
                log::warn!("late clipboard restore failed: {e}");
                return false;
            }
            log::info!("game wrote the item late; clipboard restored");
            return true;
        }
        return false;
    }
    false
}

/// Reads the clipboard text. Returns `None` if the clipboard has no text.
pub fn read_text() -> Option<String> {
    let mut cb = arboard::Clipboard::new()
        .map_err(|e| log::warn!("clipboard open failed: {e}"))
        .ok()?;
    match cb.get_text() {
        Ok(t) => Some(t),
        Err(arboard::Error::ContentNotAvailable) => None,
        Err(e) => {
            log::warn!("clipboard read failed: {e}");
            None
        }
    }
}

#[cfg(windows)]
pub struct WinBackend;

#[cfg(windows)]
impl Backend for WinBackend {
    type Snapshot = crate::winclip::Snapshot;
    fn sequence(&mut self) -> u32 {
        crate::winclip::sequence()
    }
    fn read_text(&mut self) -> Option<String> {
        read_text()
    }
    fn snapshot(&mut self) -> Result<Self::Snapshot, String> {
        crate::winclip::snapshot(OPEN_WAIT)
    }
    fn restore(&mut self, snap: &Self::Snapshot) -> Result<(), String> {
        crate::winclip::restore(snap, Duration::from_millis(1000))
    }
    fn send_copy(&mut self) {
        crate::input::send_ctrl_c();
    }
}

/// Copies the hovered item from the game.
///
/// 1. Save every clipboard format. If the clipboard is in use, send no key and read it instead.
/// 2. Note the clipboard sequence number.
/// 3. Send one Ctrl+C key press.
/// 4. Every 25 ms, up to 600 ms: if the clipboard changed and holds item text, take it.
/// 5. Put the saved clipboard back (only when the game wrote).
///
/// If the game is slow, a background thread watches 1.5 s more and puts the clipboard back
/// if the item text arrives late.
#[cfg(windows)]
pub fn copy_item_from_game() -> Option<String> {
    let mut b = WinBackend;
    match copy_with(&mut b, POLL_INTERVAL, POLL_TIMEOUT) {
        CopyOutcome::Item(text) => Some(text),
        CopyOutcome::Locked(e) => {
            log::warn!("{e}; no key sent, reading the clipboard instead");
            read_text()
        }
        CopyOutcome::OtherWrite => {
            log::info!("clipboard changed but holds no item text");
            None
        }
        CopyOutcome::Timeout { seq, snapshot } => {
            log::info!("no item text after {POLL_TIMEOUT:?}; watching for a late write");
            std::thread::spawn(move || {
                watch_late_write(&mut WinBackend, seq, &snapshot, POLL_INTERVAL, LATE_GRACE);
            });
            None
        }
    }
}

#[cfg(not(windows))]
pub fn copy_item_from_game() -> Option<String> {
    read_text()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn item_text_detection() {
        assert!(is_item_text("Item Class: Belts\nRarity: Rare\n"));
        assert!(is_item_text("\r\nItem Class: Belts"));
        assert!(is_item_text("\u{feff}Item Class: Belts"));
        assert!(!is_item_text(""));
        assert!(!is_item_text("hello"));
        assert!(!is_item_text("Rarity: Rare\nItem Class: Belts"));
        assert!(!is_item_text("item class: belts"));
    }

    #[test]
    fn real_fixture_is_item_text() {
        let text = include_str!("../../test/fixtures/real-1.0-rare-belt-advanced.txt");
        assert!(is_item_text(text));
    }

    const ITEM: &str = "Item Class: Belts\nRarity: Rare";

    /// A fake clipboard. The "game" writes `game_writes` this long after the key press.
    struct Fake {
        seq: u32,
        content: Option<String>,
        locked: bool,
        game_writes: Option<(Duration, String)>,
        pressed_at: Option<Instant>,
        keys_sent: u32,
        restores: Vec<Option<String>>,
    }

    impl Fake {
        fn new(content: Option<&str>) -> Self {
            Fake {
                seq: 7,
                content: content.map(String::from),
                locked: false,
                game_writes: None,
                pressed_at: None,
                keys_sent: 0,
                restores: Vec::new(),
            }
        }
        fn game_after(mut self, ms: u64, text: &str) -> Self {
            self.game_writes = Some((Duration::from_millis(ms), text.to_string()));
            self
        }
        fn tick(&mut self) {
            if let (Some(at), Some((delay, _))) = (self.pressed_at, &self.game_writes) {
                if at.elapsed() >= *delay {
                    let (_, text) = self.game_writes.take().unwrap();
                    self.content = Some(text);
                    self.seq += 1;
                }
            }
        }
    }

    impl Backend for Fake {
        type Snapshot = Option<String>;
        fn sequence(&mut self) -> u32 {
            self.tick();
            self.seq
        }
        fn read_text(&mut self) -> Option<String> {
            self.tick();
            self.content.clone()
        }
        fn snapshot(&mut self) -> Result<Option<String>, String> {
            if self.locked {
                Err("locked".into())
            } else {
                Ok(self.content.clone())
            }
        }
        fn restore(&mut self, snap: &Option<String>) -> Result<(), String> {
            self.content = snap.clone();
            self.seq += 1;
            self.restores.push(snap.clone());
            Ok(())
        }
        fn send_copy(&mut self) {
            self.keys_sent += 1;
            self.pressed_at = Some(Instant::now());
        }
    }

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn game_write_is_taken_and_clipboard_restored() {
        let mut f = Fake::new(Some("USER TEXT")).game_after(10, ITEM);
        match copy_with(&mut f, MS, Duration::from_millis(300)) {
            CopyOutcome::Item(t) => assert_eq!(t, ITEM),
            o => panic!("unexpected {o:?}"),
        }
        assert_eq!(f.keys_sent, 1);
        assert_eq!(f.content.as_deref(), Some("USER TEXT"));
        assert_eq!(f.restores.len(), 1);
    }

    #[test]
    fn stale_item_text_is_not_read_and_nothing_is_cleared() {
        // An old item is on the clipboard and the game copies nothing.
        let mut f = Fake::new(Some("Item Class: Rings\nRarity: Magic"));
        match copy_with(&mut f, MS, Duration::from_millis(30)) {
            CopyOutcome::Timeout { .. } => {}
            o => panic!("unexpected {o:?}"),
        }
        assert_eq!(f.keys_sent, 1);
        assert!(
            f.restores.is_empty(),
            "no write by the game: nothing to restore"
        );
        assert_eq!(
            f.content.as_deref(),
            Some("Item Class: Rings\nRarity: Magic")
        );
    }

    #[test]
    fn locked_clipboard_sends_no_key() {
        let mut f = Fake::new(Some("USER TEXT")).game_after(1, ITEM);
        f.locked = true;
        assert!(matches!(
            copy_with(&mut f, MS, Duration::from_millis(30)),
            CopyOutcome::Locked(_)
        ));
        assert_eq!(f.keys_sent, 0);
        assert_eq!(f.content.as_deref(), Some("USER TEXT"));
    }

    #[test]
    fn other_write_is_left_alone() {
        let mut f = Fake::new(Some("USER TEXT")).game_after(5, "the user copied this");
        assert!(matches!(
            copy_with(&mut f, MS, Duration::from_millis(40)),
            CopyOutcome::OtherWrite
        ));
        assert!(f.restores.is_empty());
        assert_eq!(f.content.as_deref(), Some("the user copied this"));
    }

    #[test]
    fn late_game_write_is_restored_after_timeout() {
        let mut f = Fake::new(Some("USER TEXT")).game_after(80, ITEM);
        let (seq, snap) = match copy_with(&mut f, MS, Duration::from_millis(30)) {
            CopyOutcome::Timeout { seq, snapshot } => (seq, snapshot),
            o => panic!("unexpected {o:?}"),
        };
        assert!(watch_late_write(
            &mut f,
            seq,
            &snap,
            MS,
            Duration::from_millis(500)
        ));
        assert_eq!(f.content.as_deref(), Some("USER TEXT"));
        assert_eq!(f.keys_sent, 1);
    }

    #[test]
    fn late_watch_gives_up_after_grace() {
        let mut f = Fake::new(Some("USER TEXT"));
        let (seq, snap) = match copy_with(&mut f, MS, Duration::from_millis(10)) {
            CopyOutcome::Timeout { seq, snapshot } => (seq, snapshot),
            o => panic!("unexpected {o:?}"),
        };
        let start = Instant::now();
        assert!(!watch_late_write(
            &mut f,
            seq,
            &snap,
            MS,
            Duration::from_millis(30)
        ));
        assert!(start.elapsed() >= Duration::from_millis(30));
        assert!(f.restores.is_empty());
    }
}
