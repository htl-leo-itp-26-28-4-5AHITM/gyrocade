import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { bindLanguageSwitch, onLanguageChange, t, translatePage } from '/shared/i18n.js';
import { MAX_PLAYERS, MSG } from '/shared/protocol.js';
import { createArena } from './games/arena.js';

// Host screen: owns the renderer, the server connection and the lobby panel, and runs one game
// at a time (so far only the lobby arena: every phone that joins rolls a ball around).
// A game is { kind, scene, camera, background?, bloom, exposure?, over?, addPlayer, removePlayer,
// renamePlayer?, dash?, update, resize, dispose }. create() gets { stage, environment }.

const RECONNECT_MS = 1000;
const WIFI_REFRESH_MS = 30_000;

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const els = {
  lobby: $('lobby'),
  qr: $('qr'),
  qrBig: $('qr-big'),
  qrOverlay: $('qr-overlay'),
  joinUrl: $('join-url'),
  joinUrlBig: $('join-url-big'),
  wifi: $('wifi'),
  playerCount: $('player-count'),
  slots: $('slots'),
  banner: $('banner'),
  stageHint: $('stage-hint'),
};

translatePage();
bindLanguageSwitch($('lang-switch'));

// Canvas textures (ball initials, track signs) are drawn once, so the display font has to be
// there first. Without it (offline cache miss) they fall back to a system font after a moment.
await Promise.race([
  Promise.all(['400 60px Bungee', '700 20px "Barlow Semi Condensed"'].map((font) => document.fonts.load(font))),
  new Promise((resolve) => setTimeout(resolve, 1500)),
]).catch(() => {});

// --- Rendering ----------------------------------------------------------------

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
// Neutral keeps hues: ACES bleached the lit tops of the balls to pastel in the top-down views.
renderer.toneMapping = THREE.NeutralToneMapping;
stage.appendChild(renderer.domElement);

// Neutral studio reflections for glossy balls and metal trim (one bake at startup, no files).
const pmrem = new THREE.PMREMGenerator(renderer);
const room = new RoomEnvironment();
const environment = pmrem.fromScene(room, 0.04).texture;
room.dispose();
pmrem.dispose();

const labelRenderer = new CSS2DRenderer();
labelRenderer.domElement.className = 'labels';
stage.appendChild(labelRenderer.domElement);

// Optional background layer (the lobby's vista), drawn first from its own camera.
const backgroundPass = new RenderPass(new THREE.Scene(), new THREE.PerspectiveCamera());
const renderPass = new RenderPass(new THREE.Scene(), new THREE.PerspectiveCamera());
const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.6, 0.3, 0.6); // strength, radius, threshold
const composer = new EffectComposer(renderer);
composer.addPass(backgroundPass);
composer.addPass(renderPass);
composer.addPass(bloom);
composer.addPass(new OutputPass());

function resize() {
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  if (!width || !height) return;
  renderer.setSize(width, height);
  labelRenderer.setSize(width, height);
  composer.setSize(width, height);
  game?.resize(width, height);
}
new ResizeObserver(resize).observe(stage);

// --- Games --------------------------------------------------------------------

const players = new Map(); // id -> { id, name, color, tilt, connected, card }
let game = null;

function startGame(create) {
  game?.dispose();
  game = create({ stage, environment });
  renderer.toneMappingExposure = game.exposure ?? 1;
  for (const player of players.values()) game.addPlayer(player);

  const background = game.background;
  backgroundPass.enabled = Boolean(background);
  if (background) {
    backgroundPass.scene = background.scene;
    backgroundPass.camera = background.camera;
  }
  renderPass.clear = !background; // draw on top of the background, only reset depth
  renderPass.clearDepth = Boolean(background);
  renderPass.scene = game.scene;
  renderPass.camera = game.camera;
  Object.assign(bloom, game.bloom);
  els.lobby.hidden = game.kind !== 'arena';
  renderStageHint();
  resize();
  fitQrCodes(); // the panel was hidden during the game: the QR code may have been sized to nothing
}

// --- Players ------------------------------------------------------------------

function addPlayer({ id, name, color, connected = true }) {
  if (players.has(id)) return;
  const card = document.createElement('li');
  card.className = 'slot joined';
  card.style.setProperty('--color', color);
  card.innerHTML = `<span class="avatar"></span>
    <span class="slot-text"><span class="slot-name"></span><span class="slot-state"></span></span>`;
  card.querySelector('.avatar').textContent = initial(name);
  card.querySelector('.slot-name').textContent = name;
  card.addEventListener('animationend', () => card.classList.remove('joined'), { once: true });

  const player = { id, name, color, tilt: { x: 0, y: 0 }, connected, card };
  players.set(id, player);
  game.addPlayer(player);
  renderPanel();
}

function removePlayer(id) {
  if (!players.has(id)) return;
  players.delete(id);
  game.removePlayer(id);
  renderPanel();
}

// A player who rejoined under another name: the lobby card and the name tags in the game follow.
function renamePlayer(player, name) {
  player.name = name;
  player.card.querySelector('.avatar').textContent = initial(name);
  player.card.querySelector('.slot-name').textContent = name;
  for (const label of stage.querySelectorAll(`.name-tag[data-player="${player.id}"] .label`)) label.textContent = name;
  game.renamePlayer?.(player.id, name); // the initial on the ball
}

const initial = (name) => [...name.trim()][0]?.toUpperCase() ?? '?';

function renderPanel() {
  const list = [...players.values()];
  els.playerCount.textContent = `${list.length}/${MAX_PLAYERS}`;

  for (const p of list) {
    p.card.classList.toggle('offline', !p.connected);
    p.card.querySelector('.slot-state').textContent = p.connected ? '' : t('lobby.reconnecting');
  }
  // Free slots only up to the next full row (at least two rows), so the panel grows with the
  // lobby and fits short screens; the count above still shows the maximum.
  const shown = Math.min(MAX_PLAYERS, Math.max(4, Math.ceil((list.length + 1) / 2) * 2));
  const empty = Array.from({ length: shown - list.length }, () => {
    const slot = document.createElement('li');
    slot.className = 'slot empty';
    slot.textContent = t('lobby.freeSlot');
    return slot;
  });
  els.slots.replaceChildren(...list.map((p) => p.card), ...empty);
  // once a few players are in, the room has seen how joining works: the steps make room
  els.lobby.classList.toggle('crowded', list.length >= 4);
  renderStageHint();
}

// Only while the lobby is empty and the panel it points at is on screen.
function renderStageHint() {
  els.stageHint.hidden = players.size > 0 || game?.kind !== 'arena' || els.lobby.hidden;
}

onLanguageChange(() => {
  renderPanel();
  renderWifi();
});

// --- Loop ---------------------------------------------------------------------

startGame(createArena);
renderPanel();

const timer = new THREE.Timer();
renderer.setAnimationLoop((timestamp) => {
  timer.update(timestamp);
  game.update(Math.min(timer.getDelta(), 0.05));
  composer.render();
  labelRenderer.render(game.scene, game.camera);
});

// ?diag: renderer counts for checking the render budget (draw calls, triangles, memory).
if (new URLSearchParams(location.search).has('diag')) {
  window.__gyro = { renderer, bloom, backgroundPass, get game() { return game; } };
  window.__gyroDiag = () => {
    renderer.info.autoReset = false;
    renderer.info.reset();
    composer.render();
    const { render, memory, programs } = renderer.info;
    renderer.info.autoReset = true;
    return { game: game.kind, calls: render.calls, triangles: render.triangles, geometries: memory.geometries, textures: memory.textures, programs: programs?.length };
  };
}

// --- Network ------------------------------------------------------------------

function connect() {
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${protocol}://${location.host}/ws`);

  ws.onopen = () => {
    els.banner.hidden = true;
    ws.send(JSON.stringify({ type: MSG.HOST_HELLO }));
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    switch (msg.type) {
      case MSG.LOBBY: {
        const ids = new Set(msg.players.map((p) => p.id));
        for (const id of players.keys()) if (!ids.has(id)) removePlayer(id);
        msg.players.forEach(addPlayer);
        break;
      }
      case MSG.PLAYER_JOINED:
        addPlayer(msg.player);
        break;
      case MSG.PLAYER_LEFT:
        removePlayer(msg.id);
        break;
      case MSG.PLAYER_STATUS: {
        const player = players.get(msg.id);
        if (!player) break;
        player.connected = msg.connected;
        if (typeof msg.name === 'string' && msg.name !== player.name) renamePlayer(player, msg.name);
        renderPanel();
        break;
      }
      case MSG.TILT: {
        const player = players.get(msg.id);
        if (player) {
          player.tilt.x = msg.x;
          player.tilt.y = msg.y;
        }
        break;
      }
    }
  };

  ws.onclose = (event) => {
    els.banner.hidden = false;
    if (event.code === 4000) {
      els.banner.dataset.i18n = 'host.replaced';
      els.banner.textContent = t('host.replaced');
      return;
    }
    els.banner.dataset.i18n = 'host.reconnecting';
    els.banner.textContent = t('host.reconnecting');
    setTimeout(connect, RECONNECT_MS);
  };
}

let joinInfo = { joinUrl: null, typeAddress: '', qrSvg: '', wifi: null };
let joinInfoTimer = 0;

async function loadJoinInfo() {
  clearTimeout(joinInfoTimer);
  try {
    const info = await fetch('/api/info').then((r) => r.json());
    if (info.qrSvg !== joinInfo.qrSvg) {
      els.qr.innerHTML = info.qrSvg;
      els.qrBig.innerHTML = info.qrSvg;
    }
    joinInfo = info;
    for (const el of [els.joinUrl, els.joinUrlBig]) el.textContent = info.typeAddress;
    renderWifi();
    fitQrCodes();
  } catch {
    // server restarting: try again on the next refresh
  }
  joinInfoTimer = setTimeout(loadJoinInfo, WIFI_REFRESH_MS);
}

// Sizes each QR code so every module is a whole number of screen pixels: no blurry or uneven
// squares on scaled displays (125 %, 150 %) or projectors.
function fitQrCodes() {
  const panelMax = Math.min(els.qr.parentElement.clientWidth - 48, window.innerHeight * 0.25);
  fitQr(els.qr, panelMax);
  fitQr(els.qrBig, Math.min(window.innerWidth, window.innerHeight) * 0.75);
}

function fitQr(container, maxCss) {
  const svg = container.querySelector('svg');
  if (!svg || maxCss <= 0) return;
  const modules = svg.viewBox.baseVal.width;
  const dpr = window.devicePixelRatio || 1;
  const module = Math.max(1, Math.floor((maxCss * dpr) / modules)) / dpr;
  svg.style.width = svg.style.height = `${module * modules}px`;
}

window.addEventListener('resize', fitQrCodes);

function renderWifi() {
  const { wifi } = joinInfo;
  els.wifi.textContent = wifi ? t('lobby.wifi', { name: wifi }) : t('lobby.wifiGeneric');
}

window.addEventListener('keydown', (event) => {
  if (event.repeat) return;
  switch (event.key.toLowerCase()) {
    case 'q':
      els.qrOverlay.hidden = !els.qrOverlay.hidden;
      fitQrCodes();
      break;
    case 'l':
      els.lobby.hidden = !els.lobby.hidden;
      renderStageHint();
      fitQrCodes();
      break;
    case 'f':
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen();
      break;
    case 'escape':
      if (!els.qrOverlay.hidden) els.qrOverlay.hidden = true;
      break;
  }
});
els.qrOverlay.addEventListener('click', () => (els.qrOverlay.hidden = true));

renderWifi();
loadJoinInfo();
connect();
