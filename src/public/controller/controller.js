import { detectDevice } from '/shared/device.js';
import { setOwnDevice, t } from '/shared/i18n.js';
import { MAX_PLAYERS, MSG } from '/shared/protocol.js';

const MAX_TILT_DEG = 25; // tilting this far = full speed
const DEADZONE = 0.05;
const SMOOTHING_MS = 40; // low-pass time constant against sensor jitter
const CALIBRATION_MS = 400; // the neutral position is averaged over this long
const RECONNECT_MS = 1500;
const SENSOR_WAIT_MS = 1500; // no orientation reading by then: the device has no usable sensor
const NAME_KEY = 'gyrocade:name';
const TOKEN_KEY = 'gyrocade:token'; // sessionStorage: survives a reload, not a new tab
const DEG = Math.PI / 180;

const $ = (id) => document.getElementById(id);
const els = {
  joinScreen: $('join-screen'),
  joinForm: $('join-form'),
  name: $('name'),
  joinError: $('join-error'),
  playScreen: $('play-screen'),
  playerName: $('player-name'),
  status: $('status'),
  pad: $('pad'),
  dot: $('dot'),
  motionHint: $('motion-hint'),
  calibrate: $('calibrate'),
};

const state = {
  x: 0,
  y: 0,
  sent: '',
  hasGyro: false,
  dragging: false,
  pitch: 0, // smoothed, + = top edge up
  roll: 0, // smoothed, + = right edge down
  smoothedAt: null, // timestamp of the last reading, null = start smoothing fresh
  neutral: null, // { pitch, roll }, null while (re)calibrating
  calibration: null, // { until, pitch, roll, count } while averaging the neutral position
  rotation: 0, // degrees the play screen is turned by us (rotation lock)
  ws: null,
  player: null,
  fatal: false,
  sendLoopRunning: false,
  wakeLock: null,
  status: null, // [state, i18n key] of the connection status, re-rendered on language change
};

const DEVICE = detectDevice();

els.name.value = readName();
setOwnDevice(DEVICE); // also translates the page

els.joinForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!window.isSecureContext) {
    showJoinError(t('ctrl.needHttps'));
    return;
  }
  const name = els.name.value.trim();
  writeName(name);

  // iOS: the permission prompt must be triggered directly by this tap.
  const motionOk = await enableMotion();
  if (!motionOk) setMotionHint('ctrl.noMotion');
  // Some browsers (e.g. Android without a gyroscope) accept the listener but never send readings.
  else setTimeout(() => !state.hasGyro && setMotionHint('ctrl.noSensor'), SENSOR_WAIT_MS);

  els.joinScreen.hidden = true;
  els.joinError.hidden = true;
  els.playScreen.hidden = false;
  document.body.classList.add('playing');
  requestWakeLock();
  state.fatal = false;
  connect(name);
  if (!state.sendLoopRunning) {
    state.sendLoopRunning = true;
    requestAnimationFrame(sendLoop);
  }
});

els.calibrate.addEventListener('click', recalibrate);

// --- Motion -------------------------------------------------------------------

async function enableMotion() {
  if (typeof DeviceOrientationEvent === 'undefined') return false;
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return false;
    } catch {
      return false;
    }
  }
  window.addEventListener('deviceorientation', onOrientation);
  return true;
}

function setMotionHint(key) {
  els.motionHint.dataset.i18n = key;
  els.motionHint.classList.toggle('important', key !== 'ctrl.tilt');
  els.motionHint.textContent = t(key);
}

// Screen axes in device coordinates (x = device right, y = device top) per rotation.
// 90 = device turned counter-clockwise (top edge points left), 270 = clockwise.
const SCREEN_AXES = {
  0: { right: [1, 0], up: [0, 1] },
  90: { right: [0, -1], up: [1, 0] },
  180: { right: [-1, 0], up: [0, -1] },
  270: { right: [0, 1], up: [-1, 0] },
};

// Screen rotation in the SCREEN_AXES convention. window.orientation comes first: Apple documents
// 90 as "turned to the left" (counter-clockwise), and Safari's screen.orientation.angle has not
// always agreed with it. Only browsers without window.orientation use screen.orientation.
function screenAngle() {
  const angle = typeof window.orientation === 'number' ? window.orientation : (screen.orientation?.angle ?? 0);
  return ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
}

// Tilt is measured as how far the right edge and the top edge dip below / rise above the
// horizon, which works at any holding angle.
function onOrientation(event) {
  if (event.beta === null || event.gamma === null) return; // desktop browsers without a sensor
  const now = event.timeStamp || performance.now();
  const firstReading = !state.hasGyro;
  state.hasGyro = true;
  if (firstReading) setMotionHint('ctrl.tilt'); // the sensor came up late: drop the "no sensor" hint

  const beta = DEG * event.beta;
  const gamma = DEG * event.gamma;
  // "world up" expressed in device coordinates
  const upX = -Math.sin(gamma) * Math.cos(beta);
  const upY = Math.sin(beta);

  const axes = SCREEN_AXES[screenAngle()];
  const roll = -Math.asin(clampUnit(axes.right[0] * upX + axes.right[1] * upY)) / DEG;
  const pitch = Math.asin(clampUnit(axes.up[0] * upX + axes.up[1] * upY)) / DEG;
  const k = state.smoothedAt === null ? 1 : 1 - Math.exp(-Math.max(0, now - state.smoothedAt) / SMOOTHING_MS);
  state.pitch += (pitch - state.pitch) * k;
  state.roll += (roll - state.roll) * k;
  state.smoothedAt = now;

  if (!state.neutral) collectNeutral(now);
  if (state.dragging) return;
  if (state.neutral) {
    state.x = shape((state.roll - state.neutral.roll) / MAX_TILT_DEG);
    state.y = shape((state.neutral.pitch - state.pitch) / MAX_TILT_DEG); // top edge away from you = forward
  } else {
    state.x = 0;
    state.y = 0;
  }
  renderDot();
}

function recalibrate() {
  state.neutral = null;
  state.calibration = null;
}

// The neutral position is the average over a short moment, not a single (shaky) reading.
function collectNeutral(now) {
  const c = (state.calibration ??= { until: now + CALIBRATION_MS, pitch: 0, roll: 0, count: 0 });
  c.pitch += state.pitch;
  c.roll += state.roll;
  c.count++;
  if (now < c.until) return;
  state.neutral = { pitch: c.pitch / c.count, roll: c.roll / c.count };
  state.calibration = null;
}

function clampUnit(v) {
  return Math.max(-1, Math.min(1, v));
}

function shape(v) {
  const clamped = Math.max(-1, Math.min(1, v));
  const magnitude = Math.max(0, (Math.abs(clamped) - DEADZONE) / (1 - DEADZONE));
  return Math.sign(clamped) * magnitude;
}

// --- Touch fallback: drag on the pad (handy for testing on a laptop) -----------

els.pad.addEventListener('pointerdown', (event) => {
  state.dragging = true;
  els.pad.setPointerCapture(event.pointerId);
  dragTo(event);
});
els.pad.addEventListener('pointermove', (event) => {
  if (state.dragging) dragTo(event);
});
for (const type of ['pointerup', 'pointercancel']) {
  els.pad.addEventListener(type, () => {
    state.dragging = false;
    if (!state.hasGyro) {
      state.x = 0;
      state.y = 0;
      renderDot();
    }
  });
}

function dragTo(event) {
  const rect = els.pad.getBoundingClientRect();
  const sx = (event.clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
  const sy = (event.clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
  // undo our own (clockwise) rotation of the play screen; y flips to "up = positive"
  const angle = state.rotation * DEG;
  let x = sx * Math.cos(angle) + sy * Math.sin(angle);
  let y = sx * Math.sin(angle) - sy * Math.cos(angle);
  const length = Math.hypot(x, y);
  if (length > 1) {
    x /= length;
    y /= length;
  }
  state.x = x;
  state.y = y;
  renderDot();
}

function renderDot() {
  const radius = els.pad.clientWidth * 0.37; // the ball (24 % wide) stays inside the tick ring
  els.dot.style.transform = `translate(${state.x * radius}px, ${-state.y * radius}px)`;
}

// --- Network ------------------------------------------------------------------

function connect(name) {
  setStatus('connecting', 'ctrl.connecting');
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${protocol}://${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => ws.send(JSON.stringify({ type: MSG.JOIN, name, token: readToken(), device: DEVICE }));

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    switch (msg.type) {
      case MSG.WELCOME:
        state.player = msg;
        state.sent = '';
        writeToken(msg.token);
        document.documentElement.style.setProperty('--player', msg.color);
        els.playerName.textContent = msg.name;
        els.dot.textContent = [...msg.name.trim()][0]?.toUpperCase() ?? '?'; // the initial on the ball, as on the big screen
        setHostStatus(msg.hostConnected);
        break;
      case MSG.HOST_STATUS:
        setHostStatus(msg.connected);
        break;
      case MSG.ERROR:
        leaveGame(msg.code === 'lobby-full' ? t('ctrl.lobbyFull', { max: MAX_PLAYERS }) : t('ctrl.joinFailed'));
        break;
    }
  };

  ws.onclose = (event) => {
    state.player = null;
    if (event.code === 4002) leaveGame(t('ctrl.replaced'));
    if (state.fatal) return;
    setStatus('reconnecting', 'ctrl.reconnecting');
    setTimeout(() => connect(name), RECONNECT_MS);
  };
}

// Sends at most once per frame, and only when the value changed.
function sendLoop() {
  requestAnimationFrame(sendLoop);
  if (!state.player || state.ws?.readyState !== WebSocket.OPEN) return;
  const x = round3(state.x);
  const y = round3(state.y);
  const key = `${x},${y}`;
  if (key === state.sent) return;
  state.sent = key;
  state.ws.send(JSON.stringify({ type: MSG.TILT, x, y }));
}

function leaveGame(message) {
  state.fatal = true;
  els.playScreen.hidden = true;
  els.joinScreen.hidden = false;
  document.body.classList.remove('playing');
  showJoinError(message);
}

function setHostStatus(connected) {
  if (connected) setStatus('connected', 'ctrl.connected');
  else setStatus('waiting', 'ctrl.waitingScreen');
}

function setStatus(stateName, key) {
  state.status = [stateName, key];
  renderStatus();
}

function renderStatus() {
  if (!state.status) return;
  const [stateName, key] = state.status;
  els.status.dataset.state = stateName;
  els.status.textContent = t(key);
}

// --- Misc ---------------------------------------------------------------------

async function requestWakeLock() {
  try {
    state.wakeLock = await navigator.wakeLock?.request('screen');
  } catch {
    // not supported or denied: the screen may dim, the game still works
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !els.playScreen.hidden) requestWakeLock();
});

function showJoinError(message) {
  els.joinError.textContent = message;
  els.joinError.hidden = false;
}

function readName() {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeName(name) {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {
    // private mode: name just isn't remembered
  }
}

function readToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeToken(token) {
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // private mode: a page reload joins as a new player
  }
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}
