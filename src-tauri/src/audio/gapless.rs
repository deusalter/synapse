//! Sample-accurate gapless handoff between consecutive local files.
//!
//! The playback worker keeps one CPAL stream and ring buffer open across tracks.
//! When the current file hits end of stream and a primed next file is waiting, the
//! worker swaps its format reader and decoder and keeps filling the same ring. The
//! audible boundary is the exact number of frames pushed before the swap; the CPAL
//! callback commits the handoff (position, duration, source rate) the moment it has
//! consumed that many frames, so the UI never flips early or late. Exactly one of
//! "handoff" or "track ended" fires per natural end.
//!
//! Priming is token-gated: the app arms a token, opens the file off the audio thread,
//! and the primed source is stored only if that token is still armed. Clearing the
//! slot disarms it, so a prime that finishes after the queue changed is dropped.

use std::fs::File;
use std::path::Path;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use symphonia::core::codecs::{Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::formats::{FormatOptions, FormatReader};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

pub type HandoffCallback = Arc<dyn Fn(u64) + Send + Sync>;

const NONE: u64 = u64::MAX;

/// A next file opened and ready to decode, waiting for the current file to end.
pub struct PrimedSource {
    pub token: u64,
    pub format: Box<dyn FormatReader>,
    pub decoder: Box<dyn Decoder>,
    pub track_id: u32,
    pub duration_ms: u64,
    pub source_rate: Option<u32>,
    pub time_base: Option<symphonia::core::units::TimeBase>,
}

/// What the app learns after a successful prime.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrimedInfo {
    pub duration_ms: u64,
    pub source_rate: Option<u32>,
}

/// Opens a local file exactly like the playback worker does (gapless trimming on).
pub fn open_local(path: &str, token: u64) -> Result<PrimedSource, String> {
    let file = File::open(path).map_err(|e| format!("Failed to open audio file '{path}': {e}"))?;
    let mut hint = Hint::new();
    if let Some(ext) = Path::new(path).extension().and_then(|e| e.to_str()) {
        hint.with_extension(&ext.to_ascii_lowercase());
    }
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let format_opts = FormatOptions {
        enable_gapless: true,
        ..Default::default()
    };
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &format_opts, &MetadataOptions::default())
        .map_err(|e| format!("Unsupported or unreadable audio format: {e}"))?;
    let format = probed.format;
    let track = format
        .default_track()
        .filter(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .or_else(|| {
            format
                .tracks()
                .iter()
                .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        })
        .ok_or("No decodable audio track found in media")?
        .clone();
    let params = &track.codec_params;
    let duration_ms = match (params.n_frames, params.sample_rate, params.time_base) {
        (Some(n), Some(sr), _) if sr > 0 => (n as u128 * 1000 / sr as u128) as u64,
        (Some(n), _, Some(tb)) => {
            let t = tb.calc_time(n);
            t.seconds
                .saturating_mul(1000)
                .saturating_add((t.frac * 1000.0).round() as u64)
        }
        _ => 0,
    };
    let decoder = symphonia::default::get_codecs()
        .make(params, &DecoderOptions::default())
        .map_err(|e| format!("Failed to create audio decoder: {e}"))?;
    Ok(PrimedSource {
        token,
        format,
        decoder,
        track_id: track.id,
        duration_ms,
        source_rate: params.sample_rate,
        time_base: params.time_base,
    })
}

/// Committed handoff, applied by the output callback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Commit {
    /// Frames of the new track already consumed in the same callback.
    pub excess_frames: u64,
    pub duration_ms: u64,
}

#[derive(Default)]
struct Slot {
    armed: u64,
    primed: Option<PrimedSource>,
}

/// Per playback session gapless state. Dropped with the session, so nothing primed
/// for one session can play in the next.
pub struct GaplessSession {
    slot: Mutex<Slot>,
    callback: OnceLock<HandoffCallback>,
    /// Frames pushed into the ring (worker thread only writes).
    pushed: AtomicU64,
    /// Frames removed from the ring, including flushed ones (output callback only writes).
    consumed: AtomicU64,
    /// `pushed` value at which the next track starts; `NONE` when no handoff pending.
    boundary: AtomicU64,
    next_token: AtomicU64,
    next_duration_ms: AtomicU64,
    next_source_rate: AtomicU32,
    /// Token of a handoff the callback committed but the worker has not announced.
    committed_token: AtomicU64,
    /// Source rate of the track now audible after a handoff (0 = never handed off).
    current_source_rate: AtomicU32,
}

impl Default for GaplessSession {
    fn default() -> Self {
        Self {
            slot: Mutex::new(Slot::default()),
            callback: OnceLock::new(),
            pushed: AtomicU64::new(0),
            consumed: AtomicU64::new(0),
            boundary: AtomicU64::new(NONE),
            next_token: AtomicU64::new(0),
            next_duration_ms: AtomicU64::new(0),
            next_source_rate: AtomicU32::new(0),
            committed_token: AtomicU64::new(0),
            current_source_rate: AtomicU32::new(0),
        }
    }
}

impl GaplessSession {
    pub fn set_callback(&self, cb: HandoffCallback) {
        let _ = self.callback.set(cb);
    }

    /// Arms `token`; any previously primed source is dropped.
    pub fn arm(&self, token: u64) {
        if let Ok(mut s) = self.slot.lock() {
            s.armed = token;
            s.primed = None;
        }
    }

    /// Stores `src` only if its token is still armed. Returns whether it was kept.
    pub fn offer(&self, src: PrimedSource) -> bool {
        let Ok(mut s) = self.slot.lock() else { return false };
        if s.armed == 0 || s.armed != src.token {
            return false;
        }
        s.primed = Some(src);
        true
    }

    /// Disarms and drops anything primed.
    pub fn clear(&self) {
        if let Ok(mut s) = self.slot.lock() {
            s.armed = 0;
            s.primed = None;
        }
    }

    pub fn has_primed(&self) -> bool {
        self.slot.lock().map(|s| s.primed.is_some()).unwrap_or(false)
    }

    /// Worker: takes the primed source when the current file ends.
    pub fn take(&self) -> Option<PrimedSource> {
        let mut s = self.slot.lock().ok()?;
        let src = s.primed.take()?;
        s.armed = 0;
        Some(src)
    }

    /// Worker: frames written into the ring.
    #[inline]
    pub fn on_pushed(&self, frames: u64) {
        self.pushed.fetch_add(frames, Ordering::AcqRel);
    }

    /// Worker: the next track starts after everything pushed so far. Call only when
    /// no handoff is pending. Returns the commit if the ring had already drained.
    pub fn schedule(&self, token: u64, duration_ms: u64, source_rate: Option<u32>) -> Option<Commit> {
        debug_assert!(!self.is_pending());
        self.next_token.store(token, Ordering::Relaxed);
        self.next_duration_ms.store(duration_ms, Ordering::Relaxed);
        self.next_source_rate
            .store(source_rate.unwrap_or(0), Ordering::Relaxed);
        let at = self.pushed.load(Ordering::Acquire);
        self.boundary.store(at, Ordering::Release);
        // The ring may already have drained (underrun before the prime arrived).
        self.try_commit()
    }

    pub fn is_pending(&self) -> bool {
        self.boundary.load(Ordering::Acquire) != NONE
    }

    /// Output callback (real-time safe: atomics only). Returns the commit when the
    /// consumed frames cross the boundary.
    #[inline]
    pub fn on_consumed(&self, frames: u64) -> Option<Commit> {
        self.consumed.fetch_add(frames, Ordering::AcqRel);
        self.try_commit()
    }

    fn try_commit(&self) -> Option<Commit> {
        let b = self.boundary.load(Ordering::Acquire);
        if b == NONE {
            return None;
        }
        let c = self.consumed.load(Ordering::Acquire);
        if c < b {
            return None;
        }
        self.boundary
            .compare_exchange(b, NONE, Ordering::AcqRel, Ordering::Acquire)
            .ok()?;
        self.current_source_rate.store(
            self.next_source_rate.load(Ordering::Relaxed),
            Ordering::Relaxed,
        );
        self.committed_token
            .store(self.next_token.load(Ordering::Relaxed), Ordering::Release);
        Some(Commit {
            excess_frames: c - b,
            duration_ms: self.next_duration_ms.load(Ordering::Relaxed),
        })
    }

    /// Source rate after a handoff, if one happened in this session.
    pub fn current_source_rate(&self) -> Option<u32> {
        match self.current_source_rate.load(Ordering::Relaxed) {
            0 => None,
            sr => Some(sr),
        }
    }

    /// Worker: announces a committed handoff once, off the audio threads.
    pub fn announce_committed(&self) {
        let token = self.committed_token.swap(0, Ordering::AcqRel);
        if token == 0 {
            return;
        }
        if let Some(cb) = self.callback.get().cloned() {
            let _ = std::thread::Builder::new()
                .name("synapse-gapless-handoff".into())
                .spawn(move || cb(token));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::AtomicUsize;

    fn wav(path: &Path, rate: u32, frames: u32) {
        let mut f = File::create(path).unwrap();
        let data_len = frames * 4;
        let mut h = Vec::new();
        h.extend_from_slice(b"RIFF");
        h.extend_from_slice(&(36 + data_len).to_le_bytes());
        h.extend_from_slice(b"WAVEfmt ");
        h.extend_from_slice(&16u32.to_le_bytes());
        h.extend_from_slice(&1u16.to_le_bytes());
        h.extend_from_slice(&2u16.to_le_bytes());
        h.extend_from_slice(&rate.to_le_bytes());
        h.extend_from_slice(&(rate * 4).to_le_bytes());
        h.extend_from_slice(&4u16.to_le_bytes());
        h.extend_from_slice(&16u16.to_le_bytes());
        h.extend_from_slice(b"data");
        h.extend_from_slice(&data_len.to_le_bytes());
        f.write_all(&h).unwrap();
        f.write_all(&vec![0u8; data_len as usize]).unwrap();
    }

    fn primed(token: u64) -> PrimedSource {
        let dir = std::env::temp_dir().join(format!("synapse-gapless-{}-{token}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.wav");
        wav(&p, 44_100, 44_100 / 2);
        open_local(p.to_str().unwrap(), token).unwrap()
    }

    #[test]
    fn opens_local_file_with_exact_duration() {
        let src = primed(7);
        assert_eq!(src.token, 7);
        assert_eq!(src.duration_ms, 500);
        assert_eq!(src.source_rate, Some(44_100));
    }

    #[test]
    fn open_missing_file_fails() {
        assert!(open_local("Z:/definitely/missing.flac", 1).is_err());
    }

    #[test]
    fn offer_requires_armed_token() {
        let g = GaplessSession::default();
        assert!(!g.offer(primed(1)), "unarmed slot must reject");
        g.arm(2);
        assert!(!g.offer(primed(1)), "stale token must reject");
        assert!(g.offer(primed(2)));
        assert!(g.has_primed());
        g.clear();
        assert!(!g.has_primed());
        assert!(!g.offer(primed(2)), "clear disarms");
    }

    #[test]
    fn take_disarms() {
        let g = GaplessSession::default();
        g.arm(3);
        assert!(g.offer(primed(3)));
        assert_eq!(g.take().map(|p| p.token), Some(3));
        assert!(g.take().is_none());
        assert!(!g.offer(primed(3)));
    }

    #[test]
    fn commit_lands_exactly_on_boundary() {
        let g = GaplessSession::default();
        g.on_pushed(1000);
        assert!(g.on_consumed(400).is_none());
        assert!(g.schedule(9, 2500, Some(48_000)).is_none());
        assert!(g.is_pending());
        g.on_pushed(512); // new track's frames
        assert!(g.on_consumed(599).is_none());
        let c = g.on_consumed(5).unwrap();
        assert_eq!(c, Commit { excess_frames: 4, duration_ms: 2500 });
        assert!(!g.is_pending());
        assert_eq!(g.current_source_rate(), Some(48_000));
        assert!(g.on_consumed(100).is_none(), "commits once");
    }

    #[test]
    fn schedule_after_underrun_commits_immediately() {
        let g = GaplessSession::default();
        g.on_pushed(300);
        assert!(g.on_consumed(300).is_none());
        assert_eq!(
            g.schedule(4, 10, None),
            Some(Commit { excess_frames: 0, duration_ms: 10 })
        );
        assert!(!g.is_pending());
        assert_eq!(g.committed_token.load(Ordering::Acquire), 4);
    }

    #[test]
    fn announces_once() {
        let g = GaplessSession::default();
        let hits = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = std::sync::mpsc::channel();
        let h = Arc::clone(&hits);
        g.set_callback(Arc::new(move |tok| {
            h.fetch_add(1, Ordering::SeqCst);
            let _ = tx.send(tok);
        }));
        g.announce_committed(); // nothing committed
        g.on_pushed(10);
        g.schedule(5, 1, None);
        g.on_consumed(10);
        g.announce_committed();
        g.announce_committed();
        assert_eq!(rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap(), 5);
        assert!(rx.recv_timeout(std::time::Duration::from_millis(100)).is_err());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }
}
