//! Links in the chat transcript: detection, safety checks and opening.

use std::ops::Range;

/// Schemes recognised in plain (non-markdown) text.
const BARE_SCHEMES: [&str; 4] = ["https://", "http://", "obsidian://", "file://"];

/// What a clicked link resolves to.
#[derive(Debug, PartialEq, Eq)]
pub enum LinkTarget {
    /// Handed to the system opener as is.
    Uri(String),
    /// Local Markdown file, opened in Obsidian through the daemon.
    Markdown(String),
    Blocked,
}

/// Classifies a link; only web, Obsidian and local Markdown targets are allowed.
pub fn classify(url: &str, base_cwd: Option<&str>) -> LinkTarget {
    let trimmed = url.trim();
    if trimmed
        .chars()
        .any(|c| c.is_control() || crate::browse::is_hidden(c))
    {
        return LinkTarget::Blocked;
    }
    if is_external_uri(trimmed) {
        return LinkTarget::Uri(trimmed.to_string());
    }
    match resolve_markdown_file_link(trimmed, base_cwd) {
        Some(path) => LinkTarget::Markdown(path),
        None => LinkTarget::Blocked,
    }
}

fn is_external_uri(uri: &str) -> bool {
    ["https://", "http://", "obsidian://"].iter().any(|scheme| {
        uri.len() > scheme.len()
            && uri
                .get(..scheme.len())
                .is_some_and(|p| p.eq_ignore_ascii_case(scheme))
    })
}

/// Opens an allowed URI with the system handler: no shell, detached, null stdio.
pub fn open_uri(uri: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        matches!(classify(uri, None), LinkTarget::Uri(_)),
        "unsupported link"
    );
    if cfg!(windows) {
        // rundll32 splits its argument on spaces.
        crate::browse::spawn_opener(&uri.replace(' ', "%20"))
    } else {
        crate::browse::spawn_opener(uri)
    }
}

pub fn is_url_end(c: char) -> bool {
    c.is_whitespace()
        || c.is_control()
        || matches!(c, '<' | '>' | '"' | '`')
        || ('\u{2500}'..='\u{257f}').contains(&c)
}

/// Whether `chars` begins with a bare URL scheme (allocation-free pre-check).
pub fn starts_with_scheme(chars: &[char]) -> bool {
    BARE_SCHEMES.iter().any(|scheme| {
        chars.len() >= scheme.len()
            && scheme
                .chars()
                .zip(chars)
                .all(|(s, c)| s.eq_ignore_ascii_case(c))
    })
}

/// Byte length of the bare URL starting at `text`, without trailing punctuation.
pub fn url_len_at(text: &str) -> Option<usize> {
    let scheme = BARE_SCHEMES.iter().find(|s| {
        text.get(..s.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(s))
    })?;
    let mut end = text.find(is_url_end).unwrap_or(text.len());
    // A truncated preview must not become a (wrong) link.
    if text[..end].contains('…') {
        return None;
    }
    while let Some(last) = text[..end].chars().next_back() {
        let unbalanced =
            |open: char| text[..end].matches(last).count() > text[..end].matches(open).count();
        let drop = match last {
            '.' | ',' | ';' | ':' | '!' | '?' | '\'' | '*' => true,
            ')' => unbalanced('('),
            ']' => unbalanced('['),
            '}' => unbalanced('{'),
            _ => false,
        };
        if !drop {
            break;
        }
        end -= last.len_utf8();
    }
    (end > scheme.len()).then_some(end)
}

/// Byte ranges of the bare URLs in `text`.
pub fn find_urls(text: &str) -> Vec<Range<usize>> {
    let mut found = Vec::new();
    let mut skip_to = 0;
    let mut prev: Option<char> = None;
    for (i, c) in text.char_indices() {
        if i >= skip_to
            && !prev.is_some_and(|p| p.is_ascii_alphanumeric())
            && let Some(len) = url_len_at(&text[i..])
        {
            found.push(i..i + len);
            skip_to = i + len;
        }
        prev = Some(c);
    }
    found
}

/// Destination of a markdown `(...)` part: drops `<>` and an optional title.
pub fn link_destination(raw: &str) -> &str {
    let raw = raw.trim();
    if let Some(inner) = raw.strip_prefix('<').and_then(|r| r.split_once('>')) {
        return inner.0;
    }
    match raw.split_once(" \"") {
        Some((url, title)) if title.ends_with('"') => url.trim_end(),
        _ => raw,
    }
}

fn has_markdown_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

fn has_uri_scheme(s: &str) -> bool {
    s.split('/').next().unwrap_or(s).contains(':')
}

fn is_windows_drive_path(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

fn percent_decode_utf8(input: &str) -> String {
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Resolves a link to a Markdown path for `POST /api/obsidian/open` (same rules as
/// the desktop client): `file://` URLs kept intact, absolute paths, and relative
/// paths resolved against `base_cwd`. Other files and URI schemes are rejected.
pub fn resolve_markdown_file_link(url: &str, base_cwd: Option<&str>) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (path, fragment) = match trimmed.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (trimmed, None),
    };
    if path
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"))
    {
        return has_markdown_extension(&path[7..]).then(|| trimmed.to_string());
    }
    let absolute = path.starts_with('/') || is_windows_drive_path(path);
    if !absolute && has_uri_scheme(path) {
        return None;
    }
    let decoded = percent_decode_utf8(path);
    if !has_markdown_extension(&decoded) {
        return None;
    }
    if absolute {
        return Some(match fragment {
            Some(f) => format!("{decoded}#{f}"),
            None => decoded,
        });
    }
    let cwd = base_cwd?.trim();
    if cwd.is_empty() {
        return None;
    }
    Some(if cwd.starts_with('/') {
        format!(
            "{}/{}",
            cwd.trim_end_matches('/'),
            decoded.trim_start_matches('/')
        )
    } else if cwd.contains('\\') {
        format!(
            "{}\\{}",
            cwd.trim_end_matches(['\\', '/']),
            decoded.trim_start_matches(['\\', '/']).replace('/', "\\")
        )
    } else {
        std::path::Path::new(cwd)
            .join(decoded)
            .to_string_lossy()
            .into_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn urls(text: &str) -> Vec<&str> {
        find_urls(text).into_iter().map(|r| &text[r]).collect()
    }

    #[test]
    fn bare_urls_exclude_trailing_punctuation_unless_balanced() {
        assert_eq!(
            urls("see https://a.com/x. (http://b.com), obsidian://open?v=1; ok"),
            ["https://a.com/x", "http://b.com", "obsidian://open?v=1"]
        );
        assert_eq!(
            urls("https://w.org/Foo_(bar)) 漢字https://c.com/é:"),
            ["https://w.org/Foo_(bar)", "https://c.com/é"]
        );
        assert!(urls("https:// xhttps://a.com https://cut.com/a…").is_empty());
    }

    #[test]
    fn only_web_obsidian_and_markdown_targets_are_allowed() {
        let cwd = Some("/w/p");
        assert_eq!(
            classify("HTTPS://a.com", cwd),
            LinkTarget::Uri("HTTPS://a.com".into())
        );
        assert_eq!(
            classify("docs/My%20Note.md", cwd),
            LinkTarget::Markdown("/w/p/docs/My Note.md".into())
        );
        assert_eq!(
            classify("file:///x/a.md", cwd),
            LinkTarget::Markdown("file:///x/a.md".into())
        );
        for bad in [
            "javascript:alert(1)",
            "ftp://a.com/x.md",
            "mailto:a@b.c",
            "file:///etc/passwd",
            "/etc/passwd",
            "src/main.rs",
            "#anchor",
            "https://a\u{1b}",
            "-h",
        ] {
            assert_eq!(classify(bad, cwd), LinkTarget::Blocked, "{bad}");
            assert!(open_uri(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn markdown_destination_drops_title_and_brackets() {
        assert_eq!(link_destination("https://a.com \"T\""), "https://a.com");
        assert_eq!(link_destination("<My Note.md>"), "My Note.md");
    }
}
