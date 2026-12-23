import { Redis } from "ioredis";
import type { SseEvent } from "@sentinx/shared";
import { getConfig } from "../config.js";

let sharedClient: Redis | null = null;

/**
 * Creates a dedicated ioredis connection suitable for BullMQ workers or
 * blocking Pub/Sub subscribers (maxRetriesPerRequest MUST be null for BullMQ).
 */
export function createRedisConnection(): Redis {
  const config = getConfig();
  return new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}

export function getRedisClient(): Redis {
  if (!sharedClient) {
    sharedClient = createRedisConnection();
  }
  return sharedClient;
}

export function getRunEventsChannel(runId: string): string {
  return `sentinx:run:${runId}`;
}

export async function publishRunEvent(event: SseEvent): Promise<void> {
  try {
    const client = getRedisClient();
    await client.publish(getRunEventsChannel(event.runId), JSON.stringify(event));
  } catch (err) {
    // Telemetry/SSE streaming failures should not crash core audit execution
    console.warn("[redis] Failed to publish SSE event:", err);
  }
}

export interface RedisHealth {
  ok: boolean;
  latencyMs: number;
  maxMemoryPolicy?: string;
  error?: string;
}

export async function checkRedisHealth(): Promise<RedisHealth> {
  const startedAt = performance.now();
  try {
    const client = getRedisClient();
    const pong = await client.ping();
    let maxMemoryPolicy: string | undefined;
    try {
      const cfg = await client.config("GET", "maxmemory-policy");
      if (Array.isArray(cfg) && typeof cfg[1] === "string") {
        maxMemoryPolicy = cfg[1];
      }
    } catch {
      // Managed Redis providers may disable CONFIG GET
    }
    return {
      ok: pong === "PONG",
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      ...(maxMemoryPolicy ? { maxMemoryPolicy } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function closeRedisConnections(): Promise<void> {
  if (sharedClient) {
    const client = sharedClient;
    sharedClient = null;
    await client.quit();
  }
}
