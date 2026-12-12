import { describe, expect, test, vi } from "vitest";
import type { FaceMaskConfig } from "../../src/faceMask/config";
import { FaceMaskService } from "../../src/faceMask/service";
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

const makeService = (
  options: {
    config?: Partial<FaceMaskConfig>;
    entries?: RecordStreamEntry[];
    mask?: ReturnType<typeof vi.fn>;
    updateVideo?: ReturnType<typeof vi.fn>;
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
    loadAll: vi.fn(async () => []),
    save: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
  const service = new FaceMaskService({
    config: makeConfig(options.config),
    statusRepository,
    sidecar: { mask: sidecarMask },
    getEntries: vi.fn(async () => options.entries ?? [makeEntry()]),
    updateVideo,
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
});
