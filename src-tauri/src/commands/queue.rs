//! Queue engine: shuffle order, Play Next, history and undo.
//!
//! Everything here works on the queue fields of [`PlaybackSnapshot`], so the order the
//! drawer shows is exactly the order that plays:
//! - Shuffle reorders `queue` itself (current track first), so every entry plays once
//!   before anything repeats; Repeat All draws a fresh order at the end of a pass.
//! - `queue_origin` keeps each entry's unshuffled place, so shuffle off restores it.
//! - The `play_next_count` entries after the current one were added with Play Next; they
//!   play first, in the order added, and stay after the current track through shuffles,
//!   jumps and Previous.
//! - `queue_history` holds what actually played; Previous walks back through it.
//! - Edits (add, remove, move, clear, replace, shuffle) can be undone.

use super::AppState;
use crate::models::{PlaybackSnapshot, RepeatMode, ShuffleMode, Track};
use rand::seq::SliceRandom;
use rand::Rng;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::State;

pub const HISTORY_CAP: usize = 50;
pub const UNDO_CAP: usize = 30;

/// A queue as it was before one edit.
#[derive(Debug, Clone)]
pub struct QueueUndo {
    queue: Vec<Track>,
    queue_index: usize,
    queue_origin: Vec<f64>,
    play_next_count: usize,
    shuffle: bool,
    shuffle_mode: ShuffleMode,
}

#[derive(Debug, Clone)]
struct Entry {
    track: Track,
    /// Place in the unshuffled order.
    key: f64,
    /// Added with Play Next and not yet played.
    next: bool,
}

struct Model {
    entries: Vec<Entry>,
    index: usize,
}

fn explode(s: &PlaybackSnapshot) -> Model {
    let keyed = s.shuffle && s.queue_origin.len() == s.queue.len();
    let index = s.queue_index.min(s.queue.len().saturating_sub(1));
    let entries = s
        .queue
        .iter()
        .enumerate()
        .map(|(i, t)| Entry {
            track: t.clone(),
            key: if keyed { s.queue_origin[i] } else { i as f64 },
            next: i > index && i <= index + s.play_next_count,
        })
        .collect();
    Model { entries, index }
}

fn implode(s: &mut PlaybackSnapshot, m: Model) {
    let len = m.entries.len();
    let index = if len == 0 { 0 } else { m.index.min(len - 1) };
    s.queue_index = index;
    s.play_next_count = m
        .entries
        .iter()
        .skip(index + 1)
        .take_while(|e| e.next)
        .count();
    s.queue_origin = if s.shuffle {
        m.entries.iter().map(|e| e.key).collect()
    } else {
        Vec::new()
    };
    s.queue = m.entries.into_iter().map(|e| e.track).collect();
}

fn cmp_key(a: &Entry, b: &Entry) -> Ordering {
    a.key.partial_cmp(&b.key).unwrap_or(Ordering::Equal)
}

/// A key that sorts right after `entries[pos]` and before every larger key.
fn key_after(entries: &[Entry], pos: usize) -> f64 {
    let Some(base) = entries.get(pos).map(|e| e.key) else {
        return entries.iter().map(|e| e.key).fold(-1.0, f64::max) + 1.0;
    };
    match entries
        .iter()
        .map(|e| e.key)
        .filter(|k| *k > base)
        .min_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal))
    {
        Some(upper) => base + (upper - base) / 2.0,
        None => base + 1.0,
    }
}

fn max_key(entries: &[Entry]) -> f64 {
    entries.iter().map(|e| e.key).fold(-1.0, f64::max)
}

fn album_key(t: &Track) -> String {
    match &t.album_id {
        Some(id) if !id.is_empty() => id.clone(),
        _ => format!(
            "{}\u{1f}{}",
            t.album_title.to_lowercase(),
            t.album_artist.as_deref().unwrap_or(&t.artist_name).to_lowercase()
        ),
    }
}

/// Random order of `entries`. Album mode shuffles whole albums, each in its original order.
fn shuffled<R: Rng + ?Sized>(mut entries: Vec<Entry>, mode: ShuffleMode, rng: &mut R) -> Vec<Entry> {
    match mode {
        ShuffleMode::Tracks => {
            entries.shuffle(rng);
            entries
        }
        ShuffleMode::Albums => {
            let mut group_idx: HashMap<String, usize> = HashMap::new();
            let mut groups: Vec<Vec<Entry>> = Vec::new();
            for e in entries {
                let k = album_key(&e.track);
                if let Some(&idx) = group_idx.get(&k) {
                    groups[idx].push(e);
                } else {
                    let idx = groups.len();
                    group_idx.insert(k, idx);
                    groups.push(vec![e]);
                }
            }
            for g in groups.iter_mut() {
                g.sort_by(cmp_key);
            }
            groups.shuffle(rng);
            let mut out = Vec::with_capacity(groups.iter().map(Vec::len).sum());
            for g in groups {
                out.extend(g);
            }
            out
        }
    }
}

/// Current entry first, then Play Next entries, then everything else in a new random order.
/// In album mode the rest of the current album follows straight on.
fn shuffle_around_current<R: Rng + ?Sized>(m: &mut Model, mode: ShuffleMode, rng: &mut R) {
    if m.entries.is_empty() {
        return;
    }
    let cur = m.entries.remove(m.index);
    let (prio, rest): (Vec<Entry>, Vec<Entry>) = m.entries.drain(..).partition(|e| e.next);
    let mut out = vec![cur.clone()];
    out.extend(prio);
    let rest = if mode == ShuffleMode::Albums {
        let ck = album_key(&cur.track);
        let (mut cont, others): (Vec<Entry>, Vec<Entry>) = rest
            .into_iter()
            .partition(|e| album_key(&e.track) == ck && e.key > cur.key);
        cont.sort_by(cmp_key);
        cont.into_iter().chain(shuffled(others, mode, rng)).collect()
    } else {
        shuffled(rest, mode, rng)
    };
    out.extend(rest);
    m.entries = out;
    m.index = 0;
}

pub fn push_history(s: &mut PlaybackSnapshot, track: &Track) {
    if s.queue_history.last().map(|t| t.id.as_str()) == Some(track.id.as_str()) {
        return;
    }
    s.queue_history.push(track.clone());
    if s.queue_history.len() > HISTORY_CAP {
        let extra = s.queue_history.len() - HISTORY_CAP;
        s.queue_history.drain(..extra);
    }
}

fn record_current(s: &mut PlaybackSnapshot) {
    if let Some(cur) = s.current_track.clone() {
        push_history(s, &cur);
    }
}

// ---------------------------------------------------------------------------
// Shuffle
// ---------------------------------------------------------------------------

pub fn set_shuffle<R: Rng + ?Sized>(s: &mut PlaybackSnapshot, on: bool, rng: &mut R) {
    if s.shuffle == on {
        return;
    }
    let mut m = explode(s);
    if on {
        shuffle_around_current(&mut m, s.shuffle_mode, rng);
    } else if !m.entries.is_empty() {
        let cur = m.entries.remove(m.index);
        let (prio, mut rest): (Vec<Entry>, Vec<Entry>) =
            m.entries.drain(..).partition(|e| e.next);
        rest.sort_by(cmp_key);
        let at = rest.iter().take_while(|e| e.key < cur.key).count();
        let mut out = rest;
        out.splice(at..at, std::iter::once(cur).chain(prio));
        m.entries = out;
        m.index = at;
    }
    s.shuffle = on;
    implode(s, m);
}

/// Draws a new order for everything after the current track (shuffle on only).
pub fn reshuffle<R: Rng + ?Sized>(s: &mut PlaybackSnapshot, rng: &mut R) {
    if !s.shuffle {
        return;
    }
    let mut m = explode(s);
    shuffle_around_current(&mut m, s.shuffle_mode, rng);
    implode(s, m);
}

pub fn apply_shuffle_mode<R: Rng + ?Sized>(s: &mut PlaybackSnapshot, mode: ShuffleMode, rng: &mut R) {
    if s.shuffle_mode == mode {
        return;
    }
    s.shuffle_mode = mode;
    reshuffle(s, rng);
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

/// Index Next would play without changing anything (None when a new shuffle pass is due).
pub fn peek_next(s: &PlaybackSnapshot) -> Option<usize> {
    let len = s.queue.len();
    if len == 0 {
        None
    } else if s.queue_index + 1 < len {
        Some(s.queue_index + 1)
    } else if s.repeat_mode == RepeatMode::All && !s.shuffle && len > 1 {
        Some(0)
    } else {
        None
    }
}

/// Next / natural end: moves to the following entry. At the end of the queue Repeat All
/// starts over (with a fresh shuffle order). Returns the track to play.
pub fn advance<R: Rng + ?Sized>(s: &mut PlaybackSnapshot, rng: &mut R) -> Option<Track> {
    let len = s.queue.len();
    if len == 0 {
        return None;
    }
    let mut m = explode(s);
    if m.index + 1 < len {
        m.index += 1;
        m.entries[m.index].next = false;
    } else if s.repeat_mode == RepeatMode::All {
        for e in m.entries.iter_mut() {
            e.next = false;
        }
        if s.shuffle && len > 1 {
            let cur_id = s.current_track.as_ref().map(|t| t.id.clone());
            let mut order = shuffled(std::mem::take(&mut m.entries), s.shuffle_mode, rng);
            if cur_id.as_deref() == Some(order[0].track.id.as_str()) {
                let first = order.remove(0);
                order.push(first);
            }
            m.entries = order;
        }
        m.index = 0;
    } else {
        return None;
    }
    record_current(s);
    implode(s, m);
    s.queue.get(s.queue_index).cloned()
}

/// Previous: back to the track that actually played before this one. The track that was
/// playing (and any Play Next entries) follow it, so Next returns to where you were.
pub fn go_back(s: &mut PlaybackSnapshot) -> Option<Track> {
    let cur_id = s.current_track.as_ref().map(|t| t.id.clone());
    let target = loop {
        match s.queue_history.pop() {
            Some(t) if Some(&t.id) == cur_id.as_ref() => continue,
            other => break other,
        }
    };
    let mut m = explode(s);
    let Some(target) = target else {
        // Nothing recorded: plain step back through the queue.
        if m.entries.is_empty() {
            return None;
        }
        if m.index > 0 {
            m.entries[m.index].next = true;
            m.index -= 1;
            m.entries[m.index].next = false;
        } else if s.repeat_mode == RepeatMode::All && m.entries.len() > 1 {
            for e in m.entries.iter_mut() {
                e.next = false;
            }
            m.index = m.entries.len() - 1;
        } else {
            return None;
        }
        implode(s, m);
        return s.queue.get(s.queue_index).cloned();
    };
    if m.entries.is_empty() {
        m.entries.push(Entry { track: target, key: 0.0, next: false });
        m.index = 0;
        implode(s, m);
        return s.queue.first().cloned();
    }
    let idx = m.index;
    let block_end = idx + 1 + m.entries[idx + 1..].iter().take_while(|e| e.next).count();
    let mut block: Vec<Entry> = m.entries.drain(idx..block_end).collect();
    for e in block.iter_mut() {
        e.next = true;
    }
    let cur_key = block[0].key;
    // `m.entries[..idx]` is unchanged; anything at `idx..` came after the old block.
    let new_index = if let Some(j) = m.entries[..idx].iter().rposition(|e| e.track.id == target.id) {
        m.entries[j].next = false;
        j
    } else {
        let entry = match m.entries[idx..].iter().position(|e| e.track.id == target.id) {
            Some(k) => {
                let mut e = m.entries.remove(idx + k);
                e.next = false;
                e
            }
            None => Entry { track: target, key: cur_key - 0.5, next: false },
        };
        m.entries.insert(idx, entry);
        idx
    };
    for (i, e) in block.into_iter().enumerate() {
        m.entries.insert(new_index + 1 + i, e);
    }
    m.index = new_index;
    implode(s, m);
    s.queue.get(s.queue_index).cloned()
}

/// Plays `target` from the queue; Play Next entries move along to follow it.
pub fn jump(s: &mut PlaybackSnapshot, target: usize) -> Option<Track> {
    if target >= s.queue.len() {
        return None;
    }
    if target == s.queue_index {
        return s.queue.get(target).cloned();
    }
    record_current(s);
    let mut m = explode(s);
    let mut block = Vec::new();
    let mut new_target = target;
    let mut i = m.entries.len();
    while i > 0 {
        i -= 1;
        if m.entries[i].next && i != target {
            block.push(m.entries.remove(i));
            if i < target {
                new_target -= 1;
            }
        }
    }
    block.reverse();
    m.entries[new_target].next = false;
    for (k, e) in block.into_iter().enumerate() {
        m.entries.insert(new_target + 1 + k, e);
    }
    m.index = new_target;
    implode(s, m);
    s.queue.get(s.queue_index).cloned()
}

/// play_track without a new queue: an entry already queued is jumped to, otherwise the
/// track is played right after the current one.
pub fn play_single(s: &mut PlaybackSnapshot, track: Track) -> Track {
    if s.queue.is_empty() {
        s.queue = vec![track.clone()];
        s.queue_index = 0;
        s.queue_origin = if s.shuffle { vec![0.0] } else { Vec::new() };
        s.play_next_count = 0;
        return track;
    }
    if s.queue.get(s.queue_index).map(|t| t.id.as_str()) == Some(track.id.as_str()) {
        return track;
    }
    let idx = s.queue_index;
    let found = s.queue[idx..]
        .iter()
        .position(|t| t.id == track.id)
        .map(|k| idx + k)
        .or_else(|| s.queue.iter().position(|t| t.id == track.id));
    if let Some(found) = found {
        return jump(s, found).unwrap_or(track);
    }
    record_current(s);
    let mut m = explode(s);
    let key = key_after(&m.entries, m.index);
    m.entries.insert(m.index + 1, Entry { track: track.clone(), key, next: false });
    m.index += 1;
    implode(s, m);
    track
}

/// play_track with a queue: replaces it. With shuffle on, the chosen track plays first and
/// the rest is shuffled.
pub fn replace<R: Rng + ?Sized>(
    s: &mut PlaybackSnapshot,
    queue: Vec<Track>,
    start_index: usize,
    rng: &mut R,
) {
    record_current(s);
    let index = start_index.min(queue.len().saturating_sub(1));
    let mut m = Model {
        entries: queue
            .into_iter()
            .enumerate()
            .map(|(i, track)| Entry { track, key: i as f64, next: false })
            .collect(),
        index,
    };
    if s.shuffle {
        shuffle_around_current(&mut m, s.shuffle_mode, rng);
    }
    implode(s, m);
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

/// Play Next: after the current track and any earlier Play Next entries, in order.
pub fn add_next(s: &mut PlaybackSnapshot, tracks: Vec<Track>) {
    if tracks.is_empty() {
        return;
    }
    let mut m = explode(s);
    if m.entries.is_empty() {
        add_end(s, tracks);
        return;
    }
    let at = m.index + 1 + s.play_next_count.min(m.entries.len() - m.index - 1);
    let count = tracks.len();
    let base = m.entries[at - 1].key;
    let upper = m
        .entries
        .iter()
        .map(|e| e.key)
        .filter(|&k| k > base)
        .min_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let step = match upper {
        Some(u) => (u - base) / (count + 1) as f64,
        None => 1.0,
    };
    let inserted = tracks.into_iter().enumerate().map(|(i, track)| Entry {
        track,
        key: base + step * (i + 1) as f64,
        next: true,
    });
    m.entries.splice(at..at, inserted);
    implode(s, m);
}

pub fn add_end(s: &mut PlaybackSnapshot, tracks: Vec<Track>) {
    if tracks.is_empty() {
        return;
    }
    let mut m = explode(s);
    let mut next_key = max_key(&m.entries) + 1.0;
    m.entries.reserve(tracks.len());
    for track in tracks {
        m.entries.push(Entry { track, key: next_key, next: false });
        next_key += 1.0;
    }
    implode(s, m);
}

/// Removes an entry. The playing entry stays (skip it with Next instead).
pub fn remove(s: &mut PlaybackSnapshot, index: usize) -> bool {
    if index >= s.queue.len() || (index == s.queue_index && s.current_track.is_some()) {
        return false;
    }
    let mut m = explode(s);
    m.entries.remove(index);
    if index < m.index {
        m.index -= 1;
    }
    implode(s, m);
    true
}

pub fn move_entry(s: &mut PlaybackSnapshot, from: usize, to: usize) -> bool {
    let len = s.queue.len();
    if from >= len || to >= len || from == to {
        return false;
    }
    let mut m = explode(s);
    let mut e = m.entries.remove(from);
    let final_index = if from == m.index {
        e.next = false;
        to
    } else {
        let idx = m.index - usize::from(from < m.index);
        // Play Next entries still right after the current one.
        let c = m.entries.iter().skip(idx + 1).take_while(|x| x.next).count();
        let fi = if to <= idx { idx + 1 } else { idx };
        // Dropped inside (or onto the end of) the Play Next block: it joins the block.
        e.next = to > fi && to <= fi + c + 1 && (c > 0 || e.next);
        fi
    };
    m.entries.insert(to, e);
    m.index = final_index;
    implode(s, m);
    true
}

/// Keeps only the playing track.
pub fn clear(s: &mut PlaybackSnapshot) {
    let cur = s.current_track.clone();
    s.queue = cur.into_iter().collect();
    s.queue_index = 0;
    s.play_next_count = 0;
    s.queue_origin = if s.shuffle && !s.queue.is_empty() { vec![0.0] } else { Vec::new() };
}

/// Clears what has played (the history Previous uses).
pub fn clear_history(s: &mut PlaybackSnapshot) {
    s.queue_history.clear();
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

pub fn capture(s: &PlaybackSnapshot) -> QueueUndo {
    QueueUndo {
        queue: s.queue.clone(),
        queue_index: s.queue_index,
        queue_origin: s.queue_origin.clone(),
        play_next_count: s.play_next_count,
        shuffle: s.shuffle,
        shuffle_mode: s.shuffle_mode,
    }
}

/// Whether an edit changed anything worth an undo step.
pub fn differs(before: &QueueUndo, s: &PlaybackSnapshot) -> bool {
    before.shuffle != s.shuffle
        || before.shuffle_mode != s.shuffle_mode
        || before.queue_index != s.queue_index
        || before.play_next_count != s.play_next_count
        || before.queue.len() != s.queue.len()
        || before.queue.iter().zip(&s.queue).any(|(a, b)| a.id != b.id)
}

/// Puts a captured queue back, keeping the track that is playing now where it is.
pub fn restore(s: &mut PlaybackSnapshot, u: QueueUndo) {
    s.queue = u.queue;
    s.queue_origin = u.queue_origin;
    s.shuffle = u.shuffle;
    s.shuffle_mode = u.shuffle_mode;
    s.play_next_count = u.play_next_count;
    s.queue_index = u.queue_index.min(s.queue.len().saturating_sub(1));
    let Some(cur) = s.current_track.clone() else { return };
    if s.queue.get(s.queue_index).map(|t| t.id.as_str()) == Some(cur.id.as_str()) {
        return;
    }
    let anchor = s.queue_index;
    let nearest = s
        .queue
        .iter()
        .enumerate()
        .filter(|(_, t)| t.id == cur.id)
        .min_by_key(|(i, _)| i.abs_diff(anchor))
        .map(|(i, _)| i);
    s.play_next_count = 0;
    match nearest {
        Some(i) => s.queue_index = i,
        None => {
            let mut m = explode(s);
            let at = if m.entries.is_empty() { 0 } else { anchor + 1 };
            let key = key_after(&m.entries, anchor);
            m.entries.insert(at.min(m.entries.len()), Entry { track: cur, key, next: false });
            m.index = at.min(m.entries.len() - 1);
            implode(s, m);
        }
    }
}

// ---------------------------------------------------------------------------
// AppState glue
// ---------------------------------------------------------------------------

impl AppState {
    /// Runs a queue edit with an undo step, then broadcasts and saves the session.
    pub(crate) fn edit_queue(&self, edit: impl FnOnce(&mut PlaybackSnapshot)) -> PlaybackSnapshot {
        let snap = match self.runtime.lock() {
            Ok(mut rt) => {
                let before = capture(&rt.snapshot);
                edit(&mut rt.snapshot);
                if differs(&before, &rt.snapshot) {
                    rt.queue_undo.push(before);
                    if rt.queue_undo.len() > UNDO_CAP {
                        rt.queue_undo.remove(0);
                    }
                }
                rt.snapshot.queue_undo_depth = rt.queue_undo.len();
                rt.snapshot.clone()
            }
            Err(_) => self.snapshot(),
        };
        self.publish_queue(&snap);
        snap
    }

    pub(crate) fn publish_queue(&self, snap: &PlaybackSnapshot) {
        self.gapless_refresh();
        self.broadcast_playback(snap);
        if self.is_private() { return; }
        let db = Arc::clone(&self.db);
        let snap = snap.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = db.save_session(&snap);
        });
    }
}

#[tauri::command]
pub fn queue_add_next_many(state: State<'_, Arc<AppState>>, tracks: Vec<Track>) -> PlaybackSnapshot {
    state.edit_queue(|s| add_next(s, tracks))
}

#[tauri::command]
pub fn queue_add_end_many(state: State<'_, Arc<AppState>>, tracks: Vec<Track>) -> PlaybackSnapshot {
    state.edit_queue(|s| add_end(s, tracks))
}

#[tauri::command]
pub fn queue_clear_priority(state: State<'_, Arc<AppState>>) -> PlaybackSnapshot {
    state.edit_queue(|s| {
        let mut m = explode(s);
        m.entries.retain(|e| !e.next);
        implode(s, m);
    })
}

#[tauri::command]
pub fn queue_undo(state: State<'_, Arc<AppState>>) -> PlaybackSnapshot {
    let snap = match state.runtime.lock() {
        Ok(mut rt) => {
            if let Some(u) = rt.queue_undo.pop() {
                restore(&mut rt.snapshot, u);
            }
            rt.snapshot.queue_undo_depth = rt.queue_undo.len();
            rt.snapshot.clone()
        }
        Err(_) => state.snapshot(),
    };
    state.publish_queue(&snap);
    snap
}

#[tauri::command]
pub fn set_shuffle_mode(state: State<'_, Arc<AppState>>, mode: ShuffleMode) -> PlaybackSnapshot {
    state.edit_queue(|s| set_shuffle_mode_rng(s, mode))
}

fn set_shuffle_mode_rng(s: &mut PlaybackSnapshot, mode: ShuffleMode) {
    apply_shuffle_mode(s, mode, &mut rand::thread_rng())
}

#[tauri::command]
pub fn queue_reshuffle(state: State<'_, Arc<AppState>>) -> PlaybackSnapshot {
    state.edit_queue(|s| reshuffle(s, &mut rand::thread_rng()))
}

#[tauri::command]
pub fn queue_clear_history(state: State<'_, Arc<AppState>>) -> PlaybackSnapshot {
    let snap = match state.runtime.lock() {
        Ok(mut rt) => {
            clear_history(&mut rt.snapshot);
            rt.snapshot.clone()
        }
        Err(_) => state.snapshot(),
    };
    state.publish_queue(&snap);
    snap
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ProviderKind;
    use rand::rngs::StdRng;
    use rand::SeedableRng;

    fn t(id: &str, album: &str, n: u32) -> Track {
        Track {
            id: id.into(),
            provider: ProviderKind::Local,
            provider_id: id.into(),
            title: id.into(),
            artist_name: "A".into(),
            artist_id: None,
            album_title: album.into(),
            album_id: Some(album.into()),
            album_artist: None,
            track_number: Some(n),
            disc_number: None,
            duration_ms: 1000,
            artwork_url: None,
            public_artwork_url: None,
            preview_url: None,
            stream_uri: None,
            isrc: None,
            release_year: None,
            explicit: false,
            bitrate_kbps: None,
            format: None,
            is_favorite: false,
            is_preview_only: false,
        }
    }

    fn tracks(n: usize) -> Vec<Track> {
        (0..n).map(|i| t(&format!("t{i}"), "x", i as u32)).collect()
    }

    fn ids(s: &PlaybackSnapshot) -> Vec<String> {
        s.queue.iter().map(|t| t.id.clone()).collect()
    }

    /// Mirrors start_playback setting current_track.
    fn play(s: &mut PlaybackSnapshot, tr: Option<Track>) {
        if let Some(tr) = tr {
            s.current_track = Some(tr);
        }
    }

    fn started(q: Vec<Track>, idx: usize) -> PlaybackSnapshot {
        let mut s = PlaybackSnapshot::default();
        let rng = &mut StdRng::seed_from_u64(1);
        replace(&mut s, q, idx, rng);
        s.current_track = s.queue.get(s.queue_index).cloned();
        s
    }

    #[test]
    fn shuffle_plays_every_track_once_per_pass() {
        let rng = &mut StdRng::seed_from_u64(7);
        let mut s = started(tracks(12), 3);
        s.repeat_mode = RepeatMode::All;
        set_shuffle(&mut s, true, rng);
        assert_eq!(s.queue_index, 0);
        assert_eq!(s.queue[0].id, "t3");
        for _pass in 0..3 {
            let mut seen = std::collections::HashSet::new();
            seen.insert(s.current_track.clone().unwrap().id);
            for _ in 0..11 {
                let tr = advance(&mut s, rng);
                play(&mut s, tr.clone());
                assert!(seen.insert(tr.unwrap().id), "repeat inside one pass");
            }
            assert_eq!(seen.len(), 12);
            let last = s.current_track.clone().unwrap().id;
            let tr = advance(&mut s, rng).unwrap();
            assert_ne!(tr.id, last, "new pass must not start with the track just played");
            play(&mut s, Some(tr));
        }
    }

    #[test]
    fn shuffle_order_is_the_visible_queue_and_unshuffle_restores() {
        let rng = &mut StdRng::seed_from_u64(3);
        let mut s = started(tracks(8), 2);
        set_shuffle(&mut s, true, rng);
        let shown = ids(&s);
        assert_eq!(peek_next(&s), Some(1));
        let tr = advance(&mut s, rng).unwrap();
        assert_eq!(tr.id, shown[1]);
        play(&mut s, Some(tr.clone()));
        set_shuffle(&mut s, false, rng);
        assert_eq!(ids(&s), ids(&started(tracks(8), 0)));
        assert_eq!(s.queue[s.queue_index].id, tr.id);
        assert!(s.queue_origin.is_empty());
    }

    #[test]
    fn previous_follows_real_history_and_next_returns() {
        let rng = &mut StdRng::seed_from_u64(1);
        let mut s = started(tracks(10), 0);
        let tr = jump(&mut s, 6);
        play(&mut s, tr);
        let tr = advance(&mut s, rng);
        play(&mut s, tr);
        assert_eq!(s.current_track.as_ref().unwrap().id, "t7");
        let tr = go_back(&mut s);
        play(&mut s, tr);
        assert_eq!(s.current_track.as_ref().unwrap().id, "t6");
        let tr = go_back(&mut s);
        play(&mut s, tr);
        assert_eq!(s.current_track.as_ref().unwrap().id, "t0");
        // Next goes back toward where we were, not to t1.
        let tr = advance(&mut s, rng);
        assert_eq!(tr.unwrap().id, "t6");
    }

    #[test]
    fn previous_after_shuffle_uses_play_order() {
        let rng = &mut StdRng::seed_from_u64(9);
        let mut s = started(tracks(6), 0);
        set_shuffle(&mut s, true, rng);
        let order = ids(&s);
        for _ in 0..3 {
            let tr = advance(&mut s, rng);
            play(&mut s, tr);
        }
        let tr = go_back(&mut s).unwrap();
        assert_eq!(tr.id, order[2]);
    }

    #[test]
    fn play_next_is_fifo_and_survives_shuffle_and_jumps() {
        let rng = &mut StdRng::seed_from_u64(5);
        let mut s = started(tracks(10), 0);
        add_next(&mut s, vec![t("a", "y", 1)]);
        add_next(&mut s, vec![t("b", "y", 2)]);
        assert_eq!(&ids(&s)[..3], &["t0", "a", "b"]);
        assert_eq!(s.play_next_count, 2);
        set_shuffle(&mut s, true, rng);
        assert_eq!(&ids(&s)[..3], &["t0", "a", "b"]);
        let tr = jump(&mut s, 7).unwrap();
        play(&mut s, Some(tr.clone()));
        assert_eq!(ids(&s)[s.queue_index + 1], "a");
        assert_eq!(ids(&s)[s.queue_index + 2], "b");
        let tr = advance(&mut s, rng).unwrap();
        assert_eq!(tr.id, "a");
        assert_eq!(s.play_next_count, 1);
        set_shuffle(&mut s, false, rng);
        assert_eq!(ids(&s)[s.queue_index], "a");
        assert_eq!(ids(&s)[s.queue_index + 1], "b");
    }

    #[test]
    fn album_shuffle_keeps_album_order() {
        let rng = &mut StdRng::seed_from_u64(11);
        let mut q = Vec::new();
        for a in ["p", "q", "r", "s"] {
            for n in 0..4 {
                q.push(t(&format!("{a}{n}"), a, n));
            }
        }
        let mut s = started(q, 1);
        s.shuffle_mode = ShuffleMode::Albums;
        set_shuffle(&mut s, true, rng);
        let got = ids(&s);
        assert_eq!(&got[..3], &["p1", "p2", "p3"], "current album continues");
        for a in ["q", "r", "s"] {
            let pos: Vec<usize> = (0..4).map(|n| got.iter().position(|x| *x == format!("{a}{n}")).unwrap()).collect();
            assert!(pos.windows(2).all(|w| w[1] == w[0] + 1), "{a} kept together in order");
        }
    }

    #[test]
    fn undo_reverts_edits_and_keeps_current() {
        let rng = &mut StdRng::seed_from_u64(2);
        let mut s = started(tracks(5), 1);
        let before = capture(&s);
        assert!(remove(&mut s, 3));
        assert!(differs(&before, &s));
        let tr = advance(&mut s, rng);
        play(&mut s, tr);
        restore(&mut s, before);
        assert_eq!(ids(&s), ids(&started(tracks(5), 0)));
        assert_eq!(s.queue[s.queue_index].id, "t2");

        let before = capture(&s);
        clear(&mut s);
        assert_eq!(ids(&s), vec!["t2"]);
        restore(&mut s, before);
        assert_eq!(s.queue.len(), 5);
        assert_eq!(s.queue_index, 2);
    }

    #[test]
    fn remove_and_move_keep_play_next_block() {
        let mut s = started(tracks(6), 0);
        add_next(&mut s, vec![t("a", "y", 1), t("b", "y", 2)]);
        assert!(!remove(&mut s, 0), "the playing entry stays");
        assert!(remove(&mut s, 1));
        assert_eq!(s.play_next_count, 1);
        assert!(move_entry(&mut s, 5, 1));
        assert_eq!(ids(&s)[1], "t4");
        assert_eq!(ids(&s)[2], "b");
        assert_eq!(s.play_next_count, 2);
        assert!(move_entry(&mut s, 1, 5));
        assert_eq!(s.play_next_count, 1);
    }

    #[test]
    fn replace_with_shuffle_starts_with_chosen_and_persists() {
        let rng = &mut StdRng::seed_from_u64(4);
        let mut s = PlaybackSnapshot::default();
        s.shuffle = true;
        replace(&mut s, tracks(9), 4, rng);
        assert_eq!(s.queue[0].id, "t4");
        assert_eq!(s.queue_origin.len(), 9);
        let raw = serde_json::to_string(&s).unwrap();
        let back: PlaybackSnapshot = serde_json::from_str(&raw).unwrap();
        assert_eq!(ids(&back), ids(&s));
        assert_eq!(back.queue_origin, s.queue_origin);
        let old: PlaybackSnapshot = serde_json::from_str(
            &raw.replace("\"queueOrigin\"", "\"_x\"").replace("\"shuffleMode\":\"tracks\",", ""),
        )
        .unwrap();
        assert!(old.queue_origin.is_empty());
    }

    #[test]
    fn repeat_off_stops_at_end() {
        let rng = &mut StdRng::seed_from_u64(4);
        let mut s = started(tracks(2), 1);
        assert!(advance(&mut s, rng).is_none());
        assert_eq!(peek_next(&s), None);
        s.repeat_mode = RepeatMode::All;
        assert_eq!(peek_next(&s), Some(0));
    }
}
