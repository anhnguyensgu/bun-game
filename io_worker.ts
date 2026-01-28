/**
 * I/O Worker (optional)
 * 
 * Use for:
 * - Persistence/logging
 * - Non-blocking file writes
 * - Database operations
 * 
 * This worker should NOT block UDP receive or game loop.
 */

import { parentPort } from "worker_threads";

parentPort?.on("message", async (msg: any) => {
  switch (msg.type) {
    case "log":
      // Handle logging
      console.log(`[IO] ${msg.message}`);
      break;
    case "save":
      // Handle persistence (e.g., save game state)
      // await saveToFile(msg.data);
      break;
    default:
      break;
  }
});

console.log("[IO Worker] Ready");
