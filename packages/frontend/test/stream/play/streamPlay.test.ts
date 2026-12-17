import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  showImage: vi.fn(),
  textPrint: vi.fn(),
  erasePrint: vi.fn(),
  playAudioStream: vi.fn(),
  isWebRtcCallActive: vi.fn(() => false),
}));

vi.mock("../../../src/canvasEvent", () => ({
  showImage: mocks.showImage,
  textPrint: mocks.textPrint,
  erasePrint: mocks.erasePrint,
}));

vi.mock("../../../src/stream/play/playAudioStream", () => ({
  playAudioStream: mocks.playAudioStream,
}));

vi.mock("../../../src/webRTC/callClient", () => ({
  isWebRtcCallActive: mocks.isWebRtcCallActive,
}));

import { streamPlay } from "../../../src/stream/play/streamPlay";

const stream = {
  audio: new Float32Array(1),
  sampleRate: 44100,
  glitch: false,
  bufferSize: 8192,
  video: "data:image/png;base64,xxx",
};

describe("streamPlay", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("WebRTC通話中は showImage 後の erasePrint が100ms後", async () => {
    mocks.isWebRtcCallActive.mockReturnValue(true);

    await streamPlay("STREAM", stream, true);

    expect(mocks.showImage).toHaveBeenCalledWith(stream.video);
    expect(mocks.erasePrint).not.toHaveBeenCalled();

    vi.advanceTimersByTime(99);
    expect(mocks.erasePrint).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.erasePrint).toHaveBeenCalledTimes(1);
  });

  test("WebRTC通話外は showImage 後の erasePrint が300ms後", async () => {
    mocks.isWebRtcCallActive.mockReturnValue(false);

    await streamPlay("STREAM", stream, true);

    vi.advanceTimersByTime(299);
    expect(mocks.erasePrint).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.erasePrint).toHaveBeenCalledTimes(1);
  });
});
