//! Machine translation for lyric lines into the listener's language.
//!
//! NetEase only ships Chinese translations, which is useless for most listeners of
//! Korean/Japanese songs. This translates the original lines (not the Chinese) with
//! Google's public translate endpoints (the one Chrome's dictionary extension uses,
//! falling back to the `gtx` one) and caches the result per track and language.

use crate::db::Database;
use serde_json::Value;
use tracing::warn;

const CACHE_TTL_SECS: i64 = 60 * 60 * 24 * 90;
/// Keep each request comfortably under GET URL limits (bytes before percent-encoding).
const MAX_CHUNK_CHARS: usize = 900;
const BROWSER_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricTranslation {
    /// One entry per input line; `None` where the line is empty or already in the target language.
    pub lines: Vec<Option<String>>,
    /// Detected language of the lyrics (e.g. "ko"), if known.
    pub source_language: Option<String>,
}

pub async fn translate_lines(
    db: &Database,
    http: &reqwest::Client,
    cache_id: &str,
    lines: &[String],
    target: &str,
) -> Result<LyricTranslation, String> {
    let target = normalize_lang(target);
    let key = format!("lyrics:mt:v1:{target}:{cache_id}");
    if let Some(raw) = db.get_cached_json(&key) {
        if let Ok(hit) = serde_json::from_str::<LyricTranslation>(&raw) {
            if hit.lines.len() == lines.len() {
                return Ok(hit);
            }
        }
    }

    // Translate unique non-empty lines only, in chunks joined by newlines.
    let mut unique: Vec<String> = Vec::new();
    for l in lines {
        let t = l.trim();
        if !t.is_empty() && !unique.iter().any(|u| u == t) {
            unique.push(t.to_string());
        }
    }

    let mut translated: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut detected: Option<String> = None;
    for chunk in chunk_lines(&unique) {
        let (out, lang) = translate_chunk(http, &chunk, &target).await?;
        if detected.is_none() {
            detected = lang;
        }
        for (src, dst) in chunk.iter().zip(out) {
            translated.insert(src.clone(), dst);
        }
    }

    let same_language = detected.as_deref().map(normalize_lang).as_deref() == Some(target.as_str());
    let result = LyricTranslation {
        lines: lines
            .iter()
            .map(|l| {
                if same_language {
                    return None;
                }
                let t = l.trim();
                translated
                    .get(t)
                    .filter(|d| !d.trim().is_empty() && d.trim().to_lowercase() != t.to_lowercase())
                    .cloned()
            })
            .collect(),
        source_language: detected,
    };

    if let Ok(raw) = serde_json::to_string(&result) {
        db.set_cached_json(&key, &raw, CACHE_TTL_SECS);
    }
    Ok(result)
}

fn normalize_lang(code: &str) -> String {
    let base = code.trim().split(['-', '_']).next().unwrap_or("en").to_lowercase();
    if base.is_empty() { "en".to_string() } else { base }
}

fn chunk_lines(lines: &[String]) -> Vec<Vec<String>> {
    let mut chunks: Vec<Vec<String>> = Vec::new();
    let mut cur: Vec<String> = Vec::new();
    let mut len = 0usize;
    for l in lines {
        if !cur.is_empty() && len + l.len() + 1 > MAX_CHUNK_CHARS {
            chunks.push(std::mem::take(&mut cur));
            len = 0;
        }
        len += l.len() + 1;
        cur.push(l.clone());
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }
    chunks
}

async fn translate_chunk(
    http: &reqwest::Client,
    lines: &[String],
    target: &str,
) -> Result<(Vec<String>, Option<String>), String> {
    match translate_chunk_dict(http, lines, target).await {
        Ok(ok) => Ok(ok),
        Err(e) => {
            warn!("Primary lyric translation failed ({e}); trying fallback");
            translate_chunk_gtx(http, lines, target).await
        }
    }
}

/// One `q` per line; the response is one `[text, detected_lang]` entry per line.
async fn translate_chunk_dict(
    http: &reqwest::Client,
    lines: &[String],
    target: &str,
) -> Result<(Vec<String>, Option<String>), String> {
    let mut query: Vec<(&str, &str)> = vec![("client", "dict-chrome-ex"), ("sl", "auto"), ("tl", target)];
    for l in lines {
        query.push(("q", l.as_str()));
    }
    let resp = http
        .get("https://clients5.google.com/translate_a/t")
        .header("User-Agent", BROWSER_UA)
        .query(&query)
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| format!("Translation request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Translation service returned {}", resp.status()));
    }
    let json: Value = resp.json().await.map_err(|e| format!("Translation parse error: {e}"))?;
    parse_dict(&json, lines.len()).ok_or_else(|| "Unexpected translation response".to_string())
}

fn parse_dict(json: &Value, expected: usize) -> Option<(Vec<String>, Option<String>)> {
    let arr = json.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    let mut lang = None;
    for item in arr {
        match item {
            Value::String(s) => out.push(s.trim().to_string()),
            Value::Array(pair) => {
                out.push(pair.first().and_then(|v| v.as_str()).unwrap_or("").trim().to_string());
                if lang.is_none() {
                    lang = pair.get(1).and_then(|v| v.as_str()).map(|s| s.to_string());
                }
            }
            _ => out.push(String::new()),
        }
    }
    (out.len() == expected).then_some((out, lang))
}

async fn translate_chunk_gtx(
    http: &reqwest::Client,
    lines: &[String],
    target: &str,
) -> Result<(Vec<String>, Option<String>), String> {
    let joined = lines.join("\n");
    let resp = http
        .get("https://translate.googleapis.com/translate_a/single")
        .header("User-Agent", BROWSER_UA)
        .query(&[("client", "gtx"), ("sl", "auto"), ("tl", target), ("dt", "t"), ("q", joined.as_str())])
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| format!("Translation request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Translation service returned {}", resp.status()));
    }
    let json: Value = resp.json().await.map_err(|e| format!("Translation parse error: {e}"))?;
    let (text, lang) = parse_gtx(&json);
    let mut out: Vec<String> = text.split('\n').map(|s| s.trim().to_string()).collect();
    if out.len() != lines.len() {
        warn!("Lyric translation line count mismatch ({} vs {})", out.len(), lines.len());
        out.resize(lines.len(), String::new());
    }
    Ok((out, lang))
}

/// The gtx response is `[[["translated","source",...], ...], null, "ko", ...]`.
fn parse_gtx(json: &Value) -> (String, Option<String>) {
    let mut text = String::new();
    if let Some(segments) = json.get(0).and_then(|v| v.as_array()) {
        for seg in segments {
            if let Some(t) = seg.get(0).and_then(|v| v.as_str()) {
                text.push_str(t);
            }
        }
    }
    let lang = json.get(2).and_then(|v| v.as_str()).map(|s| s.to_string());
    (text, lang)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gtx_segments_and_language() {
        let json: Value = serde_json::json!([[["Hello\n", "안녕\n"], ["World", "세상"]], null, "ko"]);
        let (text, lang) = parse_gtx(&json);
        assert_eq!(text, "Hello\nWorld");
        assert_eq!(lang.as_deref(), Some("ko"));
    }

    #[test]
    fn parses_dict_pairs_and_plain_strings() {
        let pairs: Value = serde_json::json!([["If you collect memories", "ko"], ["Can you", "ko"]]);
        let (out, lang) = parse_dict(&pairs, 2).unwrap();
        assert_eq!(out, vec!["If you collect memories", "Can you"]);
        assert_eq!(lang.as_deref(), Some("ko"));
        let plain: Value = serde_json::json!(["Hello"]);
        assert_eq!(parse_dict(&plain, 1).unwrap().0, vec!["Hello"]);
        assert!(parse_dict(&plain, 2).is_none());
    }

    #[tokio::test]
    #[ignore = "hits the live translation endpoint"]
    async fn live_translates_korean() {
        let http = reqwest::Client::new();
        let lines = vec!["하늘로 던져 별자리를 만들 수 있을까?".to_string(), "눈을 감고 운명을 탓하면".to_string()];
        let (out, lang) = translate_chunk(&http, &lines, "en").await.unwrap();
        assert_eq!(lang.as_deref(), Some("ko"));
        assert!(out[0].to_lowercase().contains("constellation"), "{out:?}");
    }

    #[test]
    fn chunks_respect_limit() {
        let lines: Vec<String> = (0..100).map(|i| format!("line number {i} with some words")).collect();
        let chunks = chunk_lines(&lines);
        assert!(chunks.len() > 1);
        assert_eq!(chunks.iter().map(|c| c.len()).sum::<usize>(), 100);
        assert!(chunks.iter().all(|c| c.iter().map(|l| l.len() + 1).sum::<usize>() <= MAX_CHUNK_CHARS));
    }

    #[test]
    fn normalizes_language_codes() {
        assert_eq!(normalize_lang("en-US"), "en");
        assert_eq!(normalize_lang("zh_CN"), "zh");
        assert_eq!(normalize_lang(""), "en");
    }
}
