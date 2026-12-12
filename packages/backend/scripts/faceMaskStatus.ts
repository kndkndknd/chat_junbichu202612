/**
 * faceMaskStatus.ts
 *
 * RECORD白抜き状態の確認と手動リトライ。
 *
 * 実行:
 *   pnpm -F backend exec tsx scripts/faceMaskStatus.ts --list
 *   pnpm -F backend exec tsx scripts/faceMaskStatus.ts --health
 *   pnpm -F backend exec tsx scripts/faceMaskStatus.ts --retry 42
 */
import * as fs from "fs";
import * as path from "path";
import dotenv from "dotenv";

const dotenvPath = path.join(__dirname, "../../..", ".env");
if (fs.existsSync(dotenvPath)) {
  console.log("Loading .env file from:", dotenvPath);
  dotenv.config({ path: dotenvPath });
}

import { redis } from "../src/redis/client";
import { streamsRedis } from "../src/redis/streamsRedis";
import { loadFaceMaskConfig } from "../src/faceMask/config";
import { FaceMaskService } from "../src/faceMask/service";
import { FaceMaskSidecarClient } from "../src/faceMask/sidecarClient";
import { FaceMaskStatusRepository } from "../src/faceMask/statusRepository";

type Args = {
  list: boolean;
  health: boolean;
  retry?: number;
  json: boolean;
  timeoutMs: number;
};

const parseArgs = (argv: string[]): Args => {
  const args: Args = {
    list: true,
    health: false,
    json: false,
    timeoutMs: 30_000,
  };
  let actionSpecified = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--list") {
      args.list = true;
      args.health = false;
      args.retry = undefined;
      actionSpecified = true;
    } else if (arg === "--health") {
      args.health = true;
      args.list = false;
      args.retry = undefined;
      actionSpecified = true;
    } else if (arg === "--retry") {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error("--retry requires a non-negative integer");
      }
      args.retry = value;
      args.list = false;
      args.health = false;
      actionSpecified = true;
    } else if (arg === "--json") {
      args.json = true;
    } else if (arg === "--timeout-ms") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error("--timeout-ms must be positive");
      }
      args.timeoutMs = value;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!actionSpecified) args.list = true;
  return args;
};

const printUsage = (): void => {
  console.log(`Usage: faceMaskStatus.ts [options]

  --list              状態一覧（既定）
  --health            sidecar health を確認
  --retry N           recordIndex N を再処理
  --timeout-ms N      再処理待ちのタイムアウト（既定30000）
  --json              JSONで出力
  --help              ヘルプ
`);
};

const printStatuses = (
  statuses: Awaited<ReturnType<FaceMaskStatusRepository["loadAll"]>>,
  json: boolean,
): void => {
  if (json) {
    console.log(JSON.stringify({ ok: true, records: statuses }, null, 2));
    return;
  }
  if (statuses.length === 0) {
    console.log("no face-mask records");
    return;
  }
  console.log(
    "recordIndex status      processed total masked noFace failed rotation",
  );
  for (const status of statuses.sort((a, b) => b.recordIndex - a.recordIndex)) {
    console.log(
      [
        String(status.recordIndex).padEnd(11),
        String(status.status).padEnd(11),
        String(status.processed).padEnd(9),
        String(status.total).padEnd(5),
        String(status.masked).padEnd(6),
        String(status.noFace).padEnd(6),
        String(status.failedCount).padEnd(6),
        String(status.rotation ?? "-"),
      ].join(" "),
    );
  }
};

const waitForTerminal = async (
  service: FaceMaskService,
  recordIndex: number,
  timeoutMs: number,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = service.getStatus(recordIndex);
    if (status?.status === "ready" || status?.status === "failed") {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(JSON.stringify(service.getStatus(recordIndex), null, 2));
  console.log("[faceMaskStatus] timeout waiting for completion");
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  const config = loadFaceMaskConfig();
  const repository = new FaceMaskStatusRepository();

  if (args.list) {
    printStatuses(await repository.loadAll(), args.json);
    return;
  }

  const sidecar = new FaceMaskSidecarClient(
    config.sidecarUrl,
    config.sidecarToken,
    config.timeoutMs,
  );

  if (args.health) {
    const sidecarHealthy = await sidecar.health();
    if (args.json) {
      console.log(
        JSON.stringify(
          { ok: true, enabled: config.enabled, sidecarHealthy },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `enabled=${config.enabled} sidecarHealthy=${sidecarHealthy} url=${config.sidecarUrl}`,
      );
    }
    return;
  }

  if (args.retry !== undefined) {
    if (!config.enabled) {
      throw new Error("FACE_MASK_ENABLED is not true");
    }
    const service = new FaceMaskService({
      config,
      statusRepository: repository,
      sidecar,
      getEntries: (name, recordIndex) =>
        streamsRedis.getEntriesByRecordIndex(name, recordIndex),
      updateVideo: (name, position, expected, video, status) =>
        streamsRedis.updateVideoAt(name, position, expected, video, status),
      health: () => sidecar.health(),
    });
    await service.retry(args.retry);
    await waitForTerminal(service, args.retry, args.timeoutMs);
  }
};

main()
  .catch((error) => {
    console.error("[faceMaskStatus] error", error);
    process.exitCode = 1;
  })
  .finally(() => {
    redis.disconnect();
  });
