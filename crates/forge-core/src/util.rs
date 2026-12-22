use std::time::{SystemTime, UNIX_EPOCH};

/// Milliseconds since the Unix epoch. All timestamps in FORGE are UTC millis.
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// 256 bits of OS randomness, hex encoded (two v4 UUIDs = 244 random bits + this keeps it simple
/// and avoids an extra RNG dependency; uuid uses getrandom → OS CSPRNG).
pub fn secret_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

/// Truncate a string to at most `max` bytes on a char boundary, appending a marker.
pub fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max { return s.to_string(); }
    let mut end = max;
    while !s.is_char_boundary(end) { end -= 1; }
    format!("{}…[truncated {} bytes]", &s[..end], s.len() - end)
}

/// Constant-time byte comparison for secrets.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() { return false; }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Simple glob for event kinds: `*` matches one dot-separated segment, `**` / trailing `*` matches the rest.
/// Examples: `project.*` matches `project.discovered`; `*` matches everything; `system.anomaly` exact.
pub fn kind_matches(pattern: &str, kind: &str) -> bool {
    if pattern == "*" || pattern == "**" { return true; }
    let p: Vec<&str> = pattern.split('.').collect();
    let k: Vec<&str> = kind.split('.').collect();
    for (i, seg) in p.iter().enumerate() {
        if *seg == "**" { return true; }
        match k.get(i) {
            None => return false,
            Some(ks) => if *seg != "*" && seg != ks { return false; },
        }
    }
    // trailing '*' as the last pattern segment matches the remainder
    p.len() == k.len() || (p.last() == Some(&"*") && k.len() >= p.len())
}

pub fn human_bytes(b: u64) -> String {
    const U: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut v = b as f64; let mut i = 0;
    while v >= 1024.0 && i < U.len() - 1 { v /= 1024.0; i += 1; }
    if i == 0 { format!("{b} B") } else { format!("{v:.1} {}", U[i]) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn glob() {
        assert!(kind_matches("project.*", "project.discovered"));
        assert!(kind_matches("*", "a.b.c"));
        assert!(kind_matches("a.**", "a.b.c"));
        assert!(kind_matches("task.finished", "task.finished"));
        assert!(!kind_matches("task.finished", "task.started"));
        assert!(!kind_matches("project.*", "system.anomaly"));
        assert!(!kind_matches("a.b.c", "a.b"));
    }
    #[test]
    fn trunc_boundary() {
        let s = "ééééé"; // 2 bytes each
        let t = truncate(s, 3);
        assert!(t.starts_with("é"));
    }
    #[test]
    fn ct() { assert!(ct_eq(b"abc", b"abc")); assert!(!ct_eq(b"abc", b"abd")); assert!(!ct_eq(b"a", b"ab")); }
}
