import { beforeEach, describe, expect, test, vi } from "vitest";

const { faceMaskMock } = vi.hoisted(() => ({
  faceMaskMock: {
    beginRecording: vi.fn(async () => undefined),
    finishRecording: vi.fn(async () => undefined),
    noteChunk: vi.fn(async () => undefined),
  },
}));

vi.mock("../../src/state", () => ({
  currentState: { RECORD: false },
  cmdState: { VOICE: [] as string[] },
}));
vi.mock("../../src/socket/ioEmit", () => ({
  recordReqEmit: vi.fn(),
  voiceEmit: vi.fn(),
}));
vi.mock("../../src/stream/pushStateStream", () => ({
  pushStateStream: vi.fn(),
}));
vi.mock("../../src/redis/streamsRedis", () => ({
  streamsRedis: {
    getMaxRecordIndex: vi.fn(async () => null),
  },
}));
vi.mock("../../src/faceMask", () => ({
  faceMaskService: faceMaskMock,
}));

import { recordReqEmit } from "../../src/socket/ioEmit";
import {
  cancelRecordWindow,
  getRecordIndex,
  handleRecordClientDisconnect,
  RECORD_CHUNK_COUNT,
  RECORD_FALLBACK_MS,
  recordAsOtherEmit,
  recordChunkReceived,
  recordEmit,
} from "../../src/stream/recordEmit";
import { currentState } from "../../src/state";

describe("recordEmit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    cancelRecordWindow();
    vi.clearAllMocks();
  });

  test("録画はタイマーではなくチャンク数で終了する", () => {
    const index = getRecordIndex();
    recordEmit("client");

    expect(recordReqEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "PLAYBACK",
        chunkCount: RECORD_CHUNK_COUNT,
        index,
      }),
      "client",
    );

    for (let i = 0; i < RECORD_CHUNK_COUNT - 1; i++) {
      recordChunkReceived("client", "PLAYBACK", index);
    }
    expect(currentState.RECORD).toBe(true);

    recordChunkReceived("client", "PLAYBACK", index);
    expect(currentState.RECORD).toBe(false);
  });

  test("30チャンク到達時にfinishRecordingを呼ぶ", () => {
    const index = getRecordIndex();
    recordEmit("client");

    for (let i = 0; i < RECORD_CHUNK_COUNT; i++) {
      recordChunkReceived("client", "PLAYBACK", index);
    }

    expect(faceMaskMock.finishRecording).toHaveBeenCalledWith(index);
  });

  test("古い recordIndex のチャンクは新しい録画に数えない", () => {
    const firstIndex = getRecordIndex();
    recordEmit();
    for (let i = 0; i < RECORD_CHUNK_COUNT; i++) {
      recordChunkReceived("client", "PLAYBACK", firstIndex);
    }

    const secondIndex = getRecordIndex();
    recordEmit();
    expect(currentState.RECORD).toBe(true);

    for (let i = 0; i < RECORD_CHUNK_COUNT; i++) {
      recordChunkReceived("client", "PLAYBACK", firstIndex);
    }
    expect(currentState.RECORD).toBe(true);

    for (let i = 0; i < RECORD_CHUNK_COUNT - 1; i++) {
      recordChunkReceived("client", "PLAYBACK", secondIndex);
    }
    expect(currentState.RECORD).toBe(true);

    recordChunkReceived("client", "PLAYBACK", secondIndex);
    expect(currentState.RECORD).toBe(false);
  });

  test("全端末へ送ってもチャンク数を合算して早く終わらない", () => {
    const index = getRecordIndex();
    recordEmit();

    for (let i = 0; i < RECORD_CHUNK_COUNT - 1; i++) {
      recordChunkReceived("client-a", "PLAYBACK", index);
      recordChunkReceived("client-b", "PLAYBACK", index);
    }
    expect(currentState.RECORD).toBe(true);

    recordChunkReceived("client-a", "PLAYBACK", index);
    expect(currentState.RECORD).toBe(false);
  });

  test("recordAsOtherEmit も開始時にチャンク数を送り、停止時は解除する", () => {
    recordAsOtherEmit("CUSTOM");
    expect(currentState.RECORD).toBe(true);
    expect(recordReqEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "CUSTOM",
        chunkCount: RECORD_CHUNK_COUNT,
      }),
    );

    for (let i = 0; i < RECORD_CHUNK_COUNT - 1; i++) {
      recordChunkReceived("client", "CUSTOM");
    }
    expect(currentState.RECORD).toBe(true);
    recordChunkReceived("client", "CUSTOM");
    expect(currentState.RECORD).toBe(false);

    recordAsOtherEmit("CUSTOM");
    expect(currentState.RECORD).toBe(true);
    recordAsOtherEmit("CUSTOM");
    expect(currentState.RECORD).toBe(false);
  });

  test("recordAsOtherEmit は TIMELAPSE を記録しない", () => {
    recordAsOtherEmit("TIMELAPSE");

    expect(currentState.RECORD).toBe(false);
    expect(recordReqEmit).not.toHaveBeenCalled();
  });

  test("チャンクが途絶えたらフォールバックで RECORD を戻す", () => {
    vi.useFakeTimers();
    recordEmit("client");

    expect(currentState.RECORD).toBe(true);
    vi.advanceTimersByTime(RECORD_FALLBACK_MS);
    expect(currentState.RECORD).toBe(false);
    vi.useRealTimers();
  });

  test("target 指定時は対象端末のチャンクだけを数える", () => {
    const index = getRecordIndex();
    recordEmit("client-a");

    for (let i = 0; i < RECORD_CHUNK_COUNT; i++) {
      recordChunkReceived("client-b", "PLAYBACK", index);
    }
    expect(currentState.RECORD).toBe(true);

    for (let i = 0; i < RECORD_CHUNK_COUNT; i++) {
      recordChunkReceived("client-a", "PLAYBACK", index);
    }
    expect(currentState.RECORD).toBe(false);
  });

  test("target 指定端末の切断で録画ウィンドウを閉じる", () => {
    recordEmit("client-a");
    expect(currentState.RECORD).toBe(true);

    handleRecordClientDisconnect("client-a");

    expect(currentState.RECORD).toBe(false);
  });

  test("recordAsOtherEmit の PLAYBACK は recordIndex を採番する", () => {
    recordAsOtherEmit("PLAYBACK", "client");

    expect(recordReqEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "PLAYBACK",
        index: expect.any(Number),
        chunkCount: RECORD_CHUNK_COUNT,
      }),
      "client",
    );
  });
});
