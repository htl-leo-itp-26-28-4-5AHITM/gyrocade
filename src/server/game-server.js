import { randomInt, randomUUID } from 'node:crypto';
import { DEVICES } from '../public/shared/device.js';
import { MAX_PLAYERS, MSG, parseRoomCode, PHASE, PLAYER_COLORS, ROOM_CODE_LENGTH, ROOM_LETTERS } from '../public/shared/protocol.js';

const HEARTBEAT_MS = 10_000;
const HOST_GRACE_MS = 2 * 60_000; // a room without its host screen is kept this long
const MAX_ROOMS = 50; // the server is public on LeoCloud: keeps strangers from filling its memory
const RESUME_GRACE_MS = 15_000; // a dropped phone keeps its slot this long to rejoin with its token
const MAX_TILTS_PER_SECOND = 150; // phones send at most once per frame; anything above is dropped
const MIN_DASH_INTERVAL_MS = 200; // the game has its own, longer cooldown; this just stops floods

// Relays controller input to the host screens. Every host screen runs its own room with its own
// players; phones get in with the room code. A room only ever has one host: whoever holds the
// room's host token (the page that opened it). Nobody else can take the screen over.
// The server holds no game logic: games and the lobby flow (ready-up, vote) run on the host page.
// It only remembers each host's last phase message, so phones that join later get it too.
// joinInfo(code) returns what the host shows for joining: { joinUrl, qrSvg }.
// Returns { hasRoom(text) }.
export function attachGameServer(wss, { joinInfo, hostGraceMs = HOST_GRACE_MS } = {}) {
  const rooms = new Map(); // code -> room

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('error', () => {}); // e.g. an oversized message: ws closes the connection itself

    let room = null;
    let role = null; // 'host' | 'player'
    let player = null;
    let tiltWindow = 0; // start of the current one-second window for the tilt rate limit
    let tiltCount = 0;
    let lastDash = 0;

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case MSG.HOST_HELLO: {
          if (role) return;
          room = findHostRoom(msg);
          if (!room) {
            send(ws, { type: MSG.ERROR, code: 'too-many-rooms', message: 'Too many rooms are open.' });
            ws.close(4005, 'Too many rooms');
            return;
          }
          role = 'host';
          room.connectHost(ws, msg.phase);
          break;
        }

        case MSG.JOIN: {
          if (role) return;
          room = rooms.get(parseRoomCode(msg.room)) ?? (msg.room ? null : [...rooms.values()].at(-1)) ?? null; // no code yet: the newest room
          if (!room) {
            send(ws, { type: MSG.ERROR, code: 'room-not-found', message: 'There is no room with this code.' });
            ws.close(4004, 'Room not found');
            return;
          }
          const { players } = room;
          const resumed = typeof msg.token === 'string' && [...players.values()].find((p) => p.token === msg.token);
          if (resumed) {
            role = 'player';
            player = resumed;
            clearTimeout(player.leaveTimer);
            if (player.ws) player.ws.close(4002, 'Resumed on another connection');
            player.ws = ws;
            // the name or device may have changed since (e.g. page reloaded, another name typed)
            player.name = cleanName(msg.name) || player.name;
            if (DEVICES.includes(msg.device)) player.device = msg.device;
            welcome(ws, room, player);
            send(room.host, { type: MSG.PLAYER_STATUS, id: player.id, connected: true, name: player.name, device: player.device });
            console.log(`[${room.code}] Player ${player.id} reconnected: ${player.name}`);
            return;
          }
          if (players.size >= MAX_PLAYERS && !room.evictDropped()) {
            send(ws, { type: MSG.ERROR, code: 'lobby-full', message: `The game is full (${MAX_PLAYERS} players).` });
            ws.close(4001, 'Lobby full');
            return;
          }
          role = 'player';
          const id = room.nextId++;
          const device = DEVICES.includes(msg.device) ? msg.device : 'other';
          player = { id, name: cleanName(msg.name) || `Player ${id}`, color: room.freeColor(), device, token: randomUUID(), ws };
          players.set(id, player);
          welcome(ws, room, player);
          send(room.host, { type: MSG.PLAYER_JOINED, player: publicPlayer(player) });
          console.log(`[${room.code}] Player ${id} joined: ${player.name}`);
          break;
        }

        case MSG.TILT: {
          if (!player) return;
          const now = Date.now();
          if (now - tiltWindow >= 1000) {
            tiltWindow = now;
            tiltCount = 0;
          }
          if (++tiltCount > MAX_TILTS_PER_SECOND) return;
          const x = clampUnit(msg.x);
          const y = clampUnit(msg.y);
          if (x === null || y === null) return;
          send(room.host, { type: MSG.TILT, id: player.id, x, y });
          break;
        }

        case MSG.READY: {
          if (!player || typeof msg.ready !== 'boolean') return;
          send(room.host, { type: MSG.READY, id: player.id, ready: msg.ready });
          break;
        }

        case MSG.VOTE: {
          if (!player || typeof msg.game !== 'string' || !room.voteOptions()?.has(msg.game)) return;
          send(room.host, { type: MSG.VOTE, id: player.id, game: msg.game });
          break;
        }

        case MSG.DASH: {
          if (!player || Date.now() - lastDash < MIN_DASH_INTERVAL_MS) return;
          lastDash = Date.now();
          send(room.host, { type: MSG.DASH, id: player.id });
          break;
        }

        case MSG.PHASE: {
          if (role !== 'host' || room.host !== ws || typeof msg.phase !== 'string') return;
          room.phase = { msg, at: Date.now() };
          room.broadcastToPlayers(msg);
          break;
        }
      }
    });

    ws.on('close', () => {
      if (role === 'host' && room.host === ws) {
        room.disconnectHost();
      } else if (player && player.ws === ws) {
        const p = player;
        p.ws = null;
        p.droppedAt = Date.now();
        send(room.host, { type: MSG.TILT, id: p.id, x: 0, y: 0 }); // don't keep rolling while gone
        send(room.host, { type: MSG.PLAYER_STATUS, id: p.id, connected: false });
        p.leaveTimer = setTimeout(() => room.removePlayer(p), RESUME_GRACE_MS);
      }
    });
  });

  function welcome(ws, room, player) {
    send(ws, { type: MSG.WELCOME, ...publicPlayer(player), token: player.token, hostConnected: Boolean(room.host) });
    send(ws, room.currentPhase());
  }

  // The room a host page asks for: its own one again, or a new one. After a server restart the
  // room is gone but its phones still know the code, so a free code is given back to its host.
  function findHostRoom({ room: wanted, token }) {
    const code = parseRoomCode(wanted);
    const existing = rooms.get(code);
    if (existing && existing.token === token) return existing;
    if (rooms.size >= MAX_ROOMS && !closeAbandonedRoom()) return null;
    return createRoom(code && !existing ? code : freeCode());
  }

  // Too many rooms: one that nobody is in any more makes room.
  function closeAbandonedRoom() {
    const abandoned = [...rooms.values()].find((r) => !r.host && [...r.players.values()].every((p) => !p.ws));
    abandoned?.close();
    return Boolean(abandoned);
  }

  function freeCode() {
    let code;
    do {
      code = Array.from({ length: ROOM_CODE_LENGTH }, () => ROOM_LETTERS[randomInt(ROOM_LETTERS.length)]).join('');
    } while (rooms.has(code));
    return code;
  }

  function createRoom(code) {
    const players = new Map(); // id -> { id, name, color, device, token, ws, leaveTimer, droppedAt }
    let closeTimer = null;

    const room = {
      code,
      token: randomUUID(), // proves to be this room's host page
      host: null,
      players,
      nextId: 1,
      phase: { msg: { type: MSG.PHASE, phase: PHASE.LOBBY }, at: Date.now() },

      broadcastToPlayers(msg) {
        for (const p of players.values()) send(p.ws, msg);
      },

      connectHost(ws, phaseMsg) {
        clearTimeout(closeTimer);
        // only with the right token: the same page reloaded or its tab was duplicated
        room.host?.close(4000, 'Replaced by a new host');
        room.host = ws;
        // A reconnecting host page sends the phase it is in; a new one starts in the lobby.
        const resumed = phaseMsg && typeof phaseMsg === 'object' && typeof phaseMsg.phase === 'string';
        room.phase = {
          msg: resumed ? { ...phaseMsg, type: MSG.PHASE } : { type: MSG.PHASE, phase: PHASE.LOBBY },
          at: Date.now(),
        };
        send(ws, { type: MSG.ROOM, code, token: room.token, ...joinInfo?.(code) });
        send(ws, { type: MSG.LOBBY, players: [...players.values()].map(publicPlayer) });
        room.broadcastToPlayers({ type: MSG.HOST_STATUS, connected: true });
        room.broadcastToPlayers(room.phase.msg);
        console.log(`[${code}] Host connected`);
      },

      disconnectHost() {
        room.host = null;
        room.broadcastToPlayers({ type: MSG.HOST_STATUS, connected: false });
        closeTimer = setTimeout(room.close, hostGraceMs);
        console.log(`[${code}] Host disconnected`);
      },

      close() {
        clearTimeout(closeTimer);
        rooms.delete(code);
        for (const p of players.values()) {
          clearTimeout(p.leaveTimer);
          send(p.ws, { type: MSG.ERROR, code: 'room-closed', message: 'The host screen has closed this room.' });
          const { ws } = p;
          p.ws = null; // its close event must not start another leave timer
          ws?.close(4004, 'Room closed');
        }
        players.clear();
        console.log(`[${code}] Room closed`);
      },

      // The stored phase with its countdown shortened by the time that has passed since.
      currentPhase() {
        const { msg, at } = room.phase;
        if (typeof msg.seconds !== 'number') return msg;
        return { ...msg, seconds: Math.max(0, msg.seconds - (Date.now() - at) / 1000) };
      },

      removePlayer(p) {
        clearTimeout(p.leaveTimer);
        players.delete(p.id);
        send(room.host, { type: MSG.PLAYER_LEFT, id: p.id });
        console.log(`[${code}] Player ${p.id} left: ${p.name}`);
      },

      // A full lobby makes room by dropping the player who has been gone the longest.
      evictDropped() {
        const dropped = [...players.values()].filter((p) => !p.ws).sort((a, b) => a.droppedAt - b.droppedAt);
        if (dropped.length === 0) return false;
        room.removePlayer(dropped[0]);
        return true;
      },

      // Ids of the minigames on offer while a vote runs, null otherwise.
      voteOptions() {
        const { msg } = room.phase;
        if (msg.phase !== PHASE.VOTE || !Array.isArray(msg.options)) return null;
        return new Set(msg.options.map((o) => o?.id));
      },

      freeColor() {
        const used = new Set([...players.values()].map((p) => p.color));
        return PLAYER_COLORS.find((c) => !used.has(c)) ?? PLAYER_COLORS[0];
      },
    };
    rooms.set(code, room);
    return room;
  }

  // Phones that lock their screen often drop off without a clean close.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  wss.on('close', () => clearInterval(heartbeat));

  return { hasRoom: (text) => rooms.has(parseRoomCode(text)) };
}

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

const publicPlayer = ({ id, name, color, device, ws }) => ({ id, name, color, device, connected: Boolean(ws) });

function cleanName(name) {
  return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 16) : '';
}

function clampUnit(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : null;
}
