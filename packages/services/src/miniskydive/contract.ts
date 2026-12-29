import { createServiceDescriptor } from "../descriptors.js";
import type { MiniSkydiveService } from "./miniSkydiveService.js";

export type { MiniSkydiveService };
export type IMiniSkydiveService = Pick<
  MiniSkydiveService,
  "syncConfig" | "submitPrompt" | "stopTask"
>;

/** MiniSkydive 独立 Host RPC 频道（与 CUA cua-brain / cua-steer 频道完全隔离）。 */
export const IMiniSkydiveService = createServiceDescriptor<IMiniSkydiveService>("mini-skydive");
