import {
  ServiceChannels,
  type ModelCapabilityProbeRequest,
  type ModelCapabilityProbeResult,
} from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/** 模型能力按需三态探针服务接口（browser-safe 契约，绝不引入 Node 依赖）。 */
export interface IModelCapabilityProbeService {
  probe(
    input: ModelCapabilityProbeRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ModelCapabilityProbeResult>;
}

export const IModelCapabilityProbeService = createServiceDescriptor<IModelCapabilityProbeService>(
  ServiceChannels.ModelCapabilityProbe,
);
