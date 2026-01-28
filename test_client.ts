/**
 * UDP Probe Test Client
 * 
 * Tests the UDP game server by:
 * 1. Sending Hello and receiving Welcome
 * 2. Sending Join and receiving Joined
 * 3. Sending a stream of Input messages
 * 4. Printing received Snapshots
 */

import {
  Channel,
  HeaderFlags,
  HEADER_SIZE,
  decodeHeader,
  getPayload,
  createDatagram,
  createHeader,
  createConnectionState,
  updateReceivedSeq,
  processAcks,
  type ConnectionState,
} from "./src/transport";
import {
  Hello,
  Welcome,
  Join,
  Joined,
  Disconnect,
  Input,
  Snapshot,
  DisconnectReason,
  EntityType,
} from "./src/proto/game/v1/messages";
import {
  SERVER_PORT,
  BUTTON_UP,
  BUTTON_DOWN,
  BUTTON_LEFT,
  BUTTON_RIGHT,
} from "./src/constants";

const SERVER_HOST = "127.0.0.1";

// Client state
let connId = 0;
let playerId = 0;
let inputSeq = 0;
let localSeq = 0;
let remoteSeq = 0;
let ackBits = 0;
let connected = false;
let joined = false;

// Movement simulation
let moveDirection = 0; // 0: right, 1: down, 2: left, 3: up
let moveTicks = 0;

// Create UDP socket
const socket = await Bun.udpSocket({
  socket: {
    data(socket, buf, port, address) {
      handleDatagram(new Uint8Array(buf));
    },
  },
});

console.log("UDP Test Client started");
console.log(`Connecting to ${SERVER_HOST}:${SERVER_PORT}...`);

/**
 * Handle incoming datagram
 */
function handleDatagram(data: Uint8Array): void {
  const header = decodeHeader(data);
  if (!header) {
    console.log("Invalid packet received");
    return;
  }
  
  const payload = getPayload(data);
  
  // Update ack tracking
  remoteSeq = header.seq;
  processReceivedAck(header.ack, header.ackBits);
  
  switch (header.channel) {
    case Channel.Control:
      handleControlMessage(payload);
      break;
    case Channel.State:
      handleStateMessage(payload);
      break;
  }
}

/**
 * Process received acks
 */
function processReceivedAck(ack: number, bits: number): void {
  // In a full implementation, we'd track pending reliable messages
  // For this test client, we just log
}

/**
 * Handle control channel messages
 */
function handleControlMessage(payload: Uint8Array): void {
  // Try Welcome
  try {
    const welcome = Welcome.decode(payload);
    if (welcome.connId > 0) {
      connId = welcome.connId;
      connected = true;
      console.log(`Connected! connId=${connId}, serverTick=${welcome.serverTick}, tickRate=${welcome.tickRate}`);
      
      // Send Join
      setTimeout(sendJoin, 100);
      return;
    }
  } catch {}
  
  // Try Joined
  try {
    const joined_ = Joined.decode(payload);
    if (joined_.playerId > 0) {
      playerId = joined_.playerId;
      joined = true;
      console.log(`Joined! playerId=${playerId}, spawn=(${joined_.spawnX.toFixed(1)}, ${joined_.spawnY.toFixed(1)})`);
      
      // Start sending inputs
      startInputLoop();
      return;
    }
  } catch {}
  
  // Try Disconnect
  try {
    const disconnect = Disconnect.decode(payload);
    console.log(`Disconnected: ${DisconnectReason[disconnect.reason]}`);
    process.exit(0);
  } catch {}
}

/**
 * Handle state channel messages (snapshots)
 */
function handleStateMessage(payload: Uint8Array): void {
  try {
    const snapshot = Snapshot.decode(payload);
    
    // Find our player entity
    const ourEntity = snapshot.entities.find(e => e.entityId === playerId);
    
    console.log(
      `Snapshot tick=${snapshot.serverTick}, ackInput=${snapshot.ackInputSeq}, ` +
      `entities=${snapshot.entities.length}` +
      (ourEntity ? `, pos=(${ourEntity.x.toFixed(1)}, ${ourEntity.y.toFixed(1)})` : "")
    );
  } catch (e) {
    console.log("Failed to decode snapshot:", e);
  }
}

/**
 * Send Hello to initiate connection
 */
function sendHello(): void {
  const hello: ReturnType<typeof Hello.create> = {
    protocolVersion: 1,
    clientVersion: "test-client-1.0",
  };
  
  const header = createHeader(0, Channel.Control, localSeq++, {
    flags: HeaderFlags.Reliable,
  });
  
  const datagram = createDatagram(header, Hello.encode(hello).finish());
  socket.send(datagram, SERVER_PORT, SERVER_HOST);
  console.log("Sent Hello");
}

/**
 * Send Join request
 */
function sendJoin(): void {
  const join: ReturnType<typeof Join.create> = {
    playerName: "TestPlayer",
  };
  
  const header = createHeader(connId, Channel.Control, localSeq++, {
    ack: remoteSeq,
    ackBits,
    flags: HeaderFlags.Reliable,
  });
  
  const datagram = createDatagram(header, Join.encode(join).finish());
  socket.send(datagram, SERVER_PORT, SERVER_HOST);
  console.log("Sent Join");
}

/**
 * Send input
 */
function sendInput(): void {
  if (!joined) return;
  
  // Change direction every 40 ticks (2 seconds at 20Hz)
  moveTicks++;
  if (moveTicks >= 40) {
    moveTicks = 0;
    moveDirection = (moveDirection + 1) % 4;
  }
  
  // Set buttons based on direction
  let buttons = 0;
  switch (moveDirection) {
    case 0: buttons = BUTTON_RIGHT; break;
    case 1: buttons = BUTTON_DOWN; break;
    case 2: buttons = BUTTON_LEFT; break;
    case 3: buttons = BUTTON_UP; break;
  }
  
  const input: ReturnType<typeof Input.create> = {
    buttons,
    moveX: 0,
    moveY: 0,
    aimX: 0,
    aimY: 0,
    clientTick: moveTicks,
    inputSeq: ++inputSeq,
  };
  
  const header = createHeader(connId, Channel.Input, localSeq++, {
    ack: remoteSeq,
    ackBits,
  });
  
  const datagram = createDatagram(header, Input.encode(input).finish());
  socket.send(datagram, SERVER_PORT, SERVER_HOST);
}

/**
 * Start input sending loop
 */
function startInputLoop(): void {
  console.log("Starting input loop (moving in square pattern)...");
  console.log("Press Ctrl+C to disconnect");
  
  // Send input at 20Hz (matching server tick rate)
  setInterval(sendInput, 50);
}

/**
 * Send disconnect
 */
function sendDisconnect(): void {
  const disconnect: ReturnType<typeof Disconnect.create> = {
    reason: DisconnectReason.DISCONNECT_REASON_CLIENT_QUIT,
  };
  
  const header = createHeader(connId, Channel.Control, localSeq++, {
    ack: remoteSeq,
    ackBits,
    flags: HeaderFlags.Reliable,
  });
  
  const datagram = createDatagram(header, Disconnect.encode(disconnect).finish());
  socket.send(datagram, SERVER_PORT, SERVER_HOST);
  console.log("Sent Disconnect");
}

// Graceful shutdown
process.on("SIGINT", () => {
  console.log("\nDisconnecting...");
  if (connected) {
    sendDisconnect();
  }
  setTimeout(() => {
    socket.close();
    process.exit(0);
  }, 100);
});

// Start connection
sendHello();

// Retry Hello if no response
setTimeout(() => {
  if (!connected) {
    console.log("No response, retrying Hello...");
    sendHello();
  }
}, 1000);

setTimeout(() => {
  if (!connected) {
    console.log("Server not responding. Make sure it's running with: bun run index.ts");
    process.exit(1);
  }
}, 3000);
