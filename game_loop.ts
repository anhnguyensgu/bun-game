import { parentPort } from "worker_threads";
import {
  EntityType,
  Snapshot,
  type Entity as EntityType_,
  type Input as InputType,
} from "./src/proto/game/v1/messages";
import {
  TICK_RATE,
  TICK_INTERVAL_MS,
  WORLD_WIDTH,
  WORLD_HEIGHT,
  PLAYER_SPEED,
  PLAYER_MAX_VELOCITY,
  BUTTON_UP,
  BUTTON_DOWN,
  BUTTON_LEFT,
  BUTTON_RIGHT,
} from "./src/constants";

/**
 * Player state managed by the authoritative server
 */
interface PlayerState {
  connId: number;
  playerId: number;
  playerName: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  rotation: number;
  lastInputSeq: number;
  lastInput: InputType | null;
}

// Game state
const players = new Map<number, PlayerState>(); // connId -> PlayerState
let serverTick = 0;
const ackInputSeqs = new Map<number, number>(); // connId -> last processed inputSeq

// Fixed timestep
const fixedDt = 1 / TICK_RATE;

/**
 * Process input to compute velocity
 * AUTHORITATIVE: Server computes movement, client only sends input intent
 */
function processInput(player: PlayerState, input: InputType): void {
  let dx = 0;
  let dy = 0;

  // Process button inputs (bitmask approach)
  if (input.buttons & BUTTON_UP) dy -= 1;
  if (input.buttons & BUTTON_DOWN) dy += 1;
  if (input.buttons & BUTTON_LEFT) dx -= 1;
  if (input.buttons & BUTTON_RIGHT) dx += 1;

  // Also support analog axes if provided
  if (input.moveX !== 0 || input.moveY !== 0) {
    dx = input.moveX;
    dy = input.moveY;
  }

  // Normalize diagonal movement
  const magnitude = Math.sqrt(dx * dx + dy * dy);
  if (magnitude > 1) {
    dx /= magnitude;
    dy /= magnitude;
  }

  // Apply speed
  player.vx = dx * PLAYER_SPEED;
  player.vy = dy * PLAYER_SPEED;

  // Clamp velocity
  player.vx = Math.max(-PLAYER_MAX_VELOCITY, Math.min(PLAYER_MAX_VELOCITY, player.vx));
  player.vy = Math.max(-PLAYER_MAX_VELOCITY, Math.min(PLAYER_MAX_VELOCITY, player.vy));

  // Update aim rotation if provided
  if (input.aimX !== 0 || input.aimY !== 0) {
    player.rotation = Math.atan2(input.aimY, input.aimX);
  }

  player.lastInput = input;
  player.lastInputSeq = input.inputSeq;
}

/**
 * Integrate physics for a player
 */
function integratePlayer(player: PlayerState, dt: number): void {
  // Simple Euler integration
  player.x += player.vx * dt;
  player.y += player.vy * dt;

  // World bounds collision (simple clamping)
  const margin = 10;
  player.x = Math.max(margin, Math.min(WORLD_WIDTH - margin, player.x));
  player.y = Math.max(margin, Math.min(WORLD_HEIGHT - margin, player.y));
}

/**
 * Run one simulation tick
 */
function simulateTick(): void {
  serverTick++;

  // Integrate all players
  for (const player of players.values()) {
    integratePlayer(player, fixedDt);

    // Decay velocity if no input (optional, depends on game feel)
    // player.vx *= 0.9;
    // player.vy *= 0.9;
  }

  // Generate and send snapshot
  const entities: EntityType_[] = [];

  for (const player of players.values()) {
    entities.push({
      entityId: player.playerId,
      entityType: EntityType.ENTITY_TYPE_PLAYER,
      x: player.x,
      y: player.y,
      vx: player.vx,
      vy: player.vy,
      rotation: player.rotation,
      stateFlags: 0,
    });

    // Track acked input seqs
    ackInputSeqs.set(player.connId, player.lastInputSeq);
  }

  const snapshot: ReturnType<typeof Snapshot.create> = {
    serverTick,
    ackInputSeq: 0, // Will be set per-client in main thread
    entities,
  };

  console.log("broadcasting", ackInputSeqs);

  // Send to main thread for broadcasting
  parentPort?.postMessage({
    type: "snapshot",
    snapshot,
    ackInputSeqs: ackInputSeqs,
  });
}

/**
 * Handle incoming inputs from main thread
 */
function handleInputs(inputs: Array<{ connId: number; input: InputType }>): void {
  for (const { connId, input } of inputs) {
    const player = players.get(connId);
    if (!player) continue;

    // Only process newer inputs (handles out-of-order packets)
    if (input.inputSeq > player.lastInputSeq ||
      (input.inputSeq < 1000 && player.lastInputSeq > 65000)) { // Handle wraparound
      processInput(player, input);
    }
  }
}

/**
 * Handle new player join
 */
function handlePlayerJoin(data: {
  connId: number;
  playerId: number;
  playerName: string;
  x: number;
  y: number;
}): void {
  const player: PlayerState = {
    connId: data.connId,
    playerId: data.playerId,
    playerName: data.playerName,
    x: data.x,
    y: data.y,
    vx: 0,
    vy: 0,
    rotation: 0,
    lastInputSeq: 0,
    lastInput: null,
  };

  players.set(data.connId, player);
  console.log(`[GameLoop] Player ${data.playerName} added at (${data.x.toFixed(1)}, ${data.y.toFixed(1)})`);
}

/**
 * Handle player leave
 */
function handlePlayerLeave(data: { connId: number; playerId: number }): void {
  const player = players.get(data.connId);
  if (player) {
    console.log(`[GameLoop] Player ${player.playerName} removed`);
    players.delete(data.connId);
    ackInputSeqs.delete(data.connId);
  }
}

// Message handler
parentPort?.on("message", (msg: any) => {
  switch (msg.type) {
    case "start":
      console.log(`[GameLoop] Started at ${TICK_RATE} Hz`);
      setInterval(simulateTick, TICK_INTERVAL_MS);
      break;
    case "inputs":
      handleInputs(msg.inputs);
      break;
    case "playerJoin":
      handlePlayerJoin(msg);
      break;
    case "playerLeave":
      handlePlayerLeave(msg);
      break;
  }
});
