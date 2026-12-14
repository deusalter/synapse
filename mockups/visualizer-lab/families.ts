import {
  FLUID_DIV_FRAG,
  FLUID_DYE_FRAG,
  FLUID_GRADSUB_FRAG,
  FLUID_INIT_FRAG,
  FLUID_PRESSURE_FRAG,
  FLUID_RENDER_FRAG,
  FLUID_VEL_FRAG,
} from '../../src/visualizer/shaders/synapticFluid';
import { HORIZON_FRAG } from '../../src/visualizer/shaders/eventHorizon';
import { RIDGE_HISTORY_FRAG, RIDGE_RENDER_FRAG } from '../../src/visualizer/shaders/pulsarRidge';
import { KNOT_FEEDBACK_FRAG, KNOT_POINTS_FRAG, KNOT_RENDER_FRAG } from './shaders/phosphorKnot';
import { GATE_FRAG } from '../../src/visualizer/shaders/gateRun';
import { CHLADNI_RENDER_FRAG, CHLADNI_SIM_FRAG } from './shaders/chladniPlate';
import { RELIEF_FRAG } from '../../src/visualizer/shaders/coverRelief';

export interface RT {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}
export interface PingPong {
  read: RT;
  write: RT;
}

export interface TargetSpec {
  /** Fraction of the canvas, capped at `max` (the engine's computeScaledSize). */
  ratio?: number;
  max?: [number, number];
  fixed?: [number, number];
  pingpong?: boolean;
  wrap?: 'clamp' | 'repeat';
  filter?: 'linear' | 'nearest';
}

/** The same verbs Engine.renderFamily uses, so a family ports across line for line. */
export interface PassRunner {
  t: Record<string, RT | PingPong>;
  art: WebGLTexture;
  /** 0 = the track has no cover, 1 = cover loaded */
  artPresence: number;
  low: boolean;
  use(program: string): void;
  bind(unit: number, tex: WebGLTexture | null): void;
  set1f(name: string, value: number): void;
  set2f(name: string, x: number, y: number): void;
  draw(target: RT): void;
  /** One ping-pong pass: read on unit 0 -> write, then swap. */
  step(target: PingPong): void;
}

export interface FamilyDef {
  id: string;
  name: string;
  kicker: string;
  pitch: string;
  /** [audio cue, what it does] */
  reacts: [string, string][];
  /** The existing family kept as the reference. */
  reference?: boolean;
  programs: Record<string, [frag: string, samplers: string[]]>;
  targets: Record<string, TargetSpec>;
  render(r: PassRunner, out: RT, first: boolean): void;
}

const pp = (r: PassRunner, name: string) => r.t[name] as PingPong;
const rt = (r: PassRunner, name: string) => r.t[name] as RT;

const fluid: FamilyDef = {
  id: 'fluid',
  name: 'Synaptic Fluid',
  kicker: 'reference',
  reference: true,
  pitch: 'The one that already works, here as the bar the others have to clear.',
  reacts: [
    ['kick', 'vortex jet and shock puff'],
    ['snare', 'counter jet, vorticity'],
    ['hats', 'third ink plate'],
  ],
  programs: {
    init: [FLUID_INIT_FRAG, []],
    vel: [FLUID_VEL_FRAG, ['u_velTex']],
    div: [FLUID_DIV_FRAG, ['u_velTex']],
    pressure: [FLUID_PRESSURE_FRAG, ['u_pressureTex', 'u_divTex']],
    gradSub: [FLUID_GRADSUB_FRAG, ['u_velTex', 'u_pressureTex']],
    dye: [FLUID_DYE_FRAG, ['u_dyeTex', 'u_velTex']],
    render: [FLUID_RENDER_FRAG, ['u_dyeTex', 'u_velTex']],
  },
  targets: {
    vel: { ratio: 0.22, max: [224, 126], pingpong: true },
    pressure: { ratio: 0.22, max: [224, 126], pingpong: true },
    div: { ratio: 0.22, max: [224, 126] },
    dye: { ratio: 0.5, max: [768, 432], pingpong: true },
  },
  render(r, out, first) {
    const vel = pp(r, 'vel');
    const pressure = pp(r, 'pressure');
    const div = rt(r, 'div');
    const dye = pp(r, 'dye');
    if (first) {
      r.use('init');
      r.draw(dye.read);
    }
    r.use('vel');
    r.step(vel);
    r.use('div');
    r.bind(0, vel.read.tex);
    r.draw(div);
    r.use('pressure');
    r.bind(1, div.tex);
    for (let i = 0; i < (r.low ? 3 : 6); i++) r.step(pressure);
    r.use('gradSub');
    r.bind(1, pressure.read.tex);
    r.step(vel);
    r.use('dye');
    r.bind(1, vel.read.tex);
    r.step(dye);
    r.use('render');
    r.bind(0, dye.read.tex);
    r.draw(out);
  },
};

const horizon: FamilyDef = {
  id: 'horizon',
  name: 'Event Horizon',
  kicker: 'lensed accretion disk',
  pitch:
    'A black hole whose disk is the spectrum. Real light bending, so the far side of the disk arcs over the shadow.',
  reacts: [
    ['spectrum', 'disk brightness by radius, bass inside'],
    ['beat', 'shock ring travels out through the disk'],
    ['kick', 'photon ring flash, camera punch'],
    ['energy', 'polar jets ignite on the drop'],
    ['hats', 'lensed stars twinkle'],
  ],
  programs: { main: [HORIZON_FRAG, []] },
  targets: {},
  render(r, out) {
    r.use('main');
    r.draw(out);
  },
};

const ridge: FamilyDef = {
  id: 'ridge',
  name: 'Pulsar Ridge',
  kicker: 'spectrum mountain range',
  pitch:
    'The last two seconds of the song as a range of ridgelines. The front ridge is live; copies peel off and march to the horizon.',
  reacts: [
    ['spectrum', 'the front ridge, bass at the summit'],
    ['kick', 'a lit ridge that travels away from you'],
    ['beat', 'ring leaves the sun'],
    ['sub', 'the sun swells'],
    ['hats', 'stars'],
  ],
  programs: {
    history: [RIDGE_HISTORY_FRAG, ['u_prevHist']],
    render: [RIDGE_RENDER_FRAG, ['u_hist']],
  },
  targets: { hist: { fixed: [64, 128], pingpong: true } },
  render(r, out) {
    const hist = pp(r, 'hist');
    r.use('history');
    r.step(hist);
    r.use('render');
    r.bind(0, hist.read.tex);
    r.draw(out);
  },
};

const knot: FamilyDef = {
  id: 'knot',
  name: 'Phosphor Knot',
  kicker: 'vector-scope sculpture',
  pitch:
    'A scope beam chasing its tail around a torus knot that the music bends. The winding never closes, so the figure keeps precessing.',
  reacts: [
    ['kick', 'the ring swells, its afterglow blows outward'],
    ['bass', 'tube thickness'],
    ['mids / air', 'slow and fast ripples on the curve'],
    ['snare', 'the winding snaps forward'],
    ['sustain', 'longer persistence'],
  ],
  programs: {
    points: [KNOT_POINTS_FRAG, []],
    feedback: [KNOT_FEEDBACK_FRAG, ['u_prev', 'u_points']],
    render: [KNOT_RENDER_FRAG, ['u_trail']],
  },
  targets: {
    points: { fixed: [192, 1], filter: 'nearest' },
    trail: { ratio: 0.5, max: [960, 540], pingpong: true },
  },
  render(r, out) {
    const trail = pp(r, 'trail');
    const points = rt(r, 'points');
    r.use('points');
    r.draw(points);
    r.use('feedback');
    r.bind(1, points.tex);
    r.step(trail);
    r.use('render');
    r.bind(0, trail.read.tex);
    r.draw(out);
  },
};

const gate: FamilyDef = {
  id: 'gate',
  name: 'Gate Run',
  kicker: 'beat-locked corridor',
  pitch:
    'A twisting corridor flown at exactly one gate per beat, so a gate passes the lens on every beat and the big one on every downbeat.',
  reacts: [
    ['beat', 'a gate passes; packets on the rails arrive'],
    ['bar', 'the oversized gate'],
    ['kick', 'near gates flash, lens punches'],
    ['spectrum', 'crown on every gate, wall dashes'],
    ['hats', 'speed streaks'],
  ],
  programs: { main: [GATE_FRAG, []] },
  targets: {},
  render(r, out) {
    r.use('main');
    r.draw(out);
  },
};

const chladni: FamilyDef = {
  id: 'chladni',
  name: 'Chladni Plate',
  kicker: 'sand on a vibrating plate',
  pitch:
    'Sound made visible the old way. Six plate modes, one per band; sand is shaken off what moves and settles on the lines that stay still.',
  reacts: [
    ['tonal mix', 'which figure the sand draws'],
    ['kick', 'the plate jumps, sand leaves the rim'],
    ['loudness', 'how fast the sand re-forms'],
    ['onsets', 'the moving zones glow'],
  ],
  programs: {
    sim: [CHLADNI_SIM_FRAG, ['u_prevSand']],
    render: [CHLADNI_RENDER_FRAG, ['u_sand']],
  },
  targets: { sand: { ratio: 0.5, max: [720, 405], pingpong: true } },
  render(r, out) {
    const sand = pp(r, 'sand');
    r.use('sim');
    r.step(sand);
    r.use('render');
    r.bind(0, sand.read.tex);
    r.draw(out);
  },
};

const relief: FamilyDef = {
  id: 'relief',
  name: 'Cover Relief',
  kicker: 'the album cover, engraved',
  pitch:
    'The playing cover cut into scanlines and laid back in space. Silent, it is an engraving; playing, it stands up into a landscape of itself.',
  reacts: [
    ['cover', 'line weight and height: every album differs'],
    ['spectrum', 'row lift, bass at the front edge'],
    ['beat', 'a ripple from the centre'],
    ['bar', 'a scan line sweeps front to back'],
  ],
  programs: { main: [RELIEF_FRAG, ['u_artTex', 'u_artPrevTex']] },
  targets: {},
  render(r, out) {
    r.use('main');
    r.set2f('u_art', r.artPresence, 1);
    r.bind(0, r.art);
    r.bind(1, r.art);
    r.draw(out);
  },
};

export const FAMILIES: FamilyDef[] = [fluid, horizon, ridge, knot, gate, chladni, relief];
