import { loadFaceMaskConfig } from "./config";
import { FaceMaskService } from "./service";
import { FaceMaskSidecarClient } from "./sidecarClient";
import { FaceMaskStatusRepository } from "./statusRepository";
import { streamsRedis } from "../redis/streamsRedis";

export * from "./types";
export { loadFaceMaskConfig, type FaceMaskConfig } from "./config";
export { FaceMaskService } from "./service";
export { FaceMaskSidecarClient, FaceMaskSidecarError } from "./sidecarClient";
export { FaceMaskStatusRepository } from "./statusRepository";

export const faceMaskConfig = loadFaceMaskConfig();

export const faceMaskStatusRepository = new FaceMaskStatusRepository();

export const faceMaskSidecarClient = new FaceMaskSidecarClient(
  faceMaskConfig.sidecarUrl,
  faceMaskConfig.sidecarToken,
  faceMaskConfig.timeoutMs,
);

export const faceMaskService = new FaceMaskService({
  config: faceMaskConfig,
  statusRepository: faceMaskStatusRepository,
  sidecar: faceMaskSidecarClient,
  getEntries: (name, recordIndex) =>
    streamsRedis.getEntriesByRecordIndex(name, recordIndex),
  updateVideo: (name, position, expected, video, status) =>
    streamsRedis.updateVideoAt(name, position, expected, video, status),
  health: () => faceMaskSidecarClient.health(),
});
