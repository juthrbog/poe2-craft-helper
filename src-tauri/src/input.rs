//! Sends the single Ctrl+C key press that asks the game to copy the hovered item.

/// The four keyboard events of one Ctrl+C key press, in order:
/// Ctrl down, C down, C up, Ctrl up. `true` means key up.
pub const CTRL_C_SEQUENCE: [(u16, bool); 4] = [
    (VK_CONTROL, false),
    (VK_C, false),
    (VK_C, true),
    (VK_CONTROL, true),
];
const VK_CONTROL: u16 = 0x11;
const VK_C: u16 = 0x43;

/// Sends one Ctrl+C key press with one `SendInput` call.
/// If Alt is still held from the hotkey, the game gets Ctrl+Alt+C, which also copies the item
/// (with the advanced mod descriptions).
#[cfg(windows)]
pub fn send_ctrl_c() {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
        VIRTUAL_KEY,
    };

    let inputs: Vec<INPUT> = CTRL_C_SEQUENCE
        .iter()
        .map(|&(vk, up)| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: 0,
                    dwFlags: if up {
                        KEYEVENTF_KEYUP
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        })
        .collect();
    // SAFETY: `inputs` is a valid slice of INPUT structs and cbsize is the struct size.
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        log::warn!("SendInput sent {sent} of {} events", inputs.len());
    }
}

#[cfg(not(windows))]
pub fn send_ctrl_c() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sequence_is_one_balanced_key_press() {
        // Every key that goes down comes back up, and only Ctrl and C are used.
        let downs: Vec<u16> = CTRL_C_SEQUENCE
            .iter()
            .filter(|e| !e.1)
            .map(|e| e.0)
            .collect();
        let ups: Vec<u16> = CTRL_C_SEQUENCE
            .iter()
            .filter(|e| e.1)
            .map(|e| e.0)
            .collect();
        assert_eq!(downs, vec![VK_CONTROL, VK_C]);
        assert_eq!(ups, vec![VK_C, VK_CONTROL]);
    }
}
