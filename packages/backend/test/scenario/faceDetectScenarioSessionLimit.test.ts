import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// セッション上限ルールを有効にし、テストを短くするため既定値より短い時間を使う。
// STOP_DELAY_MS(2秒) より猶予(3秒) が長いので、停止待ちは3秒になる。
const STOP_DELAY_MS = 2_000;
const GRACE_MS = 3_000;
const MAX_SESSION_MS = 6_000;
const COOLDOWN_MS = 2_000;

const mocks = vi.hoisted(() => {
  process.env.STOP_DELAY_MS = "2000";
  process.env.FACE_DETECT_SESSION_LIMIT_ENABLED = "true";
  process.env.FACE_DETECT_RESUME_GRACE_MS = "3000";
  process.env.FACE_DETECT_MAX_SESSION_MS = "6000";
  process.env.FACE_DETECT_COOLDOWN_MS = "2000";
  return {
    execStop: vi.fn(),
    recordEmit: vi.fn(),
    chatReqEmit: vi.fn(),
    startWebRtcCall: vi.fn(),
    endWebRtcCallIfOrigin: vi.fn(),
    execStreamPreparation: vi.fn(),
    clientState: { client: {} as Record<string, unknown> },
    currentState: { stream: { CHAT: false } },
    streamState: { target: { CHAT: [] as string[] } },
    glitchState: {
      glitch: { CHAT: false, PLAYBACK: false, TIMELAPSE: false },
    },
    sampleRateState: {
      randomrate: { CHAT: false, PLAYBACK: false },
    },
    faceDetectRandomRateState: { CHAT: false, PLAYBACK: false },
    chatsRedis: { clear: vi.fn(async () => undefined) },
  };
});

vi.mock("../../src/cmd/execStop", () => ({ execStop: mocks.execStop }));
vi.mock("../../src/cmd/execStreamPreparation", () => ({
  execStreamPreparation: mocks.execStreamPreparation,
}));
vi.mock("../../src/stream/recordEmit", () => ({
  recordEmit: mocks.recordEmit,
}));
vi.mock("../../src/socket/ioEmit", () => ({
  chatReqEmit: mocks.chatReqEmit,
}));
vi.mock("../../src/webRTC/callSession", () => ({
  startWebRtcCall: mocks.startWebRtcCall,
  endWebRtcCallIfOrigin: mocks.endWebRtcCallIfOrigin,
}));
vi.mock("../../src/redis/streamsRedis", () => ({
  chatsRedis: mocks.chatsRedis,
}));
vi.mock("../../src/state", () => ({
  clientState: mocks.clientState,
  currentState: mocks.currentState,
  streamState: mocks.streamState,
  glitchState: mocks.glitchState,
  sampleRateState: mocks.sampleRateState,
  faceDetectRandomRateState: mocks.faceDetectRandomRateState,
}));

import { receiveFaceDetectResult } from "../../src/scenario/faceDetectScenario";

const succeed = (expression = "neutral", detectedClientId = "c1") =>
  receiveFaceDetectResult({ detected: true, expression, detectedClientId });

const fail = (detectedClientId?: string) =>
  receiveFaceDetectResult({ detected: false, detectedClientId });

const failTwice = async (detectedClientId = "c1") => {
  await fail(detectedClientId);
  await fail(detectedClientId);
};

// クールダウンは絶対時刻で保持される。テストごとに時計を10分進め、
// 前のテストの cooldownUntil が次のテストへ残らないようにする。
let clockBase = Date.now();

describe("faceDetectScenario セッション上限ルール", () => {
  beforeEach(() => {
    clockBase += 10 * 60 * 1000;
    vi.useFakeTimers();
    vi.setSystemTime(clockBase);
    mocks.execStop.mockClear();
    mocks.recordEmit.mockClear();
    mocks.chatReqEmit.mockClear();
    mocks.startWebRtcCall.mockClear();
    mocks.endWebRtcCallIfOrigin.mockClear();
    mocks.execStreamPreparation.mockClear();
    mocks.chatsRedis.clear.mockClear();
    mocks.clientState.client = { c1: {}, c2: {} };
    mocks.currentState.stream = { CHAT: false };
    mocks.streamState.target = { CHAT: [] };
    mocks.glitchState.glitch = {
      CHAT: false,
      PLAYBACK: false,
      TIMELAPSE: false,
    };
    mocks.sampleRateState.randomrate = { CHAT: false, PLAYBACK: false };
    mocks.faceDetectRandomRateState.CHAT = false;
    mocks.faceDetectRandomRateState.PLAYBACK = false;
  });

  afterEach(() => {
    // 実行中のシナリオを最大時間で停止させ、クールダウンも消化する。
    vi.advanceTimersByTime(MAX_SESSION_MS + GRACE_MS);
    vi.advanceTimersByTime(COOLDOWN_MS);
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("連続検出でも最大時間で停止し、クールダウン後は新しいセッションを始める", async () => {
    await succeed("neutral", "c1");
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(MAX_SESSION_MS - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
    expect(mocks.execStop).toHaveBeenLastCalledWith("all");

    // クールダウン中は成功してもシナリオを開始しない。
    await succeed("neutral", "c1");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);
    expect(mocks.chatsRedis.clear).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(COOLDOWN_MS - 1);
    await succeed("neutral", "c1");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);

    // クールダウン終了後の最初の成功で新しいセッションを始める。
    vi.advanceTimersByTime(1);
    await succeed("neutral", "c1");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(2);
    expect(mocks.chatsRedis.clear).toHaveBeenCalledTimes(2);
  });

  it("猶予内の同一端末の再検出は停止をキャンセルし、最大時間は延びない", async () => {
    await succeed("neutral", "c1");
    await failTwice("c1");
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(GRACE_MS - 1);
    const status = await succeed("neutral", "c1");
    expect(status).toBe("continued");
    expect(mocks.execStop).not.toHaveBeenCalled();
    // 再開ではセットアップをやり直さない。
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);

    const remainingToMax = MAX_SESSION_MS - (GRACE_MS - 1);
    vi.advanceTimersByTime(remainingToMax - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
  });

  it("猶予を過ぎると停止し、早期停止にはクールダウンを適用しない", async () => {
    await succeed("neutral", "c1");
    await failTwice("c1");

    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);

    // 検出途絶による停止の直後でも、次の成功で新しいセッションを開始できる。
    await succeed("neutral", "c1");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(2);
    expect(mocks.chatsRedis.clear).toHaveBeenCalledTimes(2);
  });

  it("停止待ち中の別端末への交代は最大時間をリセットしない", async () => {
    await succeed("neutral", "c1");
    vi.advanceTimersByTime(4_000);

    await failTwice("c1");
    const status = await succeed("neutral", "c2");
    expect(status).toBe("started");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(2);

    // 最初の開始から6秒で停止する（交代時刻から6秒ではない）。
    vi.advanceTimersByTime(MAX_SESSION_MS - 4_000 - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
  });

  it("猶予より STOP_DELAY_MS が短い場合は猶予を優先する", async () => {
    // 前提: STOP_DELAY_MS(2秒) < GRACE_MS(3秒)。
    await succeed("neutral", "c1");
    await failTwice("c1");

    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
  });
});
