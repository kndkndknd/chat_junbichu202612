import { describe, expect, test, vi } from "vitest";
import type { FaceMaskConfig } from "../../src/faceMask/config";
import {
  FaceMaskService,
  type FaceMaskBackfillRunner,
} from "../../src/faceMask/service";
import { FaceMaskSidecarError } from "../../src/faceMask/sidecarClient";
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
  wireframeEnabled: false,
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
    loadAll?: () => Promise<FaceMaskRecordStatus[]>;
    getEntries?: (
      name: string,
      recordIndex: number,
    ) => Promise<RecordStreamEntry[]>;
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
  const getEntries =
    options.getEntries ??
    vi.fn(async () => options.entries ?? [makeEntry()]);
  const statusRepository = {
    loadAll: vi.fn(
      options.loadAll ?? (async () => options.statuses ?? []),
    ),
    save: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
  const service = new FaceMaskService({
    config: makeConfig(options.config),
    statusRepository,
    sidecar: { mask: sidecarMask },
    getEntries,
    updateVideo,
    backfill: options.backfill,
    health: options.health,
  });
  return { service, sidecarMask, updateVideo, statusRepository, getEntries };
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

  test("wireframeEnabled のとき sidecar に wireframe を渡す", async () => {
    const mask = vi.fn(async () => ({
      facesDetected: 1,
      masked: true,
      imageBase64: "CCCC",
      rotationUsed: 0,
      processingMs: 1,
      wireframe: true,
    }));
    const { service } = makeService({
      config: { wireframeEnabled: true },
      mask,
    });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(30);

    expect(mask).toHaveBeenCalledWith(
      expect.objectContaining({ wireframe: true }),
    );
  });

  test("ワイヤーフレーム未適用の警告は、適用成功後にリセットして再警告する", async () => {
    const mask = vi
      .fn()
      .mockResolvedValueOnce({
        facesDetected: 1,
        masked: true,
        imageBase64: "A",
        rotationUsed: 0,
        processingMs: 1,
        wireframe: false,
      })
      .mockResolvedValueOnce({
        facesDetected: 1,
        masked: true,
        imageBase64: "B",
        rotationUsed: 0,
        processingMs: 1,
        wireframe: true,
      })
      .mockResolvedValueOnce({
        facesDetected: 1,
        masked: true,
        imageBase64: "C",
        rotationUsed: 0,
        processingMs: 1,
        wireframe: false,
      });
    const entries = [makeEntry({}, 0), makeEntry({}, 1), makeEntry({}, 2)];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { service } = makeService({
        config: { wireframeEnabled: true },
        entries,
        mask,
      });

      await service.beginRecording(1);
      await service.noteChunk(1);
      await wait(30);

      expect(mask).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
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
    await service.init();

    const playable = await service.ensurePlayable(9);

    expect(playable).toBe(false);
    await wait(20);
    expect(service.getStatus(9)?.status).toBe("ready");
    expect(service.isBlocked(9)).toBe(false);
  });

  test("status load完了前は未処理indexを即キューに積まない", async () => {
    let resolveLoad!: (statuses: FaceMaskRecordStatus[]) => void;
    const loading = new Promise<FaceMaskRecordStatus[]>((resolve) => {
      resolveLoad = resolve;
    });
    const { service, getEntries } = makeService({
      loadAll: () => loading,
    });

    const initPromise = service.init();
    const playable = await service.ensurePlayable(9);

    expect(playable).toBe(false);
    expect(getEntries).not.toHaveBeenCalled();
    expect(service.getStatus(9)).toBeNull();

    resolveLoad([]);
    await initPromise;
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

  test("録画中のrecordIndexはensureEntryQueuedで即処理しない", async () => {
    const { service, sidecarMask } = makeService({
      config: { settleMs: 10_000 },
    });

    await service.beginRecording(1);
    await service.ensureEntryQueued({
      recordIndex: 1,
      faceMaskStatus: undefined,
    });
    await wait(20);

    expect(service.getStatus(1)?.status).toBe("recording");
    expect(sidecarMask).not.toHaveBeenCalled();
    expect(
      service.isEntryBlocked({ recordIndex: 1, faceMaskStatus: undefined }),
    ).toBe(true);
  });

  test("readyでも未処理エントリはブロックし、再処理する", async () => {
    const maskedEntry = makeEntry({ faceMaskStatus: "masked" }, 0);
    const rawEntry = makeEntry({ faceMaskStatus: undefined }, 1);
    const { service, sidecarMask, updateVideo } = makeService({
      statuses: [makeStatus(1, "ready")],
      entries: [maskedEntry, rawEntry],
    });

    await service.init();

    expect(service.isEntryBlocked(maskedEntry.entry)).toBe(false);
    expect(service.isEntryBlocked(rawEntry.entry)).toBe(true);

    await service.ensureEntryQueued(rawEntry.entry);
    await wait(20);

    expect(sidecarMask).toHaveBeenCalledTimes(1);
    expect(updateVideo).toHaveBeenCalledWith(
      "PLAYBACK",
      1,
      expect.objectContaining({ recordIndex: 1 }),
      "data:image/jpeg;base64,BBBB",
      "masked",
    );
  });

  test("処理済み録画にチャンクが届いたらpendingへ戻す", async () => {
    const { service } = makeService({
      config: { settleMs: 10_000 },
      statuses: [makeStatus(1, "ready")],
    });

    await service.init();
    expect(service.getStatus(1)?.status).toBe("ready");

    service.markChunkIncoming(1);

    expect(service.getStatus(1)?.status).toBe("pending");
    expect(service.isEntryBlocked(makeEntry().entry)).toBe(true);
  });

  test("起動時のrecording状態は即処理せずsettleに任せる", async () => {
    const { service, sidecarMask } = makeService({
      config: { settleMs: 10_000 },
      statuses: [makeStatus(1, "recording")],
    });

    await service.init();
    await wait(20);

    expect(service.getStatus(1)?.status).toBe("recording");
    expect(sidecarMask).not.toHaveBeenCalled();
  });

  test("initのload中に始まった録画を古い状態で上書きしない", async () => {
    let resolveLoad!: (statuses: FaceMaskRecordStatus[]) => void;
    const loading = new Promise<FaceMaskRecordStatus[]>((resolve) => {
      resolveLoad = resolve;
    });
    const { service } = makeService({ loadAll: () => loading });

    const initPromise = service.init();
    await service.beginRecording(5);
    resolveLoad([makeStatus(5, "ready")]);
    await initPromise;

    expect(service.getStatus(5)?.status).toBe("recording");
  });

  test("顔検出なのにmasked=falseならno_faceにせずfailedにする", async () => {
    const mask = vi.fn(async () => ({
      facesDetected: 1,
      masked: false,
      rotationUsed: 0,
      processingMs: 1,
    }));
    const { service, updateVideo } = makeService({ mask });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(30);

    expect(mask).toHaveBeenCalledTimes(1);
    expect(updateVideo).toHaveBeenCalledWith(
      "PLAYBACK",
      0,
      expect.objectContaining({ recordIndex: 1 }),
      JPEG,
      "failed",
    );
    expect(service.getStatus(1)?.status).toBe("failed");
  });

  test("sidecarの恒久エラーは再試行せずfailedにする", async () => {
    const mask = vi.fn(async () => {
      throw new FaceMaskSidecarError("DECODE_FAILED", "bad image", true);
    });
    const { service, updateVideo } = makeService({
      config: { retryDelayMs: 5 },
      mask,
    });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(30);

    expect(mask).toHaveBeenCalledTimes(1);
    expect(updateVideo).toHaveBeenCalledWith(
      "PLAYBACK",
      0,
      expect.objectContaining({ recordIndex: 1 }),
      JPEG,
      "failed",
    );
    expect(service.getStatus(1)?.status).toBe("failed");
  });

  test("getEntriesが失敗し続けてもmaxWaitでfailedにする", async () => {
    const getEntries = vi.fn(async () => {
      throw new Error("redis down");
    });
    const { service } = makeService({
      config: { maxWaitMs: 20, retryDelayMs: 5 },
      getEntries,
    });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(80);

    expect(getEntries.mock.calls.length).toBeGreaterThan(1);
    expect(service.getStatus(1)?.status).toBe("failed");
    expect(service.isBlocked(1)).toBe(false);
  });

  test("startedAtが古いpendingはsidecarを呼ばずfail-openする", async () => {
    const status = {
      ...makeStatus(1, "pending"),
      startedAt: Date.now() - 120_000,
    };
    const { service, sidecarMask, updateVideo } = makeService({
      config: { maxWaitMs: 60_000 },
      statuses: [status],
    });

    await service.init();
    await wait(20);

    expect(sidecarMask).not.toHaveBeenCalled();
    expect(updateVideo).toHaveBeenCalledWith(
      "PLAYBACK",
      0,
      expect.objectContaining({ recordIndex: 1 }),
      JPEG,
      "failed",
    );
    expect(service.getStatus(1)?.status).toBe("failed");
  });

  test("古い録画は前フレームの回転にかかわらず各フレームで0度から試す", async () => {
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
      })
      .mockResolvedValueOnce({
        facesDetected: 1,
        masked: true,
        imageBase64: "DDDD",
        rotationUsed: 0,
        processingMs: 1,
      });
    const entries = [
      makeEntry({ faceRotation: undefined }, 0),
      makeEntry({ faceRotation: undefined }, 1),
    ];
    const { service, updateVideo } = makeService({ entries, mask });

    await service.beginRecording(1);
    await service.noteChunk(1);
    await wait(30);

    expect(mask).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({ rotation: 0 }),
    );
    expect(updateVideo).toHaveBeenCalledTimes(2);
    expect(service.getStatus(1)?.status).toBe("ready");
  });
});
