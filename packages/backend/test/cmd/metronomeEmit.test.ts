import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cmdEmit: vi.fn(),
  notTargetEmit: vi.fn(),
  pickupCmdTarget: vi.fn<() => string[]>(() => []),
  clientState: {
    client: {} as Record<string, any>,
    cmdClient: [] as string[],
  },
  cmdState: {
    GAIN: { METRONOME: 0.9 },
  },
  bpmState: {} as Record<string, any>,
  currentState: {
    cmd: { METRONOME: [] as string[] },
  },
}));

vi.mock("../../src/socket/ioEmit", () => ({
  cmdEmit: mocks.cmdEmit,
}));
vi.mock("../../src/cmd/notTargetEmit", () => ({
  notTargetEmit: mocks.notTargetEmit,
}));
vi.mock("../../src/cmd/pickupCmdTarget", () => ({
  pickupCmdTarget: mocks.pickupCmdTarget,
}));
vi.mock("../../src/data", () => ({
  streamList: ["PLAYBACK", "TIMELAPSE", "EMPTY"],
}));
vi.mock("../../src/state", () => ({
  clientState: mocks.clientState,
  cmdState: mocks.cmdState,
  bpmState: mocks.bpmState,
  currentState: mocks.currentState,
}));

import { metronomeEmit } from "../../src/cmd/metronomeEmit";

const bpmEntry = () => ({
  bpm: 120,
  stream: {},
  METRONOME: { beat: 4, flag: false },
  MODULATION: { beat: 4, flag: false },
  TORCH: { type: "STEADY", flag: false, beat: 4 },
});

describe("metronomeEmit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.clientState.client = {
      nosound: { stream: false, urlPathName: "/nosound" },
      normal: { stream: true, urlPathName: "/1" },
    };
    mocks.clientState.cmdClient = [];
    mocks.bpmState.normal = bpmEntry();
    mocks.currentState.cmd.METRONOME = [];
  });

  test("bpmState を持たない制御端末を選ばず、音声端末へ送る", () => {
    metronomeEmit();

    expect(mocks.cmdEmit).toHaveBeenCalledTimes(1);
    const [targets, cmd] = mocks.cmdEmit.mock.calls[0];
    expect(targets).toEqual(["normal"]);
    expect(cmd).toMatchObject({ cmd: "METRONOME", flag: true });
    expect(mocks.currentState.cmd.METRONOME).toEqual(["normal"]);
  });

  test("pickupCmdTarget が bpmState を持たない端末を返しても採用しない", () => {
    mocks.pickupCmdTarget.mockReturnValue(["nosound"]);

    metronomeEmit();

    const [targets] = mocks.cmdEmit.mock.calls[0];
    expect(targets).toEqual(["normal"]);
  });

  test("bpmState を持つ端末がいなければ何も送らない", () => {
    delete mocks.bpmState.normal;
    mocks.clientState.client = {
      nosound: { stream: false, urlPathName: "/nosound" },
    };

    metronomeEmit();

    expect(mocks.cmdEmit).not.toHaveBeenCalled();
    expect(mocks.currentState.cmd.METRONOME).toEqual([]);
  });

  test("対象指定OFFで配列に穴を残さず、次のONで undefined を参照しない", () => {
    mocks.clientState.cmdClient = ["normal"];
    mocks.currentState.cmd.METRONOME = ["normal"];

    // 対象指定OFF
    metronomeEmit(undefined, "normal");
    expect(mocks.currentState.cmd.METRONOME).toEqual([]);

    // 穴が残っていれば shift() が undefined になり、bpmState[undefined].bpm で落ちる。
    expect(() => metronomeEmit()).not.toThrow();
    const [targets, cmd] = mocks.cmdEmit.mock.calls.at(-1);
    expect(targets).toEqual(["normal"]);
    expect(cmd).toMatchObject({ flag: true, value: expect.any(Number) });
  });

  test("bpmState を持たない制御端末を明示 target にしても送らない", () => {
    mocks.clientState.client = {
      nosound: { stream: false, urlPathName: "/nosound" },
    };

    metronomeEmit(undefined, "nosound");

    expect(mocks.cmdEmit).not.toHaveBeenCalled();
    expect(mocks.bpmState.nosound).toBeUndefined();
  });

  test("永続化された null を含む配列を掃除してから再開する", () => {
    mocks.clientState.cmdClient = ["normal"];
    mocks.currentState.cmd.METRONOME = [null as unknown as string, "normal"];

    metronomeEmit();

    // null は掃除され、残っていた normal は停止対象として消費される。
    expect(mocks.currentState.cmd.METRONOME).toEqual([]);
    const [targets, cmd] = mocks.cmdEmit.mock.calls.at(-1);
    expect(targets).toEqual(["normal"]);
    expect(cmd).toMatchObject({ flag: false, value: expect.any(Number) });
  });
});
