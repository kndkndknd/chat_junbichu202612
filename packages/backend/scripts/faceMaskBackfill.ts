/**
 * faceMaskBackfill.ts
 *
 * MongoDB の PLAYBACK コレクションに退避済みの RECORD JPEG を、
 * ローカルの face-mask sidecar で白抜きして上書きする。
 *
 * 実行:
 *   pnpm -F backend exec tsx scripts/faceMaskBackfill.ts --dry-run --limit 100
 *   pnpm -F backend exec tsx scripts/faceMaskBackfill.ts --apply --limit 1000
 *
 * 必須環境変数:
 *   MONGO_URL / MONGO_DB
 *   FACE_MASK_ENABLED=true
 *   FACE_MASK_SIDECAR_URL (default http://127.0.0.1:8091)
 */
import * as fs from "fs";
import * as path from "path";
import dotenv from "dotenv";

const dotenvPath = path.join(__dirname, "../../..", ".env");
if (fs.existsSync(dotenvPath)) {
  console.log("Loading .env file from:", dotenvPath);
  dotenv.config({ path: dotenvPath });
}

import { closeMongo, getMongoDb } from "../src/mongo/client";
import { loadFaceMaskConfig } from "../src/faceMask/config";
import {
  FaceMaskSidecarClient,
  FaceMaskSidecarError,
} from "../src/faceMask/sidecarClient";
import type { FaceMaskSidecarResult } from "../src/faceMask/types";

const JPEG_PREFIX = "data:image/jpeg;base64,";
const TERMINAL_STATUSES = ["masked", "no_face", "failed"];

type Args = {
  apply: boolean;
  limit: number;
  recordIndex?: number;
  since?: number;
  rotation?: 0 | 90 | 270;
  retryFailed: boolean;
  sleepMs: number;
  help: boolean;
};

const parseArgs = (argv: string[]): Args => {
  const args: Args = {
    apply: false,
    limit: 1000,
    retryFailed: false,
    sleepMs: 0,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--dry-run") args.apply = false;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--retry-failed") args.retryFailed = true;
    else if (arg === "--limit") args.limit = Number(argv[++i]);
    else if (arg === "--record-index") args.recordIndex = Number(argv[++i]);
    else if (arg === "--since") {
      const raw = argv[++i];
      const ts = Date.parse(raw);
      if (!Number.isFinite(ts)) throw new Error(`invalid --since: ${raw}`);
      args.since = ts;
    } else if (arg === "--rotation") {
      const value = Number(argv[++i]);
      if (value !== 0 && value !== 90 && value !== 270) {
        throw new Error("--rotation must be 0, 90 or 270");
      }
      args.rotation = value;
    } else if (arg === "--sleep-ms") args.sleepMs = Number(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isFinite(args.limit) || args.limit <= 0) {
    throw new Error("--limit must be a positive number");
  }
  if (!Number.isFinite(args.sleepMs) || args.sleepMs < 0) {
    throw new Error("--sleep-ms must be >= 0");
  }
  return args;
};

const usage = (): void => {
  console.log(`Usage: faceMaskBackfill.ts [options]

  --dry-run           対象件数とサンプルを表示する（既定）
  --apply             実際にMongoDBを更新する
  --limit N           処理する最大件数（既定1000）
  --record-index N    指定recordIndexだけを対象にする
  --since YYYY-MM-DD  timestampが指定日以降のものだけを対象にする
  --rotation 0|90|270 回転を手動指定する
  --retry-failed      faceMaskStatus=failed も再処理する
  --sleep-ms N        1件ごとの待ち時間（既定0）
  --help              このヘルプ
`);
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const isTerminal = (status: unknown): boolean =>
  typeof status === "string" && TERMINAL_STATUSES.includes(status);

const rotateCandidates = (metadata: unknown): (0 | 90 | 270)[] => {
  if (metadata === 0 || metadata === 90 || metadata === 270) {
    return [metadata];
  }
  return [0, 90, 270];
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  const config = loadFaceMaskConfig();
  if (!config.enabled) {
    throw new Error("FACE_MASK_ENABLED is not true");
  }

  const db = await getMongoDb();
  const col = db.collection("PLAYBACK");

  const filter: Record<string, any> = {
    video: { $type: "string" },
  };
  if (args.recordIndex !== undefined) filter.recordIndex = args.recordIndex;
  if (args.since !== undefined) filter.timestamp = { $gte: args.since };
  if (args.retryFailed) {
    filter.faceMaskStatus = { $nin: ["masked", "no_face"] };
  } else {
    filter.faceMaskStatus = { $nin: TERMINAL_STATUSES };
  }

  const total = await col.countDocuments(filter);
  console.log(`[faceMaskBackfill] target=${total} apply=${args.apply}`);
  if (!args.apply) {
    const samples = await col
      .find(filter, {
        projection: { _id: 0, recordIndex: 1, timestamp: 1, video: 1 },
      })
      .sort({ timestamp: 1 })
      .limit(5)
      .toArray();
    for (const sample of samples) {
      console.log({
        recordIndex: sample.recordIndex,
        timestamp: sample.timestamp,
        videoLength: typeof sample.video === "string" ? sample.video.length : null,
      });
    }
    console.log("[faceMaskBackfill] dry-run: no documents were changed");
    return;
  }

  await col.createIndex(
    { faceMaskStatus: 1, recordIndex: 1, timestamp: 1 },
    { name: "faceMaskStatus_recordIndex_timestamp" },
  );

  const sidecar = new FaceMaskSidecarClient(
    config.sidecarUrl,
    config.sidecarToken,
    config.timeoutMs,
  );

  const docs = await col
    .find(filter)
    .sort({ timestamp: 1 })
    .limit(args.limit)
    .toArray();

  let processed = 0;
  let masked = 0;
  let noFace = 0;
  let failed = 0;

  for (const doc of docs) {
    const video = doc.video;
    if (
      typeof video !== "string" ||
      !video.startsWith(JPEG_PREFIX) ||
      video.length === JPEG_PREFIX.length
    ) {
      failed += 1;
      console.warn(
        `[faceMaskBackfill] skip invalid video _id=${String(doc._id)}`,
      );
      continue;
    }

    const base64 = video.slice(JPEG_PREFIX.length);
    const candidates = args.rotation !== undefined
      ? [args.rotation]
      : rotateCandidates(doc.faceRotation);

    let result: FaceMaskSidecarResult | null = null;
    let rotation: 0 | 90 | 270 = candidates[0];
    let lastError = "";
    let permanentError = false;
    try {
      for (const candidate of candidates) {
        rotation = candidate;
        result = await sidecar.mask({
          base64,
          rotation: candidate,
          requestId: `mongo-${String(doc._id)}-${candidate}`,
          upperArchInset: config.upperArchInset,
          jpegQuality: config.jpegQuality,
        });
        if (result.facesDetected > 0 || candidates.length === 1) break;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      permanentError =
        error instanceof FaceMaskSidecarError && error.permanent;
      result = null;
    }

    if (!result) {
      if (!permanentError) {
        // 一時的なsidecar障害で大量のfailedを作らない。未処理のまま終了し、
        // 再実行時は処理済みドキュメントから再開する。
        throw new Error(
          `[faceMaskBackfill] sidecar unavailable; stopped before _id=${String(doc._id)}: ${lastError}`,
        );
      }
      failed += 1;
      console.error(
        `[faceMaskBackfill] failed _id=${String(doc._id)}: ${lastError}`,
      );
      const set: Record<string, any> = {
        faceMasked: false,
        faceMaskStatus: "failed",
        faceMaskedAt: new Date(),
        faceMaskVersion: 1,
        faceMaskRotation: rotation,
      };
      await col.updateOne({ _id: doc._id }, { $set: set });
    } else if (result.facesDetected > 0) {
      if (!result.masked || !result.imageBase64) {
        // 顔を検出したのにマスク画像がない場合はno_faceにしない。
        failed += 1;
        console.error(
          `[faceMaskBackfill] detected face without mask _id=${String(doc._id)}`,
        );
        await col.updateOne(
          { _id: doc._id },
          {
            $set: {
              faceMasked: false,
              faceMaskStatus: "failed",
              faceMaskedAt: new Date(),
              faceMaskVersion: 1,
              faceMaskRotation: rotation,
            },
          },
        );
      } else {
        masked += 1;
        await col.updateOne(
          { _id: doc._id },
          {
            $set: {
              video: `${JPEG_PREFIX}${result.imageBase64}`,
              faceMasked: true,
              faceMaskStatus: "masked",
              faceMaskedAt: new Date(),
              faceMaskVersion: 1,
              faceMaskRotation: rotation,
            },
          },
        );
      }
    } else {
      noFace += 1;
      await col.updateOne(
        { _id: doc._id },
        {
          $set: {
            faceMasked: false,
            faceMaskStatus: "no_face",
            faceMaskedAt: new Date(),
            faceMaskVersion: 1,
            faceMaskRotation: rotation,
          },
        },
      );
    }

    processed += 1;
    if (processed % 10 === 0 || processed === docs.length) {
      console.log(
        `[faceMaskBackfill] ${processed}/${docs.length} masked=${masked} noFace=${noFace} failed=${failed}`,
      );
    }
    if (args.sleepMs > 0) await sleep(args.sleepMs);
  }

  console.log(
    `[faceMaskBackfill] done processed=${processed} masked=${masked} noFace=${noFace} failed=${failed}`,
  );
};

main()
  .catch((error) => {
    console.error("[faceMaskBackfill] error", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMongo();
  });
