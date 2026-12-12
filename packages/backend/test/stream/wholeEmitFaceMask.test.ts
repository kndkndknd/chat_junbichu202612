import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  wholeParams: {
    frequency: { min: 20, max: 20_000 },
    length: { min: 200, max: 10_000 },
    targetArr: [] as string[],
  },
  streamList: ["PLAYBACK", "TIMELAPSE", "EMPTY"],
  streamsRedis: {
    getLength: vi.fn(async () => 1),
    getRandom: vi.fn(),
  },
  chatsRedis: {
    length: vi.fn(async () => 0),
    get: vi.fn(),
  },
  wholeCmdEmit: vi.fn(),
  faceMaskService: {
    isEntryBlocked: vi.fn(() => false),
    ensureEntryQueued: vi.fn(async () => undefined),
  },
  genEmptyBuff: vi.fn(() => new ArrayBuffer(8)),
  clientState: { client: { "client-1": {} } as Record<string, unknown> },
  cmdState: {
    GAIN: {
      SINEWAVE: 1,
      FEEDBACK: 1,
      WHITENOISE: 1,
      CLICK: 1,
      BASS: 1,
    },
  },
  sampleRateState: { sampleRate: { PLAYBACK: 44_100 } },
  glitchState: { glitchSampleRate: 96_000, glitch: {} as Record<string, unknown> },
  currentState: { WHOLE: true },
  bpmState: { "client-1": {} } as Record<string, unknown>,
}));

vi.mock("../../src/data/list/wholeParams", () => ({
  wholeParams: mocks.wholeParams,
}));
vi.mock("../../src/data", () => ({
  streamList: mocks.streamList,
  streamsRedis: mocks.streamsRedis,
  chatsRedis: mocks.chatsRedis,
}));
vi.mock("../../src/stream/genEmptyBuff", () => ({
  genEmptyBuff: mocks.genEmptyBuff,
}));
vi.mock("../../src/state", () => ({
  clientState: mocks.clientState,
  cmdState: mocks.cmdState,
  sampleRateState: mocks.sampleRateState,
  glitchState: mocks.glitchState,
  currentState: mocks.currentState,
  bpmState: mocks.bpmState,
}));
vi.mock("../../src/socket/ioEmit", () => ({
  wholeCmdEmit: mocks.wholeCmdEmit,
}));
vi.mock("../../src/stream/gridTimeoutVal", () => ({
  gridTimeoutVal: vi.fn(() => 0),
}));
vi.mock("../../src/stream/sampleRateRandomize", () => ({
  randomRateForStream: vi.fn(() => 44_100),
}));
vi.mock("../../src/faceMask", () => ({
  faceMaskService: mocks.faceMaskService,
}));

import { wholeEmit } from "../../src/stream/wholeEmit";

const playbackEntry = (overrides: Record<string, unknown> = {}) => ({
  source: "PLAYBACK",
  audio: new ArrayBuffer(0),
  video: "raw",
  bufferSize: 1,
  duration: 1,
  recordIndex: 5,
  ...overrides,
});

describe("wholeEmit face-mask gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.wholeParams.targetArr = ["PLAYBACK"];
    mocks.streamsRedis.getLength.mockResolvedValue(1);
    mocks.faceMaskService.isEntryBlocked.mockReturnValue(false);
  });

  test("処理中のPLAYBACKしかない場合は映像を出さずsinewaveへフォールバックする", async () => {
    mocks.streamsRedis.getRandom.mockResolvedValue(playbackEntry());
    mocks.faceMaskService.isEntryBlocked.mockReturnValue(true);

    await wholeEmit();

    expect(mocks.streamsRedis.getRandom).toHaveBeenCalledTimes(10);
    expect(mocks.faceMaskService.ensureEntryQueued).toHaveBeenCalledTimes(10);
    expect(mocks.wholeCmdEmit).toHaveBeenCalledTimes(1);
    expect(mocks.wholeCmdEmit.mock.calls[0][0]).toMatchObject({
      type: "sinewave",
    });
  });

  test("ブロック中のPLAYBACKは別のターゲットへ回す", async () => {
    mocks.wholeParams.targetArr = ["PLAYBACK", "FEEDBACK"];
    mocks.streamsRedis.getRandom.mockResolvedValue(playbackEntry());
    mocks.faceMaskService.isEntryBlocked.mockReturnValue(true);
    const random = vi.spyOn(Math, "random").mockReturnValue(0);

    try {
      await wholeEmit();
    } finally {
      random.mockRestore();
    }

    expect(mocks.wholeCmdEmit).toHaveBeenCalledTimes(1);
    expect(mocks.wholeCmdEmit.mock.calls[0][0]).toMatchObject({
      type: "other",
      cmd: "FEEDBACK",
    });
  });

  test("白抜き済みPLAYBACKは従来どおり送出する", async () => {
    mocks.streamsRedis.getRandom.mockResolvedValue(
      playbackEntry({ video: "masked", faceMaskStatus: "masked" }),
    );

    await wholeEmit();

    expect(mocks.streamsRedis.getRandom).toHaveBeenCalledTimes(1);
    expect(mocks.faceMaskService.ensureEntryQueued).not.toHaveBeenCalled();
    expect(mocks.wholeCmdEmit).toHaveBeenCalledTimes(1);
    expect(mocks.wholeCmdEmit.mock.calls[0][0]).toMatchObject({
      type: "stream",
      source: "PLAYBACK",
      video: "masked",
    });
  });
});
