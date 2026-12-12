import { beforeEach, describe, expect, test, vi } from "vitest";
import { redis } from "../../../src/redis/client";
import {
  MAX_PLAYBACK_CHUNKS,
  streamsRedis,
} from "../../../src/redis/streamsRedis";

describe("streamsRedis playback retention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("PLAYBACK push 後に上限で LTRIM する", async () => {
    await streamsRedis.push("PLAYBACK", {
      source: "PLAYBACK",
      audio: new Float32Array(1).buffer,
      video: "",
      bufferSize: 1,
      duration: 1,
    });

    expect(redis.ltrim).toHaveBeenCalledWith(
      "streams:PLAYBACK:buff",
      -MAX_PLAYBACK_CHUNKS,
      -1,
    );
  });

  test("PLAYBACK 以外は LTRIM しない", async () => {
    await streamsRedis.push("EMPTY", {
      source: "EMPTY",
      audio: new Float32Array(1).buffer,
      video: "",
      bufferSize: 1,
      duration: 1,
    });

    expect(redis.ltrim).not.toHaveBeenCalled();
  });
});
