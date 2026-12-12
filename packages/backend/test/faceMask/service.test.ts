import { describe, expect, test, vi } from "vitest";
import type { FaceMaskConfig } from "../../src/faceMask/config";
import {
  FaceMaskService,
  type FaceMaskBackfillRunner,
} from "../../src/faceMask/service";
import type { FaceMaskRecordStatus } from "../../src/faceMask/types";
import type { RecordStreamEntry } from "../../src/redis/streamsRedis";

const JPEG = "data:image/jpeg;base64,AAAA";

const makeConfig = (
  overrides: Partial<FaceMaskConfig> = {},
): FaceMaskConfig => ({
  enabled: true,
  sidecarUrl: "http://127.0.0.1:8091",
  sidecarToken: null,
  apiToken: null,
  timeoutMs: 1000,
  settleMs: 1,
  maxWaitMs: 1000,
  retryDelayMs: 10,
  jpegQuality: 90,
  upperArchInset: 0.2,
  statusRetention: 200,
  rotationAuto: true,
  backfillEnabled: false,
  backfillBatch: 100,
  ...overrides,
});

const makeEntry = (
  overrides: Partial<RecordStreamEntry["entry"]> = {},
  position = 0,
): RecordStreamEntry => ({
  position,
  raw: "",
  entry: {
    source: "PLAYBACK",
    audio: new ArrayBuffer(0),
    video: JPEG,
    bufferSize: 1,
    duration: 1,
    timestamp: 1000 + position,
    recordIndex: 1,
    faceRotation: 0,
    ...overrides,
  },
});

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const makeStatus = (
  recordIndex: number,
  status: FaceMaskRecordStatus["status"],
): FaceMaskRecordStatus => ({
  recordIndex,
  status,
  total: 30,
  processed: 30,
  masked: 30,
  noFace: 0,
  failedCount: 0,
});

const makeService = (
  options: {
    config?: Partial<FaceMaskConfig>;
    entries?: RecordStreamEntry[];
    statuses?: FaceMaskRecordStatus[];
    mask?: ReturnType<typeof vi.fn>;
    updateVideo?: ReturnType<typeof vi.fn>;
    backfill?: FaceMaskBackfillRunner;
    health?: () => Promise<boolean>;
  } = {},
) => {
  const sidecarMask =
    options.mask ??
    vi.fn(async () => ({
      facesDetected: 1,
      masked: true,
      imageBase64: "BBBB",
      rotationUsed: 0,
      processingMs: 1,
    }));
  const updateVideo =
    options.updateVideo ?? vi.fn(async () => "updated" as const);
  const statusRepository = {
    loadAll: vi.fn(async () => options.statuses ?? []),
    save: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
  const service = new FaceMaskService({
    config: makeConfig(options.config),
    statusRepository,
    sidecar: { mask: sidecarMask },
    getEntries: vi.fn(async () => options.entries ?? [makeEntry()]),
    updateVideo,
    backfill: options.backfill,
    health: options.health,
  });
  return { service, sidecarMask, updateVideo, statusRepository };
};

describe("FaceMaskService", () => {
  test("録画終了後に1フレームを処理し、readyで再生可能になる", async () => {
    const { service, updateVideo } = makeService();

    await service.beginRecording(1);
    expect(service.isBlocked(1)).toBe(true);
    await service.noteChunk(1);
    await wait(30);

    expect(updateVideo).toHaveBeenCalledWith(
      "PLAYBACK",
      0,
      expect.objectContaining({ recordIndex: 1 }),
      "data:image/jpeg;base64,BBBB",
      "masked",
    );
    expect(service.isBlocked(1)).toBe(false);
    expect(service.getStatus(1)?.status).toBe("ready");
    expect(service.getStatus(1)?.masked).toBe(1);
  });

  test("顔0件は元動画を維持してno_faceでreadyにする", async () => {
    const mask = vi.fn(async () => ({
      facesDetected: 0,
      masked: false,
      rotationUsed: 0,
      processingMs: 1,
    }));
    const { service, updateVideo } = makeService({ mask });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(30);

    expect(updateVideo).toHaveBeenCalledWith(
      "PLAYBACK",
      0,
      expect.objectContaining({ recordIndex: 1 }),
      JPEG,
      "no_face",
    );
    expect(service.getStatus(1)?.noFace).toBe(1);
    expect(service.isBlocked(1)).toBe(false);
  });

  test("faceRotation がない古い録画は0度で顔が取れない場合だけ90/270を試す", async () => {
    const mask = vi
      .fn()
      .mockResolvedValueOnce({
        facesDetected: 0,
        masked: false,
        rotationUsed: 0,
        processingMs: 1,
      })
      .mockResolvedValueOnce({
        facesDetected: 1,
        masked: false,
        rotationUsed: 90,
        processingMs: 1,
      })
      .mockResolvedValueOnce({
        facesDetected: 1,
        masked: true,
        imageBase64: "CCCC",
        rotationUsed: 90,
        processingMs: 1,
      });
    const { service } = makeService({
      entries: [makeEntry({ faceRotation: undefined })],
      mask,
    });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(30);

    expect(mask).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ rotation: 90, detectOnly: true }),
    );
    expect(mask).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ rotation: 90, detectOnly: false }),
    );
    expect(service.getStatus(1)?.rotation).toBe(90);
    expect(service.getStatus(1)?.rotationSource).toBe("auto");
  });

  test("状態がないrecordIndexはensurePlayableでキューに積む", async () => {
    const { service } = makeService({ entries: [] });

    const playable = await service.ensurePlayable(9);

    expect(playable).toBe(false);
    await wait(20);
    expect(service.getStatus(9)?.status).toBe("ready");
    expect(service.isBlocked(9)).toBe(false);
  });

  test("sidecarエラーはmaxWaitまで再試行し、最後はfailedで再生可能にする", async () => {
    const mask = vi.fn(async () => {
      throw new Error("sidecar down");
    });
    const { service, updateVideo } = makeService({
      config: { maxWaitMs: 20, retryDelayMs: 5 },
      mask,
    });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(80);

    expect(mask.mock.calls.length).toBeGreaterThan(1);
    expect(updateVideo).toHaveBeenCalledWith(
      "PLAYBACK",
      0,
      expect.objectContaining({ recordIndex: 1 }),
      JPEG,
      "failed",
    );
    expect(service.getStatus(1)?.status).toBe("failed");
    expect(service.isBlocked(1)).toBe(false);
  });

  test("FACE_MASK_ROTATION_AUTO=false のときは90/270を試さない", async () => {
    const mask = vi.fn(async () => ({
      facesDetected: 0,
      masked: false,
      rotationUsed: 0,
      processingMs: 1,
    }));
    const { service } = makeService({
      config: { rotationAuto: false },
      entries: [makeEntry({ faceRotation: undefined })],
      mask,
    });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(30);

    expect(mask).toHaveBeenCalledTimes(1);
    expect(service.getStatus(1)?.noFace).toBe(1);
  });

  test("保持件数を超えた古いterminal状態を起動時に削除する", async () => {
    const statuses = [1, 2, 3, 4].map((index) =>
      makeStatus(index, "ready"),
    );
    const { service, statusRepository } = makeService({
      config: { statusRetention: 2 },
      statuses,
    });

    await service.init();
    await wait(20);

    expect(statusRepository.remove).toHaveBeenCalledWith(1);
    expect(statusRepository.remove).toHaveBeenCalledWith(2);
    expect(service.getStatus(1)).toBeNull();
    expect(service.getStatus(2)).toBeNull();
    expect(service.getStatus(3)?.status).toBe("ready");
    expect(service.getStatus(4)?.status).toBe("ready");
  });

  test("起動時バックフィルをキューが空のときに実行する", async () => {
    const backfill: FaceMaskBackfillRunner = {
      runBatch: vi
        .fn()
        .mockResolvedValueOnce({
          processed: 1,
          masked: 1,
          noFace: 0,
          failed: 0,
          paused: false,
        })
        .mockResolvedValueOnce({
          processed: 0,
          masked: 0,
          noFace: 0,
          failed: 0,
          paused: false,
        }),
    };
    const { service } = makeService({
      config: { backfillEnabled: true, backfillBatch: 5 },
      backfill,
    });

    await service.init();
    await wait(20);

    expect(backfill.runBatch).toHaveBeenCalledTimes(2);
    expect(backfill.runBatch).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5 }),
    );
  });

  test("sidecarが不健康なときは起動時バックフィルを実行しない", async () => {
    const backfill: FaceMaskBackfillRunner = {
      runBatch: vi.fn(),
    };
    const { service } = makeService({
      config: { backfillEnabled: true },
      backfill,
      health: async () => false,
    });

    await service.init();
    await wait(20);

    expect(backfill.runBatch).not.toHaveBeenCalled();
  });
});
