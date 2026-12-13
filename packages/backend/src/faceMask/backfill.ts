import { FaceMaskSidecarError, type FaceMaskSidecarClient } from "./sidecarClient";
import type { FaceMaskRotation, FaceMaskSidecarResult } from "./types";

const JPEG_PREFIX = "data:image/jpeg;base64,";
const TERMINAL_STATUSES = ["masked", "no_face", "failed"] as const;

export type FaceMaskBackfillDocument = {
  _id: unknown;
  video?: unknown;
  recordIndex?: unknown;
  timestamp?: unknown;
  faceRotation?: unknown;
  faceMaskStatus?: unknown;
};

/**
 * Mongo の PLAYBACK コレクションに必要な最小インターフェース。
 * テストからは同じ形のオブジェクトを渡せる。
 */
export type FaceMaskBackfillCollection = {
  find(filter: Record<string, unknown>): {
    sort(spec: Record<string, 1 | -1>): {
      limit(limit: number): {
        toArray(): Promise<FaceMaskBackfillDocument[]>;
      };
    };
  };
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): Promise<unknown>;
};

export type FaceMaskBackfillBatchOptions = {
  limit: number;
  rotationAuto: boolean;
  upperArchInset: number;
  jpegQuality: number;
  wireframe?: boolean;
  shouldPause?: () => boolean;
  now?: () => Date;
};

export type FaceMaskBackfillBatchResult = {
  processed: number;
  masked: number;
  noFace: number;
  failed: number;
  paused: boolean;
  error?: string;
};

const isRotation = (value: unknown): value is FaceMaskRotation =>
  value === 0 || value === 90 || value === 270;

const rotationCandidates = (
  metadata: unknown,
  rotationAuto: boolean,
): FaceMaskRotation[] => {
  if (!rotationAuto) {
    return [isRotation(metadata) ? metadata : 0];
  }
  if (isRotation(metadata)) return [metadata];
  // 古い録画は faceRotation がない。0度で顔が取れない場合だけ90/270を試す。
  return [0, 90, 270];
};

const setBackfillStatus = async (
  collection: FaceMaskBackfillCollection,
  document: FaceMaskBackfillDocument,
  status: "masked" | "no_face" | "failed",
  rotation: FaceMaskRotation,
  now: () => Date,
  video?: string,
): Promise<void> => {
  await collection.updateOne(
    { _id: document._id },
    {
      $set: {
        ...(video !== undefined ? { video } : {}),
        faceMasked: status === "masked",
        faceMaskStatus: status,
        faceMaskedAt: now(),
        faceMaskVersion: 1,
        faceMaskRotation: rotation,
      },
    },
  );
};

/**
 * Mongo の PLAYBACK から未処理の RECORD 画像を1バッチ処理する。
 * sidecar エラー時はドキュメントを変更せず、error を返して呼び出し側が停止する。
 */
export const runFaceMaskBackfillBatch = async (
  collection: FaceMaskBackfillCollection,
  sidecar: Pick<FaceMaskSidecarClient, "mask">,
  options: FaceMaskBackfillBatchOptions,
): Promise<FaceMaskBackfillBatchResult> => {
  const documents = await collection
    .find({
      video: { $type: "string" },
      faceMaskStatus: { $nin: [...TERMINAL_STATUSES] },
    })
    .sort({ timestamp: 1 })
    .limit(options.limit)
    .toArray();

  const now = options.now ?? (() => new Date());
  let processed = 0;
  let masked = 0;
  let noFace = 0;
  let failed = 0;
  let paused = false;

  for (const document of documents) {
    if (options.shouldPause?.()) {
      paused = true;
      break;
    }

    const video = document.video;
    if (
      typeof video !== "string" ||
      !video.startsWith(JPEG_PREFIX) ||
      video.length === JPEG_PREFIX.length
    ) {
      failed += 1;
      processed += 1;
      await setBackfillStatus(collection, document, "failed", 0, now);
      continue;
    }

    const candidates = rotationCandidates(
      document.faceRotation,
      options.rotationAuto,
    );
    let result: FaceMaskSidecarResult | null = null;
    let rotation: FaceMaskRotation = candidates[0];

    try {
      for (const candidate of candidates) {
        rotation = candidate;
        result = await sidecar.mask({
          base64: video.slice(JPEG_PREFIX.length),
          rotation: candidate,
          requestId: `backfill-${String(document._id)}-${candidate}`,
          upperArchInset: options.upperArchInset,
          jpegQuality: options.jpegQuality,
          wireframe: options.wireframe === true,
        });
        if (result.facesDetected > 0 || candidates.length === 1) break;
      }
    } catch (error) {
      if (error instanceof FaceMaskSidecarError && error.permanent) {
        // 画像不正など、同じ入力を再試行しても成功しないドキュメント。
        failed += 1;
        processed += 1;
        console.warn(
          `[faceMask] backfill permanent error _id=${String(document._id)}: ${error.message}`,
        );
        await setBackfillStatus(collection, document, "failed", rotation, now);
        continue;
      }
      // sidecar停止時は未処理のまま残し、次回起動時に再試行する。
      return {
        processed,
        masked,
        noFace,
        failed,
        paused,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    processed += 1;
    if (result?.facesDetected) {
      if (!result.masked || !result.imageBase64) {
        // 顔を検出したのにマスク画像がない状態はno_faceにしない。
        failed += 1;
        console.warn(
          `[faceMask] backfill detected face without mask _id=${String(document._id)}`,
        );
        await setBackfillStatus(collection, document, "failed", rotation, now);
        continue;
      }
      masked += 1;
      await setBackfillStatus(
        collection,
        document,
        "masked",
        rotation,
        now,
        `${JPEG_PREFIX}${result.imageBase64}`,
      );
    } else {
      noFace += 1;
      await setBackfillStatus(collection, document, "no_face", rotation, now);
    }
  }

  return { processed, masked, noFace, failed, paused };
};
