// Network protocol shared by server, host page and web controller.
// The Swift controller app must speak the same JSON messages (see README).

export const MSG = {
  // host -> server
  HOST_HELLO: 'host:hello', // { phase?, room?, token? }  room + token (from ROOM) get a host back into its room;
  //                            a reconnecting host page also sends its current phase message
  // server -> host
  ROOM: 'room', // { code, token, joinUrl, qrSvg }  the room this host screen runs, first answer to HOST_HELLO
  LOBBY: 'lobby', // { players: [{ id, name, color, device, connected }] }
  PLAYER_JOINED: 'player:joined', // { player: { id, name, color, device, connected } }
  PLAYER_LEFT: 'player:left', // { id }
  PLAYER_STATUS: 'player:status', // { id, connected, name?, device? }  phone dropped / came back within the grace time

  // controller -> server
  JOIN: 'join', // { room, name, token?, device? }  token resumes an earlier player; device: iphone|ipad|phone|tablet|other
  // server -> controller
  WELCOME: 'welcome', // { id, name, color, token, hostConnected }
  HOST_STATUS: 'host:status', // { connected }
  ERROR: 'error', // { code, message }  lobby-full | room-not-found | room-closed; host: too-many-rooms

  // controller -> server: { x, y }
  // server -> host:       { id, x, y }
  // x: -1 (left) .. 1 (right), y: -1 (back/down) .. 1 (forward/up)
  TILT: 'tilt',

  // controller -> server: { ready }      server -> host: { id, ready }
  READY: 'ready',
  // controller -> server: { game }       server -> host: { id, game }
  VOTE: 'vote',
  // controller -> server: {}             server -> host: { id }
  // only while the running game lists 'dash' in its controls (see PHASE game)
  DASH: 'dash',
  // host -> server -> every controller (also sent to phones that join later):
  //   { phase: 'lobby' }                          show the READY button
  //   { phase: 'countdown', seconds }             everyone is ready, vote starts soon
  //   { phase: 'vote', seconds, options: [{ id, name: { en, de } }] }
  //   { phase: 'game', game, controls: [] }       a minigame is running; controls: extra buttons
  //                                               the phone shows, e.g. ['dash']
  PHASE: 'phase',
};

export const PHASE = {
  LOBBY: 'lobby',
  COUNTDOWN: 'countdown',
  VOTE: 'vote',
  GAME: 'game',
};

// Room codes: 4 letters, without I and O (too easy to mistake for 1 and 0).
export const ROOM_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 4;
const ROOM_CODE = new RegExp(`^[${ROOM_LETTERS}]{${ROOM_CODE_LENGTH}}$`);

// What someone typed (or a link carried) as a clean room code, null if it can't be one.
export function parseRoomCode(text) {
  const code = typeof text === 'string' ? text.replace(/[\s-]/g, '').toUpperCase() : '';
  return ROOM_CODE.test(code) ? code : null;
}

export const MAX_PLAYERS = 8; // per room
export const READY_COUNTDOWN_SECONDS = 5;
export const VOTE_SECONDS = 15;
export const DASH_COOLDOWN_SECONDS = 2; // the phone greys out DASH this long after a tap

export const PLAYER_COLORS = [
  '#00f0ff', // cyan
  '#ff2bd6', // magenta
  '#fff200', // yellow
  '#39ff14', // lime
  '#ff8a00', // orange
  '#a855ff', // purple
  '#ff3355', // red
  '#2f7bff', // blue
];
