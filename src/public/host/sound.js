import { onLanguageChange, t } from '/shared/i18n.js';

// All sound of the host screen: music (CC0 files in audio/, see CREDITS.md) and effects made with
// Web Audio. The phones stay silent. Browsers only allow sound after a click or key press on the
// page, so everything waits for that, and the button in the corner says so until then.

const STORAGE_KEY = 'gyrocade:sound';
// Changing tracks: the old one fades out, and the new one comes in once it is mostly gone, so two
// songs in different keys never play against each other at full volume.
const FADE_OUT = 1.6; // seconds
const FADE_IN = 1.8;
const FADE_GAP = 0.9; // the new track starts this long after the old one began to fade
const TRACK_END = 3; // seconds before the end of a file when the next one takes over
const MUSIC_LEVEL = 0.5; // full slider; keeps the music behind the effects
// One playlist per place, played in random order. `level` evens out how loud the files are.
const PLAYLISTS = {
  lobby: [
    { file: 'calm-ambient-1', level: 1.5 },
    { file: 'ganymede', level: 0.6 },
    { file: 'vintage-menu', level: 1.05 },
  ],
  vote: [{ file: 'get-ready', level: 1 }],
  race: [
    { file: 'space-city', level: 0.75 },
    { file: 'lost-in-the-snow-wave', level: 0.95 },
    { file: 'midnight-drive', level: 0.85 },
  ],
  knockout: [
    { file: 'black-diamond', level: 0.9 },
    { file: 'final-hour', level: 1 },
    { file: 'space-bass', level: 0.8 },
  ],
  winner: [{ file: 'racing-result', level: 0.8 }],
};
export const FINALE_TEMPO = 1.15; // how much faster the music gets when a game is about to end

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
// Fades follow a cosine: they start and end gently, without an audible edge.
const FADE_CURVE = Float32Array.from({ length: 128 }, (_, i) => (1 - Math.cos((i / 127) * Math.PI)) / 2);

export function createSound(root) {
  const settings = readSettings();
  let context = null;
  let output = null; // { master, music, effects } gain nodes
  let place = null; // playlist that should be playing
  let current = null; // { place, track, element, fadeOut }
  let quietAt = 0; // when the last track has faded enough for the next one
  const lastTrack = new Map(); // place -> track played last there

  // --- Audio graph ----------------------------------------------------------------

  function build() {
    const Context = window.AudioContext ?? window.webkitAudioContext;
    if (!Context) return;
    context = new Context();
    const limiter = context.createDynamicsCompressor(); // eight players at once must not clip
    limiter.threshold.value = -10;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.002;
    limiter.connect(context.destination);
    const gain = (target) => {
      const node = context.createGain();
      node.connect(target);
      return node;
    };
    const master = gain(limiter);
    output = { master, music: gain(master), effects: gain(master) };

    applySettings();
    context.addEventListener('statechange', () => {
      render();
      if (context.state === 'running') startMusic();
    });
  }

  const running = () => context?.state === 'running';

  function unlock() {
    if (context && !running()) context.resume().catch(() => {});
  }
  for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, unlock, { capture: true });

  function applySettings() {
    if (!output) return;
    const now = context.currentTime;
    output.master.gain.setTargetAtTime(settings.muted ? 0 : 1, now, 0.02);
    output.music.gain.setTargetAtTime(settings.music ** 2 * MUSIC_LEVEL, now, 0.02);
    output.effects.gain.setTargetAtTime(settings.effects ** 2, now, 0.02);
  }

  // --- Music ------------------------------------------------------------------------

  // Changes to another playlist. fresh: a new game also gets a new track on the same playlist.
  function music(name, { fresh = false } = {}) {
    if (fresh && place === name && current) endTrack();
    place = name;
    if (running()) startMusic();
  }

  function startMusic() {
    if (current?.place === place) return;
    endTrack();
    const list = PLAYLISTS[place];
    if (!list) return;
    const choices = list.length > 1 ? list.filter((track) => track !== lastTrack.get(place)) : list;
    const track = choices[Math.floor(Math.random() * choices.length)];
    lastTrack.set(place, track);

    const element = new Audio(`/host/audio/${track.file}.m4a`);
    element.preload = 'auto';
    element.preservesPitch = true; // faster in the finale, but not higher
    // two gains in a row, so a fade out can start in the middle of the fade in without a jump
    const fadeIn = context.createGain();
    const fadeOut = context.createGain();
    fadeIn.gain.value = 0;
    context.createMediaElementSource(element).connect(fadeIn).connect(fadeOut).connect(output.music);
    const playing = { place, track, element, fadeOut };
    current = playing;

    // The next track (or the same one again, if it is the only one) takes over before the file ends.
    const next = () => {
      if (current !== playing) return;
      endTrack();
      startMusic();
    };
    element.addEventListener('timeupdate', () => {
      if (element.duration - element.currentTime < TRACK_END) next();
    });
    element.addEventListener('ended', next);

    const wait = Math.max(0, quietAt - context.currentTime);
    setTimeout(async () => {
      if (current !== playing) return; // changed again meanwhile
      try {
        await element.play();
      } catch {
        return; // file missing or blocked: the game goes on without music
      }
      // only now there is something to hear: fading earlier would swallow the start and then jump in
      fadeIn.gain.setValueCurveAtTime(FADE_CURVE.map((v) => v * track.level), context.currentTime, FADE_IN);
    }, wait * 1000);
  }

  function endTrack() {
    if (current) stopTrack(current);
    current = null;
  }

  // 1 = normal speed. A new track always starts at normal speed.
  function tempo(rate) {
    if (current) current.element.playbackRate = rate;
  }

  function stopTrack({ element, fadeOut }) {
    if (!element.paused) {
      fadeOut.gain.setValueCurveAtTime(FADE_CURVE.map((v) => 1 - v), context.currentTime, FADE_OUT);
      quietAt = context.currentTime + FADE_GAP;
    }
    setTimeout(() => {
      element.pause();
      element.removeAttribute('src'); // lets the browser drop the decoded file
      element.load();
      fadeOut.disconnect();
    }, FADE_OUT * 1000 + 100);
  }

  // --- Controls -----------------------------------------------------------------------------

  const els = {
    mute: root.querySelector('.sound-mute'),
    music: root.querySelector('[data-volume="music"]'),
    effects: root.querySelector('[data-volume="effects"]'),
    blocked: root.querySelector('.sound-blocked'),
  };

  function render() {
    root.classList.toggle('muted', settings.muted);
    els.mute.title = t(settings.muted ? 'sound.unmute' : 'sound.mute');
    els.mute.setAttribute('aria-label', els.mute.title);
    els.blocked.hidden = !context || running() || settings.muted;
    for (const kind of ['music', 'effects']) els[kind].value = Math.round(settings[kind] * 100);
  }

  function change(values) {
    Object.assign(settings, values);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // storage blocked: works until the page is closed
    }
    applySettings();
    render();
  }

  const toggleMute = () => change({ muted: !settings.muted });
  els.mute.addEventListener('click', () => {
    toggleMute();
    els.mute.blur(); // Space and Enter belong to the game
  });
  for (const kind of ['music', 'effects']) {
    els[kind].addEventListener('input', () => change({ [kind]: els[kind].value / 100, muted: false }));
  }
  onLanguageChange(render);

  build();
  render();
  return { music, tempo, toggleMute };
}

function readSettings() {
  const settings = { muted: false, music: 0.6, effects: 0.8 };
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {};
    if (typeof stored.muted === 'boolean') settings.muted = stored.muted;
    for (const kind of ['music', 'effects']) {
      if (Number.isFinite(stored[kind])) settings[kind] = clamp(stored[kind], 0, 1);
    }
  } catch {
    // nothing stored or not readable: defaults
  }
  return settings;
}
