import { beforeEach, describe, expect, test, vi } from "vitest";

const { chatReceiveMock, faceMaskMock } = vi.hoisted(() => ({
  chatReceiveMock: vi.fn(),
  faceMaskMock: {
    markChunkIncoming: vi.fn(),
    noteChunk: vi.fn(async () => undefined),
  },
}));

vi.mock("../../../src/stream/chatReceive", () => ({
  chatReceive: chatReceiveMock,
}));
vi.mock("../../../src/data", () => ({
  streamList: ["PLAYBACK", "TIMELAPSE", "EMPTY"],
  streamsRedis: {
    push: vi.fn(),
    incrementIndex: vi.fn(),
    hasKey: vi.fn(),
    initKey: vi.fn(),
  },
}));
vi.mock("../../../src/stream/pushStateStream", () => ({
  pushStateStream: vi.fn(),
}));
vi.mock("../../../src/state", () => ({
  streamState: { basisBufferSize: 8192 },
  clientState: {
    client: {
      "client-1": { faceRotation: 90 },
    },
  },
}));
vi.mock("../../../src/faceMask", () => ({
  faceMaskService: faceMaskMock,
}));

import { workletBufferFromClient } from "../../../src/stream/audioWorklet/workletBufferFromClient";
import { streamsRedis } from "../../../src/data";

describe("workletBufferFromClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("CHAT は byteLength ではなく frames 数を bufferSize にする", async () => {
    const frames = 8192;
    const audio = new Float32Array(frames).buffer;

    await workletBufferFromClient(
      { video: "", audio, source: "CHAT", bufferSize: frames },
      "client-1",
    );

    expect(chatReceiveMock).toHaveBeenCalledTimes(1);
    const buff = chatReceiveMock.mock.calls[0][0];
    expect(buff.bufferSize).toBe(frames);
    expect(buff.duration).toBeCloseTo(frames / 44100);
  });

  test("許可されていない source は拒否する", async () => {
    await workletBufferFromClient(
      {
        video: "",
        audio: new Float32Array(8192).buffer,
        source: "UNKNOWN",
        bufferSize: 8192,
      },
      "client-1",
    );

    expect(chatReceiveMock).not.toHaveBeenCalled();
  });

  test("PLAYBACK は push 前に pending へ戻し、チャンク到着を通知する", async () => {
    const audio = new Float32Array(8192).buffer;
    await workletBufferFromClient(
      {
        video: "data:image/jpeg;base64,abc",
        audio,
        source: "PLAYBACK",
        bufferSize: 8192,
        index: 5,
      },
      "client-1",
    );

    expect(faceMaskMock.markChunkIncoming).toHaveBeenCalledWith(5);
    expect(faceMaskMock.noteChunk).toHaveBeenCalledWith(5);
    expect(
      faceMaskMock.markChunkIncoming.mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(streamsRedis.push).mock.invocationCallOrder[0],
    );
    expect(streamsRedis.push).toHaveBeenCalledWith(
      "PLAYBACK",
      expect.objectContaining({
        recordIndex: 5,
        faceRotation: 90,
      }),
    );
  });

  test("TIMELAPSE は記録しない", async () => {
    await workletBufferFromClient(
      {
        video: "",
        audio: new Float32Array(8192).buffer,
        source: "TIMELAPSE",
        bufferSize: 8192,
      },
      "client-1",
    );

    expect(streamsRedis.push).not.toHaveBeenCalled();
    expect(streamsRedis.incrementIndex).not.toHaveBeenCalled();
  });
});
