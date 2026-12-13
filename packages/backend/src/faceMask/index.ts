import { loadFaceMaskConfig } from "./config";
import { FaceMaskService, type FaceMaskBackfillRunner } from "./service";
import { FaceMaskSidecarClient } from "./sidecarClient";
import { FaceMaskStatusRepository } from "./statusRepository";
import {
  runFaceMaskBackfillBatch,
  type FaceMaskBackfillCollection,
} from "./backfill";
import { getMongoDb } from "../mongo/client";
import { streamsRedis } from "../redis/streamsRedis";

export * from "./types";
export { loadFaceMaskConfig, type FaceMaskConfig } from "./config";
export { FaceMaskService } from "./service";
export { FaceMaskSidecarClient, FaceMaskSidecarError } from "./sidecarClient";
export { FaceMaskStatusRepository } from "./statusRepository";
export {
  runFaceMaskBackfillBatch,
  type FaceMaskBackfillBatchOptions,
  type FaceMaskBackfillBatchResult,
  type FaceMaskBackfillCollection,
  type FaceMaskBackfillDocument,
} from "./backfill";

export const faceMaskConfig = loadFaceMaskConfig();

export const faceMaskStatusRepository = new FaceMaskStatusRepository();

export const faceMaskSidecarClient = new FaceMaskSidecarClient(
  faceMaskConfig.sidecarUrl,
  faceMaskConfig.sidecarToken,
  faceMaskConfig.timeoutMs,
);

const faceMaskBackfill: FaceMaskBackfillRunner = {
  async runBatch({ limit, shouldPause }) {
    const db = await getMongoDb();
    const collection =
      db.collection("PLAYBACK") as unknown as FaceMaskBackfillCollection;
    return runFaceMaskBackfillBatch(collection, faceMaskSidecarClient, {
      limit,
      shouldPause,
      rotationAuto: faceMaskConfig.rotationAuto,
      upperArchInset: faceMaskConfig.upperArchInset,
      jpegQuality: faceMaskConfig.jpegQuality,
      wireframe: faceMaskConfig.wireframeEnabled,
    });
  },
};

export const faceMaskService = new FaceMaskService({
  config: faceMaskConfig,
  statusRepository: faceMaskStatusRepository,
  sidecar: faceMaskSidecarClient,
  getEntries: (name, recordIndex) =>
    streamsRedis.getEntriesByRecordIndex(name, recordIndex),
  updateVideo: (name, position, expected, video, status) =>
    streamsRedis.updateVideoAt(name, position, expected, video, status),
  backfill: faceMaskBackfill,
  health: () => faceMaskSidecarClient.health(),
});
