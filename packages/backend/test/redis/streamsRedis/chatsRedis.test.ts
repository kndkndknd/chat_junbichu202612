import { beforeEach, describe, expect, test, vi } from "vitest";
import { redis } from "../../../src/redis/client";
import { chatsRedis } from "../../../src/redis/streamsRedis";

const makeBuffer = () => ({
  source: "CHAT",
  video: "data:image/jpeg;base64,abc",
  audio: new Uint8Array([1, 2, 3]).buffer,
  bufferSize: 3,
  duration: 0.1,
  timestamp: 1234,
});

describe("chatsRedis", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("push は再生キューと最新スナップショットの両方を更新する", async () => {
    await chatsRedis.push(makeBuffer());

    expect(redis.rpush).toHaveBeenCalledWith("chats", expect.any(String));
    expect(redis.set).toHaveBeenCalledWith("chats:latest", expect.any(String));

    const [, raw] = vi.mocked(redis.set).mock.calls[0];
    const entry = JSON.parse(String(raw));
    expect(entry.video).toBe("data:image/jpeg;base64,abc");
    expect(entry.timestamp).toBe(1234);
    expect(entry.audio).toBe(Buffer.from([1, 2, 3]).toString("base64"));
  });

  test("clear は再生キューだけを削除し、最新スナップショットを残す", async () => {
    await chatsRedis.clear();

    expect(redis.del).toHaveBeenCalledWith("chats");
    expect(redis.del).not.toHaveBeenCalledWith("chats:latest");
  });
});
