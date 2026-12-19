//! Reproducible Rust backend performance laboratory for Synapse.
//!
//! Run in release mode:
//!   cargo test --manifest-path src-tauri/Cargo.toml --release --test perf_bench -- --ignored --nocapture
//!
//! Optional label via env var:
//!   SYNAPSE_PERF_LABEL=baseline cargo test --manifest-path src-tauri/Cargo.toml --release --test perf_bench -- --ignored --nocapture

use std::fs;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use synapse_lib::audio::eq::ProcessingChain;
use synapse_lib::audio::resampler::Resampler;
use synapse_lib::audio::settings::{EqBand, EqFilterKind, EqSettings, ResamplerQuality};
use synapse_lib::commands::queue;
use synapse_lib::db::Database;
use synapse_lib::models::{PlaybackSnapshot, ProviderKind, ShuffleMode, Track};
use synapse_lib::providers::local;

const ARTISTS: &[&str] = &[
    "Autechre",
    "Boards of Canada",
    "Ryuichi Sakamoto",
    "Oneohtrix Point Never",
    "Nujabes",
    "Aphex Twin",
    "Four Tet",
    "Burial",
    "Floating Points",
    "Arca",
    "Bicep",
    "Bjork",
    "Radiohead",
    "Portishead",
    "Massive Attack",
    "Flying Lotus",
    "Squarepusher",
    "Clark",
    "Tim Hecker",
    "Fennesz",
    "Alva Noto",
    "Max Richter",
    "Nils Frahm",
    "Olafur Arnalds",
    "坂本龍一",
    "宇多田ヒカル",
    "Lamp",
    "Fishmans",
    "Haruomi Hosono",
    "Cornelius",
];

const ADJ: &[&str] = &[
    "Ambient", "Nocturne", "Kinetic", "Spectral", "Monolith", "Prismatic", "Submerged", "Analog",
    "Digital", "Fractured", "Harmonic", "Velvet", "Solar", "Lunar", "Static", "Resonant",
    "Crystalline", "Modular", "Recursive", "Ephemeral",
];

const NOUN: &[&str] = &[
    "Horizon", "Signal", "Memory", "Garden", "Drift", "Archive", "Echo", "Circuit", "Field",
    "Geometry", "Suite", "Fragment", "Pulse", "Mirror", "Chamber", "Passage", "Vector", "Horizon",
    "Strata", "Light",
];

fn synthetic_tracks(count: usize) -> Vec<(Track, String, i64)> {
    let mut out = Vec::with_capacity(count);
    let tracks_per_album = 10usize;
    for i in 0..count {
        let album_idx = i / tracks_per_album;
        let track_no = (i % tracks_per_album) as u32 + 1;
        let artist = ARTISTS[album_idx % ARTISTS.len()];
        let album_title = format!(
            "{} {} Vol. {}",
            ADJ[album_idx % ADJ.len()],
            NOUN[(album_idx / ADJ.len()) % NOUN.len()],
            album_idx
        );
        let title = format!(
            "{} {} ({:05})",
            ADJ[(i * 7 + 3) % ADJ.len()],
            NOUN[(i * 11 + 5) % NOUN.len()],
            i
        );
        let album_id = format!("local:album:{album_idx:06}");
        let id = format!("local:track:{i:07}");
        let file_path = format!("C:\\Music\\{artist}\\{album_title}\\{track_no:02} - {title}.flac");
        let track = Track {
            id: id.clone(),
            provider: ProviderKind::Local,
            provider_id: id,
            title,
            artist_name: artist.to_string(),
            artist_id: Some(format!("local:artist:{}", album_idx % ARTISTS.len())),
            album_title,
            album_id: Some(album_id),
            album_artist: Some(artist.to_string()),
            track_number: Some(track_no),
            disc_number: Some(1),
            duration_ms: 180_000 + ((i % 180) as u64) * 1000,
            artwork_url: Some(format!("synapse://localhost/art/local/cov_{album_idx:06}.jpg")),
            release_year: Some(1994 + (album_idx % 32) as i32),
            bitrate_kbps: Some(980),
            format: Some("FLAC".to_string()),
            stream_uri: Some(file_path.clone()),
            preview_url: None,
            public_artwork_url: None,
            explicit: false,
            isrc: Some(format!("USXY{:08}", i)),
            is_favorite: i % 17 == 0,
            is_preview_only: false,
        };
        out.push((track, file_path, 1_700_000_000 + (i as i64)));
    }
    out
}

fn stats_ms(samples: &mut [f64]) -> (f64, f64, f64, f64) {
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = samples.len();
    let p50 = samples[n / 2];
    let p95 = samples[((n as f64 * 0.95).ceil() as usize).min(n - 1)];
    let max = samples[n - 1];
    let mean = samples.iter().sum::<f64>() / n as f64;
    (p50, p95, max, mean)
}

fn temp_dir(name: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "synapse_perf_{name}_{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&p).expect("create temp dir");
    p
}

/// Write a tiny valid 44.1kHz stereo PCM WAV file so `lofty` parses it cleanly.
fn write_tiny_wav(path: &PathBuf, duration_samples: usize) {
    let num_channels: u16 = 2;
    let sample_rate: u32 = 44_100;
    let bits_per_sample: u16 = 16;
    let data_bytes = (duration_samples * num_channels as usize * 2) as u32;
    let chunk_size = 36 + data_bytes;
    let byte_rate = sample_rate * num_channels as u32 * (bits_per_sample as u32 / 8);
    let block_align = num_channels * (bits_per_sample / 8);

    let mut buf = Vec::with_capacity((44 + data_bytes) as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&chunk_size.to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
    buf.extend_from_slice(&num_channels.to_le_bytes());
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&byte_rate.to_le_bytes());
    buf.extend_from_slice(&block_align.to_le_bytes());
    buf.extend_from_slice(&bits_per_sample.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());
    buf.resize(44 + data_bytes as usize, 0);
    fs::write(path, &buf).expect("write wav");
}

#[test]
#[ignore]
fn run_rust_perf_suite() {
    let label = std::env::var("SYNAPSE_PERF_LABEL").unwrap_or_else(|_| "run".to_string());
    println!("\n======================================================================");
    println!("  SYNAPSE RUST PERFORMANCE LABORATORY  [label: {label}]");
    println!("======================================================================\n");

    let mut report = serde_json::Map::new();
    report.insert("label".into(), serde_json::Value::String(label.clone()));

    // ------------------------------------------------------------------
    // 1. SQLite scale benchmarks: 1,000 / 10,000 / 100,000 tracks
    // ------------------------------------------------------------------
    let mut db_results = serde_json::Map::new();
    let search_queries = [
        "autechre",
        "horizon",
        "spectral",
        "sakamoto",
        "00420",
        "vol. 42",
        "boards",
        "prismatic",
        "zzznomatch",
        "monolith",
    ];

    for &n_tracks in &[1_000usize, 10_000usize, 100_000usize] {
        let dir = temp_dir(&format!("db_{n_tracks}"));
        let db = Arc::new(Database::open(&dir).expect("open db"));
        let rows = synthetic_tracks(n_tracks);

        // 1a. Upsert throughput
        let t0 = Instant::now();
        db.upsert_local_tracks(&rows).expect("upsert");
        let upsert_ms = t0.elapsed().as_secs_f64() * 1000.0;

        // 1b. Cold search (fresh DB handle on same dir to avoid prepared stmt cache)
        let db_cold = Arc::new(Database::open(&dir).expect("reopen db"));
        let mut cold_search_samples = Vec::new();
        for q in &search_queries {
            let s = Instant::now();
            let (albs, trks) = db_cold.search_local(q);
            std::hint::black_box((albs.len(), trks.len()));
            cold_search_samples.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let (cold_p50, cold_p95, cold_max, _) = stats_ms(&mut cold_search_samples);

        // 1c. Warm search (30 queries)
        let mut warm_search_samples = Vec::new();
        for rep in 0..3 {
            for q in &search_queries {
                let s = Instant::now();
                let (albs, trks) = db_cold.search_local(q);
                std::hint::black_box((rep, albs.len(), trks.len()));
                warm_search_samples.push(s.elapsed().as_secs_f64() * 1000.0);
            }
        }
        let (warm_p50, warm_p95, warm_max, _) = stats_ms(&mut warm_search_samples);

        // 1d. get_local_albums (5 reps)
        let mut albums_samples = Vec::new();
        for _ in 0..5 {
            let s = Instant::now();
            let a = db_cold.get_local_albums();
            std::hint::black_box(a.len());
            albums_samples.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let (albs_p50, albs_p95, _, _) = stats_ms(&mut albums_samples);

        // 1e. get_local_tracks (3 reps)
        let mut tracks_samples = Vec::new();
        for _ in 0..3 {
            let s = Instant::now();
            let t = db_cold.get_local_tracks();
            std::hint::black_box(t.len());
            tracks_samples.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let (trks_p50, trks_p95, _, _) = stats_ms(&mut tracks_samples);

        // 1f. local_counts (10 reps)
        let mut counts_samples = Vec::new();
        for _ in 0..10 {
            let s = Instant::now();
            let c = db_cold.local_counts();
            std::hint::black_box(c);
            counts_samples.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let (cnt_p50, cnt_p95, _, _) = stats_ms(&mut counts_samples);

        // 1g. get_local_album_tracks point query (20 reps)
        let mut album_trk_samples = Vec::new();
        for i in 0..20 {
            let aid = format!("local:album:{:06}", (i * 17) % (n_tracks / 10));
            let s = Instant::now();
            let t = db_cold.get_local_album_tracks(&aid);
            std::hint::black_box(t.len());
            album_trk_samples.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let (alb_trk_p50, alb_trk_p95, _, _) = stats_ms(&mut album_trk_samples);

        // 1h. Concurrent read latency during active background write (only on 100k)
        let mut conc_read_p50 = 0.0;
        let mut conc_read_p95 = 0.0;
        let mut conc_read_max = 0.0;
        if n_tracks == 100_000 {
            let writer_db = Arc::clone(&db_cold);
            let batch = rows[..2_000].to_vec();
            let running = Arc::new(AtomicBool::new(true));
            let running_w = Arc::clone(&running);
            let writer = std::thread::spawn(move || {
                while running_w.load(Ordering::Relaxed) {
                    let _ = writer_db.upsert_local_tracks(&batch);
                }
            });
            std::thread::sleep(Duration::from_millis(15));
            let mut conc_samples = Vec::new();
            for i in 0..30 {
                let aid = format!("local:album:{:06}", (i * 31) % 10_000);
                let s = Instant::now();
                let t = db_cold.get_local_album_tracks(&aid);
                std::hint::black_box(t.len());
                conc_samples.push(s.elapsed().as_secs_f64() * 1000.0);
                std::thread::sleep(Duration::from_millis(5));
            }
            running.store(false, Ordering::Relaxed);
            let _ = writer.join();
            let (p50, p95, max, _) = stats_ms(&mut conc_samples);
            conc_read_p50 = p50;
            conc_read_p95 = p95;
            conc_read_max = max;
        }

        println!(
            "[DB {:>6} tracks] upsert={:>7.1}ms | search_cold p50={:>6.2}ms p95={:>6.2}ms | search_warm p50={:>6.2}ms p95={:>6.2}ms | albums p50={:>6.1}ms | tracks p50={:>7.1}ms | counts p50={:>5.2}ms | album_trks p50={:>5.2}ms",
            n_tracks, upsert_ms, cold_p50, cold_p95, warm_p50, warm_p95, albs_p50, trks_p50, cnt_p50, alb_trk_p50
        );
        if n_tracks == 100_000 {
            println!(
                "[DB 100k concurrent read while writing] p50={:.2}ms p95={:.2}ms max={:.2}ms",
                conc_read_p50, conc_read_p95, conc_read_max
            );
        }

        db_results.insert(
            n_tracks.to_string(),
            serde_json::json!({
                "upsert_ms": upsert_ms,
                "search_cold_p50_ms": cold_p50,
                "search_cold_p95_ms": cold_p95,
                "search_cold_max_ms": cold_max,
                "search_warm_p50_ms": warm_p50,
                "search_warm_p95_ms": warm_p95,
                "search_warm_max_ms": warm_max,
                "get_local_albums_p50_ms": albs_p50,
                "get_local_albums_p95_ms": albs_p95,
                "get_local_tracks_p50_ms": trks_p50,
                "get_local_tracks_p95_ms": trks_p95,
                "local_counts_p50_ms": cnt_p50,
                "local_counts_p95_ms": cnt_p95,
                "get_local_album_tracks_p50_ms": alb_trk_p50,
                "get_local_album_tracks_p95_ms": alb_trk_p95,
                "concurrent_read_p50_ms": conc_read_p50,
                "concurrent_read_p95_ms": conc_read_p95,
                "concurrent_read_max_ms": conc_read_max,
            }),
        );

        drop(db_cold);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }
    report.insert("db".into(), serde_json::Value::Object(db_results));

    // ------------------------------------------------------------------
    // 2. Local scanner cold + warm unchanged rescan (300 real WAV files)
    // ------------------------------------------------------------------
    {
        let dir = temp_dir("scan_300");
        let music_dir = dir.join("music");
        fs::create_dir_all(&music_dir).unwrap();
        for a in 0..30 {
            let adir = music_dir.join(format!("Artist_{a:02}")).join(format!("Album_{a:02}"));
            fs::create_dir_all(&adir).unwrap();
            for t in 0..10 {
                write_tiny_wav(&adir.join(format!("{:02} - Track_{t:02}.wav", t + 1)), 4410);
            }
        }
        let db = Database::open(&dir).expect("open scan db");
        let folders = vec![music_dir.to_string_lossy().to_string()];

        let t0 = Instant::now();
        let rep1 = local::scan_folders(&db, &folders, None).expect("cold scan");
        let cold_scan_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = Instant::now();
        let rep2 = local::scan_folders(&db, &folders, None).expect("warm rescan");
        let warm_rescan_ms = t1.elapsed().as_secs_f64() * 1000.0;

        println!(
            "[LOCAL SCAN 300 files] cold={:.1}ms ({} tracks) | warm_unchanged_rescan={:.1}ms ({} tracks)",
            cold_scan_ms, rep1.tracks_indexed, warm_rescan_ms, rep2.tracks_indexed
        );
        report.insert(
            "local_scan_300".into(),
            serde_json::json!({
                "cold_ms": cold_scan_ms,
                "warm_unchanged_ms": warm_rescan_ms,
                "tracks": rep1.tracks_indexed,
            }),
        );
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------------------
    // 3. PlaybackSnapshot 10Hz clone + JSON serialization cost
    // ------------------------------------------------------------------
    {
        let mut snap_results = serde_json::Map::new();
        for &qsize in &[100usize, 1_000usize, 5_000usize] {
            let tracks: Vec<Track> = synthetic_tracks(qsize).into_iter().map(|(t, _, _)| t).collect();
            let mut snap = PlaybackSnapshot::default();
            snap.is_playing = true;
            snap.current_track = tracks.first().cloned();
            snap.queue = tracks;
            snap.queue_origin = (0..qsize).map(|i| i as f64).collect();
            snap.queue_history = snap.queue.iter().take(50).cloned().collect();

            let mut samples = Vec::new();
            let mut json_bytes = 0usize;
            for _ in 0..20 {
                let s = Instant::now();
                let cloned = snap.clone();
                let bytes = serde_json::to_vec(&cloned).unwrap();
                json_bytes = bytes.len();
                std::hint::black_box(&bytes);
                samples.push(s.elapsed().as_secs_f64() * 1000.0);
            }
            let (p50, p95, _, _) = stats_ms(&mut samples);
            let mb_per_sec_10hz = (json_bytes as f64 * 10.0) / (1024.0 * 1024.0);
            println!(
                "[SNAPSHOT IPC queue={:>4}] clone+json p50={:>6.2}ms p95={:>6.2}ms | payload={:>6.1} KB | 10Hz={:>5.1} MB/s",
                qsize, p50, p95, json_bytes as f64 / 1024.0, mb_per_sec_10hz
            );
            snap_results.insert(
                qsize.to_string(),
                serde_json::json!({
                    "clone_plus_json_p50_ms": p50,
                    "clone_plus_json_p95_ms": p95,
                    "payload_bytes": json_bytes,
                    "ten_hz_mb_per_sec": mb_per_sec_10hz,
                }),
            );
        }
        report.insert("snapshot_ipc".into(), serde_json::Value::Object(snap_results));

        // Lightweight 10Hz PlaybackTick IPC (Wave 1 replacement for full snapshot broadcast)
        let mut tick_snap = PlaybackSnapshot::default();
        tick_snap.is_playing = true;
        tick_snap.position_ms = 64_250;
        tick_snap.duration_ms = 240_000;
        let mut tick_samples = Vec::new();
        let mut tick_bytes = 0usize;
        for _ in 0..200 {
            let s = Instant::now();
            let tick = tick_snap.to_tick();
            let bytes = serde_json::to_vec(&tick).unwrap();
            tick_bytes = bytes.len();
            std::hint::black_box(&bytes);
            tick_samples.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let (tp50, tp95, _, _) = stats_ms(&mut tick_samples);
        let tick_mb_s = (tick_bytes as f64 * 10.0) / (1024.0 * 1024.0);
        println!(
            "[PLAYBACK TICK IPC]    to_tick+json p50={:>6.4}ms p95={:>6.4}ms | payload={:>6} B | 10Hz={:>7.5} MB/s",
            tp50, tp95, tick_bytes, tick_mb_s
        );
        report.insert(
            "tick_ipc".into(),
            serde_json::json!({
                "to_tick_plus_json_p50_ms": tp50,
                "to_tick_plus_json_p95_ms": tp95,
                "payload_bytes": tick_bytes,
                "ten_hz_mb_per_sec": tick_mb_s,
            }),
        );
    }

    // ------------------------------------------------------------------
    // 4. Queue algorithm benchmarks (ShuffleMode::Albums, add_next, add_end)
    // ------------------------------------------------------------------
    {
        let tracks_10k: Vec<Track> = synthetic_tracks(10_000).into_iter().map(|(t, _, _)| t).collect();
        let mut snap = PlaybackSnapshot::default();
        snap.current_track = tracks_10k.first().cloned();
        snap.queue = tracks_10k.clone();
        snap.shuffle_mode = ShuffleMode::Albums;

        let mut rng = rand::thread_rng();
        let mut album_shuf_samples = Vec::new();
        for _ in 0..5 {
            let mut s = snap.clone();
            let t0 = Instant::now();
            queue::set_shuffle(&mut s, true, &mut rng);
            std::hint::black_box(&s.queue);
            album_shuf_samples.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        let (shuf_p50, shuf_p95, _, _) = stats_ms(&mut album_shuf_samples);

        let batch_500 = tracks_10k[..500].to_vec();
        let base_5k: Vec<Track> = tracks_10k[..5_000].to_vec();

        let mut add_next_samples = Vec::new();
        let mut add_end_samples = Vec::new();
        for _ in 0..5 {
            let mut s1 = PlaybackSnapshot::default();
            s1.current_track = base_5k.first().cloned();
            s1.queue = base_5k.clone();
            s1.shuffle = true;
            s1.queue_origin = (0..5_000).map(|i| i as f64).collect();
            let t0 = Instant::now();
            queue::add_next(&mut s1, batch_500.clone());
            std::hint::black_box(s1.queue.len());
            add_next_samples.push(t0.elapsed().as_secs_f64() * 1000.0);

            let mut s2 = PlaybackSnapshot::default();
            s2.current_track = base_5k.first().cloned();
            s2.queue = base_5k.clone();
            s2.shuffle = true;
            s2.queue_origin = (0..5_000).map(|i| i as f64).collect();
            let t1 = Instant::now();
            queue::add_end(&mut s2, batch_500.clone());
            std::hint::black_box(s2.queue.len());
            add_end_samples.push(t1.elapsed().as_secs_f64() * 1000.0);
        }
        let (an_p50, _, _, _) = stats_ms(&mut add_next_samples);
        let (ae_p50, _, _, _) = stats_ms(&mut add_end_samples);

        println!(
            "[QUEUE ALGO] album_shuffle_10k p50={:.2}ms (p95={:.2}ms) | add_next_500_into_5k p50={:.2}ms | add_end_500_into_5k p50={:.2}ms",
            shuf_p50, shuf_p95, an_p50, ae_p50
        );
        report.insert(
            "queue_algo".into(),
            serde_json::json!({
                "album_shuffle_10k_p50_ms": shuf_p50,
                "album_shuffle_10k_p95_ms": shuf_p95,
                "add_next_500_into_5k_p50_ms": an_p50,
                "add_end_500_into_5k_p50_ms": ae_p50,
            }),
        );
    }

    // ------------------------------------------------------------------
    // 5. Audio Resampler (reset seek cost + 10s 44.1->48kHz stereo process)
    // ------------------------------------------------------------------
    {
        let mut r = Resampler::new(44_100, 48_000, ResamplerQuality::High);
        let mut reset_samples = Vec::new();
        for _ in 0..20 {
            let t0 = Instant::now();
            r.reset();
            std::hint::black_box(r.rates());
            reset_samples.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        let (reset_p50, reset_p95, _, _) = stats_ms(&mut reset_samples);

        // 10 seconds of stereo 44.1kHz in 2048-frame chunks
        let chunk_frames = 2048usize;
        let input: Vec<f32> = (0..chunk_frames * 2)
            .map(|i| ((i as f32) * 0.013).sin() * 0.5)
            .collect();
        let mut out = Vec::with_capacity(chunk_frames * 4);
        let chunks = (44_100 * 10) / chunk_frames;
        let mut proc_samples = Vec::new();
        for _ in 0..5 {
            let t0 = Instant::now();
            for _ in 0..chunks {
                r.process(&input, &mut out);
                std::hint::black_box(&out);
            }
            proc_samples.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        let (proc_p50, _, _, _) = stats_ms(&mut proc_samples);

        println!(
            "[RESAMPLER High 44.1->48k] reset(seek) p50={:.3}ms p95={:.3}ms | process_10s p50={:.2}ms",
            reset_p50, reset_p95, proc_p50
        );
        report.insert(
            "resampler".into(),
            serde_json::json!({
                "reset_p50_ms": reset_p50,
                "reset_p95_ms": reset_p95,
                "process_10s_p50_ms": proc_p50,
            }),
        );
    }

    // ------------------------------------------------------------------
    // 6. Audio EQ ProcessingChain (10-band active EQ over 10s @ 48kHz)
    // ------------------------------------------------------------------
    {
        let mut eq = EqSettings::default();
        eq.enabled = true;
        eq.bands = vec![
            EqBand { freq_hz: 60.0, gain_db: 3.0, q: 1.0, kind: EqFilterKind::LowShelf, enabled: true },
            EqBand { freq_hz: 120.0, gain_db: 1.5, q: 1.2, kind: EqFilterKind::Peaking, enabled: true },
            EqBand { freq_hz: 250.0, gain_db: -1.0, q: 1.2, kind: EqFilterKind::Peaking, enabled: true },
            EqBand { freq_hz: 500.0, gain_db: 0.5, q: 1.2, kind: EqFilterKind::Peaking, enabled: true },
            EqBand { freq_hz: 1000.0, gain_db: -0.5, q: 1.2, kind: EqFilterKind::Peaking, enabled: true },
            EqBand { freq_hz: 2000.0, gain_db: 1.0, q: 1.2, kind: EqFilterKind::Peaking, enabled: true },
            EqBand { freq_hz: 4000.0, gain_db: 2.0, q: 1.2, kind: EqFilterKind::Peaking, enabled: true },
            EqBand { freq_hz: 8000.0, gain_db: 1.5, q: 1.2, kind: EqFilterKind::Peaking, enabled: true },
            EqBand { freq_hz: 12000.0, gain_db: 2.5, q: 0.9, kind: EqFilterKind::HighShelf, enabled: true },
            EqBand { freq_hz: 30.0, gain_db: 0.0, q: 0.707, kind: EqFilterKind::HighPass, enabled: true },
        ];
        let mut cur = synapse_lib::audio::settings::live().settings();
        cur.eq = eq;
        synapse_lib::audio::settings::live().apply(cur);

        let mut chain = ProcessingChain::new(true);
        let mut buf: Vec<f32> = (0..512 * 2).map(|i| ((i as f32) * 0.017).sin() * 0.4).collect();
        let blocks = (48_000 * 10) / 512;
        let mut eq_samples = Vec::new();
        for _ in 0..5 {
            let t0 = Instant::now();
            for _ in 0..blocks {
                chain.process(&mut buf, 48_000);
                std::hint::black_box(&buf);
            }
            eq_samples.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        let (eq_p50, _, _, _) = stats_ms(&mut eq_samples);
        println!("[EQ 10-band active 48kHz] process_10s p50={:.2}ms", eq_p50);
        report.insert(
            "eq_10band".into(),
            serde_json::json!({
                "process_10s_p50_ms": eq_p50,
            }),
        );
    }

    // Write JSON artifact
    let out_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("test-artifacts")
        .join("perf");
    let _ = fs::create_dir_all(&out_dir);
    let out_path = out_dir.join(format!("rust-{label}.json"));
    fs::write(
        &out_path,
        serde_json::to_string_pretty(&serde_json::Value::Object(report)).unwrap(),
    )
    .expect("write rust perf json");
    println!("\n[SAVED] {}\n", out_path.display());
}
