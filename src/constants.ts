/**
 * Game server constants
 */

// Network
export const SERVER_PORT = 7777;
export const TICK_RATE = 20; // ticks per second
export const TICK_INTERVAL_MS = 1000 / TICK_RATE;

// Timeout
export const CONNECTION_TIMEOUT_MS = 10000; // 10 seconds without packets = disconnect
export const RELIABLE_RETRY_INTERVAL_MS = 100;
export const RELIABLE_MAX_RETRIES = 10;

// World bounds
export const WORLD_WIDTH = 800;
export const WORLD_HEIGHT = 600;

// Movement physics
export const PLAYER_SPEED = 200; // pixels per second
export const PLAYER_MAX_VELOCITY = 300;

// Button bitmask constants
export const BUTTON_UP = 1 << 0;      // 0x01
export const BUTTON_DOWN = 1 << 1;    // 0x02
export const BUTTON_LEFT = 1 << 2;    // 0x04
export const BUTTON_RIGHT = 1 << 3;   // 0x08
export const BUTTON_ACTION1 = 1 << 4; // 0x10
export const BUTTON_ACTION2 = 1 << 5; // 0x20
