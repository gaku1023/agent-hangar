//! 利用者のファイルへの書き込みを承認するウィンドウ（承認のダイアログ）の、Rust 側。
//!
//! 連携（MCP の登録、シェル連携、ステータスライン）と、設定の同期の適用と世代へ戻す操作は、
//! どれも利用者のファイル（`~/.claude.json`、`~/.zshrc`、ステータスラインのスクリプト、`~/.claude`）を書く。
//! 書くのは Rust 側の命令と CLI だけで、サーバは書かない（全体計画の D9）。
//!
//! 流れは次のとおりである。
//! 1. ページ（サーバの UI）が Rust 側の命令を呼ぶ。ページから受け取るのは、決まった対象の名前（と世代の名前）だけである。
//! 2. Rust 側が CLI に見立て（`--dry-run --json`、設定の同期は `--plan --json`）を出させる。
//! 3. Rust 側が自分のウィンドウ（`approve`。サーバを通らない、Rust 側に同梱したページ `loading/approve.html`）を開き、見立てを見せる。
//! 4. 利用者がそのウィンドウで「書き込み」を押したときだけ、Rust 側が CLI の `--yes --json --expect <指紋>` を走らせる。
//!    CLI は書く直前に見立てを作り直し、指紋が違えば何も書かずに `changed` で断る。
//!
//! 承認のウィンドウの命令（`approve_view`、`approve_answer`）は、`approve` のウィンドウの、Rust 側に同梱したページにだけ許す（capabilities/approve.json）。
//! サーバのページ（main のウィンドウ）からは呼べないので、HTTP の API に穴が開いても、押されずに書かれることは無い。
//! ここには、対象の名前の確かめ、CLI の引数の組み立て、見立ての読み取り、ページへ渡す材料の組み立てだけを置き、
//! ウィンドウを開く、CLI を走らせる、といった Rust 側の動きは lib.rs に置く。

use crate::configapply::{ApplyResult, Failure, Outcome, RestoreResult};
use serde_json::{json, Value};
use std::sync::mpsc;

/// 承認のウィンドウの名前（Tauri のウィンドウのラベル）。capabilities/approve.json の windows と同じにする。
pub const LABEL: &str = "approve";

/// 承認のウィンドウに出すページ。Rust 側に同梱した読み込み画面と同じディレクトリ（loading/）にある。
pub const PAGE: &str = "approve.html";

/// ページから受け取れる連携の対象。CLI の setupPlan.ts の SETUP_TARGETS と同じ並びにする（config.test.ts が突き合わせる）。
pub const SETUP_TARGETS: [&str; 6] = [
    "mcp-install",
    "mcp-uninstall",
    "shell-install",
    "shell-uninstall",
    "statusline-install",
    "statusline-uninstall",
];

/// ページから来た項目の id として受け取れる形か。CLI の引数に渡すので、小文字で始まり、制御文字を含まず、長すぎないものだけにする
/// （`file:commands/a.md`、`settings:model`、`claude-mcp:name` のような形。形の本当の検査は CLI の側で、この関数は引数に見える形を通さないための門である）。
pub fn valid_item_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 600
        && s.starts_with(|c: char| c.is_ascii_lowercase())
        && !s.chars().any(char::is_control)
}

/// ページから来た対象の名前を、決まった一覧の中の名前に直す。一覧に無ければ None。
pub fn setup_target(s: &str) -> Option<&'static str> {
    SETUP_TARGETS.iter().copied().find(|t| *t == s)
}

/// 承認を求める仕事。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Job {
    /// 連携の書き込み。中身は SETUP_TARGETS の 1 つ。
    Setup(&'static str),
    /// 設定の同期の、適用の指示書の適用。
    Apply,
    /// 設定の同期の、バックアップの世代へ戻す。name は世代の名前（`configapply::valid_generation_name` で確かめたもの）、
    /// target は戻す先の対象（`restore_target` で確かめたもの）。
    Restore { name: String, target: &'static str },
    /// 設定の同期の、適用の履歴からの戻し。history は config_history の行の番号、item はその行の 1 項目の id（省くと行の全項目）。
    /// 戻す世代は CLI が履歴から決める。item は `valid_item_id` で確かめたもの。
    RestoreItems { history: i64, item: Option<String> },
}

impl Job {
    /// ページへ渡す対象の名前。
    pub fn target(&self) -> &str {
        match self {
            Job::Setup(t) => t,
            Job::Apply => "apply",
            Job::Restore { .. } | Job::RestoreItems { .. } => "restore",
        }
    }
}

/// ページから受け取れる、戻す先の対象。CLI の `hangar config restore --target` の名前（サーバの各対象の store.name）と同じにする。
/// MCP の対象（claude-mcp、codex-mcp、opencode-mcp）も store を持つので並べる。増えたらここに足す。
pub const RESTORE_TARGETS: [&str; 7] = [
    "claude",
    "codex",
    "opencode",
    "agents-skills",
    "claude-mcp",
    "codex-mcp",
    "opencode-mcp",
];

/// ページから来た対象の名前を、決まった一覧の中の名前に直す。一覧に無ければ None（CLI へ渡さない）。
pub fn restore_target(s: &str) -> Option<&'static str> {
    RESTORE_TARGETS.iter().copied().find(|t| *t == s)
}

/// 対象を CLI のサブコマンドの 2 語にする（`mcp-install` は `mcp install`）。
fn setup_words(target: &str) -> (&str, &str) {
    target.split_once('-').unwrap_or((target, ""))
}

/// `--port` を受け取る対象。Rust 側のサーバのポートを渡す（MCP の URL とステータスラインの宛先に埋め込まれる）。
fn takes_port(target: &str) -> bool {
    target == "mcp-install" || target == "statusline-install"
}

/// 見立てを出させる CLI の引数。何も書かない。
pub fn plan_args(job: &Job, port: u16) -> Vec<String> {
    let mut v: Vec<String> = match job {
        Job::Setup(t) => {
            let (a, b) = setup_words(t);
            let mut v = vec![
                a.to_string(),
                b.to_string(),
                "--dry-run".into(),
                "--json".into(),
            ];
            if takes_port(t) {
                v.extend(["--port".to_string(), port.to_string()]);
            }
            v
        }
        Job::Apply => vec![
            "config".into(),
            "apply".into(),
            "--plan".into(),
            "--json".into(),
        ],
        Job::Restore { name, target } => vec![
            "config".into(),
            "restore".into(),
            name.clone(),
            "--target".into(),
            target.to_string(),
            "--plan".into(),
            "--json".into(),
        ],
        Job::RestoreItems { history, item } => {
            let mut v = vec![
                "config".to_string(),
                "restore".into(),
                "--history".into(),
                history.to_string(),
            ];
            if let Some(i) = item {
                v.extend(["--item".to_string(), i.clone()]);
            }
            v.extend(["--plan".to_string(), "--json".into()]);
            v
        }
    };
    v.shrink_to_fit();
    v
}

/// 指紋として受け取れる形か。sha256 の 16 進 64 桁だけにする（CLI へ渡す値なので、引数に見える形を通さない）。
pub fn valid_fingerprint(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

/// 承認された後に走らせる CLI の引数。見立ての指紋（と適用は指示書の作成時刻）を添え、見せた後に変わっていたら CLI が断る。
/// 見立ての形が読めなければ None（書かない）。
pub fn write_args(job: &Job, plan: &Value, port: u16) -> Option<Vec<String>> {
    let fp = plan.get("fingerprint")?.as_str()?;
    if !valid_fingerprint(fp) {
        return None;
    }
    let tail = [
        "--yes".to_string(),
        "--json".into(),
        "--expect".into(),
        fp.to_string(),
    ];
    Some(match job {
        Job::Setup(t) => {
            let (a, b) = setup_words(t);
            let mut v = vec![a.to_string(), b.to_string()];
            v.extend(tail);
            if takes_port(t) {
                v.extend(["--port".to_string(), port.to_string()]);
            }
            v
        }
        Job::Apply => {
            let order = plan.get("createdAt")?.as_u64()?;
            let mut v = vec!["config".to_string(), "apply".into()];
            v.extend(tail);
            v.extend(["--order".to_string(), order.to_string()]);
            v
        }
        Job::Restore { name, target } => {
            let mut v = vec![
                "config".to_string(),
                "restore".into(),
                name.clone(),
                "--target".into(),
                target.to_string(),
            ];
            v.extend(tail);
            v
        }
        Job::RestoreItems { history, item } => {
            let mut v = vec![
                "config".to_string(),
                "restore".into(),
                "--history".into(),
                history.to_string(),
            ];
            if let Some(i) = item {
                v.extend(["--item".to_string(), i.clone()]);
            }
            v.extend(tail);
            v
        }
    })
}

/// 見立ての状態。設定の同期の見立ては、書けない時は CLI が ok: false で返すので、いつも Ready である。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanState {
    Ready,
    /// もう済んでいる（登録済み、入っていない、など）。code は理由の鍵、message は CLI の文。
    Noop {
        code: String,
        message: String,
    },
    /// この PC では書けない（Windows のシェル連携、スクリプトが無い、など）。
    Blocked {
        code: String,
        message: String,
    },
}

pub fn plan_state(plan: &Value) -> PlanState {
    let reason = || {
        let r = plan.get("reason");
        let code = r
            .and_then(|r| r.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let message = r
            .and_then(|r| r.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        (code, message)
    };
    match plan.get("state").and_then(Value::as_str) {
        Some("noop") => {
            let (code, message) = reason();
            PlanState::Noop { code, message }
        }
        Some("blocked") => {
            let (code, message) = reason();
            PlanState::Blocked { code, message }
        }
        _ => PlanState::Ready,
    }
}

/// ウィンドウの段。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Confirm,
    Writing,
    Done,
    Fail,
}

impl Stage {
    fn name(self) -> &'static str {
        match self {
            Stage::Confirm => "confirm",
            Stage::Writing => "writing",
            Stage::Done => "done",
            Stage::Fail => "fail",
        }
    }
}

/// 開いている承認のウィンドウ 1 つ分の状態。ウィンドウは同時に 1 つだけで、Rust 側の AppState が持つ。
pub struct Session {
    pub job: Job,
    pub plan: Value,
    pub stage: Stage,
    pub lang: &'static str,
    /// 書いた結果（CLI の result）。
    pub result: Option<Value>,
    /// 書けなかった理由。
    pub failure: Option<Failure>,
    /// ページの命令へ結果を返す口。1 度だけ送る。
    outcome: Option<mpsc::Sender<Outcome>>,
    /// 書いている最中にウィンドウが閉じられた。書き終わったところで片付ける。
    pub closed: bool,
}

impl Session {
    pub fn new(job: Job, plan: Value, lang: &'static str, outcome: mpsc::Sender<Outcome>) -> Self {
        Session {
            job,
            plan,
            stage: Stage::Confirm,
            lang,
            result: None,
            failure: None,
            outcome: Some(outcome),
            closed: false,
        }
    }

    /// 結果をページの命令へ返す。2 度目からは何もしない。
    pub fn finish(&mut self, o: Outcome) {
        if let Some(tx) = self.outcome.take() {
            let _ = tx.send(o);
        }
    }

    /// 書けなかった。ウィンドウは失敗の段にし、結果はウィンドウが閉じたときに返す（読み直してから書くこともできるため）。
    pub fn fail(&mut self, f: Failure) {
        self.stage = Stage::Fail;
        self.failure = Some(f);
    }

    /// 書いた結果を受け取る。書けたら完了の段にして、すぐ結果を返す（ページの表示がすぐ変わる）。
    pub fn written(&mut self, reply: Result<Value, Failure>) {
        match reply {
            Ok(r) => {
                let o = self.done_outcome(&r);
                self.stage = Stage::Done;
                self.result = Some(r);
                self.failure = None;
                self.finish(o);
            }
            Err(f) => self.fail(f),
        }
    }

    /// 見立てを出させ直した結果を受け取る。書けるなら確認の段へ戻し、済んでいるか書けなければ、その理由を失敗の段に出す。
    pub fn replan(&mut self, reply: Result<Value, Failure>) {
        match reply {
            Ok(plan) => match plan_state(&plan) {
                PlanState::Ready => {
                    self.plan = plan;
                    self.stage = Stage::Confirm;
                    self.failure = None;
                }
                PlanState::Noop { code, message } | PlanState::Blocked { code, message } => {
                    self.fail(Failure { code, message })
                }
            },
            Err(f) => self.fail(f),
        }
    }

    /// まだ結果を返していないか。
    pub fn waiting(&self) -> bool {
        self.outcome.is_some()
    }

    /// ウィンドウが閉じたときの結果。書けなかった理由があればそれを、無ければ取り消しを返す。
    pub fn closed_outcome(&self) -> Outcome {
        let w = words(self.lang);
        match &self.failure {
            Some(f) => Outcome {
                code: Some(f.code.clone()),
                ..Outcome::simple("failed", f.message.clone())
            },
            None => Outcome::simple("cancelled", w.cancelled),
        }
    }

    /// 書けたときの結果。設定の同期は今までどおり applied と restored、連携は written を返す。
    pub fn done_outcome(&self, result: &Value) -> Outcome {
        let w = words(self.lang);
        match &self.job {
            Job::Setup(_) => {
                let changed = result
                    .get("changed")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                Outcome::simple(if changed { "written" } else { "none" }, w.written)
            }
            Job::Apply => {
                let r: ApplyResult =
                    serde_json::from_value(result.clone()).unwrap_or(ApplyResult {
                        generations: vec![],
                        generation: None,
                        written: 0,
                        removed: 0,
                        kept_mine: 0,
                    });
                Outcome::applied(&r, self.lang)
            }
            Job::Restore { .. } | Job::RestoreItems { .. } => {
                let target = match &self.job {
                    Job::Restore { target, .. } => *target,
                    _ => "claude",
                };
                let r: RestoreResult =
                    serde_json::from_value(result.clone()).unwrap_or(RestoreResult {
                        restored: vec![],
                        removed: vec![],
                        safety: None,
                    });
                Outcome::restored(&r, self.lang, target)
            }
        }
    }

    /// ページ（loading/approve.js）へ渡す材料。文はページが自分の表から作る。Rust 側は種類と CLI の見立てをそのまま渡す。
    pub fn view(&self, home: &str, hangar_home: &str, windows: bool) -> Value {
        let (name, config_target) = match &self.job {
            Job::Restore { name, target } => (Some(name.clone()), Some(*target)),
            // 履歴からの戻しは、CLI の見立てが返す世代の名前と対象（ディレクトリが複数なら 1 つ目）をウィンドウに渡す。
            Job::RestoreItems { .. } => (
                self.plan
                    .get("name")
                    .and_then(Value::as_str)
                    .map(String::from),
                self.plan
                    .get("target")
                    .and_then(Value::as_str)
                    .and_then(restore_target),
            ),
            _ => (None, None),
        };
        json!({
            "lang": self.lang,
            "job": match self.job { Job::Setup(_) => "setup", Job::Apply => "apply", Job::Restore { .. } | Job::RestoreItems { .. } => "restore" },
            "target": self.job.target(),
            "name": name,
            "configTarget": config_target,
            "stage": self.stage.name(),
            "plan": self.plan,
            "result": self.result,
            "failure": self.failure.as_ref().map(|f| json!({ "code": f.code, "message": f.message })),
            "home": home,
            "hangarHome": hangar_home,
            "windows": windows,
        })
    }
}

/// Rust 側が出す、承認のウィンドウまわりの文。ページの文はページ（loading/approve.js）が持つ。
pub struct Words {
    /// ウィンドウの題。
    pub window_title: &'static str,
    pub cancelled: &'static str,
    pub written: &'static str,
    pub busy: &'static str,
    pub stopped: &'static str,
    pub cannot_open: &'static str,
    pub unreadable: &'static str,
}

#[rustfmt::skip]
const JA: Words = Words {
    window_title: "書き込みの確認",
    cancelled: "書き込みませんでした。",
    written: "書き込みました。",
    busy: "書き込みの確認がすでに表示されています。",
    stopped: "書き込みの処理が停止しました。",
    cannot_open: "書き込みの確認のウィンドウを開けませんでした。",
    unreadable: "書き込む内容を読み取れなかったため、書き込みませんでした。",
};

#[rustfmt::skip]
const EN: Words = Words {
    window_title: "Confirm changes",
    cancelled: "Nothing was written.",
    written: "Written.",
    busy: "A confirmation is already open.",
    stopped: "Writing stopped.",
    cannot_open: "Could not open the confirmation window.",
    unreadable: "Could not read what to write, so nothing was written.",
};

pub fn words(lang: &str) -> &'static Words {
    if lang == "en" {
        &EN
    } else {
        &JA
    }
}

/// ウィンドウのページが「読み直す」以外で移ってよい URL か。Rust 側に同梱したページ（macOS は tauri://、Windows は http://tauri.localhost）だけにする。
pub fn allowed_navigation(url: &url::Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FP: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn restore(name: &str, target: &'static str) -> Job {
        Job::Restore {
            name: name.to_string(),
            target,
        }
    }

    // ページから来る対象の名前は、形を確かめる 7 つだけを通す。引数に見える形や、別の対象の名前は通さない。
    #[test]
    fn only_the_known_restore_targets_are_accepted() {
        for t in [
            "claude",
            "codex",
            "opencode",
            "agents-skills",
            "claude-mcp",
            "codex-mcp",
            "opencode-mcp",
        ] {
            assert_eq!(restore_target(t), Some(t));
        }
        for bad in [
            "",
            "hangar",
            "claude-hooks",
            "--yes",
            "../codex",
            "Claude",
            "codex ",
        ] {
            assert_eq!(restore_target(bad), None, "{bad}");
        }
    }

    #[test]
    fn only_the_fixed_targets_are_accepted() {
        assert_eq!(setup_target("mcp-install"), Some("mcp-install"));
        assert_eq!(
            setup_target("statusline-uninstall"),
            Some("statusline-uninstall")
        );
        assert_eq!(setup_target("config-apply"), None);
        assert_eq!(setup_target("mcp-install --yes"), None);
        assert_eq!(setup_target(""), None);
    }

    #[test]
    fn plan_args_never_write() {
        assert_eq!(
            plan_args(&Job::Setup("mcp-install"), 4177),
            ["mcp", "install", "--dry-run", "--json", "--port", "4177"]
        );
        assert_eq!(
            plan_args(&Job::Setup("shell-uninstall"), 4177),
            ["shell", "uninstall", "--dry-run", "--json"]
        );
        assert_eq!(
            plan_args(&Job::Apply, 4177),
            ["config", "apply", "--plan", "--json"]
        );
        assert_eq!(
            plan_args(&restore("20261011-210400", "claude"), 4177),
            [
                "config",
                "restore",
                "20261011-210400",
                "--target",
                "claude",
                "--plan",
                "--json"
            ]
        );
        assert_eq!(
            plan_args(&restore("20261011-210400", "agents-skills"), 4177),
            [
                "config",
                "restore",
                "20261011-210400",
                "--target",
                "agents-skills",
                "--plan",
                "--json"
            ]
        );
        for job in [Job::Setup("statusline-install"), Job::Apply] {
            assert!(!plan_args(&job, 4177).iter().any(|a| a == "--yes"));
        }
    }

    // 履歴からの戻しは、履歴の番号と項目の id を CLI に渡す。項目は省ける（行の全項目）。
    #[test]
    fn history_restore_args_carry_the_history_and_the_item() {
        let one = Job::RestoreItems {
            history: 7,
            item: Some("file:commands/a.md".into()),
        };
        assert_eq!(
            plan_args(&one, 4177),
            [
                "config",
                "restore",
                "--history",
                "7",
                "--item",
                "file:commands/a.md",
                "--plan",
                "--json"
            ]
        );
        let whole = Job::RestoreItems {
            history: 7,
            item: None,
        };
        assert_eq!(
            plan_args(&whole, 4177),
            ["config", "restore", "--history", "7", "--plan", "--json"]
        );
        let plan = json!({ "fingerprint": FP });
        assert_eq!(
            write_args(&one, &plan, 4177).unwrap(),
            [
                "config",
                "restore",
                "--history",
                "7",
                "--item",
                "file:commands/a.md",
                "--yes",
                "--json",
                "--expect",
                FP
            ]
        );
        assert_eq!(whole.target(), "restore");
        assert!(write_args(&whole, &json!({}), 4177).is_none());
    }

    #[test]
    fn only_item_ids_that_cannot_look_like_options_are_accepted() {
        for ok in ["file:commands/a.md", "settings:model", "claude-mcp:x y"] {
            assert!(valid_item_id(ok), "{ok}");
        }
        for bad in ["", "--yes", "-x", "File:a", "file:a\nb", &"f".repeat(601)] {
            assert!(!valid_item_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn write_args_carry_the_fingerprint_and_refuse_odd_ones() {
        let plan = json!({ "fingerprint": FP, "createdAt": 1_700_000_000_000u64 });
        assert_eq!(
            write_args(&Job::Setup("statusline-install"), &plan, 4177).unwrap(),
            [
                "statusline",
                "install",
                "--yes",
                "--json",
                "--expect",
                FP,
                "--port",
                "4177"
            ]
        );
        assert_eq!(
            write_args(&Job::Apply, &plan, 4177).unwrap(),
            [
                "config",
                "apply",
                "--yes",
                "--json",
                "--expect",
                FP,
                "--order",
                "1700000000000"
            ]
        );
        assert_eq!(
            write_args(&restore("20261011-210400", "codex"), &plan, 4177).unwrap(),
            [
                "config",
                "restore",
                "20261011-210400",
                "--target",
                "codex",
                "--yes",
                "--json",
                "--expect",
                FP
            ]
        );
        // 指紋が無い、形が違う、引数に見えるものは書かない。
        assert!(write_args(&Job::Setup("mcp-install"), &json!({}), 4177).is_none());
        assert!(write_args(
            &Job::Setup("mcp-install"),
            &json!({ "fingerprint": "--yes" }),
            4177
        )
        .is_none());
        assert!(write_args(
            &Job::Setup("mcp-install"),
            &json!({ "fingerprint": FP.to_uppercase() }),
            4177
        )
        .is_none());
        assert!(write_args(&Job::Apply, &json!({ "fingerprint": FP }), 4177).is_none());
    }

    #[test]
    fn plan_state_reads_noop_and_blocked() {
        assert_eq!(plan_state(&json!({ "state": "ready" })), PlanState::Ready);
        assert_eq!(plan_state(&json!({ "counts": {} })), PlanState::Ready);
        assert_eq!(
            plan_state(
                &json!({ "state": "noop", "reason": { "code": "already", "message": "m" } })
            ),
            PlanState::Noop {
                code: "already".into(),
                message: "m".into()
            }
        );
        assert_eq!(
            plan_state(
                &json!({ "state": "blocked", "reason": { "code": "windows", "message": "w" } })
            ),
            PlanState::Blocked {
                code: "windows".into(),
                message: "w".into()
            }
        );
    }

    #[test]
    fn a_session_answers_once_and_closing_after_a_failure_reports_it() {
        let (tx, rx) = mpsc::channel();
        let mut s = Session::new(Job::Setup("mcp-install"), json!({}), "ja", tx);
        assert!(s.waiting());
        s.failure = Some(Failure {
            code: "changed".into(),
            message: "変わりました".into(),
        });
        let o = s.closed_outcome();
        assert_eq!((o.status, o.code.as_deref()), ("failed", Some("changed")));
        s.finish(o);
        s.finish(Outcome::simple("written", "x"));
        assert!(!s.waiting());
        assert_eq!(rx.try_iter().count(), 1);
        let (tx, _rx) = mpsc::channel();
        let s = Session::new(Job::Apply, json!({}), "en", tx);
        assert_eq!(s.closed_outcome().status, "cancelled");
        assert_eq!(s.closed_outcome().message, "Nothing was written.");
    }

    #[test]
    fn the_apply_result_names_the_generation_of_each_target() {
        let (tx, _rx) = mpsc::channel();
        let s = Session::new(Job::Apply, json!({}), "ja", tx);
        let o = s.done_outcome(&json!({
            "generation": "20261012-104002", "written": 3, "removed": 0, "keptMine": 0,
            "generations": [
                { "target": "claude", "name": "20261012-104002" },
                { "target": "agents-skills", "name": "20261012-104003" }
            ]
        }));
        assert_eq!(o.generation.as_deref(), Some("20261012-104002"));
        assert!(o
            .message
            .contains("Claude Code のバックアップの世代 20261012-104002"));
        assert!(o
            .message
            .contains("共通のスキル のバックアップの世代 20261012-104003"));
        // 戻した結果は、戻した対象のバックアップに保存したと言う。
        let (tx, _rx) = mpsc::channel();
        let s = Session::new(restore("20261012-104002", "codex"), json!({}), "en", tx);
        let o = s.done_outcome(
            &json!({ "restored": ["a"], "removed": [], "safety": "20261012-110000" }),
        );
        assert!(
            o.message
                .contains("Codex backup generation 20261012-110000"),
            "{}",
            o.message
        );
    }

    #[test]
    fn done_outcomes_keep_the_config_sync_statuses() {
        let (tx, _rx) = mpsc::channel();
        let s = Session::new(Job::Apply, json!({}), "ja", tx);
        let o = s.done_outcome(
            &json!({ "generation": "20261012-104002", "written": 2, "removed": 0, "keptMine": 0 }),
        );
        assert_eq!(
            (o.status, o.generation.as_deref()),
            ("applied", Some("20261012-104002"))
        );
        let (tx, _rx) = mpsc::channel();
        let s = Session::new(Job::Setup("shell-install"), json!({}), "ja", tx);
        assert_eq!(
            s.done_outcome(&json!({ "changed": true, "backups": [] }))
                .status,
            "written"
        );
        assert_eq!(
            s.done_outcome(&json!({ "changed": false, "backups": [] }))
                .status,
            "none"
        );
    }

    #[test]
    fn writing_then_failing_waits_for_the_close_and_a_success_answers_at_once() {
        let (tx, rx) = mpsc::channel();
        let mut s = Session::new(
            Job::Setup("shell-install"),
            json!({ "state": "ready" }),
            "ja",
            tx,
        );
        s.written(Err(Failure {
            code: "changed".into(),
            message: "m".into(),
        }));
        assert_eq!(s.stage, Stage::Fail);
        assert!(rx.try_recv().is_err());
        // 読み直して、まだ書ける。
        s.replan(Ok(json!({ "state": "ready", "fingerprint": FP })));
        assert_eq!((s.stage, s.failure.is_none()), (Stage::Confirm, true));
        s.written(Ok(json!({ "changed": true, "backups": ["/b"] })));
        assert_eq!(s.stage, Stage::Done);
        assert_eq!(rx.try_recv().unwrap().status, "written");
        // 読み直したら済んでいた。
        let (tx, _rx) = mpsc::channel();
        let mut s = Session::new(Job::Setup("mcp-uninstall"), json!({}), "ja", tx);
        s.replan(Ok(
            json!({ "state": "noop", "reason": { "code": "absent", "message": "m" } }),
        ));
        assert_eq!(
            (s.stage, s.failure.as_ref().unwrap().code.as_str()),
            (Stage::Fail, "absent")
        );
    }

    #[test]
    fn the_view_carries_the_plan_and_the_stage() {
        let (tx, _rx) = mpsc::channel();
        let s = Session::new(
            restore("20261011-210400", "codex"),
            json!({ "fingerprint": FP }),
            "ja",
            tx,
        );
        let v = s.view("/home/u", "/home/u/.agent-hangar", false);
        assert_eq!(v["job"], "restore");
        assert_eq!(v["target"], "restore");
        assert_eq!(v["name"], "20261011-210400");
        assert_eq!(v["configTarget"], "codex");
        assert_eq!(v["stage"], "confirm");
        assert_eq!(v["plan"]["fingerprint"], FP);
        assert_eq!(v["failure"], Value::Null);
    }

    #[test]
    fn the_window_only_navigates_within_the_bundled_pages() {
        let ok = |s: &str| allowed_navigation(&url::Url::parse(s).unwrap());
        assert!(ok("tauri://localhost/approve.html"));
        assert!(ok("http://tauri.localhost/approve.html"));
        assert!(!ok("http://127.0.0.1:4177/"));
        assert!(!ok("https://example.com/"));
        assert!(!ok("file:///etc/passwd"));
    }
}
