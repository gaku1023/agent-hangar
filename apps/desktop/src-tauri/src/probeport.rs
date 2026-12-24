//! 試験のときだけ、待ち受けの番号を 4177 から変える口。
//!
//! CI の Windows のジョブは、利用者が普段使う PC の別の利用者で走ることがある。その PC では利用者の hangar が 4177 で動いているので、
//! 試験で入れたアプリ本体が 4177 を見ると、利用者のサーバを採ってしまう。そこで、試験の feature（`boot-probe`）を立てた build だけ、
//! `HANGAR_PROBE_PORT` で番号を変えられるようにする。配布の build（release.yml）は feature を立てないので、変数があっても 4177 のまま。
//!
//! サーバの UI に Rust 側の命令を許す権限（capabilities/remote-*.json）は、宛先を `http://127.0.0.1:4177/*` に固定している。
//! 番号を変えたときは、同じ権限を変えた番号の宛先で起動のときに足す（`rewrite`）。足すのは番号だけを差し替えた写しで、許す命令は増やさない。

use std::ffi::OsStr;

/// 番号を変える変数。boot-probe の build でだけ読む。
pub const ENV: &str = "HANGAR_PROBE_PORT";

/// 変数の値から待ち受けの番号を決める。無い、数でない、0 のときは既定の番号。
pub fn port_from(v: Option<&OsStr>, default: u16) -> u16 {
    v.and_then(|s| s.to_str())
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|p| *p != 0)
        .unwrap_or(default)
}

/// サーバの UI に命令を許す権限。capabilities/remote-*.json の全部（試験で数をそろえる）。
#[cfg(any(test, feature = "boot-probe"))]
pub const REMOTE_CAPABILITIES: &[&str] = &[
    include_str!("../capabilities/remote-cloud.json"),
    include_str!("../capabilities/remote-config-apply.json"),
    include_str!("../capabilities/remote-drag.json"),
    include_str!("../capabilities/remote-link.json"),
    include_str!("../capabilities/remote-notify.json"),
    include_str!("../capabilities/remote-pick-folder.json"),
    include_str!("../capabilities/remote-resident.json"),
    include_str!("../capabilities/remote-save-recovery-key.json"),
    include_str!("../capabilities/remote-setup.json"),
    include_str!("../capabilities/remote-shell.json"),
    include_str!("../capabilities/remote-update.json"),
];

/// 権限の写しを作る。宛先の番号を `from` から `to` に替え、名前の後ろに番号を足す（元の権限と名前がぶつからないように）。
/// `$schema` は起動のときには読めないので外す。
#[cfg(any(test, feature = "boot-probe"))]
pub fn rewrite(json: &str, from: u16, to: u16) -> Result<String, String> {
    let mut v: serde_json::Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let obj = v.as_object_mut().ok_or("not an object")?;
    obj.remove("$schema");
    let id = obj
        .get("identifier")
        .and_then(|s| s.as_str())
        .ok_or("no identifier")?
        .to_string();
    obj.insert("identifier".into(), format!("{id}-port-{to}").into());
    let urls = obj
        .get_mut("remote")
        .and_then(|r| r.get_mut("urls"))
        .and_then(|u| u.as_array_mut())
        .ok_or("no remote.urls")?;
    let old = format!("http://127.0.0.1:{from}/");
    let new = format!("http://127.0.0.1:{to}/");
    for u in urls.iter_mut() {
        let s = u.as_str().ok_or("url is not a string")?;
        let rest = s
            .strip_prefix(&old)
            .ok_or_else(|| format!("unexpected url {s}"))?;
        *u = format!("{new}{rest}").into();
    }
    serde_json::to_string(&v).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn port_falls_back_to_default() {
        assert_eq!(port_from(None, 4177), 4177);
        assert_eq!(port_from(Some(&OsString::from("")), 4177), 4177);
        assert_eq!(port_from(Some(&OsString::from("abc")), 4177), 4177);
        assert_eq!(port_from(Some(&OsString::from("0")), 4177), 4177);
        assert_eq!(port_from(Some(&OsString::from("70000")), 4177), 4177);
    }

    #[test]
    fn port_reads_the_variable() {
        assert_eq!(port_from(Some(&OsString::from("4277")), 4177), 4277);
        assert_eq!(port_from(Some(&OsString::from(" 4277\n")), 4177), 4277);
    }

    #[test]
    fn every_remote_capability_is_listed() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let on_disk = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name();
                let n = n.to_string_lossy();
                n.starts_with("remote-") && n.ends_with(".json")
            })
            .count();
        assert_eq!(REMOTE_CAPABILITIES.len(), on_disk);
    }

    #[test]
    fn rewrite_moves_only_the_port() {
        for src in REMOTE_CAPABILITIES {
            let out = rewrite(src, 4177, 4277).unwrap();
            let a: serde_json::Value = serde_json::from_str(src).unwrap();
            let b: serde_json::Value = serde_json::from_str(&out).unwrap();
            assert!(!b["remote"].to_string().contains("4177"), "{out}");
            assert_eq!(
                b["identifier"].as_str().unwrap(),
                format!("{}-port-4277", a["identifier"].as_str().unwrap())
            );
            assert_eq!(a["permissions"], b["permissions"]);
            assert_eq!(a["windows"], b["windows"]);
            for u in b["remote"]["urls"].as_array().unwrap() {
                assert!(u.as_str().unwrap().starts_with("http://127.0.0.1:4277/"));
            }
            assert!(b.get("$schema").is_none());
        }
    }

    #[test]
    fn rewrite_refuses_other_hosts() {
        let src = r#"{"identifier":"x","remote":{"urls":["http://example.com:4177/*"]},"permissions":[]}"#;
        assert!(rewrite(src, 4177, 4277).is_err());
    }
}
