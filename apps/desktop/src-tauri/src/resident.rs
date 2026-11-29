//! アプリの常駐（ウィンドウを閉じても動かし続ける）の、画面に依らない部分。
//! 設計は docs/design.md の「アプリの常駐」の節にある。
//!
//! 設定は `<HANGAR_HOME>/shell.json` に置く。
//! サーバが止まっていても読め、ログイン項目の登録はRust 側にしかできないためで、サーバの設定と同期には載せない。
//! ウィンドウ、トレイ、ログイン項目の実物に触る部分は lib.rs にあり、ここは決めること（設定の読み書き、再起動の上限、メニューの中身、文言）だけを持つ。
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::notify;

/// ログイン時の起動に付ける引数。付いていればウィンドウを出さずに起動する。
pub const HIDDEN_ARG: &str = "--hidden";
/// 設定のファイル名。
pub const FILE: &str = "shell.json";
/// トレイのメニューに並べる入力待ちの上限。
pub const MAX_ITEMS: usize = 10;
/// メニューに出す題の長さの上限（文字数）。
const MENU_TITLE_MAX: usize = 50;
/// サーバが自分で落ちたときの再起動の上限。この間に `RESTART_MAX` 回まで。
pub const RESTART_MAX: usize = 3;
pub const RESTART_WINDOW: Duration = Duration::from_secs(600);
/// トレイのアイコンの id。
pub const TRAY_ID: &str = "resident";
/// ログイン項目の名前（Windows の Run の値の名前、macOS の LaunchAgent の名前）。
/// windows/hooks.nsh のアンインストールが消す名前と同じにする（apps/desktop/test/config.test.ts が突き合わせる）。
pub const LOGIN_ITEM_NAME: &str = "Hangar";

/// Rust 側の設定。ページとの JSON の鍵は camelCase。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub keep_running: bool,
    #[serde(default)]
    pub open_at_login: bool,
}

impl Settings {
    /// `keepRunning` がオフなら `openAtLogin` もオフにする。
    pub fn normalized(self) -> Self {
        Settings {
            keep_running: self.keep_running,
            open_at_login: self.keep_running && self.open_at_login,
        }
    }
}

pub fn path(home: &Path) -> PathBuf {
    home.join(FILE)
}

/// 設定を読む。ファイルが無い、壊れている、型が違うときはデフォルト（両方オフ）にする。
/// オフのときは今の動きと完全に同じにするため、読めないものはオフとして扱う。
pub fn load(home: &Path) -> Settings {
    std::fs::read_to_string(path(home))
        .ok()
        .and_then(|t| serde_json::from_str::<Settings>(&t).ok())
        .unwrap_or_default()
        .normalized()
}

/// 設定を書く。同じファイルにある知らない鍵は残し、一時のファイルへ書いてから置き換える。
pub fn save(home: &Path, s: &Settings) -> Result<(), String> {
    let s = s.normalized();
    let file = path(home);
    let mut obj = std::fs::read_to_string(&file)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| match v {
            serde_json::Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default();
    obj.insert("keepRunning".into(), s.keep_running.into());
    obj.insert("openAtLogin".into(), s.open_at_login.into());
    let text =
        serde_json::to_string_pretty(&serde_json::Value::Object(obj)).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let tmp = home.join(format!("{FILE}.tmp"));
    std::fs::write(&tmp, format!("{text}\n")).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &file).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// 引数に `--hidden` があるか。
pub fn is_hidden_launch<S: AsRef<str>>(args: impl IntoIterator<Item = S>) -> bool {
    args.into_iter().any(|a| a.as_ref() == HIDDEN_ARG)
}

/// ウィンドウを出さずに起動するか。`--hidden` が付いていても、常駐がオフなら今までどおりウィンドウを出す。
pub fn starts_hidden<S: AsRef<str>>(args: impl IntoIterator<Item = S>, s: &Settings) -> bool {
    s.keep_running && is_hidden_launch(args)
}

/// ウィンドウの閉じるを、終了ではなく隠すに変えるか。main のウィンドウで、常駐がオンのときだけ。
pub fn hides_on_close(label: &str, s: &Settings) -> bool {
    label == "main" && s.keep_running
}

/// Rust 側がサーバの子を起動してよいか。終了の手続きと、更新のインストーラへの引き渡しの間は起動しない。
/// 止める側が先に印を立ててから子の枠を握り、起動する側は枠を握ったまま印を見る。どちらの順でも子は残らない。
pub fn server_may_start(exiting: bool, handing_over: bool) -> bool {
    !exiting && !handing_over
}

/// サーバの再起動の上限。`RESTART_WINDOW` の間に `RESTART_MAX` 回まで許す。
#[derive(Debug)]
pub struct RestartLimiter {
    max: usize,
    window: Duration,
    at: VecDeque<Instant>,
}

impl RestartLimiter {
    pub fn new(max: usize, window: Duration) -> Self {
        RestartLimiter {
            max,
            window,
            at: VecDeque::new(),
        }
    }

    pub fn standard() -> Self {
        Self::new(RESTART_MAX, RESTART_WINDOW)
    }

    /// いま再起動てよいか。よければ 1 回に数える。
    pub fn allow(&mut self, now: Instant) -> bool {
        while let Some(first) = self.at.front() {
            if now.saturating_duration_since(*first) >= self.window {
                self.at.pop_front();
            } else {
                break;
            }
        }
        if self.at.len() >= self.max {
            return false;
        }
        self.at.push_back(now);
        true
    }
}

/// ページが渡す入力待ちの 1 件。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Waiting {
    pub session_id: String,
    pub title: String,
}

/// ページから来た一覧を確かめる。
/// 不正な id は捨て、題は通知と同じ整え方（`notify::waiting`）にし、同じ id は 1 件にして、上限で切る。
pub fn clean_waiting(items: Vec<Waiting>, lang: &str) -> Vec<Waiting> {
    let mut out: Vec<Waiting> = Vec::new();
    for w in items {
        if out.len() >= MAX_ITEMS {
            break;
        }
        if out.iter().any(|o| o.session_id == w.session_id) {
            continue;
        }
        if let Ok(n) = notify::waiting(notify::Kind::Waiting, &w.session_id, &w.title, "", lang) {
            out.push(Waiting {
                session_id: n.session_id,
                title: n.title,
            });
        }
    }
    out
}

/// メニューに出す題。改行や続く空白を 1 つの空白にし、長ければ切る。
/// Windows のメニューは `&` を次の字の下線（ショートカット）にするので、`windows` のときは `&&` にして字そのものを出す。
pub fn menu_title(title: &str, windows: bool) -> String {
    let one: String = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut = if one.chars().count() > MENU_TITLE_MAX {
        let mut c: String = one.chars().take(MENU_TITLE_MAX - 1).collect();
        c.push('…');
        c
    } else {
        one
    };
    if windows {
        cut.replace('&', "&&")
    } else {
        cut
    }
}

pub const MENU_OPEN: &str = "resident-open";
pub const MENU_QUIT: &str = "resident-quit";
const MENU_SESSION: &str = "resident-session:";

#[derive(Debug, PartialEq, Eq)]
pub enum MenuAction {
    Open,
    Quit,
    Session(String),
}

pub fn session_menu_id(session_id: &str) -> String {
    format!("{MENU_SESSION}{session_id}")
}

pub fn parse_menu_id(id: &str) -> Option<MenuAction> {
    match id {
        MENU_OPEN => Some(MenuAction::Open),
        MENU_QUIT => Some(MenuAction::Quit),
        _ => id
            .strip_prefix(MENU_SESSION)
            .filter(|s| !s.is_empty())
            .map(|s| MenuAction::Session(s.to_string())),
    }
}

/// Rust 側の文言。言語は設定の language（ja か en）で、en のほかは日本語にする。
#[derive(Debug, PartialEq, Eq)]
pub struct Words {
    pub open: &'static str,
    pub quit: &'static str,
    pub tooltip: &'static str,
    pub gave_up_title: &'static str,
    pub gave_up_body: &'static str,
}

pub fn words(lang: &str) -> Words {
    if lang == "en" {
        Words {
            open: "Open Hangar",
            quit: "Quit",
            tooltip: "Hangar",
            gave_up_title: "Hangar",
            gave_up_body: "The server stopped repeatedly in a short period, so automatic restart was turned off. Quit Hangar and start it again.",
        }
    } else {
        Words {
            open: "Hangar を開く",
            quit: "終了",
            tooltip: "Hangar",
            gave_up_title: "Hangar",
            gave_up_body: "サーバーが短時間に何度も停止したため、自動再起動を停止しました。Hangar を終了し、もう一度起動してください。",
        }
    }
}

/// 入力待ちの件数を添えたトレイの説明。
pub fn tooltip(lang: &str, waiting: usize) -> String {
    let base = words(lang).tooltip;
    if waiting == 0 {
        base.to_string()
    } else if lang == "en" {
        format!("{base} ({waiting} waiting)")
    } else {
        format!("{base}（入力待ち {waiting} 件）")
    }
}

/// macOS のメニューバーのアイコン。黒と透明だけの絵で、色はシステムが付ける（template image）。
/// 入力待ちがあれば右上に点を置いた版を返す。元の絵は `icons/tray-mac.svg`。
pub fn mac_tray_icon(waiting: bool) -> tauri::image::Image<'static> {
    if waiting {
        tauri::include_image!("icons/tray-mac-waiting.png")
    } else {
        tauri::include_image!("icons/tray-mac.png")
    }
}

/// アイコンの右下に赤い丸の印を描いた RGBA を返す。入力待ちがあるときのトレイ（macOS 以外）のアイコンに使う。
/// 元の絵は変えず、丸の中だけを塗る。
pub fn with_badge(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = rgba.to_vec();
    if width == 0 || height == 0 || rgba.len() != (width as usize) * (height as usize) * 4 {
        return out;
    }
    let r = (width.min(height) as f32) * 0.22;
    let cx = width as f32 - r - 0.5;
    let cy = height as f32 - r - 0.5;
    for y in 0..height {
        for x in 0..width {
            let (dx, dy) = (x as f32 - cx, y as f32 - cy);
            let d = (dx * dx + dy * dy).sqrt();
            if d <= r {
                let i = ((y * width + x) * 4) as usize;
                // 端の 1 ピクセル分は白にして、どんな背景でも丸が見えるようにする。
                let rgb: [u8; 3] = if d > r - (r * 0.25).max(1.0) {
                    [255, 255, 255]
                } else {
                    [229, 57, 53]
                };
                out[i..i + 3].copy_from_slice(&rgb);
                out[i + 3] = 255;
            }
        }
    }
    out
}

/// Windows のログイン項目の組み立て。昇格したプロセスでも HKLM に書かず、必ず HKCU の Run に固定する。
/// プラグインの既定（Dynamic）は管理者権限なら HKLM に書き、アンインストールの台本は HKCU しか消さないため。
pub fn windows_login_builder(exe_path: &str) -> auto_launch::AutoLaunchBuilder {
    let mut b = auto_launch::AutoLaunchBuilder::new();
    // Run の値は 1 行のコマンドとして読まれる。空白のある場所（利用者名など）を別の実行ファイルと読まれないよう、引用符で囲む。
    b.set_app_name(LOGIN_ITEM_NAME)
        .set_app_path(&format!("\"{exe_path}\""))
        .set_args(&[HIDDEN_ARG])
        .set_windows_enable_mode(auto_launch::WindowsEnableMode::CurrentUser);
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn the_settings_default_to_off_when_the_file_is_missing_or_broken() {
        let d = tmp();
        assert_eq!(load(d.path()), Settings::default());
        std::fs::write(path(d.path()), "{ not json").unwrap();
        assert_eq!(load(d.path()), Settings::default());
        std::fs::write(path(d.path()), r#"{"keepRunning":"yes"}"#).unwrap();
        assert_eq!(load(d.path()), Settings::default());
        std::fs::write(path(d.path()), "[]").unwrap();
        assert_eq!(load(d.path()), Settings::default());
    }

    #[test]
    fn a_missing_key_is_off() {
        let d = tmp();
        std::fs::write(path(d.path()), r#"{"keepRunning":true}"#).unwrap();
        assert_eq!(
            load(d.path()),
            Settings {
                keep_running: true,
                open_at_login: false
            }
        );
    }

    #[test]
    fn the_login_item_is_off_when_keep_running_is_off() {
        let s = Settings {
            keep_running: false,
            open_at_login: true,
        };
        assert_eq!(s.normalized(), Settings::default());
        let d = tmp();
        std::fs::write(
            path(d.path()),
            r#"{"keepRunning":false,"openAtLogin":true}"#,
        )
        .unwrap();
        assert_eq!(load(d.path()), Settings::default());
    }

    #[test]
    fn saved_settings_read_back_with_camel_case_keys_and_keep_unknown_keys() {
        let d = tmp();
        std::fs::write(path(d.path()), r#"{"future":{"a":1}}"#).unwrap();
        let s = Settings {
            keep_running: true,
            open_at_login: true,
        };
        save(d.path(), &s).unwrap();
        assert_eq!(load(d.path()), s);
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path(d.path())).unwrap()).unwrap();
        assert_eq!(v["keepRunning"], true);
        assert_eq!(v["openAtLogin"], true);
        assert_eq!(v["future"]["a"], 1);
        assert!(!d.path().join("shell.json.tmp").exists());
    }

    #[test]
    fn saving_creates_the_folder_and_normalizes() {
        let d = tmp();
        let home = d.path().join("nested");
        save(
            &home,
            &Settings {
                keep_running: false,
                open_at_login: true,
            },
        )
        .unwrap();
        assert_eq!(load(&home), Settings::default());
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path(&home)).unwrap()).unwrap();
        assert_eq!(v["openAtLogin"], false);
    }

    #[test]
    fn the_page_gets_and_sends_camel_case() {
        let s = Settings {
            keep_running: true,
            open_at_login: false,
        };
        assert_eq!(
            serde_json::to_string(&s).unwrap(),
            r#"{"keepRunning":true,"openAtLogin":false}"#
        );
        let w: Vec<Waiting> = serde_json::from_str(r#"[{"sessionId":"s1","title":"t"}]"#).unwrap();
        assert_eq!(w[0].session_id, "s1");
    }

    #[test]
    fn the_hidden_flag_is_honoured_only_when_keep_running_is_on() {
        let on = Settings {
            keep_running: true,
            open_at_login: true,
        };
        assert!(is_hidden_launch(["Hangar", "--hidden"]));
        assert!(!is_hidden_launch(["Hangar", "--hidden-not"]));
        assert!(starts_hidden(["Hangar", "--hidden"], &on));
        assert!(!starts_hidden(["Hangar"], &on));
        assert!(!starts_hidden(["Hangar", "--hidden"], &Settings::default()));
    }

    #[test]
    fn only_the_main_window_hides_and_only_when_keep_running_is_on() {
        let on = Settings {
            keep_running: true,
            open_at_login: false,
        };
        assert!(hides_on_close("main", &on));
        assert!(!hides_on_close("approve", &on));
        assert!(!hides_on_close("main", &Settings::default()));
    }

    #[test]
    fn the_server_is_restarted_three_times_in_ten_minutes() {
        let mut l = RestartLimiter::standard();
        let t0 = Instant::now();
        assert!(l.allow(t0));
        assert!(l.allow(t0 + Duration::from_secs(60)));
        assert!(l.allow(t0 + Duration::from_secs(120)));
        assert!(!l.allow(t0 + Duration::from_secs(180)));
        // 最初の 1 回が 10 分の外に出れば、また 1 回許す。
        assert!(l.allow(t0 + Duration::from_secs(600)));
        assert!(!l.allow(t0 + Duration::from_secs(601)));
    }

    #[test]
    fn a_refused_restart_is_not_counted() {
        let mut l = RestartLimiter::new(1, Duration::from_secs(10));
        let t0 = Instant::now();
        assert!(l.allow(t0));
        assert!(!l.allow(t0 + Duration::from_secs(5)));
        assert!(!l.allow(t0 + Duration::from_secs(9)));
        assert!(l.allow(t0 + Duration::from_secs(10)));
    }

    fn w(id: &str, title: &str) -> Waiting {
        Waiting {
            session_id: id.into(),
            title: title.into(),
        }
    }

    #[test]
    fn the_waiting_list_drops_bad_ids_and_duplicates_and_is_capped() {
        let items = vec![
            w("s1", "one"),
            w("s1", "again"),
            w("bad id\"", "x"),
            w("", "empty"),
            w("s2", "  "),
        ];
        let out = clean_waiting(items, "ja");
        assert_eq!(out.len(), 2);
        assert_eq!(out[0], w("s1", "one"));
        assert_eq!(out[1].session_id, "s2");
        assert!(!out[1].title.is_empty());
        let many: Vec<Waiting> = (0..30).map(|i| w(&format!("s{i}"), "t")).collect();
        assert_eq!(clean_waiting(many, "en").len(), MAX_ITEMS);
    }

    #[test]
    fn a_menu_title_is_one_short_line() {
        assert_eq!(menu_title("a\n  b\tc", false), "a b c");
        let long = "あ".repeat(80);
        let t = menu_title(&long, false);
        assert_eq!(t.chars().count(), MENU_TITLE_MAX);
        assert!(t.ends_with('…'));
        assert_eq!(menu_title("R&D", false), "R&D");
        assert_eq!(menu_title("R&D", true), "R&&D");
    }

    #[test]
    fn menu_ids_round_trip() {
        assert_eq!(parse_menu_id(MENU_OPEN), Some(MenuAction::Open));
        assert_eq!(parse_menu_id(MENU_QUIT), Some(MenuAction::Quit));
        assert_eq!(
            parse_menu_id(&session_menu_id("abc-1")),
            Some(MenuAction::Session("abc-1".into()))
        );
        assert_eq!(parse_menu_id("resident-session:"), None);
        assert_eq!(parse_menu_id("hangar-reload"), None);
    }

    #[test]
    fn the_server_is_not_started_while_exiting_or_handing_over() {
        assert!(server_may_start(false, false));
        assert!(!server_may_start(true, false));
        assert!(!server_may_start(false, true));
    }

    #[test]
    fn the_gave_up_message_is_the_agreed_text() {
        assert_eq!(words("ja").gave_up_body, "サーバーが短時間に何度も停止したため、自動再起動を停止しました。Hangar を終了し、もう一度起動してください。");
        assert_eq!(words("en").gave_up_body, "The server stopped repeatedly in a short period, so automatic restart was turned off. Quit Hangar and start it again.");
    }

    #[test]
    fn the_words_follow_the_language_and_default_to_japanese() {
        assert_eq!(words("en").open, "Open Hangar");
        assert_eq!(words("ja").open, "Hangar を開く");
        assert_eq!(words("fr"), words("ja"));
        assert_eq!(tooltip("ja", 0), "Hangar");
        assert_eq!(tooltip("ja", 2), "Hangar（入力待ち 2 件）");
        assert_eq!(tooltip("en", 2), "Hangar (2 waiting)");
    }

    #[test]
    fn the_badge_paints_the_corner_and_leaves_the_rest() {
        let (w, h) = (32u32, 32u32);
        let base = vec![10u8; (w * h * 4) as usize];
        let out = with_badge(&base, w, h);
        assert_eq!(out.len(), base.len());
        // 左上は元のまま。
        assert_eq!(&out[0..4], &base[0..4]);
        // 丸の真ん中は赤で不透明。
        let r = w as f32 * 0.22;
        let (cx, cy) = ((w as f32 - r - 0.5) as u32, (h as f32 - r - 0.5) as u32);
        let i = ((cy * w + cx) * 4) as usize;
        assert_eq!(&out[i..i + 4], &[229, 57, 53, 255]);
        // 大きさの合わない入力は、そのまま返す。
        assert_eq!(with_badge(&[1, 2, 3], 4, 4), vec![1, 2, 3]);
    }

    fn alpha(img: &tauri::image::Image<'_>, x: u32, y: u32) -> u8 {
        img.rgba()[((y * img.width() + x) * 4 + 3) as usize]
    }

    #[test]
    fn mac_tray_icons_are_black_and_clear() {
        for waiting in [false, true] {
            let img = mac_tray_icon(waiting);
            assert_eq!((img.width(), img.height()), (36, 36));
            let pixels: Vec<&[u8]> = img.rgba().chunks(4).collect();
            // template image は透明度だけが使われる。色が混じっていたら、元の絵を取り違えている。
            assert!(pixels.iter().all(|p| p[3] == 0 || p[..3] == [0, 0, 0]));
            assert!(pixels.iter().any(|p| p[3] == 255));
            assert!(pixels.iter().any(|p| p[3] == 0));
        }
    }

    #[test]
    fn mac_tray_waiting_mark_is_a_dot_with_a_gap_at_the_top_right() {
        let (plain, waiting) = (mac_tray_icon(false), mac_tray_icon(true));
        // 22 の座標で中心 (18, 5) の点。36 画素では (29, 8)。
        assert_eq!(alpha(&waiting, 29, 8), 255);
        assert_eq!(alpha(&plain, 29, 8), 0);
        // 点（半径 3.6）と絵のあいだは抜く。中心から左へ 4.5 の位置は (22, 8)。
        assert_eq!(alpha(&waiting, 22, 8), 0);
        // 左下の絵は同じ。
        assert_eq!(alpha(&waiting, 8, 30), alpha(&plain, 8, 30));
    }

    #[test]
    fn windows_login_item_is_pinned_to_current_user() {
        let b = windows_login_builder(r"C:\Apps\My Hangar\Hangar.exe");
        assert_eq!(
            b.app_path.as_deref(),
            Some(r#""C:\Apps\My Hangar\Hangar.exe""#)
        );
        assert_eq!(
            b.windows_enable_mode,
            auto_launch::WindowsEnableMode::CurrentUser
        );
        assert_eq!(b.app_name.as_deref(), Some("Hangar"));
        assert_eq!(b.args.as_deref(), Some(&["--hidden".to_string()][..]));
    }
}
