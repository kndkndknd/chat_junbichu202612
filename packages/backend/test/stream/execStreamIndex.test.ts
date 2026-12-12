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
  resolveStreamTarget: vi.fn(() => "target"),
  sampleRateState: {
    sampleRate: { PLAYBACK: 44100 },
    randomrate: { PLAYBACK: false },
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
vi.mock("../../src/socket/ioEmit", () => ({
  streamEmit: mocks.streamEmit,
  stringEmit: mocks.stringEmit,
}));
vi.mock("../../src/stream/resolveStreamTarget", () => ({
  resolveStreamTarget: mocks.resolveStreamTarget,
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

import { execStream } from "../../src/stream/execStream";

const entry = (name: string) => ({
  source: "PLAYBACK",
  audio: new Float32Array([name === "random" ? 1 : 2]).buffer,
  video: "",
  bufferSize: 1,
  duration: 1,
});

describe("execStream index playback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.streamState.random.PLAYBACK = true;
    mocks.getLength.mockResolvedValue(1);
    mocks.getPositionsByRecordIndex.mockResolvedValue([0]);
    mocks.getRandom.mockResolvedValue(entry("random"));
    mocks.get.mockResolvedValue(entry("index"));
  });

  test("ランダム再生が有効でも index 指定を優先する", async () => {
    await execStream("PLAYBACK", undefined, undefined, 7, "target");

    expect(mocks.getPositionsByRecordIndex).toHaveBeenCalledWith("PLAYBACK", 7);
    expect(mocks.getRandom).not.toHaveBeenCalled();
    expect(mocks.streamEmit).toHaveBeenCalledWith(
      expect.objectContaining({ index: 7, source: "PLAYBACK" }),
      "target",
    );
  });
});
