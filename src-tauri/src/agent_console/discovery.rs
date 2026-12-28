//! Dual-channel LAN discovery (anonymous mDNS `_fgaa-agent._tcp.local.` + UDP probe fallback)
//! and dynamic local NIC enumeration for P4-7 (Sections 3.4, 7.1, T24, T27, T28).
//!
//! Security & privacy guarantees:
//! - Strictly ZERO external Cargo crates (`--locked` safe).
//! - Broadcast/response payload contains ONLY anonymous metadata:
//!   `{ deviceId, deviceName, platform, port, protocolVersion, acceptingPairRequests }`.
//! - NEVER broadcasts tokens, FGO accounts, servers, UIDs, or active quests.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::net::UdpSocket;
use tokio::sync::watch;

use super::auth::is_private_or_loopback_ip;

pub const DISCOVERY_PROTOCOL_VERSION: u32 = 1;
pub const MDNS_SERVICE_TYPE: &str = "_fgaa-agent._tcp.local.";
pub const MDNS_MULTICAST_V4: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
pub const MDNS_PORT: u16 = 5353;
pub const UDP_FALLBACK_PORT: u16 = 12703;

const PROBE_MAGIC: &str = "FGAA_AGENT_DISCOVERY_PROBE_V1";
const MAX_BEACON_UDP_BYTES: usize = 1024;
const MAX_DEVICE_NAME_CHARS: usize = 64;

/// Strictly anonymous LAN discovery beacon (Section 7.1 / T27).
/// `deny_unknown_fields` ensures untrusted packets cannot smuggle unexpected attributes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnonymousDiscoveryBeacon {
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub port: u16,
    pub protocol_version: u32,
    pub accepting_pair_requests: bool,
}

impl AnonymousDiscoveryBeacon {
    pub fn sanitized(
        device_id: impl Into<String>,
        device_name: impl Into<String>,
        platform: impl Into<String>,
        port: u16,
        accepting_pair_requests: bool,
    ) -> Self {
        Self {
            device_id: sanitize_id_token(&device_id.into()),
            device_name: sanitize_device_name(&device_name.into()),
            platform: sanitize_platform(&platform.into()),
            port,
            protocol_version: DISCOVERY_PROTOCOL_VERSION,
            accepting_pair_requests,
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.device_id.trim().is_empty() || self.device_id.len() > 128 {
            return Err("Invalid discovery deviceId".into());
        }
        if !self
            .device_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err("Discovery deviceId contains forbidden characters".into());
        }
        if self.port == 0 {
            return Err("Discovery port must be non-zero".into());
        }
        if self.protocol_version == 0 {
            return Err("Discovery protocolVersion must be non-zero".into());
        }
        Ok(())
    }
}

/// Discovered LAN FGAA peer surfaced to PC/Android UI and IP-drift reconnect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLanPeer {
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub ip: String,
    pub port: u16,
    pub protocol_version: u32,
    pub accepting_pair_requests: bool,
    pub transport: String,
    #[serde(with = "super::rfc3339")]
    pub discovered_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInterfaceInfo {
    pub name: String,
    pub ip: String,
    pub is_loopback: bool,
    pub is_private: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UdpProbePacket {
    magic: String,
    protocol_version: u32,
}

pub fn sanitize_device_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_DEVICE_NAME_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        format!("FGAA-{}", std::env::consts::OS)
    } else {
        trimmed.to_string()
    }
}

fn sanitize_id_token(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(128)
        .collect()
}

fn sanitize_platform(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "android" => "android".into(),
        "windows" => "windows".into(),
        "macos" => "macos".into(),
        "linux" => "linux".into(),
        _ => std::env::consts::OS.to_string(),
    }
}

// ============================================================================
// Dynamic Local NIC IP Enumeration (Zero Stale OnceLock — T24)
// ============================================================================

/// Returns a priority score (lower = better) so real Wi-Fi/LAN RFC1918 IPv4 addresses always sort
/// ahead of VPN TUNs, Tailscale/CGNAT, cellular data, link-local APIPA, and loopback.
pub fn lan_interface_priority(name: &str, ip: IpAddr, is_default_route: bool) -> u8 {
    if ip.is_loopback() {
        return 90;
    }
    let lower = name.trim().to_ascii_lowercase();
    let is_wifi_or_eth = lower.starts_with("wlan")
        || lower.starts_with("wl")
        || lower.starts_with("eth")
        || lower.starts_with("en")
        || lower.starts_with("ap")
        || lower.starts_with("swlan")
        || lower.starts_with("wi-fi");
    let is_vpn_or_virtual = lower.starts_with("tun")
        || lower.starts_with("tap")
        || lower.starts_with("utun")
        || lower.starts_with("wg")
        || lower.starts_with("tailscale")
        || lower.starts_with("docker")
        || lower.starts_with("br-")
        || lower.starts_with("veth")
        || lower.starts_with("virbr")
        || lower.starts_with("dummy");
    let is_cellular = lower.starts_with("rmnet")
        || lower.starts_with("ccmni")
        || lower.starts_with("pdp");

    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            if v4.is_private() {
                if is_cellular {
                    60
                } else if is_vpn_or_virtual {
                    45
                } else if is_wifi_or_eth && is_default_route {
                    5
                } else if is_wifi_or_eth {
                    10
                } else if is_default_route {
                    12
                } else if o[0] == 192 && o[1] == 168 {
                    20
                } else if o[0] == 10 {
                    25
                } else {
                    30
                }
            } else if o[0] == 100 && (o[1] & 0b1100_0000) == 64 {
                if is_cellular {
                    65
                } else {
                    50
                }
            } else if v4.is_link_local() {
                70
            } else {
                80
            }
        }
        IpAddr::V6(_) => 85,
    }
}

#[cfg(unix)]
fn enumerate_unix_ipv4_interfaces() -> Vec<(String, Ipv4Addr)> {
    let mut out = Vec::new();
    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    // Best-effort NIC listing on Unix/Android (API 24+); falls back cleanly to UDP route probes
    // if restricted by SELinux or sandboxed environments.
    let rc = unsafe { libc::getifaddrs(&mut ifap) };
    if rc != 0 || ifap.is_null() {
        return out;
    }

    let mut cursor = ifap;
    while !cursor.is_null() {
        let ifa = unsafe { &*cursor };
        cursor = ifa.ifa_next;

        if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        let flags = ifa.ifa_flags;
        let is_up = (flags & (libc::IFF_UP as libc::c_uint)) != 0;
        let is_loopback = (flags & (libc::IFF_LOOPBACK as libc::c_uint)) != 0;
        if !is_up || is_loopback {
            continue;
        }

        let family = unsafe { i32::from((*ifa.ifa_addr).sa_family) };
        if family != libc::AF_INET {
            continue;
        }

        let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
        let v4 = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
        if v4.is_unspecified() || v4.is_loopback() {
            continue;
        }

        let name = unsafe { std::ffi::CStr::from_ptr(ifa.ifa_name) }
            .to_string_lossy()
            .into_owned();
        out.push((name, v4));
    }

    unsafe {
        libc::freeifaddrs(ifap);
    }
    out
}

fn probe_udp_local_ipv4(target: &str) -> Option<Ipv4Addr> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect(target).ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(v4) if !v4.is_unspecified() => Some(v4),
        _ => None,
    }
}

/// Dynamically probes local routable IPv4 addresses across LAN/private/Tailscale/loopback
/// interfaces without caching stale addresses across network switches.
///
/// Uses both OS interface enumeration (Unix/Android `getifaddrs`, when permitted) and zero-packet
/// UDP route probing (`192.0.2.1`, `8.8.8.8`, `223.5.5.5`, `1.1.1.1`, RFC1918 & Tailscale targets)
/// so Windows and Android (including SELinux-restricted ROMs and active VPNs) reliably surface
/// real LAN IPv4 addresses first.
pub fn enumerate_local_interfaces() -> Vec<LocalInterfaceInfo> {
    let default_route_probes: &[(&str, &str)] = &[
        ("default_lan", "223.5.5.5:80"),
        ("default_route", "192.0.2.1:80"),
        ("default_dns", "8.8.8.8:80"),
        ("default_wan", "1.1.1.1:80"),
    ];
    let subnet_probes: &[(&str, &str)] = &[
        ("rfc1918_192_1", "192.168.1.1:80"),
        ("rfc1918_192_0", "192.168.0.1:80"),
        ("rfc1918_192_31", "192.168.31.1:80"),
        ("rfc1918_192_50", "192.168.50.1:80"),
        ("rfc1918_192_43", "192.168.43.1:80"),
        ("rfc1918_10_0", "10.0.0.1:80"),
        ("rfc1918_10", "10.255.255.254:80"),
        ("rfc1918_172", "172.16.0.1:80"),
        ("tailscale_cgnat", "100.64.0.1:80"),
    ];

    let mut default_route_ips: HashSet<IpAddr> = HashSet::new();
    let mut default_route_hits: Vec<(&str, IpAddr)> = Vec::new();
    for (label, target) in default_route_probes {
        if let Some(v4) = probe_udp_local_ipv4(target) {
            let ip = IpAddr::V4(v4);
            if default_route_ips.insert(ip) {
                default_route_hits.push((*label, ip));
            }
        }
    }

    let mut seen: HashSet<IpAddr> = HashSet::new();
    let mut candidates: Vec<(LocalInterfaceInfo, u8, usize)> = Vec::new();
    let mut order = 0usize;

    let mut push_candidate = |name: String, ip: IpAddr| {
        if ip.is_unspecified() || !seen.insert(ip) {
            return;
        }
        let is_default = default_route_ips.contains(&ip);
        let priority = lan_interface_priority(&name, ip, is_default);
        candidates.push((
            LocalInterfaceInfo {
                name,
                ip: ip.to_string(),
                is_loopback: ip.is_loopback(),
                is_private: is_private_or_loopback_ip(ip),
            },
            priority,
            order,
        ));
        order += 1;
    };

    // On Unix/Android, collect real interface names (e.g. wlan0 vs tun0/rmnet) first so VPN/cellular
    // interfaces are classified accurately while preserving default-route affinity.
    #[cfg(unix)]
    {
        for (name, v4) in enumerate_unix_ipv4_interfaces() {
            push_candidate(name, IpAddr::V4(v4));
        }
    }

    // UDP route probes: primary mechanism on Windows and guaranteed fallback on Android if
    // `getifaddrs` returns empty.
    for (label, ip) in default_route_hits {
        push_candidate(label.to_string(), ip);
    }
    for (label, target) in subnet_probes {
        if let Some(v4) = probe_udp_local_ipv4(target) {
            push_candidate((*label).to_string(), IpAddr::V4(v4));
        }
    }

    let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);
    push_candidate("loopback".to_string(), loopback);

    candidates.sort_by_key(|(_, priority, idx)| (*priority, *idx));
    candidates.into_iter().map(|(info, _, _)| info).collect()
}

/// Returns all currently detected local IP addresses (private LAN + loopback) for Host checks.
pub fn current_local_ip_addrs() -> Vec<IpAddr> {
    enumerate_local_interfaces()
        .into_iter()
        .filter_map(|iface| iface.ip.parse::<IpAddr>().ok())
        .collect()
}

/// Returns the preferred non-loopback LAN IPv4 address if available.
pub fn preferred_lan_ipv4() -> Option<Ipv4Addr> {
    enumerate_local_interfaces().into_iter().find_map(|iface| {
        if iface.is_loopback {
            return None;
        }
        match iface.ip.parse::<IpAddr>().ok()? {
            IpAddr::V4(v4) if is_private_or_loopback_ip(IpAddr::V4(v4)) => Some(v4),
            _ => None,
        }
    })
}

/// Current Wi-Fi / LAN network fingerprint used to bind first-touch authorized client IPs
/// so switching to a different Wi-Fi sharing `192.168.1.x` fails closed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkFingerprint {
    pub ok: bool,
    pub fingerprint: String,
    pub label: String,
}

const NETWORK_FINGERPRINT_CACHE_TTL: Duration = Duration::from_secs(3);

fn network_fingerprint_cache() -> &'static Mutex<Option<(Instant, NetworkFingerprint)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, NetworkFingerprint)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn derive_desktop_lan_fingerprint() -> NetworkFingerprint {
    let ifaces = enumerate_local_interfaces();
    for iface in &ifaces {
        if iface.is_loopback {
            continue;
        }
        if let Ok(IpAddr::V4(v4)) = iface.ip.parse::<IpAddr>() {
            if is_private_or_loopback_ip(IpAddr::V4(v4)) {
                let o = v4.octets();
                let subnet = format!("{}.{}.{}.0/24", o[0], o[1], o[2]);
                let name = if iface.name.trim().is_empty() {
                    "lan"
                } else {
                    iface.name.trim()
                };
                return NetworkFingerprint {
                    ok: true,
                    fingerprint: format!("lan:{name}:{subnet}"),
                    label: format!("LAN ({subnet})"),
                };
            }
        }
    }
    if let Some(v4) = preferred_lan_ipv4() {
        let o = v4.octets();
        let subnet = format!("{}.{}.{}.0/24", o[0], o[1], o[2]);
        return NetworkFingerprint {
            ok: true,
            fingerprint: format!("lan:default:{subnet}"),
            label: format!("LAN ({subnet})"),
        };
    }
    NetworkFingerprint {
        ok: true,
        fingerprint: "lan:loopback:127.0.0.0/8".to_string(),
        label: "Loopback (127.0.0.0/8)".to_string(),
    }
}

#[cfg(any(target_os = "android", test))]
pub fn parse_android_network_fingerprint_json(raw: &str) -> Option<NetworkFingerprint> {
    let val: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let ok = val.get("ok").and_then(|v| v.as_bool())?;
    let fingerprint = val
        .get("fingerprint")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let label = val
        .get("networkLabel")
        .or_else(|| val.get("label"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    Some(NetworkFingerprint {
        ok: ok && !fingerprint.is_empty(),
        fingerprint,
        label,
    })
}

/// Computes the current device network fingerprint with a short 3-second TTL cache.
/// - On Android: queries `NativeFgaBridge.currentNetworkFingerprintJson()` (fail-closed when
///   Android explicitly reports `ok: false` / no active network).
/// - On Desktop / fallback: derives from `preferred_lan_ipv4()` + interface name + `/24` subnet.
pub fn current_network_fingerprint() -> NetworkFingerprint {
    let now = Instant::now();
    {
        let guard = network_fingerprint_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some((captured_at, ref cached)) = *guard {
            if now.duration_since(captured_at) < NETWORK_FINGERPRINT_CACHE_TTL {
                return cached.clone();
            }
        }
    }

    let computed = compute_network_fingerprint_uncached();
    {
        let mut guard = network_fingerprint_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some((Instant::now(), computed.clone()));
    }
    computed
}

fn compute_network_fingerprint_uncached() -> NetworkFingerprint {
    #[cfg(target_os = "android")]
    {
        if let Ok(raw) = crate::fgaa_android_host::current_network_fingerprint_direct_json() {
            if let Some(parsed) = parse_android_network_fingerprint_json(&raw) {
                return parsed;
            }
        }
    }
    derive_desktop_lan_fingerprint()
}

// ============================================================================
// Lightweight RFC 6762 mDNS Wire Codec (`_fgaa-agent._tcp.local.`)
// ============================================================================

fn encode_dns_name(name: &str, out: &mut Vec<u8>) {
    for label in name.trim_end_matches('.').split('.') {
        if label.is_empty() {
            continue;
        }
        let bytes = label.as_bytes();
        let len = bytes.len().min(63);
        out.push(len as u8);
        out.extend_from_slice(&bytes[..len]);
    }
    out.push(0);
}

fn read_dns_name(packet: &[u8], start: usize) -> Option<(String, usize)> {
    let mut labels = Vec::new();
    let mut pos = start;
    let mut jumped = false;
    let mut end_pos = start;
    let mut hops = 0usize;

    while pos < packet.len() {
        hops += 1;
        if hops > 64 {
            return None;
        }
        let len = packet[pos];
        if len == 0 {
            if !jumped {
                end_pos = pos + 1;
            }
            return Some((labels.join("."), end_pos));
        }
        if (len & 0xC0) == 0xC0 {
            if pos + 1 >= packet.len() {
                return None;
            }
            let ptr = (((len & 0x3F) as usize) << 8) | (packet[pos + 1] as usize);
            if !jumped {
                end_pos = pos + 2;
            }
            pos = ptr;
            jumped = true;
            continue;
        }
        let label_len = len as usize;
        pos += 1;
        if pos + label_len > packet.len() {
            return None;
        }
        let label = std::str::from_utf8(&packet[pos..pos + label_len]).ok()?;
        labels.push(label.to_string());
        pos += label_len;
        if !jumped {
            end_pos = pos;
        }
    }
    None
}

/// Encodes an RFC 6762 mDNS PTR query for `_fgaa-agent._tcp.local.`.
pub fn encode_mdns_ptr_query() -> Vec<u8> {
    let mut buf = Vec::with_capacity(64);
    // Header: ID=0, Flags=0 (standard query), QDCOUNT=1, AN/NS/AR=0
    buf.extend_from_slice(&[0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    encode_dns_name(MDNS_SERVICE_TYPE, &mut buf);
    buf.extend_from_slice(&12u16.to_be_bytes()); // QTYPE = PTR
    buf.extend_from_slice(&1u16.to_be_bytes()); // QCLASS = IN
    buf
}

/// Returns true if an incoming mDNS UDP packet queries `_fgaa-agent._tcp.local.`.
pub fn is_mdns_query_for_fgaa(packet: &[u8]) -> bool {
    if packet.len() < 12 {
        return false;
    }
    let flags = u16::from_be_bytes([packet[2], packet[3]]);
    let is_response = (flags & 0x8000) != 0;
    if is_response {
        return false;
    }
    let qdcount = u16::from_be_bytes([packet[4], packet[5]]) as usize;
    let mut pos = 12usize;
    for _ in 0..qdcount.min(16) {
        let Some((name, next)) = read_dns_name(packet, pos) else {
            return false;
        };
        if next + 4 > packet.len() {
            return false;
        }
        let qtype = u16::from_be_bytes([packet[next], packet[next + 1]]);
        if name.eq_ignore_ascii_case(MDNS_SERVICE_TYPE.trim_end_matches('.'))
            && (qtype == 12 || qtype == 16 || qtype == 33 || qtype == 255)
        {
            return true;
        }
        pos = next + 4;
    }
    false
}

/// Encodes an anonymous mDNS response containing PTR + TXT + SRV (+ optional A) records.
/// Strictly carries ONLY the 6 whitelisted anonymous fields.
pub fn encode_mdns_beacon_response(
    beacon: &AnonymousDiscoveryBeacon,
    host_ip: Option<Ipv4Addr>,
) -> Vec<u8> {
    let instance_label = sanitize_id_token(&beacon.device_id);
    let instance_fqdn = format!("{instance_label}.{MDNS_SERVICE_TYPE}");
    let host_fqdn = format!("{instance_label}.local.");

    let ancount: u16 = if host_ip.is_some() { 4 } else { 3 };
    let mut buf = Vec::with_capacity(256);
    // Header: ID=0, Flags=0x8400 (Response + Authoritative), QDCOUNT=0, ANCOUNT=3|4
    buf.extend_from_slice(&[0, 0, 0x84, 0x00, 0, 0]);
    buf.extend_from_slice(&ancount.to_be_bytes());
    buf.extend_from_slice(&[0, 0, 0, 0]);

    let ttl = 60u32.to_be_bytes();

    // 1. PTR record: _fgaa-agent._tcp.local. -> <deviceId>._fgaa-agent._tcp.local.
    encode_dns_name(MDNS_SERVICE_TYPE, &mut buf);
    buf.extend_from_slice(&12u16.to_be_bytes()); // PTR
    buf.extend_from_slice(&1u16.to_be_bytes()); // IN
    buf.extend_from_slice(&ttl);
    let mut rdata_ptr = Vec::new();
    encode_dns_name(&instance_fqdn, &mut rdata_ptr);
    buf.extend_from_slice(&(rdata_ptr.len() as u16).to_be_bytes());
    buf.extend_from_slice(&rdata_ptr);

    // 2. TXT record with strictly 6 anonymous k=v pairs
    let txt_entries = [
        format!("deviceId={}", beacon.device_id),
        format!("deviceName={}", sanitize_device_name(&beacon.device_name)),
        format!("platform={}", sanitize_platform(&beacon.platform)),
        format!("port={}", beacon.port),
        format!("protocolVersion={}", beacon.protocol_version),
        format!("acceptingPairRequests={}", beacon.accepting_pair_requests),
    ];
    let mut rdata_txt = Vec::new();
    for entry in &txt_entries {
        let bytes = entry.as_bytes();
        let len = bytes.len().min(255);
        rdata_txt.push(len as u8);
        rdata_txt.extend_from_slice(&bytes[..len]);
    }
    encode_dns_name(&instance_fqdn, &mut buf);
    buf.extend_from_slice(&16u16.to_be_bytes()); // TXT
    buf.extend_from_slice(&0x8001u16.to_be_bytes()); // IN + cache flush
    buf.extend_from_slice(&ttl);
    buf.extend_from_slice(&(rdata_txt.len() as u16).to_be_bytes());
    buf.extend_from_slice(&rdata_txt);

    // 3. SRV record: port + host target
    let mut rdata_srv = Vec::new();
    rdata_srv.extend_from_slice(&0u16.to_be_bytes()); // priority
    rdata_srv.extend_from_slice(&0u16.to_be_bytes()); // weight
    rdata_srv.extend_from_slice(&beacon.port.to_be_bytes());
    encode_dns_name(&host_fqdn, &mut rdata_srv);
    encode_dns_name(&instance_fqdn, &mut buf);
    buf.extend_from_slice(&33u16.to_be_bytes()); // SRV
    buf.extend_from_slice(&0x8001u16.to_be_bytes());
    buf.extend_from_slice(&ttl);
    buf.extend_from_slice(&(rdata_srv.len() as u16).to_be_bytes());
    buf.extend_from_slice(&rdata_srv);

    // 4. Optional A record
    if let Some(ip) = host_ip {
        encode_dns_name(&host_fqdn, &mut buf);
        buf.extend_from_slice(&1u16.to_be_bytes()); // A
        buf.extend_from_slice(&0x8001u16.to_be_bytes());
        buf.extend_from_slice(&ttl);
        buf.extend_from_slice(&4u16.to_be_bytes());
        buf.extend_from_slice(&ip.octets());
    }

    buf
}

/// Parses an mDNS response packet and extracts an `AnonymousDiscoveryBeacon` + optional A IPv4.
pub fn parse_mdns_beacon_response(packet: &[u8]) -> Option<(AnonymousDiscoveryBeacon, Option<Ipv4Addr>)> {
    if packet.len() < 12 {
        return None;
    }
    let flags = u16::from_be_bytes([packet[2], packet[3]]);
    if (flags & 0x8000) == 0 {
        return None;
    }
    let qdcount = u16::from_be_bytes([packet[4], packet[5]]) as usize;
    let ancount = u16::from_be_bytes([packet[6], packet[7]]) as usize;
    let nscount = u16::from_be_bytes([packet[8], packet[9]]) as usize;
    let arcount = u16::from_be_bytes([packet[10], packet[11]]) as usize;

    let mut pos = 12usize;
    for _ in 0..qdcount.min(16) {
        let (_, next) = read_dns_name(packet, pos)?;
        if next + 4 > packet.len() {
            return None;
        }
        pos = next + 4;
    }

    let total_rr = (ancount + nscount + arcount).min(32);
    let mut txt_map: HashMap<String, String> = HashMap::new();
    let mut a_ip: Option<Ipv4Addr> = None;
    let mut matched_service = false;

    for _ in 0..total_rr {
        let (name, next) = read_dns_name(packet, pos)?;
        if next + 10 > packet.len() {
            return None;
        }
        let rtype = u16::from_be_bytes([packet[next], packet[next + 1]]);
        let rdlen = u16::from_be_bytes([packet[next + 8], packet[next + 9]]) as usize;
        let rdata_start = next + 10;
        let rdata_end = rdata_start + rdlen;
        if rdata_end > packet.len() {
            return None;
        }
        let lower_name = name.to_ascii_lowercase();
        if lower_name.ends_with(MDNS_SERVICE_TYPE.trim_end_matches('.')) {
            matched_service = true;
            if rtype == 16 {
                let mut cursor = rdata_start;
                while cursor < rdata_end {
                    let slen = packet[cursor] as usize;
                    cursor += 1;
                    if cursor + slen > rdata_end {
                        break;
                    }
                    if let Ok(entry) = std::str::from_utf8(&packet[cursor..cursor + slen]) {
                        if let Some((k, v)) = entry.split_once('=') {
                            // Strictly whitelist the 6 anonymous keys only!
                            if matches!(
                                k,
                                "deviceId"
                                    | "deviceName"
                                    | "platform"
                                    | "port"
                                    | "protocolVersion"
                                    | "acceptingPairRequests"
                            ) {
                                txt_map.insert(k.to_string(), v.to_string());
                            }
                        }
                    }
                    cursor += slen;
                }
            }
        } else if rtype == 1 && rdlen == 4 {
            a_ip = Some(Ipv4Addr::new(
                packet[rdata_start],
                packet[rdata_start + 1],
                packet[rdata_start + 2],
                packet[rdata_start + 3],
            ));
        }
        pos = rdata_end;
    }

    if !matched_service {
        return None;
    }

    let device_id = txt_map.get("deviceId")?.clone();
    let device_name = txt_map.get("deviceName").cloned().unwrap_or_default();
    let platform = txt_map.get("platform").cloned().unwrap_or_default();
    let port = txt_map.get("port")?.parse::<u16>().ok()?;
    let protocol_version = txt_map.get("protocolVersion")?.parse::<u32>().ok()?;
    let accepting_pair_requests = txt_map
        .get("acceptingPairRequests")
        .map(|v| v == "true")
        .unwrap_or(false);

    let beacon = AnonymousDiscoveryBeacon {
        device_id,
        device_name: sanitize_device_name(&device_name),
        platform: sanitize_platform(&platform),
        port,
        protocol_version,
        accepting_pair_requests,
    };
    beacon.validate().ok()?;
    Some((beacon, a_ip))
}

// ============================================================================
// Dual-Channel Discovery Responder & Scanner
// ============================================================================

/// Handle controlling the lifetime of the background UDP + mDNS discovery responder tasks.
pub struct DiscoveryResponderHandle {
    shutdown_tx: watch::Sender<bool>,
    bound_udp_addr: Option<SocketAddr>,
}

impl DiscoveryResponderHandle {
    pub fn bound_udp_addr(&self) -> Option<SocketAddr> {
        self.bound_udp_addr
    }

    pub fn stop(&self) {
        let _ = self.shutdown_tx.send(true);
    }
}

impl Drop for DiscoveryResponderHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Spawns the UDP fallback discovery responder on `bind_addr` (plus optional best-effort mDNS
/// responder on `224.0.0.251:5353`).
pub async fn spawn_discovery_responder(
    bind_addr: SocketAddr,
    enable_mdns: bool,
    beacon_provider: Arc<dyn Fn() -> AnonymousDiscoveryBeacon + Send + Sync>,
) -> Result<DiscoveryResponderHandle, String> {
    let udp_socket = UdpSocket::bind(bind_addr)
        .await
        .map_err(|e| format!("Failed to bind UDP discovery socket on {bind_addr}: {e}"))?;
    let bound_udp_addr = udp_socket.local_addr().ok();
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    // 1. Dedicated UDP broadcast/probe fallback responder (port 12703 by default).
    let udp_provider = Arc::clone(&beacon_provider);
    tokio::spawn(async move {
        let mut buf = [0u8; MAX_BEACON_UDP_BYTES];
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                recv = udp_socket.recv_from(&mut buf) => {
                    let Ok((len, peer_addr)) = recv else {
                        continue;
                    };
                    let Ok(probe) = serde_json::from_slice::<UdpProbePacket>(&buf[..len]) else {
                        continue;
                    };
                    if probe.magic != PROBE_MAGIC || probe.protocol_version == 0 {
                        continue;
                    }
                    let beacon = udp_provider();
                    if beacon.validate().is_err() {
                        continue;
                    }
                    if let Ok(payload) = serde_json::to_vec(&beacon) {
                        if payload.len() <= MAX_BEACON_UDP_BYTES {
                            let _ = udp_socket.send_to(&payload, peer_addr).await;
                        }
                    }
                }
            }
        }
    });

    // 2. Best-effort RFC 6762 mDNS multicast responder on 224.0.0.251:5353.
    if enable_mdns {
        let mut mdns_shutdown = shutdown_tx.subscribe();
        let mdns_provider = Arc::clone(&beacon_provider);
        tokio::spawn(async move {
            let Ok(socket) = bind_mdns_socket() else {
                log::debug!("Agent Console mDNS responder skipped (5353 unavailable); UDP fallback active");
                return;
            };
            let mut buf = [0u8; 1500];
            let mcast_dest = SocketAddr::V4(SocketAddrV4::new(MDNS_MULTICAST_V4, MDNS_PORT));
            loop {
                tokio::select! {
                    _ = mdns_shutdown.changed() => {
                        if *mdns_shutdown.borrow() {
                            break;
                        }
                    }
                    recv = socket.recv_from(&mut buf) => {
                        let Ok((len, _peer)) = recv else {
                            continue;
                        };
                        if !is_mdns_query_for_fgaa(&buf[..len]) {
                            continue;
                        }
                        let beacon = mdns_provider();
                        if beacon.validate().is_err() {
                            continue;
                        }
                        let response = encode_mdns_beacon_response(&beacon, preferred_lan_ipv4());
                        let _ = socket.send_to(&response, mcast_dest).await;
                    }
                }
            }
        });
    }

    Ok(DiscoveryResponderHandle {
        shutdown_tx,
        bound_udp_addr,
    })
}

fn bind_mdns_socket() -> Result<UdpSocket, String> {
    let std_sock = std::net::UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, MDNS_PORT))
        .map_err(|e| e.to_string())?;
    std_sock
        .join_multicast_v4(&MDNS_MULTICAST_V4, &Ipv4Addr::UNSPECIFIED)
        .map_err(|e| e.to_string())?;
    std_sock.set_nonblocking(true).map_err(|e| e.to_string())?;
    UdpSocket::from_std(std_sock).map_err(|e| e.to_string())
}

/// Scans the local LAN via both UDP broadcast probe (`udp_port`) and mDNS PTR query (`5353`),
/// returning deduplicated anonymous peers.
pub async fn scan_lan_peers(
    timeout: Duration,
    udp_port: u16,
    exclude_device_id: Option<&str>,
) -> Vec<DiscoveredLanPeer> {
    let mut targets = vec![SocketAddr::V4(SocketAddrV4::new(
        Ipv4Addr::BROADCAST,
        udp_port,
    ))];
    // Also probe local /24 directed broadcast when a private IPv4 is present.
    if let Some(local_v4) = preferred_lan_ipv4() {
        let o = local_v4.octets();
        let directed = Ipv4Addr::new(o[0], o[1], o[2], 255);
        targets.push(SocketAddr::V4(SocketAddrV4::new(directed, udp_port)));
    }
    let udp_peers = scan_udp_targets(&targets, timeout, exclude_device_id).await;
    let mdns_peers = scan_mdns_peers(timeout.min(Duration::from_millis(800)), exclude_device_id).await;

    merge_discovered_peers(udp_peers, mdns_peers)
}

/// Deterministic UDP probe scanner targeting explicit socket addresses (ideal for loopback tests).
pub async fn scan_udp_targets(
    targets: &[SocketAddr],
    timeout: Duration,
    exclude_device_id: Option<&str>,
) -> Vec<DiscoveredLanPeer> {
    let Ok(socket) = UdpSocket::bind("0.0.0.0:0").await else {
        return Vec::new();
    };
    let _ = socket.set_broadcast(true);
    let probe = UdpProbePacket {
        magic: PROBE_MAGIC.to_string(),
        protocol_version: DISCOVERY_PROTOCOL_VERSION,
    };
    let Ok(payload) = serde_json::to_vec(&probe) else {
        return Vec::new();
    };
    for &target in targets {
        let _ = socket.send_to(&payload, target).await;
    }

    let mut found: HashMap<String, DiscoveredLanPeer> = HashMap::new();
    let mut buf = [0u8; MAX_BEACON_UDP_BYTES];
    let deadline = tokio::time::Instant::now() + timeout;

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline.saturating_duration_since(now);
        match tokio::time::timeout(remaining, socket.recv_from(&mut buf)).await {
            Ok(Ok((len, src_addr))) => {
                let Ok(beacon) = serde_json::from_slice::<AnonymousDiscoveryBeacon>(&buf[..len])
                else {
                    continue;
                };
                if beacon.validate().is_err() {
                    continue;
                }
                if exclude_device_id == Some(beacon.device_id.as_str()) {
                    continue;
                }
                let peer = DiscoveredLanPeer {
                    device_id: beacon.device_id.clone(),
                    device_name: sanitize_device_name(&beacon.device_name),
                    platform: sanitize_platform(&beacon.platform),
                    ip: src_addr.ip().to_string(),
                    port: beacon.port,
                    protocol_version: beacon.protocol_version,
                    accepting_pair_requests: beacon.accepting_pair_requests,
                    transport: "udp_probe".to_string(),
                    discovered_at: Utc::now(),
                };
                insert_preferring_non_loopback(&mut found, peer);
            }
            _ => break,
        }
    }

    let mut list: Vec<_> = found.into_values().collect();
    list.sort_by(|a, b| a.device_name.cmp(&b.device_name).then(a.device_id.cmp(&b.device_id)));
    list
}

async fn scan_mdns_peers(
    timeout: Duration,
    exclude_device_id: Option<&str>,
) -> Vec<DiscoveredLanPeer> {
    let Ok(socket) = UdpSocket::bind("0.0.0.0:0").await else {
        return Vec::new();
    };
    let query = encode_mdns_ptr_query();
    let mcast_dest = SocketAddr::V4(SocketAddrV4::new(MDNS_MULTICAST_V4, MDNS_PORT));
    if socket.send_to(&query, mcast_dest).await.is_err() {
        return Vec::new();
    }

    let mut found: HashMap<String, DiscoveredLanPeer> = HashMap::new();
    let mut buf = [0u8; 1500];
    let deadline = tokio::time::Instant::now() + timeout;

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline.saturating_duration_since(now);
        match tokio::time::timeout(remaining, socket.recv_from(&mut buf)).await {
            Ok(Ok((len, src_addr))) => {
                let Some((beacon, a_ip)) = parse_mdns_beacon_response(&buf[..len]) else {
                    continue;
                };
                if exclude_device_id == Some(beacon.device_id.as_str()) {
                    continue;
                }
                let ip = a_ip
                    .map(|v4| v4.to_string())
                    .unwrap_or_else(|| src_addr.ip().to_string());
                let peer = DiscoveredLanPeer {
                    device_id: beacon.device_id.clone(),
                    device_name: beacon.device_name,
                    platform: beacon.platform,
                    ip,
                    port: beacon.port,
                    protocol_version: beacon.protocol_version,
                    accepting_pair_requests: beacon.accepting_pair_requests,
                    transport: "mdns".to_string(),
                    discovered_at: Utc::now(),
                };
                insert_preferring_non_loopback(&mut found, peer);
            }
            _ => break,
        }
    }

    found.into_values().collect()
}

fn insert_preferring_non_loopback(
    map: &mut HashMap<String, DiscoveredLanPeer>,
    candidate: DiscoveredLanPeer,
) {
    let candidate_is_loopback = candidate
        .ip
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false);
    match map.get(&candidate.device_id) {
        Some(existing) => {
            let existing_is_loopback = existing
                .ip
                .parse::<IpAddr>()
                .map(|ip| ip.is_loopback())
                .unwrap_or(false);
            if existing_is_loopback && !candidate_is_loopback {
                map.insert(candidate.device_id.clone(), candidate);
            }
        }
        None => {
            map.insert(candidate.device_id.clone(), candidate);
        }
    }
}

fn merge_discovered_peers(
    primary: Vec<DiscoveredLanPeer>,
    secondary: Vec<DiscoveredLanPeer>,
) -> Vec<DiscoveredLanPeer> {
    let mut map = HashMap::new();
    for peer in primary.into_iter().chain(secondary) {
        insert_preferring_non_loopback(&mut map, peer);
    }
    let mut list: Vec<_> = map.into_values().collect();
    list.sort_by(|a, b| a.device_name.cmp(&b.device_name).then(a.device_id.cmp(&b.device_id)));
    list
}

/// Locates a specific trusted device by immutable `deviceId` on the LAN (IP-drift recovery, T28).
pub async fn find_peer_by_device_id(
    device_id: &str,
    timeout: Duration,
    udp_port: u16,
) -> Option<DiscoveredLanPeer> {
    scan_lan_peers(timeout, udp_port, None)
        .await
        .into_iter()
        .find(|p| p.device_id == device_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn t27_anonymous_beacon_contains_zero_pii_and_rejects_unknown_fields() {
        let beacon = AnonymousDiscoveryBeacon::sanitized(
            "fgaa-dev-redmi-k80",
            "REDMI K80\r\n",
            "android",
            12702,
            true,
        );
        let value = serde_json::to_value(&beacon).unwrap();
        let keys: HashSet<String> = value
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        let expected: HashSet<String> = [
            "deviceId",
            "deviceName",
            "platform",
            "port",
            "protocolVersion",
            "acceptingPairRequests",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        assert_eq!(keys, expected);
        assert_eq!(beacon.device_name, "REDMI K80");

        // Reject any packet attempting to inject token/account/uid/quest fields.
        let contaminated = r#"{
            "deviceId": "dev-1",
            "deviceName": "Phone",
            "platform": "android",
            "port": 12702,
            "protocolVersion": 1,
            "acceptingPairRequests": true,
            "token": "secret-leak"
        }"#;
        assert!(serde_json::from_str::<AnonymousDiscoveryBeacon>(contaminated).is_err());
    }

    #[test]
    fn t27_mdns_wire_round_trip_preserves_only_anonymous_fields() {
        let query = encode_mdns_ptr_query();
        assert!(is_mdns_query_for_fgaa(&query));

        let beacon = AnonymousDiscoveryBeacon::sanitized(
            "fgaa-dev-01",
            "REDMI K80",
            "android",
            12702,
            true,
        );
        let resp = encode_mdns_beacon_response(&beacon, Some(Ipv4Addr::new(192, 168, 1, 88)));
        assert!(!is_mdns_query_for_fgaa(&resp));
        let (parsed, ip) = parse_mdns_beacon_response(&resp).expect("valid mDNS response");
        assert_eq!(parsed, beacon);
        assert_eq!(ip, Some(Ipv4Addr::new(192, 168, 1, 88)));
    }

    #[tokio::test]
    async fn t27_udp_discovery_loopback_round_trip() {
        let beacon = AnonymousDiscoveryBeacon::sanitized(
            "fgaa-dev-loopback-test",
            "Test Android",
            "android",
            12702,
            true,
        );
        let expected_id = beacon.device_id.clone();
        let handle = spawn_discovery_responder(
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)),
            false,
            Arc::new(move || beacon.clone()),
        )
        .await
        .expect("spawn loopback UDP responder");

        let responder_addr = handle.bound_udp_addr().expect("bound addr");
        let peers = scan_udp_targets(
            &[responder_addr],
            Duration::from_millis(500),
            Some("self-pc-id"),
        )
        .await;
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].device_id, expected_id);
        assert_eq!(peers[0].device_name, "Test Android");
        assert_eq!(peers[0].port, 12702);
        assert!(peers[0].accepting_pair_requests);

        // Exclude self works properly.
        let excluded = scan_udp_targets(
            &[responder_addr],
            Duration::from_millis(200),
            Some(&expected_id),
        )
        .await;
        assert!(excluded.is_empty());

        handle.stop();
    }

    #[test]
    fn t24_enumerate_local_interfaces_always_includes_loopback() {
        let ifaces = enumerate_local_interfaces();
        assert!(ifaces.iter().any(|i| i.is_loopback && i.ip == "127.0.0.1"));
        assert!(
            ifaces.last().map(|i| i.is_loopback).unwrap_or(false),
            "Loopback should sort after real LAN interfaces"
        );
    }

    #[test]
    fn t24_lan_interface_priority_prefers_real_lan_over_vpn_link_local_and_loopback() {
        let wlan = lan_interface_priority("wlan0", IpAddr::V4(Ipv4Addr::new(192, 168, 31, 88)), false);
        let default_lan =
            lan_interface_priority("default_lan", IpAddr::V4(Ipv4Addr::new(192, 168, 1, 23)), true);
        let vpn_tun = lan_interface_priority("tun0", IpAddr::V4(Ipv4Addr::new(172, 19, 0, 1)), true);
        let tailscale = lan_interface_priority(
            "tailscale_cgnat",
            IpAddr::V4(Ipv4Addr::new(100, 88, 1, 5)),
            false,
        );
        let cellular = lan_interface_priority(
            "rmnet_data0",
            IpAddr::V4(Ipv4Addr::new(10, 123, 4, 5)),
            true,
        );
        let link_local =
            lan_interface_priority("apipa", IpAddr::V4(Ipv4Addr::new(169, 254, 1, 2)), false);
        let loopback =
            lan_interface_priority("loopback", IpAddr::V4(Ipv4Addr::LOCALHOST), false);

        assert!(wlan < vpn_tun);
        assert!(default_lan < vpn_tun);
        assert!(vpn_tun < tailscale);
        assert!(tailscale < cellular);
        assert!(cellular < link_local);
        assert!(link_local < loopback);
    }
}
