//! 接続を試す前に、宛先のポートを誰かが待ち受けているかを OS の TCP の表で確かめる。
//!
//! Windows では、待ち受けの無い 127.0.0.1 のポートへ接続すると、断られるまでに約 2 秒かかる（断られた SYN を送り直すため）。
//! 起動のたびに「4177 にもう hangar がいるか」を 1 秒の期限で確かめていたので、Windows の起動は毎回 1 秒長かった（2026-11-30 の実測）。
//! 表を読むだけなので、サーバの待ち受けと取り合いにならない（試しに bind すると、起動中のサーバの listen を失敗させうる）。
//! macOS と Linux では断りがすぐ返るので、表を読まない。

use std::net::{Ipv4Addr, SocketAddr};

/// 表の 1 行。待ち受けの IPv4 アドレスとポート（ホストのバイト順）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Listener {
    pub addr: Ipv4Addr,
    pub port: u16,
}

/// 待ち受けの表から見て、宛先に届く待ち受けが無いことが確かなら真。
/// 宛先が IPv4 でなければ判断しない（偽を返し、呼び手は接続を試す）。
/// 0.0.0.0 の待ち受けは、どの宛先のアドレスにも届くものとして数える。
pub fn nobody_in(table: &[Listener], dest: SocketAddr) -> bool {
    let SocketAddr::V4(v4) = dest else {
        return false;
    };
    !table
        .iter()
        .any(|l| l.port == v4.port() && (l.addr == *v4.ip() || l.addr.is_unspecified()))
}

/// 宛先に待ち受けが無いことが確かなら真。表を読めなければ偽を返し、呼び手は接続を試す。
pub fn nobody_listening(dest: SocketAddr) -> bool {
    match listeners() {
        Some(table) => nobody_in(&table, dest),
        None => false,
    }
}

#[cfg(windows)]
fn listeners() -> Option<Vec<Listener>> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_LISTENER,
    };
    const AF_INET: u32 = 2;
    const NO_ERROR: u32 = 0;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    // 行の数は呼ぶたびに変わりうるので、足りないと言われたら言われた大きさで数回だけ取り直す。
    let mut size: u32 = 0;
    let mut buf: Vec<u64> = Vec::new();
    for _ in 0..4 {
        let ptr = if buf.is_empty() {
            std::ptr::null_mut()
        } else {
            buf.as_mut_ptr().cast()
        };
        // SAFETY: ptr は size バイト以上の 8 バイト境界の領域か NULL で、size は Windows が書く。
        let rc = unsafe {
            GetExtendedTcpTable(ptr, &mut size, 0, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0)
        };
        match rc {
            NO_ERROR if !buf.is_empty() => {
                // SAFETY: 成功したので、先頭に MIB_TCPTABLE_OWNER_PID があり、続けて dwNumEntries 行が並ぶ。
                let table = unsafe { &*(buf.as_ptr() as *const MIB_TCPTABLE_OWNER_PID) };
                let n = table.dwNumEntries as usize;
                let header = std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table);
                let row = std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
                if header + n * row > buf.len() * 8 {
                    return None;
                }
                // SAFETY: 上で領域の内側に収まることを確かめた。
                let rows = unsafe { std::slice::from_raw_parts(table.table.as_ptr(), n) };
                return Some(
                    rows.iter()
                        .map(|r| Listener {
                            // dwLocalAddr はネットワークのバイト順の 4 バイトを、そのままメモリに置いた値。
                            addr: Ipv4Addr::from(r.dwLocalAddr.to_ne_bytes()),
                            // dwLocalPort は下位 16 ビットに、ネットワークのバイト順で入る。
                            port: u16::from_be(r.dwLocalPort as u16),
                        })
                        .collect(),
                );
            }
            NO_ERROR | ERROR_INSUFFICIENT_BUFFER => {
                buf = vec![0u64; (size as usize).div_ceil(8).max(1)];
            }
            _ => return None,
        }
    }
    None
}

#[cfg(not(windows))]
fn listeners() -> Option<Vec<Listener>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn l(a: [u8; 4], port: u16) -> Listener {
        Listener {
            addr: Ipv4Addr::from(a),
            port,
        }
    }
    const DEST: &str = "127.0.0.1:4177";

    #[test]
    fn nobody_when_the_port_is_not_in_the_table() {
        let table = [l([127, 0, 0, 1], 4178), l([0, 0, 0, 0], 445)];
        assert!(nobody_in(&table, DEST.parse().unwrap()));
        assert!(nobody_in(&[], DEST.parse().unwrap()));
    }

    #[test]
    fn someone_when_loopback_or_any_address_listens_on_the_port() {
        assert!(!nobody_in(
            &[l([127, 0, 0, 1], 4177)],
            DEST.parse().unwrap()
        ));
        assert!(!nobody_in(&[l([0, 0, 0, 0], 4177)], DEST.parse().unwrap()));
    }

    #[test]
    fn a_listener_on_another_address_does_not_count() {
        assert!(nobody_in(
            &[l([192, 168, 1, 2], 4177)],
            DEST.parse().unwrap()
        ));
    }

    #[test]
    fn ipv6_destinations_are_left_to_the_connect() {
        assert!(!nobody_in(&[], "[::1]:4177".parse().unwrap()));
    }

    // 表を読めない OS（と読めなかったとき）は、確かとは言わず、接続に任せる。
    #[cfg(not(windows))]
    #[test]
    fn without_a_table_it_never_claims_nobody() {
        assert!(!nobody_listening(DEST.parse().unwrap()));
    }

    // Windows では、自分で待ち受けたポートが表に出て、閉じたポートは出ない。
    #[cfg(windows)]
    #[test]
    fn the_windows_table_sees_a_real_listener() {
        let sock = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = sock.local_addr().unwrap();
        assert!(!nobody_listening(addr));
        drop(sock);
        assert!(nobody_listening(addr));
    }
}
