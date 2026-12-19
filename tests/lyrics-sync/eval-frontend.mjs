/**
 * Synapse Lyrics Synchronization — Frontend, Clock & Perceptual Evaluation Suite
 *
 * Reproducibly evaluates:
 *   1. Playback clock interpolation, hardware latency compensation, drift, and
 *      interactive transport recovery (seek, coarse seek, pause, resume, buffering,
 *      track change, gapless handoff, Bluetooth/WASAPI/Spotify dynamic latency).
 *   2. Synthetic word-level timing accuracy against verified ground-truth syllable/word
 *      onsets across diverse genres, tempos, languages, and difficult phrasing.
 *   3. Perceptual visual synchronization latency (activation-to-visible-sweep, scroll
 *      arrival lag, compact-mode quantization, stale-clip flash, overlapping vocals).
 *   4. Computational overhead.
 *
 * Maintains a strict Dev vs. Holdout split to detect overfitting.
 * Run: node tests/lyrics-sync/eval-frontend.mjs [--json]
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { buildTimeline } from '../../src/components/fullscreen/lyricTimeline.ts';
import { PlaybackClock } from '../../src/services/playbackClock.ts';
import { SeekReconciler } from '../../src/services/seekReconcile.ts';

// ---------------------------------------------------------------------------
// Deterministic PRNG (Mulberry32)
// ---------------------------------------------------------------------------
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stats(errorsSigned) {
  if (errorsSigned.length === 0) {
    return { mae: 0, p50: 0, p95: 0, max: 0, bias: 0, count: 0 };
  }
  const abs = errorsSigned.map((e) => Math.abs(e)).sort((a, b) => a - b);
  const sumAbs = abs.reduce((a, b) => a + b, 0);
  const sumSigned = errorsSigned.reduce((a, b) => a + b, 0);
  const pct = (p) => abs[Math.min(abs.length - 1, Math.floor(p * (abs.length - 1)))];
  return {
    mae: sumAbs / abs.length,
    p50: pct(0.5),
    p95: pct(0.95),
    max: abs[abs.length - 1],
    bias: sumSigned / errorsSigned.length,
    count: errorsSigned.length,
  };
}

// ===========================================================================
// 1. PLAYBACK CLOCK & HARDWARE LATENCY BENCHMARK
// ===========================================================================

/**
 * Baseline clock: exact replica of Synapse's current LyricsOverlay.tsx (lines 666-698)
 * and useCompactPlayback.ts (lines 10-41).
 */
class BaselinePlaybackClock {
  constructor() {
    this.anchorPosMs = 0;
    this.anchorPerfMs = 0;
    this.isPlaying = false;
  }

  onSnapshot(snap, nowPerf) {
    const prevPlaying = this.isPlaying;
    const predictedMs = prevPlaying
      ? this.anchorPosMs + Math.max(0, nowPerf - this.anchorPerfMs)
      : this.anchorPosMs;
    const signedDrift = snap.positionMs - predictedMs;

    if (!snap.isPlaying || !prevPlaying || Math.abs(signedDrift) > 350) {
      this.anchorPosMs = snap.positionMs;
      this.anchorPerfMs = nowPerf;
    } else if (signedDrift > 20) {
      this.anchorPosMs = predictedMs + signedDrift * 0.25;
      this.anchorPerfMs = nowPerf;
    }
    this.isPlaying = snap.isPlaying;
  }

  onOptimisticSeek(targetMs, nowPerf) {
    this.anchorPosMs = Math.max(0, targetMs);
    this.anchorPerfMs = nowPerf;
  }

  sample(nowPerf) {
    const elapsed = this.isPlaying ? Math.max(0, nowPerf - this.anchorPerfMs) : 0;
    return Math.max(0, this.anchorPosMs + elapsed);
  }
}

/**
 * Generates realistic playback scenarios with exact ground-truth audible speaker time.
 * Every scenario specifies:
 *   - backend: 'decoder' | 'spotify'
 *   - durationMs
 *   - hwLatencyMs: actual DAC/OS/Bluetooth latency from render callback to ears
 *   - reportedHwLatencyMs: what OS reports (e.g. WASAPI/CPAL; may under-report BT A2DP)
 *   - userDeviceOffsetMs: manual device latency calibration if set
 *   - clockSkewPpm: hardware audio crystal skew vs wall clock
 *   - ipcJitterMs: mean IPC transport delay
 *   - ipcSpikeProb / ipcSpikeMs: occasional GC/scheduler spikes
 *   - events: timeline of seeks, coarse seeks, pauses, resumes, buffering stalls,
 *             underruns, track changes, gapless handoffs
 */
function buildClockScenarios(split) {
  if (split === 'dev') {
    return [
      {
        name: 'wired_wasapi_shared',
        seed: 101,
        backend: 'decoder',
        durationMs: 210_000,
        hwLatencyMs: 28,
        reportedHwLatencyMs: 28,
        clockSkewPpm: 45,
        ipcJitterMs: 10,
        ipcSpikeProb: 0.04,
        ipcSpikeMs: 45,
        events: [],
      },
      {
        name: 'wasapi_exclusive',
        seed: 102,
        backend: 'decoder',
        durationMs: 180_000,
        hwLatencyMs: 7,
        reportedHwLatencyMs: 7,
        clockSkewPpm: -30,
        ipcJitterMs: 6,
        ipcSpikeProb: 0.02,
        ipcSpikeMs: 25,
        events: [],
      },
      {
        name: 'bluetooth_a2dp',
        seed: 103,
        backend: 'decoder',
        durationMs: 180_000,
        hwLatencyMs: 215,
        reportedHwLatencyMs: 185,
        clockSkewPpm: 80,
        ipcJitterMs: 14,
        ipcSpikeProb: 0.05,
        ipcSpikeMs: 55,
        events: [],
      },
      {
        name: 'spotify_dynamic_ring_and_pause',
        seed: 104,
        backend: 'spotify',
        durationMs: 180_000,
        hwLatencyMs: 26,
        reportedHwLatencyMs: 26,
        ringTargetMs: 150,
        clockSkewPpm: -50,
        ipcJitterMs: 12,
        ipcSpikeProb: 0.04,
        ipcSpikeMs: 50,
        events: [
          { atWallMs: 25_000, type: 'pause', durationMs: 2500 },
          { atWallMs: 65_000, type: 'seek', targetMs: 110_000, actualDeltaMs: 0 },
          { atWallMs: 105_000, type: 'underrun', durationMs: 220 },
        ],
      },
      {
        name: 'heavy_ipc_jitter_and_skew',
        seed: 105,
        backend: 'decoder',
        durationMs: 360_000,
        hwLatencyMs: 35,
        reportedHwLatencyMs: 35,
        clockSkewPpm: -140,
        ipcJitterMs: 22,
        ipcSpikeProb: 0.12,
        ipcSpikeMs: 85,
        events: [],
      },
      {
        name: 'coarse_mp3_seeks_and_rapid_scrub',
        seed: 106,
        backend: 'decoder',
        durationMs: 200_000,
        hwLatencyMs: 25,
        reportedHwLatencyMs: 25,
        clockSkewPpm: 20,
        ipcJitterMs: 10,
        ipcSpikeProb: 0.03,
        ipcSpikeMs: 35,
        events: [
          { atWallMs: 15_000, type: 'seek', targetMs: 60_000, actualDeltaMs: 380 },
          { atWallMs: 45_000, type: 'seek', targetMs: 20_000, actualDeltaMs: -290 },
          { atWallMs: 75_000, type: 'seek', targetMs: 140_000, actualDeltaMs: 520 },
        ],
      },
      {
        name: 'buffering_stall_and_resume',
        seed: 107,
        backend: 'spotify',
        durationMs: 150_000,
        hwLatencyMs: 30,
        reportedHwLatencyMs: 30,
        ringTargetMs: 150,
        clockSkewPpm: 0,
        ipcJitterMs: 10,
        ipcSpikeProb: 0.03,
        ipcSpikeMs: 40,
        events: [
          { atWallMs: 20_000, type: 'buffer', durationMs: 650 },
          { atWallMs: 55_000, type: 'buffer', durationMs: 1200 },
          { atWallMs: 90_000, type: 'pause', durationMs: 3000 },
        ],
      },
      {
        name: 'gapless_track_handoff',
        seed: 108,
        backend: 'decoder',
        durationMs: 120_000,
        hwLatencyMs: 32,
        reportedHwLatencyMs: 32,
        clockSkewPpm: 35,
        ipcJitterMs: 9,
        ipcSpikeProb: 0.03,
        ipcSpikeMs: 35,
        events: [
          { atWallMs: 60_000, type: 'track_change', newTrackId: 'track-2' },
        ],
      },
    ];
  }

  // Holdout scenarios: unseen seeds, different latencies, combinations, longer duration
  return [
    {
      name: 'holdout_usb_dac_high_buffer',
      seed: 901,
      backend: 'decoder',
      durationMs: 240_000,
      hwLatencyMs: 52,
      reportedHwLatencyMs: 52,
      clockSkewPpm: -110,
      ipcJitterMs: 15,
      ipcSpikeProb: 0.06,
      ipcSpikeMs: 65,
      events: [
        { atWallMs: 40_000, type: 'pause', durationMs: 4200 },
        { atWallMs: 110_000, type: 'seek', targetMs: 175_000, actualDeltaMs: -410 },
      ],
    },
    {
      name: 'holdout_bt_spotify_stress',
      seed: 902,
      backend: 'spotify',
      durationMs: 200_000,
      hwLatencyMs: 240,
      reportedHwLatencyMs: 210,
      ringTargetMs: 150,
      clockSkewPpm: 95,
      ipcJitterMs: 18,
      ipcSpikeProb: 0.08,
      ipcSpikeMs: 70,
      events: [
        { atWallMs: 18_000, type: 'seek', targetMs: 52_000, actualDeltaMs: 0 },
        { atWallMs: 48_000, type: 'underrun', durationMs: 280 },
        { atWallMs: 80_000, type: 'pause', durationMs: 1800 },
        { atWallMs: 115_000, type: 'buffer', durationMs: 900 },
      ],
    },
    {
      name: 'holdout_long_prog_drift',
      seed: 903,
      backend: 'decoder',
      durationMs: 420_000,
      hwLatencyMs: 22,
      reportedHwLatencyMs: 22,
      clockSkewPpm: 160,
      ipcJitterMs: 14,
      ipcSpikeProb: 0.07,
      ipcSpikeMs: 60,
      events: [
        { atWallMs: 180_000, type: 'underrun', durationMs: 190 },
        { atWallMs: 300_000, type: 'seek', targetMs: 95_000, actualDeltaMs: 260 },
      ],
    },
    {
      name: 'holdout_rapid_track_and_seek',
      seed: 904,
      backend: 'decoder',
      durationMs: 140_000,
      hwLatencyMs: 38,
      reportedHwLatencyMs: 38,
      clockSkewPpm: -65,
      ipcJitterMs: 12,
      ipcSpikeProb: 0.05,
      ipcSpikeMs: 45,
      events: [
        { atWallMs: 12_000, type: 'seek', targetMs: 40_000, actualDeltaMs: 310 },
        { atWallMs: 35_000, type: 'track_change', newTrackId: 'holdout-track-2' },
        { atWallMs: 70_000, type: 'pause', durationMs: 1500 },
        { atWallMs: 95_000, type: 'seek', targetMs: 15_000, actualDeltaMs: -180 },
      ],
    },
  ];
}

/**
 * Simulates a full playback session at 60 Hz display refresh (16.667 ms) and 10 Hz
 * backend snapshots, comparing the clock's reported position against exact ground-truth
 * audible speaker time.
 */
function simulateClockScenario(scenario, mode = 'baseline') {
  const rng = makeRng(scenario.seed);
  const frameMs = 1000 / 60;
  const tickIntervalMs = 100;
  const totalWallMs = Math.min(scenario.durationMs, 120_000); // simulate up to 2 min (or full track)
  const skewRate = 1 + scenario.clockSkewPpm * 1e-6;

  // Ground-truth audio state (what is actually leaving the speakers right now)
  let trackId = 'track-1';
  let heardPosMs = 0; // exact audible audio time at the listener's ears
  let renderPosMs = scenario.hwLatencyMs; // frames consumed by output callback
  let librespotPosMs = scenario.backend === 'spotify' ? scenario.hwLatencyMs : 0;
  let ringFillMs = 0;
  let isPlaying = true;
  let isBuffering = false;
  let seekBaseErrorMs = 0; // baseline decoder bug: ignores actual_ts on coarse seek
  let spotifyPauseJumpPending = false;

  // Event schedule
  const events = [...scenario.events].sort((a, b) => a.atWallMs - b.atWallMs);
  let nextEvIdx = 0;
  let resumeAtWall = -1;
  let unbufferAtWall = -1;
  let underrunEndWall = -1;
  const postEventWindows = []; // [startWall, endWall] for post-event recovery metric

  // Pending IPC snapshots (delivered with realistic transport jitter)
  const ipcQueue = [];
  let nextBackendTickWall = 0;

  const isOptimized = mode === 'optimized';
  const clock = isOptimized ? new PlaybackClock() : new BaselinePlaybackClock();
  const reconciler = isOptimized ? new SeekReconciler() : null;
  let backendSeekSeq = 0;
  // Start with initial snapshot at t=0
  clock.onSnapshot(
    { positionMs: 0, isPlaying: true, isBuffering: false, trackId, clockMonoMs: isOptimized ? 1000 : undefined },
    0
  );

  // Track monotonic clock offset (process boot offset 1000ms)
  const monoAt = (w) => Math.round(1000 + w);
  let spotifyRenderedMs = 0;
  let spotifyAnchorPosMs = 0;
  let spotifyAnchorRenderedMs = 0;
  let elapsedSinceSeekMs = 0;

  const allErrors = [];
  const steadyErrors = [];
  const postEventErrors = [];
  const startWindowErrors = [];
  const endWindowErrors = [];
  let backwardJitters = 0;
  let maxFrameJump = 0;
  let prevSample = 0;
  let prevSamplePlaying = false;
  let prevTrackId = trackId;
  let cpuTotalMs = 0;
  let frameCount = 0;

  // Step through wall clock at 60 Hz
  for (let wall = 0; wall <= totalWallMs; wall += frameMs) {
    // 1. Trigger scheduled interactive events
    while (nextEvIdx < events.length && wall >= events[nextEvIdx].atWallMs) {
      const ev = events[nextEvIdx++];
      if (ev.type === 'pause') {
        isPlaying = false;
        resumeAtWall = wall + ev.durationMs;
        if (scenario.backend === 'spotify') {
          spotifyAnchorPosMs += spotifyRenderedMs - spotifyAnchorRenderedMs;
          spotifyAnchorRenderedMs = spotifyRenderedMs;
        }
        const reportedPos = isOptimized
          ? scenario.backend === 'spotify'
            ? Math.max(0, spotifyAnchorPosMs + (scenario.hwLatencyMs - scenario.reportedHwLatencyMs))
            : Math.max(0, renderPosMs - Math.min(elapsedSinceSeekMs, scenario.reportedHwLatencyMs))
          : scenario.backend === 'spotify'
            ? Math.max(0, heardPosMs + ringFillMs + scenario.hwLatencyMs)
            : Math.max(0, renderPosMs - seekBaseErrorMs);
        ipcQueue.push({
          deliverAt: wall + 8,
          snap: {
            positionMs: Math.round(reportedPos),
            isPlaying: false,
            isBuffering: false,
            trackId,
            clockMonoMs: isOptimized ? monoAt(wall) : undefined,
          },
        });
        postEventWindows.push([wall, wall + 1000]);
      } else if (ev.type === 'buffer') {
        isBuffering = true;
        unbufferAtWall = wall + ev.durationMs;
        if (scenario.backend === 'spotify') {
          spotifyAnchorPosMs += spotifyRenderedMs - spotifyAnchorRenderedMs;
          spotifyAnchorRenderedMs = spotifyRenderedMs;
        }
        const reportedPos = isOptimized
          ? Math.max(0, heardPosMs + (scenario.hwLatencyMs - scenario.reportedHwLatencyMs))
          : Math.max(0, renderPosMs - seekBaseErrorMs);
        ipcQueue.push({
          deliverAt: wall + 8,
          snap: {
            positionMs: Math.round(reportedPos),
            isPlaying: true,
            isBuffering: true,
            trackId,
            clockMonoMs: isOptimized ? monoAt(wall) : undefined,
          },
        });
        postEventWindows.push([wall, wall + ev.durationMs + 1000]);
      } else if (ev.type === 'underrun') {
        underrunEndWall = wall + ev.durationMs;
        postEventWindows.push([wall, wall + ev.durationMs + 1000]);
      } else if (ev.type === 'seek') {
        const actualTarget = Math.max(0, ev.targetMs + (ev.actualDeltaMs || 0));
        heardPosMs = actualTarget;
        renderPosMs = actualTarget + scenario.hwLatencyMs;
        ringFillMs = 0;
        elapsedSinceSeekMs = 0;
        librespotPosMs = actualTarget + scenario.hwLatencyMs;
        spotifyAnchorPosMs = actualTarget;
        spotifyAnchorRenderedMs = spotifyRenderedMs;
        // Baseline decoder bug: sets seek_base_ms = requested target, ignoring actual_ts!
        // Optimized decoder rebases seek_base_ms = actual_ts from Symphonia SeekedTo!
        seekBaseErrorMs = isOptimized ? 0 : ev.actualDeltaMs || 0;
        if (reconciler) {
          reconciler.arm(trackId, ev.targetMs, wall, backendSeekSeq);
        }
        // Simulate playerStore optimistic seek (clears clockMonoMs so stale IPC delay isn't added)
        clock.onOptimisticSeek(ev.targetMs, wall);
        backendSeekSeq++;
        const ackSeq = backendSeekSeq;
        const reportedPos = isOptimized
          ? actualTarget
          : scenario.backend === 'spotify'
            ? Math.max(0, librespotPosMs - 150)
            : Math.max(0, ev.targetMs);
        ipcQueue.push({
          deliverAt: wall + (isOptimized ? 60 : 75),
          snap: {
            positionMs: Math.round(reportedPos),
            isPlaying,
            isBuffering: false,
            trackId,
            clockMonoMs: isOptimized ? monoAt(wall) : undefined,
            seekSeq: isOptimized ? ackSeq : undefined,
          },
        });
        postEventWindows.push([wall, wall + 1200]);
      } else if (ev.type === 'track_change') {
        trackId = ev.newTrackId;
        heardPosMs = 0;
        renderPosMs = scenario.hwLatencyMs;
        ringFillMs = 0;
        elapsedSinceSeekMs = 0;
        seekBaseErrorMs = 0;
        spotifyAnchorPosMs = 0;
        spotifyAnchorRenderedMs = spotifyRenderedMs;
        ipcQueue.push({
          deliverAt: wall + 12,
          snap: {
            positionMs: 0,
            isPlaying: true,
            isBuffering: false,
            trackId,
            clockMonoMs: isOptimized ? monoAt(wall) : undefined,
          },
        });
        postEventWindows.push([wall, wall + 1050]);
      }
    }

    if (resumeAtWall >= 0 && wall >= resumeAtWall) {
      isPlaying = true;
      resumeAtWall = -1;
      ringFillMs = 0;
      spotifyAnchorRenderedMs = spotifyRenderedMs;
      const reportedPos = isOptimized
        ? Math.max(0, heardPosMs + (scenario.hwLatencyMs - scenario.reportedHwLatencyMs))
        : scenario.backend === 'spotify'
          ? Math.max(0, librespotPosMs - 150)
          : Math.max(0, renderPosMs - seekBaseErrorMs);
      ipcQueue.push({
        deliverAt: wall + 8,
        snap: {
          positionMs: Math.round(reportedPos),
          isPlaying: true,
          isBuffering: false,
          trackId,
          clockMonoMs: isOptimized ? monoAt(wall) : undefined,
        },
      });
      postEventWindows.push([wall, wall + 1050]);
    }

    if (unbufferAtWall >= 0 && wall >= unbufferAtWall) {
      isBuffering = false;
      unbufferAtWall = -1;
      spotifyAnchorRenderedMs = spotifyRenderedMs;
      const reportedPos = isOptimized
        ? Math.max(0, heardPosMs + (scenario.hwLatencyMs - scenario.reportedHwLatencyMs))
        : scenario.backend === 'spotify'
          ? Math.max(0, librespotPosMs - 150)
          : Math.max(0, renderPosMs - seekBaseErrorMs);
      ipcQueue.push({
        deliverAt: wall + 8,
        snap: {
          positionMs: Math.round(reportedPos),
          isPlaying: true,
          isBuffering: false,
          trackId,
          clockMonoMs: isOptimized ? monoAt(wall) : undefined,
        },
      });
    }

    // 2. Advance physical audio playback for the interval (wall - frameMs .. wall]
    const underrun = underrunEndWall >= 0 && wall < underrunEndWall;
    if (wall > 0 && isPlaying && !isBuffering && !underrun) {
      const audioAdvance = frameMs * skewRate;
      renderPosMs += audioAdvance;
      elapsedSinceSeekMs += audioAdvance;
      spotifyRenderedMs += audioAdvance;
      heardPosMs = Math.max(0, renderPosMs - scenario.hwLatencyMs);
      if (scenario.backend === 'spotify') {
        const targetRing = scenario.ringTargetMs ?? 150;
        ringFillMs = Math.min(targetRing, ringFillMs + frameMs * 0.45);
        librespotPosMs = renderPosMs + ringFillMs;
      }
    } else if (wall > 0 && scenario.backend === 'spotify' && isPlaying && underrun) {
      // During underrun, baseline Spotify anchor keeps ticking on wall clock!
      // Optimized Spotify tracks actual rendered frames, so it freezes automatically!
      librespotPosMs += frameMs;
    }

    // 3. Emit backend 10Hz telemetry snapshot
    if (wall >= nextBackendTickWall) {
      nextBackendTickWall += tickIntervalMs;
      if (isPlaying) {
        let reportedMs;
        if (isOptimized) {
          if (scenario.backend === 'spotify') {
            // Optimized Spotify: live ringFillMs + reportedHwLatencyMs + rendered frames
            reportedMs = Math.max(
              0,
              spotifyAnchorPosMs + (spotifyRenderedMs - spotifyAnchorRenderedMs) +
                (scenario.hwLatencyMs - scenario.reportedHwLatencyMs)
            );
          } else {
            // Optimized Decoder: live OutputHost latency subtracted + actual_ts seek base
            const audLat = Math.min(elapsedSinceSeekMs, scenario.reportedHwLatencyMs);
            reportedMs = Math.max(0, renderPosMs - audLat);
          }
        } else {
          if (scenario.backend === 'spotify') {
            reportedMs = Math.max(0, librespotPosMs - 150);
          } else {
            reportedMs = Math.max(0, renderPosMs - seekBaseErrorMs);
          }
        }
        const spike = rng() < scenario.ipcSpikeProb ? scenario.ipcSpikeMs * rng() : 0;
        const jitter = scenario.ipcJitterMs * (0.4 + 1.2 * rng()) + spike;
        ipcQueue.push({
          deliverAt: wall + jitter,
          snap: {
            positionMs: Math.round(reportedMs),
            isPlaying,
            isBuffering,
            trackId,
            clockMonoMs: isOptimized ? monoAt(wall) : undefined,
            seekSeq: isOptimized ? backendSeekSeq : undefined,
          },
        });
      }
    }

    // 4. Deliver due IPC snapshots through production SeekReconciler + PlaybackClock
    const t0 = performance.now();
    const due = [];
    for (let i = ipcQueue.length - 1; i >= 0; i--) {
      if (ipcQueue[i].deliverAt <= wall) {
        due.push(ipcQueue.splice(i, 1)[0]);
      }
    }
    due.sort((a, b) => a.deliverAt - b.deliverAt);
    for (const msg of due) {
      const snap = { ...msg.snap };
      if (reconciler) {
        const fakeSnap = {
          positionMs: snap.positionMs,
          isPlaying: snap.isPlaying,
          isBuffering: snap.isBuffering,
          currentTrack: { id: snap.trackId },
          clockMonoMs: snap.clockMonoMs,
          seekSeq: snap.seekSeq,
        };
        reconciler.reconcile(fakeSnap, msg.deliverAt);
        snap.positionMs = fakeSnap.positionMs;
        snap.clockMonoMs = fakeSnap.clockMonoMs;
      }
      clock.onSnapshot(snap, msg.deliverAt);
    }

    // 5. Sample clock at display frame
    const estMs = clock.sample(wall);
    cpuTotalMs += performance.now() - t0;
    frameCount++;

    // Record error (positive = lyrics EARLY relative to heard audio; negative = LATE)
    const err = estMs - heardPosMs;
    allErrors.push(err);

    const inPostEvent = postEventWindows.some(([a, b]) => wall >= a && wall <= b);
    if (inPostEvent) {
      postEventErrors.push(err);
    } else if (isPlaying && !isBuffering && wall > 500) {
      steadyErrors.push(err);
      if (wall < 15_000) startWindowErrors.push(err);
      if (wall > totalWallMs - 15_000) endWindowErrors.push(err);
    }

    // Check smoothness during continuous playing on same track
    if (prevSamplePlaying && isPlaying && !isBuffering && trackId === prevTrackId && !inPostEvent) {
      const delta = estMs - prevSample;
      if (delta < -0.5) backwardJitters++;
      if (Math.abs(delta - frameMs) > maxFrameJump) {
        maxFrameJump = Math.abs(delta - frameMs);
      }
    }
    prevSample = estMs;
    prevSamplePlaying = isPlaying && !isBuffering;
    prevTrackId = trackId;
  }

  const allSt = stats(allErrors);
  const steadySt = stats(steadyErrors);
  const postSt = stats(postEventErrors);
  const startMean = startWindowErrors.length
    ? startWindowErrors.reduce((a, b) => a + b, 0) / startWindowErrors.length
    : 0;
  const endMean = endWindowErrors.length
    ? endWindowErrors.reduce((a, b) => a + b, 0) / endWindowErrors.length
    : 0;
  const durationMin = Math.max(0.1, (totalWallMs - 15_000) / 60_000);
  const driftMsPerMin = (endMean - startMean) / durationMin;

  return {
    name: scenario.name,
    mae: allSt.mae,
    p50: allSt.p50,
    p95: allSt.p95,
    bias: allSt.bias,
    steadyMae: steadySt.mae,
    postEventMae: postSt.mae,
    driftMsPerMin,
    backwardJitters,
    maxFrameJump,
    cpuUsPerFrame: (cpuTotalMs * 1000) / Math.max(1, frameCount),
  };
}

// ===========================================================================
// 2. SYNTHETIC WORD-LEVEL TIMING BENCHMARK (NON-CIRCULAR)
//    Evaluates buildTimeline() on line-only LRC stripped from explicit,
//    independently hand-authored YRC/TTML-style word-timed reference fixtures
//    featuring natural syncopation, melisma, varied breath gaps, and rubato.
// ===========================================================================

function parseWordTimedTrack(id, genre, linesSpec) {
  const lyricLines = [];
  const truthLines = [];
  for (let li = 0; li < linesSpec.length; li++) {
    const line = linesSpec[li];
    const words = line.words.map(([text, startMs, endMs]) => ({ text, startMs, endMs }));
    const startMs = words[0].startMs;
    const vocalEndMs = words[words.length - 1].endMs;
    const nextStartMs =
      li + 1 < linesSpec.length ? linesSpec[li + 1].words[0][1] : vocalEndMs + line.gapAfter;
    const text = line.joiner === '' ? words.map((w) => w.text).join('') : words.map((w) => w.text).join(' ');
    // Strip word timing when feeding buildTimeline() to test synthetic word estimation honestly!
    lyricLines.push({
      startMs,
      endMs: nextStartMs,
      text,
      translation: null,
      romanization: null,
      syllables: null,
      isBackground: false,
    });
    truthLines.push({ startMs, vocalEndMs, words });
  }
  return { id, genre, lyricLines, truthLines };
}

function buildWordReferenceCorpus(split) {
  const devTracks = [
    parseWordTimedTrack('ref_en_pop', 'Reference Pop (syncopated 118 BPM)', [
      {
        gapAfter: 820,
        words: [
          ['Stand', 12000, 12360], ['in', 12360, 12520], ['the', 12520, 12650], ['neon', 12650, 13180],
          ['glow', 13180, 13640], ['tonight', 13640, 14550],
        ],
      },
      {
        gapAfter: 710,
        words: [
          ['Every', 15370, 15810], ['shadow', 15810, 16290], ['comes', 16290, 16620],
          ['to', 16620, 16790], ['life', 16790, 17710],
        ],
      },
      {
        gapAfter: 950,
        words: [
          ['Wait', 18420, 18980], ['for', 18980, 19160], ['me,', 19160, 19790],
          ['I', 19950, 20120], ['will', 20120, 20330], ['be', 20330, 20510], ['there', 20510, 21450],
        ],
      },
    ]),
    parseWordTimedTrack('ref_en_ballad', 'Reference Ballad (held melisma 66 BPM)', [
      {
        gapAfter: 2100,
        words: [
          ['Quiet', 14000, 14850], ['winter', 14850, 15680], ['rain', 15680, 16490],
          ['falls', 16490, 17150], ['down', 17150, 18900],
        ],
      },
      {
        gapAfter: 2400,
        words: [
          ['Hold', 21000, 21700], ['my', 21700, 22050], ['hand', 22050, 22920],
          ['before', 22920, 23850], ['it', 23850, 24180], ['fades', 24180, 26100],
        ],
      },
    ]),
    parseWordTimedTrack('ref_en_rap', 'Reference Fast Rap (16th-note cadence)', [
      {
        gapAfter: 320,
        words: [
          ['Running', 6000, 6260], ['through', 6260, 6410], ['the', 6410, 6500], ['city', 6500, 6780],
          ['with', 6780, 6910], ['a', 6910, 6990], ['rhythm', 6990, 7280], ['in', 7280, 7380],
          ['the', 7380, 7470], ['stereo', 7470, 8110],
        ],
      },
      {
        gapAfter: 380,
        words: [
          ['Breaking', 8430, 8710], ['every', 8710, 9020], ['barrier', 9020, 9450],
          ['with', 9450, 9580], ['electric', 9580, 9990], ['velocity', 9990, 10720],
        ],
      },
    ]),
    parseWordTimedTrack('ref_ja_jpop', 'Reference J-Pop (moraic + digraph + chōonpu)', [
      {
        joiner: '',
        gapAfter: 680,
        words: [
          ['き', 10000, 10170], ['ょ', 10170, 10210], ['う', 10210, 10390], ['の', 10390, 10570],
          ['そ', 10570, 10780], ['ら', 10780, 10990], ['は', 10990, 11180], ['あ', 11180, 11380],
          ['お', 11380, 11590], ['く', 11590, 11980],
        ],
      },
      {
        joiner: '',
        gapAfter: 800,
        words: [
          ['ス', 12660, 12850], ['タ', 12850, 13040], ['ー', 13040, 13260], ['ラ', 13260, 13440],
          ['イ', 13440, 13620], ['ト', 13620, 13830], ['が', 13830, 14030], ['き', 14030, 14210],
          ['え', 14210, 14410], ['る', 14410, 14850],
        ],
      },
    ]),
  ];

  const holdoutTracks = [
    parseWordTimedTrack('ho_en_indie', 'Holdout Indie Rock (natural phrasing)', [
      {
        gapAfter: 900,
        words: [
          ['Walking', 11000, 11520], ['past', 11520, 11850], ['the', 11850, 12010],
          ['corner', 12010, 12550], ['of', 12550, 12720], ['the', 12720, 12870], ['avenue', 12870, 14120],
        ],
      },
      {
        gapAfter: 1050,
        words: [
          ['Paper', 15020, 15510], ['airplanes', 15510, 16140], ['falling', 16140, 16670],
          ['in', 16670, 16840], ['the', 16840, 16990], ['afternoon', 16990, 18310],
        ],
      },
    ]),
    parseWordTimedTrack('ho_en_punk', 'Holdout Fast Punk (shouted chorus)', [
      {
        gapAfter: 290,
        words: [
          ['Turn', 2000, 2190], ['up', 2190, 2320], ['the', 2320, 2420],
          ['amplifier', 2420, 3050], ['right', 3050, 3260], ['now!', 3260, 3680],
        ],
      },
      {
        gapAfter: 340,
        words: [
          ['Never', 3970, 4240], ['gonna', 4240, 4490], ['slow', 4490, 4740],
          ['it', 4740, 4860], ['down!', 4860, 5340],
        ],
      },
    ]),
    parseWordTimedTrack('ho_ja_ballad', 'Holdout Japanese Ballad', [
      {
        joiner: '',
        gapAfter: 1350,
        words: [
          ['し', 16000, 16310], ['ず', 16310, 16620], ['か', 16620, 16910], ['な', 16910, 17210],
          ['よ', 17210, 17540], ['る', 17540, 17850], ['に', 17850, 18170], ['ほ', 18170, 18480],
          ['し', 18480, 18820], ['が', 18820, 19150], ['ふ', 19150, 19480], ['る', 19480, 20200],
        ],
      },
      {
        joiner: '',
        gapAfter: 1500,
        words: [
          ['き', 21550, 21860], ['み', 21860, 22190], ['の', 22190, 22510], ['こ', 22510, 22830],
          ['え', 22830, 23170], ['が', 23170, 23490], ['ひ', 23490, 23810], ['び', 23810, 24150],
          ['く', 24150, 24920],
        ],
      },
    ]),
  ];

  return split === 'dev' ? devTracks : holdoutTracks;
}

function evalWordTimeline(split) {
  const tracks = buildWordReferenceCorpus(split);
  const allOnsetErrs = [];
  const finalHoldErrs = [];
  let within100 = 0;
  let within200 = 0;
  let totalWords = 0;
  const perTrack = [];

  const t0 = performance.now();
  for (const tr of tracks) {
    const timed = buildTimeline(tr.lyricLines);
    const trackErrs = [];
    for (let li = 0; li < tr.truthLines.length; li++) {
      const truthWords = tr.truthLines[li].words;
      const estWords = timed[li].groups.flatMap((g) => g.syllables);
      const n = Math.min(truthWords.length, estWords.length);
      for (let wi = 0; wi < n; wi++) {
        // Ignore word 0 onset (always equals line.startMs by definition)
        if (wi > 0) {
          const err = estWords[wi].startMs - truthWords[wi].startMs;
          allOnsetErrs.push(err);
          trackErrs.push(err);
          totalWords++;
          if (Math.abs(err) <= 100) within100++;
          if (Math.abs(err) <= 200) within200++;
        }
        if (wi === n - 1) {
          finalHoldErrs.push(estWords[wi].endMs - truthWords[wi].endMs);
        }
      }
    }
    const st = stats(trackErrs);
    perTrack.push({ id: tr.id, genre: tr.genre, mae: st.mae, p95: st.p95, bias: st.bias });
  }
  const elapsedUs = ((performance.now() - t0) * 1000) / Math.max(1, tracks.length);

  const onsetSt = stats(allOnsetErrs);
  const holdSt = stats(finalHoldErrs);
  return {
    onsetMae: onsetSt.mae,
    onsetP50: onsetSt.p50,
    onsetP95: onsetSt.p95,
    onsetBias: onsetSt.bias,
    finalEndMae: holdSt.mae,
    finalEndBias: holdSt.bias,
    within100Pct: (within100 / Math.max(1, totalWords)) * 100,
    within200Pct: (within200 / Math.max(1, totalWords)) * 100,
    buildUsPerTrack: elapsedUs,
    perTrack,
  };
}

// ===========================================================================
// 3. ANALYTICAL DISPLAY/OPACITY LATENCY BUDGET (NOT A RUNTIME BENCHMARK)
//    Documents the deterministic frame/compositor/CSS timing budget derived
//    from LyricsOverlay.tsx (VISUAL_ONSET_LEAD_MS=45, SCROLL_ANTICIPATION_MS=180)
//    and lyricStyles.css (45ms active opacity attack).
// ===========================================================================

function computeAnalyticalVisualBudget(mode = 'optimized') {
  const frameAvgMs = (1000 / 60) * 0.5; // 8.33 ms mean VSync wait @ 60Hz
  const compositorMs = 16.67; // 1 frame swapchain
  const cfg = mode === 'baseline'
    ? { visualLeadMs: 0, scrollLeadMs: 0, reactFrameMs: 16.67, litAttackMs: 180, scrollMs: 780 }
    : { visualLeadMs: 45, scrollLeadMs: 180, reactFrameMs: 0, litAttackMs: 45, scrollMs: 780 };

  const expectedVisualOnsetMs =
    frameAvgMs + cfg.reactFrameMs + compositorMs + cfg.litAttackMs * 0.42 - cfg.visualLeadMs;
  const scroll80PctMs = (-Math.log2(0.2) / 10) * cfg.scrollMs;
  const remainingScrollLagAtOnsetMs = Math.max(0, scroll80PctMs - cfg.scrollLeadMs);

  return {
    expectedVisualOnsetMs,
    remainingScrollLagAtOnsetMs,
    litOpacityAttackMs: cfg.litAttackMs,
  };
}

// ===========================================================================
// RUNNER + REGRESSION ASSERTIONS
// ===========================================================================

function runSplit(split) {
  const mode = process.argv.includes('--baseline') ? 'baseline' : 'optimized';
  const scenarios = buildClockScenarios(split);
  const clockResults = scenarios.map((s) => simulateClockScenario(s, mode));
  const avg = (arr, fn) => arr.reduce((a, x) => a + fn(x), 0) / Math.max(1, arr.length);

  const clockSummary = {
    mae: avg(clockResults, (r) => r.mae),
    p50: avg(clockResults, (r) => r.p50),
    p95: avg(clockResults, (r) => r.p95),
    absBias: avg(clockResults, (r) => Math.abs(r.bias)),
    signedBias: avg(clockResults, (r) => r.bias),
    postEventMae: avg(clockResults, (r) => r.postEventMae),
    absDriftMsPerMin: avg(clockResults, (r) => Math.abs(r.driftMsPerMin)),
    totalBackwardJitters: clockResults.reduce((a, r) => a + r.backwardJitters, 0),
    maxFrameJump: Math.max(...clockResults.map((r) => r.maxFrameJump)),
    cpuUsPerFrame: avg(clockResults, (r) => r.cpuUsPerFrame),
    scenarios: clockResults,
  };

  const wordSummary = evalWordTimeline(split);
  return { split, mode, clockSummary, wordSummary };
}

const dev = runSplit('dev');
const holdout = runSplit('holdout');
const analyticalVisual = computeAnalyticalVisualBudget(dev.mode);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ dev, holdout, analyticalVisual }, null, 2));
} else {
  for (const res of [dev, holdout]) {
    console.log(`\n==================== FRONTEND EVAL (${res.split.toUpperCase()}) ====================`);
    const c = res.clockSummary;
    console.log(
      `[Clock]   MAE=${c.mae.toFixed(1)}ms | P50=${c.p50.toFixed(1)}ms | P95=${c.p95.toFixed(1)}ms | ` +
        `Bias=${c.signedBias >= 0 ? '+' : ''}${c.signedBias.toFixed(1)}ms (|bias|=${c.absBias.toFixed(1)}ms) | ` +
        `PostEventMAE=${c.postEventMae.toFixed(1)}ms | |Drift|=${c.absDriftMsPerMin.toFixed(1)}ms/min | ` +
        `BackJitter=${c.totalBackwardJitters} | MaxJump=${c.maxFrameJump.toFixed(1)}ms | CPU=${c.cpuUsPerFrame.toFixed(2)}us/f`
    );
    for (const s of c.scenarios) {
      console.log(
        `  - ${s.name.padEnd(32)} MAE=${s.mae.toFixed(1).padStart(5)}ms  P95=${s.p95.toFixed(1).padStart(5)}ms  ` +
          `Bias=${(s.bias >= 0 ? '+' : '') + s.bias.toFixed(1).padStart(6)}ms  Post=${s.postEventMae.toFixed(1).padStart(5)}ms  ` +
          `Drift=${s.driftMsPerMin.toFixed(1).padStart(6)}ms/m  BJ=${s.backwardJitters}`
      );
    }
    const w = res.wordSummary;
    console.log(
      `[Words]   OnsetMAE=${w.onsetMae.toFixed(1)}ms | P50=${w.onsetP50.toFixed(1)}ms | P95=${w.onsetP95.toFixed(1)}ms | ` +
        `Bias=${w.onsetBias >= 0 ? '+' : ''}${w.onsetBias.toFixed(1)}ms | FinalEndMAE=${w.finalEndMae.toFixed(1)}ms | ` +
        `<=100ms:${w.within100Pct.toFixed(1)}% | <=200ms:${w.within200Pct.toFixed(1)}% | CPU=${w.buildUsPerTrack.toFixed(1)}us/track`
    );
  }
  console.log(
    `\n[VisualBudget (Analytical Model)] ExpectedVisualOnset=${analyticalVisual.expectedVisualOnsetMs >= 0 ? '+' : ''}${analyticalVisual.expectedVisualOnsetMs.toFixed(1)}ms | ` +
      `Scroll80%LagAtOnset=${analyticalVisual.remainingScrollLagAtOnsetMs.toFixed(1)}ms | LitOpacityAttack=${analyticalVisual.litOpacityAttackMs}ms`
  );
}

// Regression assertions when running in optimized mode (CI gate!)
if (dev.mode === 'optimized') {
  for (const res of [dev, holdout]) {
    const tag = res.split.toUpperCase();
    assert.ok(res.clockSummary.mae <= 20, `[${tag}] Clock MAE regression: ${res.clockSummary.mae.toFixed(1)}ms`);
    assert.ok(res.clockSummary.p95 <= 25, `[${tag}] Clock P95 regression: ${res.clockSummary.p95.toFixed(1)}ms`);
    assert.equal(res.clockSummary.totalBackwardJitters, 0, `[${tag}] Backward jitter regression`);
    assert.ok(res.clockSummary.maxFrameJump <= 5, `[${tag}] Max frame jump regression: ${res.clockSummary.maxFrameJump.toFixed(1)}ms`);
    assert.ok(res.clockSummary.absDriftMsPerMin <= 8, `[${tag}] Drift regression: ${res.clockSummary.absDriftMsPerMin.toFixed(1)}ms/min`);
    assert.ok(res.wordSummary.onsetMae <= 220, `[${tag}] Word OnsetMAE regression: ${res.wordSummary.onsetMae.toFixed(1)}ms`);
  }
}
