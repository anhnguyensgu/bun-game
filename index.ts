import { Worker } from "worker_threads";
import {
  type TransportHeader,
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
  isReliableChannel,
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
  GameMessage,
  DisconnectReason,
  type Input as InputType,
} from "./src/proto/game/v1/messages";
import {
  SERVER_PORT,
  TICK_RATE,
  TICK_INTERVAL_MS,
  CONNECTION_TIMEOUT_MS,
  RELIABLE_RETRY_INTERVAL_MS,
  RELIABLE_MAX_RETRIES,
  WORLD_WIDTH,
  WORLD_HEIGHT,
} from "./src/constants";

// Client address key for Map lookups
type AddressKey = string;
function makeAddressKey(address: string, port: number): AddressKey {
  return `${address}:${port}`;
}

// Client connection info
interface ClientInfo {
  connId: number;
  playerId: number;
  playerName: string;
  address: string;
  port: number;
  state: ConnectionState;
  joined: boolean;
}

// Server state
const clients = new Map<number, ClientInfo>(); // connId -> ClientInfo
const addressToConnId = new Map<AddressKey, number>(); // address:port -> connId
let nextConnId = 1;
let nextPlayerId = 1;
let serverTick = 0;

// Game loop worker
const gameLoopWorker = new Worker(new URL("./game_loop.ts", import.meta.url).href);

// Input queue to send to game loop
const inputQueue: Array<{ connId: number; input: InputType }> = [];

// UDP Socket
const socket = await Bun.udpSocket({
  port: SERVER_PORT,
  socket: {
    data(socket, buf, port, address) {
      handleDatagram(buf, address, port);
    },
  },
});

console.log(`UDP Game Server listening on port ${SERVER_PORT}`);
console.log(`Tick rate: ${TICK_RATE} Hz`);

/**
 * Handle incoming UDP datagram
 */
function handleDatagram(data: Buffer, address: string, port: number): void {
  const bytes = new Uint8Array(data);
  const header = decodeHeader(bytes);

  if (!header) {
    console.log(`Invalid packet from ${address}:${port}`);
    return;
  }

  const payload = getPayload(bytes);
  const addrKey = makeAddressKey(address, port);

  // Handle new connections (Hello message on Control channel with connId 0)
  if (header.connId === 0 && header.channel === Channel.Control) {
    handleNewConnection(payload, address, port);
    return;
  }

  // Get existing client
  const client = clients.get(header.connId);
  if (!client) {
    console.log(`Unknown connId ${header.connId} from ${address}:${port}`);
    return;
  }

  // Verify address matches
  if (client.address !== address || client.port !== port) {
    console.log(`Address mismatch for connId ${header.connId}`);
    return;
  }

  // Update connection state
  client.state.lastReceivedTime = Date.now();

  // Process acks from this packet
  processAcks(client.state, header.ack, header.ackBits);

  // Check for duplicate packets
  if (!updateReceivedSeq(client.state, header.seq)) {
    return; // Duplicate or out-of-window packet
  }

  // Handle message based on channel
  switch (header.channel) {
    case Channel.Control:
      handleControlMessage(client, payload);
      break;
    case Channel.Input:
      handleInputMessage(client, payload);
      break;
    case Channel.Event:
      handleEventMessage(client, payload);
      break;
  }
}

/**
 * Handle new client connection (Hello message)
 */
function handleNewConnection(payload: Uint8Array, address: string, port: number): void {
  const addrKey = makeAddressKey(address, port);

  // Check if already connected from this address
  const existingConnId = addressToConnId.get(addrKey);
  if (existingConnId) {
    console.log(`Already connected from ${address}:${port}`);
    return;
  }

  // Decode Hello message
  let hello: ReturnType<typeof Hello.decode>;
  try {
    hello = Hello.decode(payload);
  } catch (e) {
    console.log(`Invalid Hello from ${address}:${port}`);
    return;
  }

  console.log(`Hello from ${address}:${port} - version ${hello.protocolVersion}, client ${hello.clientVersion}`);

  // Assign connection ID
  const connId = nextConnId++;
  const connState = createConnectionState(connId);

  const client: ClientInfo = {
    connId,
    playerId: 0,
    playerName: "",
    address,
    port,
    state: connState,
    joined: false,
  };

  clients.set(connId, client);
  addressToConnId.set(addrKey, connId);

  // Send Welcome response
  const welcome: ReturnType<typeof Welcome.create> = {
    connId,
    serverTick,
    tickRate: TICK_RATE,
  };

  sendReliable(client, Channel.Control, Welcome.encode(welcome).finish());
  console.log(`Client ${connId} connected from ${address}:${port}`);
}

/**
 * Handle control channel messages (Join, Disconnect)
 */
function handleControlMessage(client: ClientInfo, payload: Uint8Array): void {
  // Try to decode as GameMessage or individual messages
  let msg: ReturnType<typeof GameMessage.decode>;
  try {
    msg = GameMessage.decode(payload);
  } catch {
    // Try individual message types
    try {
      const join = Join.decode(payload);
      handleJoin(client, join);
      return;
    } catch {
      try {
        const disconnect = Disconnect.decode(payload);
        handleDisconnect(client, disconnect);
        return;
      } catch {
        console.log(`Unknown control message from client ${client.connId}`);
        return;
      }
    }
  }

  if (msg.join) {
    handleJoin(client, msg.join);
  } else if (msg.disconnect) {
    handleDisconnect(client, msg.disconnect);
  }
}

/**
 * Handle Join request
 */
function handleJoin(client: ClientInfo, join: ReturnType<typeof Join.decode>): void {
  if (client.joined) {
    console.log(`Client ${client.connId} already joined`);
    return;
  }

  client.playerId = nextPlayerId++;
  client.playerName = join.playerName || `Player${client.playerId}`;
  client.joined = true;

  // Random spawn position
  const spawnX = Math.random() * (WORLD_WIDTH - 100) + 50;
  const spawnY = Math.random() * (WORLD_HEIGHT - 100) + 50;

  // Notify game loop worker about new player
  gameLoopWorker.postMessage({
    type: "playerJoin",
    connId: client.connId,
    playerId: client.playerId,
    playerName: client.playerName,
    x: spawnX,
    y: spawnY,
  });

  // Send Joined response
  const joined: ReturnType<typeof Joined.create> = {
    playerId: client.playerId,
    spawnX,
    spawnY,
  };

  sendReliable(client, Channel.Control, Joined.encode(joined).finish());
  console.log(`Player ${client.playerName} (${client.playerId}) joined at (${spawnX.toFixed(1)}, ${spawnY.toFixed(1)})`);
}

/**
 * Handle Disconnect
 */
function handleDisconnect(client: ClientInfo, disconnect: ReturnType<typeof Disconnect.decode>): void {
  console.log(`Client ${client.connId} disconnected: ${DisconnectReason[disconnect.reason]}`);
  removeClient(client);
}

/**
 * Handle input channel messages
 */
function handleInputMessage(client: ClientInfo, payload: Uint8Array): void {
  if (!client.joined) {
    return;
  }

  let input: ReturnType<typeof Input.decode>;
  try {
    input = Input.decode(payload);
  } catch {
    console.log(`Invalid input from client ${client.connId}`);
    return;
  }

  // Queue input for game loop
  inputQueue.push({ connId: client.connId, input });
}

/**
 * Handle event channel messages
 */
function handleEventMessage(client: ClientInfo, payload: Uint8Array): void {
  // TODO: Handle chat messages, etc.
}

/**
 * Send a reliable message (with ack tracking)
 */
function sendReliable(client: ClientInfo, channel: Channel, payload: Uint8Array): void {
  const seq = client.state.localSeq++;
  client.state.localSeq &= 0xFFFF; // Wrap at 16 bits

  const header = createHeader(client.connId, channel, seq, {
    ack: client.state.remoteSeq,
    ackBits: client.state.ackBits,
    flags: HeaderFlags.Reliable,
  });

  const datagram = createDatagram(header, payload);

  // Store for potential retransmission
  client.state.pendingAcks.set(seq, {
    data: datagram,
    sendTime: Date.now(),
    retries: 0,
  });

  socket.send(datagram, client.port, client.address);
}

/**
 * Send an unreliable message
 */
function sendUnreliable(client: ClientInfo, channel: Channel, payload: Uint8Array): void {
  const seq = client.state.localSeq++;
  client.state.localSeq &= 0xFFFF;

  const header = createHeader(client.connId, channel, seq, {
    ack: client.state.remoteSeq,
    ackBits: client.state.ackBits,
  });

  const datagram = createDatagram(header, payload);
  socket.send(datagram, client.port, client.address);
}

/**
 * Remove a client connection
 */
function removeClient(client: ClientInfo): void {
  const addrKey = makeAddressKey(client.address, client.port);
  clients.delete(client.connId);
  addressToConnId.delete(addrKey);

  if (client.joined) {
    gameLoopWorker.postMessage({
      type: "playerLeave",
      connId: client.connId,
      playerId: client.playerId,
    });
  }
}

/**
 * Check for timed out connections
 */
function checkTimeouts(): void {
  const now = Date.now();

  for (const client of clients.values()) {
    if (now - client.state.lastReceivedTime > CONNECTION_TIMEOUT_MS) {
      console.log(`Client ${client.connId} timed out`);

      // Send disconnect notice
      const disconnect: ReturnType<typeof Disconnect.create> = {
        reason: DisconnectReason.DISCONNECT_REASON_TIMEOUT,
      };
      sendUnreliable(client, Channel.Control, Disconnect.encode(disconnect).finish());

      removeClient(client);
    }
  }
}

/**
 * Retransmit unacknowledged reliable messages
 */
function retransmitPending(): void {
  const now = Date.now();

  for (const client of clients.values()) {
    for (const [seq, pending] of client.state.pendingAcks) {
      if (now - pending.sendTime > RELIABLE_RETRY_INTERVAL_MS) {
        if (pending.retries >= RELIABLE_MAX_RETRIES) {
          console.log(`Client ${client.connId} failed to ack seq ${seq}, giving up`);
          client.state.pendingAcks.delete(seq);
          continue;
        }

        pending.retries++;
        pending.sendTime = now;
        socket.send(pending.data, client.port, client.address);
      }
    }
  }
}

// Handle messages from game loop worker
gameLoopWorker.on("message", (msg: any) => {
  if (msg.type === "snapshot") {
    broadcastSnapshot(msg.snapshot, msg.ackInputSeqs);
  }
});

/**
 * Broadcast snapshot to all connected clients
 */
function broadcastSnapshot(
  snapshotData: ReturnType<typeof Snapshot.create>,
  ackInputSeqs: Map<number, number>
): void {
  console.log("ack", ackInputSeqs);
  for (const client of clients.values()) {
    if (!client.joined) continue;

    // Create client-specific snapshot with their acked input seq
    const clientSnapshot: ReturnType<typeof Snapshot.create> = {
      ...snapshotData,
      ackInputSeq: ackInputSeqs.get(client.connId) ?? 0,
    };

    sendUnreliable(client, Channel.State, Snapshot.encode(clientSnapshot).finish());
  }
}

// Start the game loop
gameLoopWorker.postMessage({ type: "start" });

// Server tick - send inputs to game loop and do maintenance
setInterval(() => {
  serverTick++;

  // Send queued inputs to game loop
  if (inputQueue.length > 0) {
    gameLoopWorker.postMessage({
      type: "inputs",
      inputs: inputQueue.splice(0),
    });
  }

  // Periodic maintenance
  if (serverTick % TICK_RATE === 0) { // Every second
    checkTimeouts();
  }

  retransmitPending();
}, TICK_INTERVAL_MS);

// Graceful shutdown
process.on("SIGINT", () => {
  console.log("\nShutting down...");

  // Notify all clients
  const disconnect: ReturnType<typeof Disconnect.create> = {
    reason: DisconnectReason.DISCONNECT_REASON_SERVER_SHUTDOWN,
  };
  const payload = Disconnect.encode(disconnect).finish();

  for (const client of clients.values()) {
    sendUnreliable(client, Channel.Control, payload);
  }

  socket.close();
  gameLoopWorker.terminate();
  process.exit(0);
});
