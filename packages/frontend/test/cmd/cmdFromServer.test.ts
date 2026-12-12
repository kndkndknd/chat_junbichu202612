import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  click: vi.fn(),
  sinewave: vi.fn(),
  metronome: vi.fn(),
  bass: vi.fn(),
  whitenoise: vi.fn(),
  feedback: vi.fn(),
  simulate: vi.fn(),
  erasePrint: vi.fn(),
  textPrint: vi.fn(),
  stopCmd: vi.fn(),
}));

vi.mock("../../src/webaudio", () => ({
  click: mocks.click,
  sinewave: mocks.sinewave,
  metronome: mocks.metronome,
  bass: mocks.bass,
  whitenoise: mocks.whitenoise,
  feedback: mocks.feedback,
  simulate: mocks.simulate,
}));
vi.mock("../../src/canvasEvent", () => ({
  erasePrint: mocks.erasePrint,
  textPrint: mocks.textPrint,
}));
vi.mock("../../src/mediaRecorder", () => ({
  videoBuffer: vi.fn(),
  requestVideoBuffer: vi.fn(),
}));
vi.mock("../../src/cmd/stopCmd", () => ({ stopCmd: mocks.stopCmd }));

import { contextState } from "../../src/state";
import { cmdFromServer } from "../../src/cmd/cmdFromServer";

describe("cmdFromServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    contextState.audioContext = null;
  });

  test("AudioContext 未初期化では音声コマンドを実行しない", () => {
    expect(() =>
      cmdFromServer({ cmd: "CLICK", value: 440 } as any),
    ).not.toThrow();
    expect(mocks.click).not.toHaveBeenCalled();
  });

  test("METRONOME も AudioContext 未初期化では開始しない", () => {
    cmdFromServer({ cmd: "METRONOME", flag: true, value: 500 } as any);
    expect(mocks.metronome).not.toHaveBeenCalled();
  });
});
