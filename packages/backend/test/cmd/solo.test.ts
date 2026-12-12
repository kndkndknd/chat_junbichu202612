import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cmdEmit: vi.fn(),
  stringEmit: vi.fn(),
  clientState: {
    client: {} as Record<string, any>,
    cmdClient: [] as string[],
  },
  cmdState: { GAIN: { CLICK: 0.9, METRONOME: 0.8 } },
  bpmState: {} as Record<string, any>,
  currentState: {
    cmd: {
      CLICK: [] as string[],
      METRONOME: [] as string[],
    },
    stream: { CHAT: true, PLAYBACK: true },
    sinewave: {},
    RECORD: false,
  },
  previousState: {
    text: "",
    cmd: {} as Record<string, string[]>,
    stream: {} as Record<string, boolean>,
    sinewave: {},
    RECORD: false,
  },
}));

vi.mock("../../src/state", () => ({
  currentState: mocks.currentState,
  previousState: mocks.previousState,
  clientState: mocks.clientState,
  cmdState: mocks.cmdState,
  bpmState: mocks.bpmState,
}));
vi.mock("../../src/socket/ioEmit", () => ({
  cmdEmit: mocks.cmdEmit,
  stringEmit: mocks.stringEmit,
}));
vi.mock("../../src/data", () => ({
  cmdList: { CLICK: "CLICK", METRONOME: "METRONOME" },
  streamList: ["PLAYBACK"],
}));

import { solo } from "../../src/cmd/splitSpace/solo";

describe("solo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.clientState.client = {
      normal: { stream: true, urlPathName: "/1" },
      nosound: { stream: false, urlPathName: "/nosound" },
    };
    mocks.clientState.cmdClient = ["normal"];
    mocks.bpmState.normal = { bpm: 60 };
    mocks.currentState.cmd.CLICK = [];
    mocks.currentState.cmd.METRONOME = [];
  });

  test("制御端末ではなく音声端末を対象にする", () => {
    solo(["CLICK", "SOLO"], ["string", "string"]);

    expect(mocks.cmdEmit).toHaveBeenCalledWith(
      "normal",
      expect.objectContaining({ cmd: "CLICK", solo: true }),
    );
  });

  test("METRONOME SOLO は bpm から interval を入れる", () => {
    solo(["METRONOME", "SOLO"], ["string", "string"]);

    expect(mocks.cmdEmit).toHaveBeenCalledWith(
      "normal",
      expect.objectContaining({
        cmd: "METRONOME",
        solo: true,
        value: 1000,
      }),
    );
  });
});
