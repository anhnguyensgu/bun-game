## Bun UDP + Protobuf authoritative game server plan

### Goals
- Serve native clients over **UDP**.
- Use **Protobuf** as the **shared, single source of truth** for message formats (no hand-written per-side models).
- Run an **authoritative server simulation**: clients send **inputs**; server computes positions/physics and broadcasts snapshots.

### Recommended approach (and alternative)
- **Approach A (recommended)**: UDP + small custom reliability header + Protobuf payloads.
  - Why: you get ordering/acks for the few messages that must be reliable, while keeping hot-path messages (inputs/snapshots) fast and small.
- **Approach B (heavier)**: full ENet-like reliable channels layer for everything (retransmit windows, packet coalescing, fragmentation/reassembly).
  - Why not first: more code and edge cases; most games only need reliable for control/events.

### Protocol design

#### Datagram layout
- Each UDP datagram:
  - `[TransportHeader][ProtobufPayloadBytes]`
- **TransportHeader** is fixed-size and **not Protobuf**.
  - Contains `magic`, `version`, `connId`, `channel`, `seq`, `ack`, `ackBits`, `flags`.
  - Enables:
    - lightweight reliability for selected messages
    - duplicate/out-of-order rejection
    - connection mapping

#### Channels
- `control`: reliable (hello/join/leave)
- `input`: usually unreliable (high rate)
- `state`: usually unreliable (snapshots)
- `event`: reliable (chat/inventory/match results)

#### Protobuf schema (shared)
Create `proto/game/v1/messages.proto` with:
- `Hello`, `Welcome`, `Join`, `Joined`, `Disconnect`
- `Input` (includes both styles)
  - `buttons` bitmask (recommended)
  - `move_x/move_y` axes (optional)
  - `aim_x/aim_y` (optional)
  - `client_tick`, `input_seq`
- `Snapshot` with `server_tick`, `ack_input_seq`, `repeated Entity`

#### Authoritative movement rule
- Client never sends `x,y` position.
- Server applies input to a per-player state:
  - velocity/accel caps
  - integrates using fixed dt per tick
  - resolves world bounds/collisions (initially simple)
- Server sends `Snapshot` with authoritative positions.

### Server architecture in this repo
This repo already has worker scaffolding:
- `index.ts` spawns workers (`game_loop.ts`, `io_worker.ts`).
- `game_loop.ts` currently ticks at 20Hz and logs.

Planned structure:
- **Main thread**: owns the UDP socket (receive datagrams, send datagrams).
- **Game loop worker**: owns authoritative world state and processes input queues at fixed tick.
- Messages between main thread and worker are in-memory (not protobuf); protobuf is for network payloads.

```mermaid
sequenceDiagram
participant Client
participant UdpIO as BunUdpSocket
participant Game as GameLoopWorker

Client->>UdpIO: UDP datagram (Header + Input protobuf)
UdpIO->>Game: enqueueInput(connId,input)
Game->>Game: simulateTick(fixed_dt)
Game->>UdpIO: snapshotFor(connId)/broadcast
UdpIO->>Client: UDP datagram (Header + Snapshot protobuf)
```

### Files to add/change
- Add `proto/game/v1/messages.proto`
- Add Buf-based generation config:
  - `buf.yaml`
  - `buf.gen.yaml`
- Add generated TS protobuf module (location depends on generator choice)
  - Prefer `ts-proto` output to `src/proto/` or `generated/`
- Update `index.ts`
  - Create/bind UDP socket (`Bun.udpSocket`) and wire to workers.
  - Use robust worker URL resolution (ESM-friendly).
- Update `game_loop.ts`
  - Maintain `Map<connId, PlayerState>` and fixed tick.
  - Apply inputs to compute authoritative movement.
- (Optional) Update `io_worker.ts` or remove its role
  - If you keep it: use for persistence/logging; do not block UDP receive.

### Reliability scope (minimal viable)
- Implement ack tracking in `TransportHeader`.
- Only mark these as reliable:
  - `Hello/Welcome/Join/Joined/Disconnect`
- Leave these unreliable:
  - `Input` (client resends newest input every frame anyway)
  - `Snapshot` (new snapshot supersedes old)

### Local test plan (server-only)
- Add a small “UDP probe” script (Bun) that:
  - sends `Hello` then `Join`
  - sends a stream of `Input`
  - prints received `Snapshot`
- Validate:
  - server movement changes only by inputs
  - no trust of client `x,y`
  - basic disconnect timeout (no packets for N seconds)

### Decisions locked in by this plan
- Use Protobuf for payloads (shared schema).
- Use a small custom UDP transport header for connId/seq/acks.
- Authoritative server movement (client sends inputs only).

