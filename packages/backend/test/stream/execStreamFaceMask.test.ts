import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getLength: vi.fn(async () => 1),
  getRandom: vi.fn(),
  getPositionsByRecordIndex: vi.fn(async () => [0]),
  getRecordCursor: vi.fn(async () => 0),
  setRecordCursor: vi.fn(async () => undefined),
  get: vi.fn(),
  getIndex: vi.fn(async () => 0),
  setIndex: vi.fn(async () => undefined),
  incrementIndex: vi.fn(async () => 1),
  streamEmit: vi.fn(),
  stringEmit: vi.fn(),
  faceMaskService: {
    ensurePlayable: vi.fn(async () => true),
    isEntryBlocked: vi.fn(() => false),
    ensureEntryQueued: vi.fn(async () => undefined),
  },
  streamState: {
    random: { PLAYBACK: true },
    target: { PLAYBACK: ["target"] },
    basisBufferSize: 8192,
    filter: { PLAYBACK: undefined },
    tile: false,
    floating: false,
    pa: { PLAYBACK: false },
  },
  sampleRateState: {
    sampleRate: { PLAYBACK: 44100 },
    randomrate: { PLAYBACK: false },
  },
  currentState: { stream: { PLAYBACK: false } },
  glitchState: { glitch: { PLAYBACK: false }, glitchSampleRate: 96000 },
  bpmState: {
    target: { stream: { PLAYBACK: { gridFlag: false, quantizeFlag: false } } },
  },
  clientState: { client: {} as Record<string, unknown> },
}));

vi.mock("../../src/state", () => ({
  currentState: mocks.currentState,
  streamState: mocks.streamState,
  glitchState: mocks.glitchState,
  sampleRateState: mocks.sampleRateState,
  clientState: mocks.clientState,
  bpmState: mocks.bpmState,
}));
vi.mock("../../src/data", () => ({
  streamsRedis: {
    getLength: mocks.getLength,
    getRandom: mocks.getRandom,
    getPositionsByRecordIndex: mocks.getPositionsByRecordIndex,
    getRecordCursor: mocks.getRecordCursor,
    setRecordCursor: mocks.setRecordCursor,
    get: mocks.get,
    getIndex: mocks.getIndex,
    setIndex: mocks.setIndex,
    incrementIndex: mocks.incrementIndex,
  },
}));
vi.mock("../../src/faceMask", () => ({
  faceMaskService: mocks.faceMaskService,
}));
vi.mock("../../src/socket/ioEmit", () => ({
  streamEmit: mocks.streamEmit,
  stringEmit: mocks.stringEmit,
}));
vi.mock("../../src/stream/resolveStreamTarget", () => ({
  resolveStreamTarget: vi.fn(() => "target"),
}));
vi.mock("../../src/stream/pickupStreamTarget", () => ({
  pickupPaStreamTarget: vi.fn(() => "target"),
}));
vi.mock("../../src/stream/glitchStream", () => ({
  glitchStream: vi.fn(async (video: string) => video),
}));
vi.mock("../../src/stream/gridTimeoutVal", () => ({
  gridTimeoutVal: vi.fn(() => 0),
}));
vi.mock("../../src/clientSetting/tileLayout", () => ({
  tileMeta: vi.fn(() => ({})),
}));
vi.mock("../../src/stream/sampleRateRandomize", () => ({
  randomRateForStream: vi.fn(() => 44100),
}));

import { execStream, paStreamEmit } from "../../src/stream/execStream";

const entry = () => ({
  source: "PLAYBACK",
  audio: new Float32Array([1]).buffer,
  video: "",
  bufferSize: 1,
  duration: 1,
  recordIndex: 5,
});

describe("execStream face-mask gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.streamState.random.PLAYBACK = true;
    mocks.getLength.mockResolvedValue(1);
    mocks.getPositionsByRecordIndex.mockResolvedValue([0]);
    mocks.getRandom.mockResolvedValue(entry());
    mocks.get.mockResolvedValue(entry());
    mocks.faceMaskService.ensurePlayable.mockResolvedValue(true);
    mocks.faceMaskService.isEntryBlocked.mockReturnValue(false);
  });

  test("処理中の明示indexは再生しない", async () => {
    mocks.faceMaskService.ensurePlayable.mockResolvedValue(false);

    const played = await execStream("PLAYBACK", undefined, undefined, 7, "target");

    expect(played).toBe(false);
    expect(mocks.streamEmit).not.toHaveBeenCalled();
    expect(mocks.stringEmit).toHaveBeenCalledWith(
      "PLAYBACK 7: FACE MASK PROCESSING",
      true,
    );
  });

  test("ランダム再生は未処理entryをスキップする", async () => {
    mocks.faceMaskService.isEntryBlocked.mockReturnValue(true);

    const played = await execStream("PLAYBACK", undefined, undefined, undefined, "target");

    expect(played).toBe(false);
    expect(mocks.streamEmit).not.toHaveBeenCalled();
    expect(mocks.faceMaskService.ensureEntryQueued).toHaveBeenCalledWith(
      expect.objectContaining({ recordIndex: 5 }),
    );
  });

  test("連続再生は未処理entryをスキップする", async () => {
    mocks.streamState.random.PLAYBACK = false;
    mocks.faceMaskService.isEntryBlocked.mockReturnValue(true);

    const played = await execStream("PLAYBACK", undefined, undefined, undefined, "target");

    expect(played).toBe(false);
    expect(mocks.streamEmit).not.toHaveBeenCalled();
    expect(mocks.faceMaskService.ensureEntryQueued).toHaveBeenCalledWith(
      expect.objectContaining({ recordIndex: 5 }),
    );
  });

  test("recordIndexがreadyでも未処理entryは再生しない", async () => {
    mocks.faceMaskService.ensurePlayable.mockResolvedValue(true);
    mocks.faceMaskService.isEntryBlocked.mockReturnValue(true);
    mocks.get.mockResolvedValue({ ...entry(), recordIndex: 7 });

    const played = await execStream("PLAYBACK", undefined, undefined, 7, "target");

    expect(played).toBe(false);
    expect(mocks.streamEmit).not.toHaveBeenCalled();
    expect(mocks.setRecordCursor).not.toHaveBeenCalled();
    expect(mocks.faceMaskService.ensureEntryQueued).toHaveBeenCalledWith(
      expect.objectContaining({ recordIndex: 7 }),
    );
    expect(mocks.stringEmit).toHaveBeenCalledWith(
      "PLAYBACK 7: FACE MASK PROCESSING",
      true,
    );
  });

  test("PA再生も未処理entryをスキップする", async () => {
    mocks.streamState.random.PLAYBACK = false;
    mocks.faceMaskService.isEntryBlocked.mockReturnValue(true);

    await paStreamEmit("PLAYBACK");

    expect(mocks.streamEmit).not.toHaveBeenCalled();
    expect(mocks.faceMaskService.ensureEntryQueued).toHaveBeenCalledWith(
      expect.objectContaining({ recordIndex: 5 }),
    );
    expect(mocks.setIndex).toHaveBeenCalledWith("PLAYBACK", 0);
  });
});
