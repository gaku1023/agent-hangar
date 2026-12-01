//! Windows のタスクバーのアイコンに重ねる数の印（オーバーレイアイコン）。
//! macOS の Dock のバッジに相当する。設計は docs/design.md の「アプリの常駐」の節にある。
//! tao の `set_badge_count` は Windows では何もしないので、ページは `set_taskbar_badge` を呼び、Rust 側が `set_overlay_icon` で出す。

use std::sync::atomic::{AtomicU32, Ordering};

use tauri::image::Image;
use tauri::AppHandle;

/// ページが最後に渡した数。ウィンドウを隠している間に変わった数を、戻ったときに出し直すために覚える。
static LAST: AtomicU32 = AtomicU32::new(0);

/// 数の文字。0 は出さない（None）。1〜9 はその数字、10 以上は「9+」。
pub fn label(count: u32) -> Option<&'static str> {
    match count {
        0 => None,
        1 => Some("1"),
        2 => Some("2"),
        3 => Some("3"),
        4 => Some("4"),
        5 => Some("5"),
        6 => Some("6"),
        7 => Some("7"),
        8 => Some("8"),
        9 => Some("9"),
        _ => Some("9+"),
    }
}

/// 数の絵（32x32、表示は 16x16）。元は `scripts/taskbar-badges.mjs` で作る。0 は None で、オーバーレイを外す。
pub fn icon(count: u32) -> Option<Image<'static>> {
    Some(match label(count)? {
        "1" => tauri::include_image!("icons/taskbar-badge-1.png"),
        "2" => tauri::include_image!("icons/taskbar-badge-2.png"),
        "3" => tauri::include_image!("icons/taskbar-badge-3.png"),
        "4" => tauri::include_image!("icons/taskbar-badge-4.png"),
        "5" => tauri::include_image!("icons/taskbar-badge-5.png"),
        "6" => tauri::include_image!("icons/taskbar-badge-6.png"),
        "7" => tauri::include_image!("icons/taskbar-badge-7.png"),
        "8" => tauri::include_image!("icons/taskbar-badge-8.png"),
        "9" => tauri::include_image!("icons/taskbar-badge-9.png"),
        _ => tauri::include_image!("icons/taskbar-badge-9plus.png"),
    })
}

/// 覚えている数を main のウィンドウのタスクバーに出す。Windows 以外では何もしない。
/// 失敗は握る（出ないだけで、サイドバーの数は残る）。
pub fn apply(app: &AppHandle) {
    #[cfg(windows)]
    if let Some(w) = tauri::Manager::get_webview_window(app, "main") {
        let _ = w.set_overlay_icon(icon(LAST.load(Ordering::SeqCst)));
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        let _ = LAST.load(Ordering::SeqCst);
    }
}

/// 数を覚えて、出す。ウィンドウが隠れている間は出ない（タスクバーに無い）ので、再表示で `apply` を呼び直す。
pub fn set(app: &AppHandle, count: u32) {
    LAST.store(count, Ordering::SeqCst);
    apply(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn label_is_the_digit_up_to_nine_then_nine_plus() {
        assert_eq!(label(0), None);
        assert_eq!(label(1), Some("1"));
        assert_eq!(label(9), Some("9"));
        assert_eq!(label(10), Some("9+"));
        assert_eq!(label(u32::MAX), Some("9+"));
    }

    #[test]
    fn icon_exists_for_each_label_and_none_for_zero() {
        assert!(icon(0).is_none());
        for n in [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 99] {
            let img = icon(n).expect("icon");
            assert_eq!((img.width(), img.height()), (32, 32));
            let px: Vec<&[u8]> = img.rgba().chunks(4).collect();
            assert!(px.iter().any(|p| p[3] == 255 && p[..3] == [229, 57, 53]));
            assert!(px.iter().any(|p| p[3] == 255 && p[..3] == [255, 255, 255]));
            // 四隅は透明（丸）。
            assert_eq!(img.rgba()[3], 0);
        }
    }
}
