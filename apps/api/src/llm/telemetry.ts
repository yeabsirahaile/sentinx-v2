import { randomBytes } from "node:crypto";
import type { SpanEvent } from "@sentinx/shared";
import { getConfig } from "../config.js";

export function calculateUsdCost(
  promptTokens: number,
  completionTokens: number,
  inputUsdPer1M?: number,
  outputUsdPer1M?: number,
): number {
  const config = getConfig();
  const inRate = inputUsdPer1M ?? config.GEMINI_INPUT_USD_PER_1M;
  const outRate = outputUsdPer1M ?? config.GEMINI_OUTPUT_USD_PER_1M;
  const cost =
    (Math.max(0, promptTokens) / 1_000_000) * inRate +
    (Math.max(0, completionTokens) / 1_000_000) * outRate;
  return Number(cost.toFixed(6));
}

function getLangfuseCredentials(): {
  baseUrl: string;
  secretKey: string;
  projectId: string;
} | null {
  const config = getConfig();
  const secretKey = config.LANGFUSE_SECRET_KEY?.trim();
  const projectId = config.LANGFUSE_PUBLIC_KEY?.trim();
  if (!secretKey || !projectId) {
    return null;
  }
  return {
    baseUrl: config.LANGFUSE_BASE_URL.replace(/\/+$/, ""),
    secretKey,
    projectId,
  };
}

export function isLangfuseEnabled(): boolean {
  return getLangfuseCredentials() !== null;
}

export interface GenerationTelemetryInput {
  name: string;
  model: string;
  input: unknown;
  output: unknown;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  startedAt: Date;
  endedAt: Date;
  metadata?: Record<string, unknown>;
}

interface OtlpAttribute {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean }
    | { arrayValue: { values: Array<{ stringValue: string }> } };
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

function toUnixNano(date: Date): string {
  return (BigInt(date.getTime()) * 1_000_000n).toString();
}

function toTraceId(runId: string): string {
  const hex = runId.replaceAll("-", "").toLowerCase();
  if (/^[0-9a-f]{32}$/.test(hex)) {
    return hex;
  }
  return randomBytes(16).toString("hex");
}

function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

function strAttr(key: string, value: string): OtlpAttribute {
  return { key, value: { stringValue: value } };
}

function intAttr(key: string, value: number): OtlpAttribute {
  return { key, value: { intValue: String(Math.round(value)) } };
}

function jsonAttr(key: string, value: unknown): OtlpAttribute {
  let serialized = "";
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  return strAttr(key, serialized.slice(0, 24_000));
}

function recordToMetadataAttrs(prefix: string, data?: Record<string, unknown>): OtlpAttribute[] {
  if (!data) {
    return [];
  }
  const attrs: OtlpAttribute[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    const key = `${prefix}.${k}`;
    if (typeof v === "string") {
      attrs.push(strAttr(key, v.slice(0, 2000)));
    } else if (typeof v === "number" && Number.isFinite(v)) {
      attrs.push({ key, value: { doubleValue: v } });
    } else if (typeof v === "boolean") {
      attrs.push({ key, value: { boolValue: v } });
    } else {
      attrs.push(jsonAttr(key, v));
    }
  }
  return attrs;
}

/**
 * Per-run telemetry recorder sending complete immutable OTLP/HTTP JSON spans
 * directly to Langfuse Cloud v4 (`POST /api/public/otel/v1/traces`).
 *
 * Gracefully no-ops with structured logs when LANGFUSE_SECRET_KEY / project ID
 * are unset and returns langfuseTraceId = null (never fakes a trace ID).
 */
export class RunTelemetry {
  private readonly creds: ReturnType<typeof getLangfuseCredentials>;
  public readonly traceId: string | null;
  private readonly runId: string;
  private readonly name: string;
  private readonly rootSpanId: string;
  private readonly rootStart: Date;
  private readonly traceAttrs: OtlpAttribute[];
  private readonly traceInput: unknown;
  private readonly childSpans: OtlpSpan[] = [];

  constructor(params: {
    runId: string;
    name: string;
    idempotencyKey: string;
    repo: string;
    prNumber: number;
    headSha: string;
    source: string;
  }) {
    this.runId = params.runId;
    this.name = params.name;
    this.rootSpanId = newSpanId();
    this.rootStart = new Date();
    this.creds = getLangfuseCredentials();
    this.traceInput = {
      repo: params.repo,
      prNumber: params.prNumber,
      headSha: params.headSha,
      source: params.source,
    };

    this.traceAttrs = [
      strAttr("langfuse.trace.name", params.name),
      {
        key: "langfuse.trace.tags",
        value: { arrayValue: { values: [{ stringValue: "sentinx-v2" }, { stringValue: params.source }] } },
      },
      strAttr("langfuse.trace.metadata.idempotencyKey", params.idempotencyKey),
      strAttr("langfuse.trace.metadata.repo", params.repo),
      intAttr("langfuse.trace.metadata.prNumber", params.prNumber),
      strAttr("langfuse.trace.metadata.headSha", params.headSha),
    ];

    if (this.creds) {
      this.traceId = toTraceId(params.runId);
    } else {
      this.traceId = null;
      console.log(
        JSON.stringify({
          level: "info",
          event: "telemetry_trace_noop",
          reason: "LANGFUSE_SECRET_KEY_or_PUBLIC_KEY_unset",
          runId: params.runId,
          idempotencyKey: params.idempotencyKey,
        }),
      );
    }
  }

  recordSpan(span: SpanEvent, input?: unknown, output?: unknown): void {
    if (!this.traceId) {
      console.log(
        JSON.stringify({
          level: "info",
          event: "telemetry_span",
          runId: this.runId,
          stage: span.stage,
          status: span.status,
          durationMs: span.durationMs,
          metadata: span.metadata ?? {},
        }),
      );
      return;
    }

    const attrs: OtlpAttribute[] = [
      ...this.traceAttrs,
      strAttr("langfuse.observation.type", "span"),
      strAttr("langfuse.observation.level", span.status === "error" ? "ERROR" : span.status === "blocked" ? "WARNING" : "DEFAULT"),
      strAttr("langfuse.observation.metadata.status", span.status),
      { key: "langfuse.observation.metadata.durationMs", value: { doubleValue: span.durationMs } },
      ...recordToMetadataAttrs("langfuse.observation.metadata", span.metadata),
    ];

    if (input !== undefined) {
      attrs.push(jsonAttr("langfuse.observation.input", input));
    }
    if (output !== undefined) {
      attrs.push(jsonAttr("langfuse.observation.output", output));
    }

    this.childSpans.push({
      traceId: this.traceId,
      spanId: newSpanId(),
      parentSpanId: this.rootSpanId,
      name: span.stage,
      kind: 1,
      startTimeUnixNano: toUnixNano(new Date(span.startedAt)),
      endTimeUnixNano: toUnixNano(new Date(span.endedAt)),
      attributes: attrs,
      status: {
        code: span.status === "error" ? 2 : 1,
      },
    });
  }

  recordGeneration(gen: GenerationTelemetryInput): void {
    if (!this.traceId) {
      console.log(
        JSON.stringify({
          level: "info",
          event: "telemetry_generation",
          runId: this.runId,
          name: gen.name,
          model: gen.model,
          promptTokens: gen.promptTokens,
          completionTokens: gen.completionTokens,
          totalTokens: gen.totalTokens,
          costUsd: gen.costUsd,
        }),
      );
      return;
    }

    const attrs: OtlpAttribute[] = [
      ...this.traceAttrs,
      strAttr("langfuse.observation.type", "generation"),
      strAttr("langfuse.observation.model.name", gen.model),
      strAttr("gen_ai.request.model", gen.model),
      intAttr("gen_ai.usage.input_tokens", gen.promptTokens),
      intAttr("gen_ai.usage.output_tokens", gen.completionTokens),
      jsonAttr("langfuse.observation.usage_details", {
        input: gen.promptTokens,
        output: gen.completionTokens,
        total: gen.totalTokens,
      }),
      jsonAttr("langfuse.observation.cost_details", {
        total: gen.costUsd,
      }),
      jsonAttr("langfuse.observation.input", gen.input),
      jsonAttr("langfuse.observation.output", gen.output),
      ...recordToMetadataAttrs("langfuse.observation.metadata", gen.metadata),
    ];

    this.childSpans.push({
      traceId: this.traceId,
      spanId: newSpanId(),
      parentSpanId: this.rootSpanId,
      name: gen.name,
      kind: 1,
      startTimeUnixNano: toUnixNano(gen.startedAt),
      endTimeUnixNano: toUnixNano(gen.endedAt),
      attributes: attrs,
      status: { code: 1 },
    });
  }

  async finalize(output: unknown, metadata?: Record<string, unknown>): Promise<string | null> {
    if (!this.traceId || !this.creds) {
      return null;
    }

    const rootEnd = new Date();
    const rootSpan: OtlpSpan = {
      traceId: this.traceId,
      spanId: this.rootSpanId,
      name: this.name,
      kind: 1,
      startTimeUnixNano: toUnixNano(this.rootStart),
      endTimeUnixNano: toUnixNano(rootEnd),
      attributes: [
        ...this.traceAttrs,
        strAttr("langfuse.observation.type", "span"),
        jsonAttr("langfuse.observation.input", this.traceInput),
        jsonAttr("langfuse.observation.output", output),
        ...recordToMetadataAttrs("langfuse.observation.metadata", metadata),
      ],
      status: { code: 1 },
    };

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [strAttr("service.name", "sentinx-v2-api")],
          },
          scopeSpans: [
            {
              scope: { name: "sentinx-v2-telemetry", version: "0.2.0" },
              spans: [rootSpan, ...this.childSpans],
            },
          ],
        },
      ],
    };

    try {
      const res = await fetch(`${this.creds.baseUrl}/api/public/otel/v1/traces`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.creds.secretKey}`,
          "langfuse-project-id": this.creds.projectId,
          "x-langfuse-ingestion-version": "4",
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        console.warn(
          `[telemetry] Langfuse OTLP ingestion returned HTTP ${res.status}: ${bodyText.slice(0, 300)}`,
        );
        return null;
      }
      return this.traceId;
    } catch (err) {
      console.warn("[telemetry] Failed to export OTLP trace to Langfuse:", err);
      return null;
    }
  }
}

export async function shutdownTelemetry(): Promise<void> {
  // OTLP traces are flushed directly via fetch() on RunTelemetry.finalize()
}
