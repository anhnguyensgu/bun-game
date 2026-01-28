/**
 * UDP Transport Header
 * 
 * Fixed-size binary header for UDP datagrams (not Protobuf).
 * Layout: [magic:2][version:1][connId:4][channel:1][seq:2][ack:2][ackBits:4][flags:1] = 17 bytes
 */

// Header constants
export const HEADER_SIZE = 17;
export const MAGIC = 0x4247; // "BG" for Bun Game
export const PROTOCOL_VERSION = 1;

// Channel types
export const enum Channel {
  Control = 0,  // Reliable: hello/join/leave
  Input = 1,    // Unreliable: high rate client input
  State = 2,    // Unreliable: server snapshots
  Event = 3,    // Reliable: chat/inventory/match results
}

// Header flags
export const enum HeaderFlags {
  None = 0,
  Reliable = 1 << 0,      // Message requires acknowledgment
  Ack = 1 << 1,           // This is an acknowledgment packet
  Disconnect = 1 << 2,    // Disconnect notice
}

export interface TransportHeader {
  magic: number;
  version: number;
  connId: number;
  channel: Channel;
  seq: number;
  ack: number;
  ackBits: number;
  flags: number;
}

/**
 * Encode a transport header into a Uint8Array
 */
export function encodeHeader(header: TransportHeader): Uint8Array {
  const buffer = new ArrayBuffer(HEADER_SIZE);
  const view = new DataView(buffer);
  
  let offset = 0;
  view.setUint16(offset, header.magic, false); offset += 2;
  view.setUint8(offset, header.version); offset += 1;
  view.setUint32(offset, header.connId, false); offset += 4;
  view.setUint8(offset, header.channel); offset += 1;
  view.setUint16(offset, header.seq, false); offset += 2;
  view.setUint16(offset, header.ack, false); offset += 2;
  view.setUint32(offset, header.ackBits, false); offset += 4;
  view.setUint8(offset, header.flags); // offset += 1;
  
  return new Uint8Array(buffer);
}

/**
 * Decode a transport header from a Uint8Array
 * Returns null if invalid
 */
export function decodeHeader(data: Uint8Array): TransportHeader | null {
  if (data.length < HEADER_SIZE) {
    return null;
  }
  
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  
  let offset = 0;
  const magic = view.getUint16(offset, false); offset += 2;
  
  if (magic !== MAGIC) {
    return null;
  }
  
  const version = view.getUint8(offset); offset += 1;
  const connId = view.getUint32(offset, false); offset += 4;
  const channel = view.getUint8(offset) as Channel; offset += 1;
  const seq = view.getUint16(offset, false); offset += 2;
  const ack = view.getUint16(offset, false); offset += 2;
  const ackBits = view.getUint32(offset, false); offset += 4;
  const flags = view.getUint8(offset); // offset += 1;
  
  return { magic, version, connId, channel, seq, ack, ackBits, flags };
}

/**
 * Get the payload portion of a datagram (after header)
 */
export function getPayload(data: Uint8Array): Uint8Array {
  return data.slice(HEADER_SIZE);
}

/**
 * Create a complete datagram with header + payload
 */
export function createDatagram(header: TransportHeader, payload: Uint8Array): Uint8Array {
  const headerBytes = encodeHeader(header);
  const datagram = new Uint8Array(HEADER_SIZE + payload.length);
  datagram.set(headerBytes, 0);
  datagram.set(payload, HEADER_SIZE);
  return datagram;
}

/**
 * Create a header with default values
 */
export function createHeader(
  connId: number,
  channel: Channel,
  seq: number,
  options: Partial<Pick<TransportHeader, 'ack' | 'ackBits' | 'flags'>> = {}
): TransportHeader {
  return {
    magic: MAGIC,
    version: PROTOCOL_VERSION,
    connId,
    channel,
    seq,
    ack: options.ack ?? 0,
    ackBits: options.ackBits ?? 0,
    flags: options.flags ?? 0,
  };
}

/**
 * Check if a channel should use reliable delivery
 */
export function isReliableChannel(channel: Channel): boolean {
  return channel === Channel.Control || channel === Channel.Event;
}

/**
 * Sequence number comparison (handles wrapping)
 * Returns true if seq1 > seq2 accounting for 16-bit wraparound
 */
export function seqGreaterThan(seq1: number, seq2: number): boolean {
  return ((seq1 > seq2) && (seq1 - seq2 <= 32768)) ||
         ((seq1 < seq2) && (seq2 - seq1 > 32768));
}

/**
 * Connection state for reliable delivery tracking
 */
export interface ConnectionState {
  connId: number;
  remoteSeq: number;           // Highest received seq from remote
  localSeq: number;            // Next seq to send
  ackBits: number;             // Bitmask of received packets
  lastReceivedTime: number;    // Timestamp for timeout detection
  pendingAcks: Map<number, { data: Uint8Array; sendTime: number; retries: number }>;
}

/**
 * Create a new connection state
 */
export function createConnectionState(connId: number): ConnectionState {
  return {
    connId,
    remoteSeq: 0,
    localSeq: 0,
    ackBits: 0,
    lastReceivedTime: Date.now(),
    pendingAcks: new Map(),
  };
}

/**
 * Update connection state when receiving a packet
 */
export function updateReceivedSeq(state: ConnectionState, seq: number): boolean {
  // Check for duplicate
  if (seq === state.remoteSeq) {
    return false; // Duplicate
  }
  
  if (seqGreaterThan(seq, state.remoteSeq)) {
    // New packet, update ackBits
    const diff = (seq - state.remoteSeq) & 0xFFFF;
    if (diff <= 32) {
      state.ackBits = (state.ackBits << diff) | 1;
    } else {
      state.ackBits = 1;
    }
    state.remoteSeq = seq;
    return true;
  }
  
  // Old packet, check if it's in the ack window
  const diff = (state.remoteSeq - seq) & 0xFFFF;
  if (diff <= 32) {
    const bit = 1 << diff;
    if (state.ackBits & bit) {
      return false; // Already received
    }
    state.ackBits |= bit;
    return true;
  }
  
  return false; // Too old
}

/**
 * Process received acks to clear pending reliable messages
 */
export function processAcks(state: ConnectionState, ack: number, ackBits: number): void {
  // Clear the ack'd packet
  state.pendingAcks.delete(ack);
  
  // Clear packets indicated by ackBits
  for (let i = 0; i < 32; i++) {
    if (ackBits & (1 << i)) {
      state.pendingAcks.delete((ack - i - 1) & 0xFFFF);
    }
  }
}
