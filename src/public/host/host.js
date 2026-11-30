import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { t, translatePage } from '/shared/i18n.js';
import { MSG } from '/shared/protocol.js';
import { createArena } from './games/arena.js';

// Host screen: owns the renderer and the server connection, and runs one game at a time
// (so far only the lobby arena: every phone that joins rolls a ball around).
// A game is { kind, scene, camera, background?, bloom, exposure?, over?, addPlayer, removePlayer,
// renamePlayer?, dash?, update, resize, dispose }. create() gets { stage, environment }.

const RECONNECT_MS = 1000;

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const els = {
  banner: $('banner'),
};

translatePage();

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

const players = new Map(); // id -> { id, name, color, tilt }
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
  resize();
}

// --- Players ------------------------------------------------------------------

function addPlayer({ id, name, color }) {
  if (players.has(id)) return;
  const player = { id, name, color, tilt: { x: 0, y: 0 } };
  players.set(id, player);
  game.addPlayer(player);
}

function removePlayer(id) {
  if (!players.has(id)) return;
  players.delete(id);
  game.removePlayer(id);
}

// A player who rejoined under another name: the name tags in the game follow.
function renamePlayer(player, name) {
  player.name = name;
  for (const label of stage.querySelectorAll(`.name-tag[data-player="${player.id}"] .label`)) label.textContent = name;
  game.renamePlayer?.(player.id, name); // the initial on the ball
}

// --- Loop ---------------------------------------------------------------------

startGame(createArena);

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
        if (typeof msg.name === 'string' && msg.name !== player.name) renamePlayer(player, msg.name);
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

connect();
