//! Spotify search failure classification, the bounded search retry and the plain-English
//! rows returned by `SpotifyManager::playback_diagnostics`.
#![cfg_attr(not(feature = "spotify-native"), allow(dead_code))]

use serde_json::{json, Value};
use std::fmt;
use std::future::Future;
use std::time::Duration;

/// Pause before the single retry of a transient search failure.
pub(crate) const SEARCH_RETRY_DELAY: Duration = Duration::from_millis(400);
/// Hard ceiling on one `pathfinder_search` call, both attempts included.
pub(crate) const SEARCH_BUDGET: Duration = Duration::from_secs(14);
/// Ceiling on each login5 / client-token request.
pub(crate) const TOKEN_TIMEOUT: Duration = Duration::from_secs(4);

/// Why a Spotify catalog search failed. Only the transient kinds are retried, once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SearchError {
    /// The session could not produce an access or client token.
    Token(String),
    /// The request never got an HTTP answer (connect error, reset, timeout).
    Transport(String),
    /// Pathfinder answered with a non-success status.
    Http(u16),
    /// The response body could not be read or parsed as JSON.
    Decode(String),
    /// Pathfinder answered, but rejected the query or returned unusable results.
    Rejected(String),
    /// The whole search, retry included, ran past `SEARCH_BUDGET`.
    TimedOut,
}

impl SearchError {
    /// Worth one more attempt. 401/403/429 and other 4xx are never retried: repeating them
    /// can't succeed and would only add load to a rate limit.
    pub(crate) fn is_transient(&self) -> bool {
        match self {
            Self::Token(_) | Self::Transport(_) | Self::Decode(_) => true,
            Self::Http(code) => matches!(code, 408 | 500 | 502 | 503 | 504),
            Self::Rejected(_) | Self::TimedOut => false,
        }
    }

    /// The failure points at the session's credentials rather than the network or the
    /// query, so reconnecting could help.
    pub(crate) fn implicates_session(&self) -> bool {
        matches!(self, Self::Token(_) | Self::Http(401))
    }
}

impl fmt::Display for SearchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Token(msg) | Self::Rejected(msg) => f.write_str(msg),
            Self::Transport(msg) => write!(f, "Spotify Pathfinder request failed: {msg}"),
            Self::Http(code) => write!(f, "Spotify Pathfinder returned HTTP {code}"),
            Self::Decode(msg) => write!(f, "Spotify Pathfinder JSON parse error: {msg}"),
            Self::TimedOut => f.write_str("Spotify search timed out"),
        }
    }
}

/// Runs `op`, and runs it once more after `SEARCH_RETRY_DELAY` only when the first failure
/// is transient. Never more than two attempts.
pub(crate) async fn retry_once<T, F, Fut>(mut op: F) -> Result<T, SearchError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, SearchError>>,
{
    match op().await {
        Err(e) if e.is_transient() => {
            tracing::debug!("Spotify search failed ({e}); retrying once");
            tokio::time::sleep(SEARCH_RETRY_DELAY).await;
            op().await
        }
        other => other,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CheckStatus {
    Ok,
    Error,
    Skipped,
}

impl CheckStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Error => "error",
            Self::Skipped => "skipped",
        }
    }
}

/// One diagnostics row: `{ "id": ..., "status": "ok"|"error"|"skipped", "detail": ... }`.
pub(crate) fn check(id: &str, status: CheckStatus, detail: impl Into<String>) -> Value {
    json!({ "id": id, "status": status.as_str(), "detail": detail.into() })
}

/// Plain-English reason for a failed diagnostics search. Never echoes tokens or raw bodies.
pub(crate) fn describe_search_error(err: &SearchError) -> String {
    match err {
        SearchError::Token(_) => {
            "The session could not get a Spotify access token. Reconnecting may fix this.".into()
        }
        SearchError::Transport(_) => {
            "Could not reach Spotify's search service. Check the internet connection.".into()
        }
        SearchError::Http(401) => "Spotify rejected the session's access token (HTTP 401).".into(),
        SearchError::Http(403) => "Spotify refused the search request (HTTP 403).".into(),
        SearchError::Http(429) => {
            "Spotify is rate limiting searches (HTTP 429). Try again later.".into()
        }
        SearchError::Http(code) if *code >= 500 => {
            format!("Spotify's search service had a server error (HTTP {code}).")
        }
        SearchError::Http(code) => format!("Spotify search failed with HTTP {code}."),
        SearchError::Decode(_) => {
            "Spotify search sent back a response that could not be read.".into()
        }
        SearchError::Rejected(_) => {
            "Spotify rejected the search query; the search format may have changed.".into()
        }
        SearchError::TimedOut => "Spotify search did not answer in time.".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn only_transient_failures_are_retried() {
        for err in [
            SearchError::Transport("reset".into()),
            SearchError::Decode("eof".into()),
            SearchError::Token("timeout".into()),
            SearchError::Http(500),
            SearchError::Http(502),
            SearchError::Http(503),
            SearchError::Http(504),
            SearchError::Http(408),
        ] {
            assert!(err.is_transient(), "{err:?} should retry");
        }
        for err in [
            SearchError::Http(401),
            SearchError::Http(403),
            SearchError::Http(404),
            SearchError::Http(412),
            SearchError::Http(429),
            SearchError::Http(501),
            SearchError::Rejected("PersistedQueryNotFound".into()),
            SearchError::TimedOut,
        ] {
            assert!(!err.is_transient(), "{err:?} must not retry");
        }
        assert!(SearchError::Http(401).implicates_session());
        assert!(SearchError::Token("x".into()).implicates_session());
        assert!(!SearchError::Http(403).implicates_session());
        assert!(!SearchError::Http(429).implicates_session());
        assert!(!SearchError::Transport("x".into()).implicates_session());
    }

    async fn run(outcomes: Vec<Result<u8, SearchError>>) -> (Result<u8, SearchError>, usize) {
        let calls = AtomicUsize::new(0);
        let result = retry_once(|| {
            let i = calls.fetch_add(1, Ordering::SeqCst);
            let outcome = outcomes[i].clone();
            async move { outcome }
        })
        .await;
        (result, calls.load(Ordering::SeqCst))
    }

    #[tokio::test]
    async fn retry_once_is_bounded() {
        let (r, n) = run(vec![Err(SearchError::Http(503)), Ok(7)]).await;
        assert_eq!((r, n), (Ok(7), 2));

        let (r, n) = run(vec![
            Err(SearchError::Transport("a".into())),
            Err(SearchError::Transport("b".into())),
            Ok(7),
        ])
        .await;
        assert_eq!((r, n), (Err(SearchError::Transport("b".into())), 2));

        for no_retry in [
            SearchError::Http(403),
            SearchError::Http(429),
            SearchError::Http(401),
        ] {
            let (r, n) = run(vec![Err(no_retry.clone()), Ok(7)]).await;
            assert_eq!((r, n), (Err(no_retry), 1));
        }

        let (r, n) = run(vec![Ok(1), Ok(2)]).await;
        assert_eq!((r, n), (Ok(1), 1));
    }

    #[test]
    fn diagnostics_rows_are_plain_and_secret_free() {
        let row = check(
            "search",
            CheckStatus::Error,
            describe_search_error(&SearchError::Http(429)),
        );
        assert_eq!(row["id"], "search");
        assert_eq!(row["status"], "error");
        assert!(row["detail"].as_str().unwrap().contains("rate limiting"));
        assert_eq!(
            check("stream", CheckStatus::Skipped, "x")["status"],
            "skipped"
        );
        assert_eq!(check("session", CheckStatus::Ok, "x")["status"], "ok");

        let token = SearchError::Token("Spotify login5 auth token error: secret-ish".into());
        assert!(!describe_search_error(&token).contains("secret-ish"));
    }
}
