//! OS の操作の無い時間（最後のキーやマウスの入力からのミリ秒）を読む。
//!
//! 通知の並びを読むたびにサーバへ添え（`notify::feed::Cursor::path_with_idle`）、
//! サーバは利用者がこの PC の前にいる間、スマホへの通知を送らない（server の live/presence.ts）。
//! Windows は GetLastInputInfo、macOS は CGEventSourceSecondsSinceLastEventType で読む。
//! ほかの OS と、読めなかったときは None で、サーバは在席としない（今までどおりスマホへ送る）。

/// 最後の入力からのミリ秒。読めなければ None。
#[cfg(windows)]
pub fn idle_ms() -> Option<u64> {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: cbSize を入れた LASTINPUTINFO を渡すだけで、OS はその中に時刻を書く。
    let ok = unsafe { GetLastInputInfo(&mut info) }.as_bool();
    if !ok {
        return None;
    }
    // SAFETY: 引数の無い読み取りだけの呼び出し。
    let now = unsafe { GetTickCount() };
    // どちらも起動からのミリ秒（32 ビット）で、約 49 日で一周するので、差は一周を考えて取る。
    Some(u64::from(now.wrapping_sub(info.dwTime)))
}

#[cfg(target_os = "macos")]
pub fn idle_ms() -> Option<u64> {
    /// kCGEventSourceStateHIDSystemState。物理の入力機器の状態。
    const HID_SYSTEM_STATE: i32 = 1;
    /// kCGAnyInputEventType。
    const ANY_INPUT_EVENT: u32 = u32::MAX;
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    }
    // SAFETY: 値を渡して秒数を受け取るだけの呼び出し。
    let secs = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT_EVENT) };
    millis_of(secs)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn idle_ms() -> Option<u64> {
    None
}

/// サーバへ添える操作の無い時間。この PC が OS の通知を出せるとき（受け取るのスイッチが入っていて、OS の許可がある）だけ添える。
/// 出せないのに添えると、サーバがスマホへ送らず、どこにも通知が出ないからである。
/// `status` は `notify::status_name` の名前で、許可（granted）だけを出せるとみなす。
pub fn idle_to_send(enabled: bool, status: &str, idle: Option<u64>) -> Option<u64> {
    if enabled && status == "granted" {
        idle
    } else {
        None
    }
}

/// 秒（小数）をミリ秒にする。負、非数、大きすぎる値は None。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn millis_of(secs: f64) -> Option<u64> {
    if !secs.is_finite() || secs < 0.0 || secs > 1.0e9 {
        return None;
    }
    Some((secs * 1000.0) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seconds_become_milliseconds_and_bad_values_are_dropped() {
        assert_eq!(millis_of(1.5), Some(1500));
        assert_eq!(millis_of(0.0), Some(0));
        assert_eq!(millis_of(-1.0), None);
        assert_eq!(millis_of(f64::NAN), None);
        assert_eq!(millis_of(f64::INFINITY), None);
    }

    #[test]
    fn the_idle_time_is_sent_only_when_this_pc_can_show_notices() {
        // 受け取るのスイッチが入っていて、OS の許可がある：送る。
        assert_eq!(idle_to_send(true, "granted", Some(500)), Some(500));
        // スイッチが切れている、許可が無い・未決・尋ねられない：送らない（サーバは在席とせず、スマホへ送る）。
        assert_eq!(idle_to_send(false, "granted", Some(500)), None);
        for status in ["denied", "undetermined", "unsupported"] {
            assert_eq!(idle_to_send(true, status, Some(500)), None);
        }
        // 読めない：送らない。
        assert_eq!(idle_to_send(true, "granted", None), None);
    }

    #[test]
    fn the_idle_time_reads_without_crashing() {
        // CI の機械では入力が無いので値は問わない。読めるなら u64 の範囲に収まる。
        let _ = idle_ms();
    }
}
