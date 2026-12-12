import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "../../src/redis/client";
import { loadAllStates } from "../../src/redis/stateRedis";
import { clientState } from "../../src/state/states/clientState";

describe("clientState.faceDetectCommand", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    (redis.get as any).mockImplementation(async () => null);
    for (const key of Object.keys(clientState.faceDetectCommand)) {
      delete clientState.faceDetectCommand[key];
    }
    for (const key of Object.keys(clientState.faceRotationCommand ?? {})) {
      delete clientState.faceRotationCommand![key];
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("変更を state:faceDetectCommand に保存する", () => {
    const key = JSON.stringify(["10.0.0.1", "/1"]);

    clientState.faceDetectCommand[key] = true;
    vi.advanceTimersByTime(100);

    expect(redis.set).toHaveBeenCalledWith(
      "state:faceDetectCommand",
      JSON.stringify({ [key]: true }),
    );
  });

  it("loadAllStates で state:faceDetectCommand を復元する", async () => {
    const key = JSON.stringify(["10.0.0.1", "/1"]);
    (redis.get as any).mockImplementation(async (redisKey: string) =>
      redisKey === "state:faceDetectCommand"
        ? JSON.stringify({ [key]: true })
        : null,
    );

    await loadAllStates();

    expect(clientState.faceDetectCommand[key]).toBe(true);
  });
});

describe("clientState.faceRotationCommand", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    (redis.get as any).mockImplementation(async () => null);
    for (const key of Object.keys(clientState.faceRotationCommand ?? {})) {
      delete clientState.faceRotationCommand![key];
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("変更を state:faceRotationCommand に保存する", () => {
    const key = JSON.stringify(["10.0.0.1", "/1"]);

    clientState.faceRotationCommand![key] = 270;
    vi.advanceTimersByTime(100);

    expect(redis.set).toHaveBeenCalledWith(
      "state:faceRotationCommand",
      JSON.stringify({ [key]: 270 }),
    );
  });

  it("loadAllStates で state:faceRotationCommand を復元する", async () => {
    const key = JSON.stringify(["10.0.0.1", "/1"]);
    (redis.get as any).mockImplementation(async (redisKey: string) =>
      redisKey === "state:faceRotationCommand"
        ? JSON.stringify({ [key]: 90 })
        : null,
    );

    await loadAllStates();

    expect(clientState.faceRotationCommand![key]).toBe(90);
  });
});
