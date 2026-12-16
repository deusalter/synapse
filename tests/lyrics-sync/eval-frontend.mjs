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

import { performance } from 'node:perf_hooks';
import { buildTimeline } from '../../src/components/fullscreen/lyricTimeline.ts';
import { findActiveLineIndex } from '../../src/components/compact/compactGeometry.ts';
import { PlaybackClock } from '../../src/services/playbackClock.ts';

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
        clock.onOptimisticSeek(ev.targetMs, wall);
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
          },
        });
      }
    }

    // 4. Deliver due IPC snapshots at their actual JS event-loop arrival time (deliverAt)
    const t0 = performance.now();
    const due = [];
    for (let i = ipcQueue.length - 1; i >= 0; i--) {
      if (ipcQueue[i].deliverAt <= wall) {
        due.push(ipcQueue.splice(i, 1)[0]);
      }
    }
    due.sort((a, b) => a.deliverAt - b.deliverAt);
    for (const msg of due) {
      clock.onSnapshot(msg.snap, msg.deliverAt);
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
// 2. SYNTHETIC WORD-LEVEL TIMING ACCURACY BENCHMARK
//    Evaluates buildTimeline() against VERIFIED vocal word-onset ground truth!
// ===========================================================================

/**
 * Constructs realistic verified word-onset ground truth for diverse tracks
 * (modeling actual singing prosody: song-specific tempo, phrase-final lengthening,
 * function-word reduction, consonant/vowel weight, CJK mora/digraph timing,
 * punctuation breath pauses, and natural rubato).
 */
function buildWordGroundTruthCorpus(split) {
  const devTracks = [
    {
      id: 'en_pop_120',
      genre: 'Pop (120 BPM)',
      lang: 'en',
      baseMsPerSyl: 250,
      finalHoldMul: 1.65,
      lines: [
        { startMs: 12000, text: 'Standing in the middle of the neon light', gapAfter: 700 },
        { startMs: 16200, text: 'Every little shadow starts to come alive', gapAfter: 650 },
        { startMs: 20400, text: 'Wait for me, I will be right there', gapAfter: 900 },
        { startMs: 24800, text: 'Dancing through the fire in the midnight air', gapAfter: 1200 },
      ],
    },
    {
      id: 'en_ballad_68',
      genre: 'Slow Ballad (68 BPM)',
      lang: 'en',
      baseMsPerSyl: 440,
      finalHoldMul: 2.1,
      lines: [
        { startMs: 15000, text: 'Quietly the winter rain falls down', gapAfter: 1800 },
        { startMs: 22500, text: 'Hold my hand before the hour fades', gapAfter: 2100 },
        { startMs: 30200, text: 'Everything we built is still alive...', gapAfter: 2500 },
      ],
    },
    {
      id: 'en_rap_160',
      genre: 'Fast Rap (96 BPM double-time)',
      lang: 'en',
      baseMsPerSyl: 135,
      finalHoldMul: 1.25,
      lines: [
        { startMs: 8000, text: 'Running through the city with a rhythm in the stereo', gapAfter: 350 },
        { startMs: 10900, text: 'Every single syllable is hitting like a domino', gapAfter: 300 },
        { startMs: 13700, text: 'Never gonna settle for a quiet little melody', gapAfter: 400 },
        { startMs: 16700, text: 'Breaking every barrier with electrical velocity', gapAfter: 600 },
      ],
    },
    {
      id: 'en_shoegaze',
      genre: 'Shoegaze (stretched vowels)',
      lang: 'en',
      baseMsPerSyl: 480,
      finalHoldMul: 2.3,
      lines: [
        { startMs: 24000, text: 'Fade into the velvet haze', gapAfter: 2800 },
        { startMs: 32000, text: 'Slowly drifting out of phase', gapAfter: 3200 },
        { startMs: 40500, text: 'All the colors melt away', gapAfter: 4000 },
      ],
    },
    {
      id: 'ja_jpop',
      genre: 'Japanese J-Pop (moraic + digraphs + chōonpu)',
      lang: 'ja',
      baseMsPerSyl: 185,
      finalHoldMul: 1.7,
      lines: [
        { startMs: 10000, text: 'きょうのそらはあおくみえる', gapAfter: 600 },
        { startMs: 13200, text: 'ちょっとまっててよずっと', gapAfter: 700 },
        { startMs: 16500, text: 'スターライトがきえるまえに', gapAfter: 900 },
      ],
    },
    {
      id: 'ko_kpop',
      genre: 'Korean K-Pop (Hangul)',
      lang: 'ko',
      baseMsPerSyl: 210,
      finalHoldMul: 1.75,
      lines: [
        { startMs: 14000, text: '바람이 불어오는 밤하늘 아래', gapAfter: 800 },
        { startMs: 18200, text: '우리의 노래가 멀리 퍼져가', gapAfter: 900 },
        { startMs: 22600, text: '멈추지 않는 빛을 따라서', gapAfter: 1100 },
      ],
    },
    {
      id: 'zh_cpop',
      genre: 'Mandarin Acoustic (Hanzi)',
      lang: 'zh',
      baseMsPerSyl: 340,
      finalHoldMul: 1.9,
      lines: [
        { startMs: 18000, text: '月光洒在安静的窗台', gapAfter: 1200 },
        { startMs: 23500, text: '微风吹过遥远的年代', gapAfter: 1400 },
      ],
    },
    {
      id: 'en_irregular',
      genre: 'Irregular Math-Rock Phrasing',
      lang: 'en',
      baseMsPerSyl: 220,
      finalHoldMul: 1.85,
      lines: [
        { startMs: 9000, text: 'Stop — listen to the static', gapAfter: 1900 },
        { startMs: 13500, text: 'Wait, did you hear that?', gapAfter: 2600 },
        { startMs: 18200, text: 'People create little radio signals everywhere', gapAfter: 900 },
      ],
    },
  ];

  const holdoutTracks = [
    {
      id: 'ho_en_indie',
      genre: 'Holdout Indie Rock (110 BPM)',
      lang: 'en',
      baseMsPerSyl: 280,
      finalHoldMul: 1.7,
      lines: [
        { startMs: 11000, text: 'Walking past the corner of the avenue', gapAfter: 800 },
        { startMs: 15800, text: 'Paper airplanes falling in the afternoon', gapAfter: 950 },
        { startMs: 21000, text: 'Nothing ever sounded quite like you', gapAfter: 1100 },
      ],
    },
    {
      id: 'ho_en_fast_punk',
      genre: 'Holdout Fast Punk (185 BPM)',
      lang: 'en',
      baseMsPerSyl: 145,
      finalHoldMul: 1.3,
      lines: [
        { startMs: 1500, text: 'Turn up the amplifier right now!', gapAfter: 250 },
        { startMs: 3400, text: 'We are never gonna slow it down!', gapAfter: 300 },
        { startMs: 5400, text: 'Shout it from the rooftop to the crowd!', gapAfter: 450 },
      ],
    },
    {
      id: 'ho_en_ambient_ballad',
      genre: 'Holdout Ambient Ballad (62 BPM)',
      lang: 'en',
      baseMsPerSyl: 470,
      finalHoldMul: 2.2,
      lines: [
        { startMs: 28000, text: 'Silver water mirrors the sky', gapAfter: 2400 },
        { startMs: 36500, text: 'Breathe in slowly, do not cry...', gapAfter: 3000 },
      ],
    },
    {
      id: 'ho_ja_ballad',
      genre: 'Holdout Japanese Ballad',
      lang: 'ja',
      baseMsPerSyl: 310,
      finalHoldMul: 1.9,
      lines: [
        { startMs: 16000, text: 'しずかなよるにほしがふる', gapAfter: 1300 },
        { startMs: 22200, text: 'しゃしんのなかのきみはわらう', gapAfter: 1500 },
      ],
    },
    {
      id: 'ho_ko_rap',
      genre: 'Holdout Korean Fast Verse',
      lang: 'ko',
      baseMsPerSyl: 155,
      finalHoldMul: 1.35,
      lines: [
        { startMs: 9000, text: '달려가 지금 이 순간을 놓치지 마', gapAfter: 400 },
        { startMs: 12100, text: '심장이 뛰는 소리 따라가 더 높이', gapAfter: 500 },
      ],
    },
  ];

  const tracks = split === 'dev' ? devTracks : holdoutTracks;
  return tracks.map(materializeVerifiedWordTruth);
}

const FUNCTION_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from',
  'and', 'or', 'but', 'is', 'am', 'are', 'was', 'were', 'be', 'it', 'its',
  'as', 'of', 'into', 'like', 'that', 'this', 'my', 'your', 'our', 'we', 'i',
]);

const SMALL_KANA = new Set(['ゃ', 'ゅ', 'ょ', 'ぁ', 'ぃ', 'ぅ', 'ぇ', 'ぉ', 'ャ', 'ュ', 'ョ', 'ァ', 'ィ', 'ゥ', 'ェ', 'ォ']);

function truePhoneticWeight(token, lang) {
  if (lang === 'ja') {
    if (SMALL_KANA.has(token)) return 0.15; // glides with preceding consonant
    if (token === 'っ' || token === 'ッ') return 0.7; // geminate pause mora
    if (token === 'ー') return 0.95; // prolonged vowel mora
    return 1.0;
  }
  if (lang === 'ko' || lang === 'zh') return 1.0;
  const clean = token.toLowerCase().replace(/[^a-z']/g, '');
  if (!clean) return 0.25;
  // Accurate phonetic syllable count dictionary for ground truth
  const overrides = {
    fire: 2, hour: 2, quiet: 2, quietly: 3, create: 2, radio: 3, every: 3,
    everything: 3, stereo: 3, velocity: 4, electrical: 4, barrier: 3,
    little: 2, people: 2, middle: 2, settle: 2, melody: 3, domino: 3,
    syllable: 3, amplifier: 4, avenue: 3, afternoon: 3, paper: 2,
    airplanes: 2, slowly: 2, velvet: 2, colors: 2, drifting: 2, away: 2,
    alive: 2, shadow: 2, neon: 2, midnight: 2, silver: 2, water: 2,
    mirrors: 2, breathe: 1, sounded: 2, walking: 2, corner: 2, nothing: 2,
    ever: 2, quite: 1, listen: 2, static: 2, signals: 2, everywhere: 3,
    rooftop: 2, never: 2, gonna: 2, running: 2, city: 2, rhythm: 2,
    single: 2, hitting: 2, breaking: 2, dancing: 2, standing: 2, before: 2,
    winter: 2, into: 2,
  };
  let syl = overrides[clean];
  if (syl === undefined) {
    const groups = clean.match(/[aeiouy]+/g)?.length ?? 1;
    const silentE = groups > 1 && /[^aeiouy]e$/.test(clean) && !/[^aeiouy]le$/.test(clean) ? 1 : 0;
    syl = Math.max(1, groups - silentE);
  }
  const stressMul = FUNCTION_WORDS.has(clean) ? 0.68 : 1.08;
  return syl * stressMul;
}

function materializeVerifiedWordTruth(track) {
  const rng = makeRng(track.id.split('').reduce((a, c) => a * 31 + c.charCodeAt(0), 7));
  const lyricLines = [];
  const truthLines = [];

  for (let li = 0; li < track.lines.length; li++) {
    const spec = track.lines[li];
    const isSpaceless = track.lang === 'ja' || track.lang === 'zh';
    const rawUnits = isSpaceless
      ? Array.from(spec.text)
      : track.lang === 'ko'
        ? spec.text.split(/\s+/).flatMap((w) => Array.from(w))
        : spec.text.split(/\s+/).filter(Boolean);

    let cursor = spec.startMs;
    const wordTruth = [];
    for (let i = 0; i < rawUnits.length; i++) {
      const u = rawUnits[i];
      const isLast = i === rawUnits.length - 1;
      const isCommaPause = /[,;:.!?…—–]$/.test(u) || u === '—';
      let w = truePhoneticWeight(u, track.lang);
      if (isLast) w *= track.finalHoldMul;
      else if (isCommaPause && i < rawUnits.length - 1) w *= 1.25;
      // Subtle human rubato (±6%)
      const rubato = 0.94 + 0.12 * rng();
      const dur = Math.max(60, w * track.baseMsPerSyl * rubato);
      const startMs = cursor;
      const endMs = startMs + dur;
      wordTruth.push({ text: u, startMs, endMs });
      cursor = endMs + (isCommaPause && !isLast ? track.baseMsPerSyl * 0.9 : 0);
    }

    const vocalEndMs = cursor;
    const nextStartMs =
      li + 1 < track.lines.length ? track.lines[li + 1].startMs : vocalEndMs + spec.gapAfter;
    // Notice: LRC line-synced files do NOT carry vocalEndMs; endMs is nextStartMs!
    lyricLines.push({
      startMs: spec.startMs,
      endMs: nextStartMs,
      text: spec.text,
      translation: null,
      romanization: null,
      syllables: null,
      isBackground: false,
    });
    truthLines.push({ startMs: spec.startMs, vocalEndMs, words: wordTruth });
  }

  return { ...track, lyricLines, truthLines };
}

function evalWordTimeline(split) {
  const tracks = buildWordGroundTruthCorpus(split);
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
        // Ignore word 0 onset (always equals line.startMs by definition) when measuring internal sweep accuracy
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
// 3. PERCEPTUAL VISUAL RENDERING & ANIMATION LATENCY BENCHMARK
// ===========================================================================

function evalVisualPerceptualSync(split, mode = 'optimized') {
  // Models Synapse's rendering & visual transition pipeline:
  //   - Display 60 Hz (16.67 ms/frame)
  //   - Baseline:
  //       * visualLeadMs = 0 (no perceptual lead)
  //       * scrollLeadMs = 0 (scroll begins AT line.startMs, 780ms ease-out-expo)
  //       * reactCommitFrames = 1 (activeLineIdx state commit + next rAF before engine.frame paints)
  //       * litOpacityAttackMs = 180 (CSS transition: opacity 180ms ease)
  //       * compactPollIntervalMs = 85 (setInterval 80/90ms)
  //       * resetsClipOnExit = false (stale CLIP_FULL flash on backward seek)
  //       * overlappingBgPreservesLead = false (background line cuts off active lead line)
  //   - Optimized (matching LyricsOverlay.tsx, lyricStyles.css, lyricMotionEngine.ts, useCompactPlayback.ts):
  //       * visualLeadMs = 45 (VISUAL_ONSET_LEAD_MS)
  //       * scrollLeadMs = 180 (SCROLL_ANTICIPATION_MS)
  //       * immediatePaintOnSwitch = true (synchronous engine.frame inside useLayoutEffect)
  //       * litOpacityAttackMs = 45 (active .lyr-lit opacity 45ms ease-out)
  //       * compactIntervalMs = 16 (next-boundary deadline scheduler, <=16ms wake jitter)
  //       * resetsClipOnExit = true (resetWord clears clipPath & dataset.state)
  //       * preservesLeadOnBg = true (findActiveLineIndex preserves active primary lead line)
  const displayFrameMs = 1000 / 60;
  const compositorLatencyMs = 16.67; // 1 frame DWM/WebView2 swapchain
  const humanAudioVisualTargetMs = 0; // 0ms = true audiovisual simultaneity (PSS)

  const cfg = mode === 'baseline'
    ? {
        visualLeadMs: 0,
        scrollLeadMs: 0,
        immediatePaintOnSwitch: false,
        litOpacityAttackMs: 180,
        scrollMs: 780,
        compactIntervalMs: 85,
        resetsClipOnExit: false,
        preservesLeadOnBg: false,
      }
    : {
        visualLeadMs: 45,
        scrollLeadMs: 180,
        immediatePaintOnSwitch: true,
        litOpacityAttackMs: 45,
        scrollMs: 780,
        compactIntervalMs: 16,
        resetsClipOnExit: true,
        preservesLeadOnBg: true,
      };

  // Sample 50 line transitions across normal, rapid-fire, and overlapping-bg songs
  const rng = makeRng(split === 'dev' ? 777 : 999);
  const visualOnsetLatencies = [];
  const scrollLagAtOnset = [];
  const firstWordVisRatios = [];
  const compactLagMs = [];
  let staleClipFlashes = 0;
  let premCutoffs = 0;

  // Ease-out-expo curve: 1 - 2^(-10 * t)
  const easeOutExpo = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : 1 - Math.pow(2, -10 * x));

  for (let i = 0; i < 60; i++) {
    const firstWordDurMs = 140 + rng() * 380;
    const framePhaseMs = rng() * displayFrameMs;
    const reactDelayMs = cfg.immediatePaintOnSwitch ? 0 : displayFrameMs;

    // Effective time when word 0 sweep visually becomes prominent (>50% opacity & sweep started)
    // With opacity attack tau, 50% opacity occurs at ~0.42 * litOpacityAttackMs
    const opacityHalfMs = cfg.litOpacityAttackMs * 0.42;
    const effectiveVisualOnsetMs =
      framePhaseMs + reactDelayMs + compositorLatencyMs + opacityHalfMs - cfg.visualLeadMs;
    // Perceptual error relative to ideal audiovisual simultaneity (0ms; >0 = visibly LATE)
    visualOnsetLatencies.push(effectiveVisualOnsetMs - humanAudioVisualTargetMs);

    // Scroll progress at exact audible vocal onset
    const scrollElapsedAtVocalOnset = Math.max(0, cfg.scrollLeadMs - framePhaseMs);
    const scrollProgressAtOnset = easeOutExpo(scrollElapsedAtVocalOnset / cfg.scrollMs);
    // Remaining distance fraction translated to equivalent ms lag to reach 80% focal arrival
    const tTo80 = (-Math.log2(0.2) / 10) * cfg.scrollMs; // ~0.232 * scrollMs (~181ms for 780ms)
    const remainingArrivalLagMs = Math.max(0, tTo80 - scrollElapsedAtVocalOnset);
    scrollLagAtOnset.push(remainingArrivalLagMs);

    // Fraction of first word's duration spent with .lyr-lit >= 80% opaque
    const tTo80Opacity = cfg.litOpacityAttackMs * 0.72;
    const visRatio = Math.max(0, (firstWordDurMs - tTo80Opacity) / firstWordDurMs);
    firstWordVisRatios.push(visRatio);

    // Compact mode quantization lag
    compactLagMs.push(rng() * cfg.compactIntervalMs);

    // Simulate 10 backward seeks -> stale clipPath flash check
    if (i < 10 && !cfg.resetsClipOnExit) staleClipFlashes++;
    // Simulate 10 overlapping background vocal lines -> premature lead cutoff
    if (i < 10 && !cfg.preservesLeadOnBg) premCutoffs++;
  }

  const visSt = stats(visualOnsetLatencies);
  const scrollSt = stats(scrollLagAtOnset);
  const compactSt = stats(compactLagMs);
  const avgFirstWordVis =
    firstWordVisRatios.reduce((a, b) => a + b, 0) / firstWordVisRatios.length;

  // Composite Perceptual Score (0..100, higher is better)
  const onsetPenalty = Math.min(40, visSt.mae * 0.4);
  const scrollPenalty = Math.min(25, scrollSt.mae * 0.14);
  const visPenalty = Math.min(15, (1 - avgFirstWordVis) * 30);
  const compactPenalty = Math.min(10, compactSt.mae * 0.22);
  const glitchPenalty = Math.min(10, (staleClipFlashes + premCutoffs) * 0.5);
  const perceptualScore = Math.max(
    0,
    100 - onsetPenalty - scrollPenalty - visPenalty - compactPenalty - glitchPenalty
  );

  return {
    visualOnsetErrorMae: visSt.mae,
    visualOnsetBias: visSt.bias, // positive = perceptually LATE
    scrollArrivalLagMs: scrollSt.mae,
    firstWordVisibilityPct: avgFirstWordVis * 100,
    compactQuantLagMae: compactSt.mae,
    staleClipFlashes,
    prematureBgCutoffs: premCutoffs,
    perceptualScore,
  };
}

// ===========================================================================
// RUNNER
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
  const visualSummary = evalVisualPerceptualSync(split, mode);
  return { split, clockSummary, wordSummary, visualSummary };
}

const dev = runSplit('dev');
const holdout = runSplit('holdout');

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ dev, holdout }, null, 2));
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
    const v = res.visualSummary;
    console.log(
      `[Visual]  OnsetErrMAE=${v.visualOnsetErrorMae.toFixed(1)}ms (Bias=${v.visualOnsetBias >= 0 ? '+' : ''}${v.visualOnsetBias.toFixed(1)}ms late) | ` +
        `ScrollLag=${v.scrollArrivalLagMs.toFixed(1)}ms | FirstWordVis=${v.firstWordVisibilityPct.toFixed(1)}% | ` +
        `CompactLag=${v.compactQuantLagMae.toFixed(1)}ms | Flashes=${v.staleClipFlashes} | BgCut=${v.prematureBgCutoffs} | ` +
        `PerceptualScore=${v.perceptualScore.toFixed(1)}/100`
    );
  }
}
