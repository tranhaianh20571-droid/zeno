import { z } from "zod";

export const MODEL_CAPABILITY_PROBE_IDS = [
  "image",
  "pdf",
  "structuredOutput",
  "midConversationSystemMessage",
  "video",
  "nativeWebSearch",
] as const;

export const DEFAULT_MODEL_CAPABILITY_PROBE_IDS = [
  "image",
  "pdf",
  "structuredOutput",
  "midConversationSystemMessage",
] as const;

export const modelCapabilityProbeIdSchema = z.enum(MODEL_CAPABILITY_PROBE_IDS);
export type ModelCapabilityProbeId = z.infer<typeof modelCapabilityProbeIdSchema>;

export const modelCapabilityProbeStatusSchema = z.enum([
  "supported",
  "unsupported",
  "unknown",
]);
export type ModelCapabilityProbeStatus = z.infer<typeof modelCapabilityProbeStatusSchema>;

export const modelCapabilityProbeRequestSchema = z
  .object({
    apiType: z.enum([
      "openai-chat-completions",
      "openai-responses",
      "anthropic-messages",
      "google-generative-ai",
    ]),
    baseUrl: z.string().trim().min(1).max(2048),
    apiKey: z.string().max(4096).optional(),
    providerId: z.string().trim().max(256).optional(),
    modelId: z.string().trim().min(1).max(256),
    probes: z.array(modelCapabilityProbeIdSchema).min(1).max(6),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type ModelCapabilityProbeRequest = z.infer<typeof modelCapabilityProbeRequestSchema>;

export const modelCapabilityProbeItemResultSchema = z
  .object({
    id: modelCapabilityProbeIdSchema,
    status: modelCapabilityProbeStatusSchema,
    latencyMs: z.number().int().nonnegative(),
    statusCode: z.number().int().nullable().optional(),
    detail: z.string().max(240).optional(),
    error: z.string().max(400).optional(),
  })
  .strict();
export type ModelCapabilityProbeItemResult = z.infer<typeof modelCapabilityProbeItemResultSchema>;

export const modelCapabilityProbeResultSchema = z
  .object({
    ok: z.boolean(),
    items: z.array(modelCapabilityProbeItemResultSchema),
  })
  .strict();
export type ModelCapabilityProbeResult = z.infer<typeof modelCapabilityProbeResultSchema>;
