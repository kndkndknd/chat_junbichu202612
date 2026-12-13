import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  // 既定値（5秒）で時間を進めるテストなので、.env やシェルの
  // STOP_DELAY_MS に影響されないよう、モジュール読み込み前に固定する。
  process.env.STOP_DELAY_MS = "5000";
  // 既存の挙動（5秒後の停止・同一端末ではキャンセルしない）を検証するため、
  // セッション上限ルールは無効に固定する。
  process.env.FACE_DETECT_SESSION_LIMIT_ENABLED = "false";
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

const STOP_DELAY_MS = 5_000;
const SILENCE_TIMEOUT_MS = 10_000;
const START_CHAT_DELAY_MS = 3_000;

const succeed = (expression = "neutral", detectedClientId = "c1") =>
  receiveFaceDetectResult({ detected: true, expression, detectedClientId });

const fail = (detectedClientId?: string) =>
  receiveFaceDetectResult({ detected: false, detectedClientId });

const failTwice = async (detectedClientId = "c1") => {
  await fail(detectedClientId);
  await fail(detectedClientId);
};

describe("faceDetectScenario", () => {
  beforeEach(() => {
    vi.useFakeTimers();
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

  afterEach(async () => {
    // 実行中のシナリオを2回失敗→5秒で停止させ、状態とタイマーを片付ける。
    await fail();
    await fail();
    vi.advanceTimersByTime(STOP_DELAY_MS);
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("neutral は録画要求・CHAT/PLAYBACK を開始し、3秒後に CHAT の宛先を全端末へ広げる（認識時は停止しない）", async () => {
    await succeed("neutral", "c1");

    expect(mocks.execStop).not.toHaveBeenCalled();
    expect(mocks.recordEmit).toHaveBeenCalledWith("c1", false);
    expect(mocks.chatReqEmit).toHaveBeenCalledWith("c1");
    expect(mocks.startWebRtcCall).not.toHaveBeenCalled();
    expect(mocks.execStreamPreparation).toHaveBeenCalledWith(
      "PLAYBACK",
      "c1",
    );
    expect(mocks.glitchState.glitch).toEqual({
      CHAT: false,
      PLAYBACK: false,
      TIMELAPSE: false,
    });
    expect(mocks.streamState.target.CHAT).toEqual(["c1"]);
    expect(mocks.currentState.stream.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.CHAT).toBe(false);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(false);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);

    vi.advanceTimersByTime(3000);
    expect(mocks.streamState.target.CHAT).toEqual(["c1", "c2"]);
  });

  it("シナリオ開始時（録画要求前）に Redis の chats を空にし、停止時には消さない", async () => {
    expect(mocks.chatsRedis.clear).not.toHaveBeenCalled();

    await succeed("neutral", "c1");

    expect(mocks.chatsRedis.clear).toHaveBeenCalledTimes(1);
    expect(mocks.chatsRedis.clear.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.recordEmit.mock.invocationCallOrder[0],
    );

    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.chatsRedis.clear).toHaveBeenCalledTimes(1);
  });

  it("停止待ち中の交代では chats を再度消さない", async () => {
    await succeed("neutral", "c1");
    expect(mocks.chatsRedis.clear).toHaveBeenCalledTimes(1);

    await failTwice("c1");
    await succeed("neutral", "c2");

    expect(mocks.chatsRedis.clear).toHaveBeenCalledTimes(1);
  });

  it("surprised は CHAT と PLAYBACK の randomrate を検出停止の5秒後まで有効化する", async () => {
    await succeed("surprised", "c1");

    expect(mocks.startWebRtcCall).not.toHaveBeenCalled();
    expect(mocks.execStreamPreparation).toHaveBeenCalledWith("PLAYBACK", "c1");
    expect(mocks.chatReqEmit).toHaveBeenCalledWith("c1");
    expect(mocks.sampleRateState.randomrate.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(true);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(true);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(true);

    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS - 1);

    expect(mocks.sampleRateState.randomrate.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(true);

    vi.advanceTimersByTime(1);

    expect(mocks.sampleRateState.randomrate.CHAT).toBe(false);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(false);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);
  });

  it("neutral で検出端末が無い場合は CHAT を全体へ要求し、録画も引数なしで送る", async () => {
    await receiveFaceDetectResult({ detected: true, expression: "neutral" });

    expect(mocks.execStop).not.toHaveBeenCalled();
    expect(mocks.chatReqEmit).toHaveBeenCalledWith();
    expect(mocks.recordEmit).toHaveBeenCalledWith(undefined, false);
    expect(mocks.startWebRtcCall).not.toHaveBeenCalled();
    expect(mocks.execStreamPreparation).toHaveBeenCalledWith(
      "PLAYBACK",
      "all",
    );
    expect(mocks.streamState.target.CHAT).toEqual([]);
    expect(mocks.currentState.stream.CHAT).toBe(true);

    vi.advanceTimersByTime(5000);
    expect(mocks.streamState.target.CHAT).toEqual(["c1", "c2"]);
  });

  it("happy は WebRTC 通話と CHAT を同時に開始し、CHAT の宛先を3秒後に広げる（認識時は停止しない）", async () => {
    await succeed("happy", "c1");

    expect(mocks.execStop).not.toHaveBeenCalled();
    expect(mocks.recordEmit).toHaveBeenCalledWith("c1", false);
    expect(mocks.startWebRtcCall).toHaveBeenCalledWith("c1", "faceDetect");
    expect(mocks.chatReqEmit).toHaveBeenCalledWith("c1");
    expect(mocks.execStreamPreparation).not.toHaveBeenCalled();
    expect(mocks.glitchState.glitch.CHAT).toBe(false);
    expect(mocks.streamState.target.CHAT).toEqual(["c1"]);
    expect(mocks.currentState.stream.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.CHAT).toBe(false);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(false);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);

    // 検出が続いてもセットアップは再実行しない。
    await succeed("neutral", "c2");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);
    expect(mocks.startWebRtcCall).toHaveBeenCalledTimes(1);
    expect(mocks.chatReqEmit).toHaveBeenCalledTimes(1);

    // CHAT 開始から3秒後に宛先を全端末へ広げる。
    vi.advanceTimersByTime(2999);
    expect(mocks.streamState.target.CHAT).toEqual(["c1"]);
    vi.advanceTimersByTime(1);
    expect(mocks.streamState.target.CHAT).toEqual(["c1", "c2"]);

    // 2回連続失敗から5秒で全停止し、顔認識由来の通話を終了する。
    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
    expect(mocks.execStop).toHaveBeenLastCalledWith("all");
    expect(mocks.endWebRtcCallIfOrigin).toHaveBeenCalledWith(
      "faceDetect",
      "guard",
    );
  });

  it("surprised は WebRTC 通話を開始せず、CHAT と PLAYBACK を開始する", async () => {
    await succeed("surprised", "c1");

    expect(mocks.startWebRtcCall).not.toHaveBeenCalled();
    expect(mocks.execStreamPreparation).toHaveBeenCalledWith("PLAYBACK", "c1");
    expect(mocks.chatReqEmit).toHaveBeenCalledWith("c1");
    expect(mocks.currentState.stream.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(true);
  });

  it.each(["sad", "angry", "fearful", "disgusted"])(
    "%s は GLITCH.CHAT / GLITCH.PLAYBACK を有効化して CHAT/PLAYBACK を開始し、停止時に解除する",
    async (expression) => {
      await succeed(expression, "c1");

      // CHAT と PLAYBACK を揃って有効化し、TIMELAPSE は変更しない。
      expect(mocks.glitchState.glitch).toEqual({
        CHAT: true,
        PLAYBACK: true,
        TIMELAPSE: false,
      });
      expect(mocks.execStop).not.toHaveBeenCalled();
      expect(mocks.recordEmit).toHaveBeenCalledWith("c1", false);
      expect(mocks.startWebRtcCall).not.toHaveBeenCalled();
      expect(mocks.execStreamPreparation).toHaveBeenCalledWith(
        "PLAYBACK",
        "c1",
      );
      expect(mocks.chatReqEmit).toHaveBeenCalledWith("c1");
      expect(mocks.streamState.target.CHAT).toEqual(["c1"]);
      expect(mocks.currentState.stream.CHAT).toBe(true);
      expect(mocks.sampleRateState.randomrate.CHAT).toBe(false);
      expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(false);
      expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
      expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);

      await failTwice("c1");
      vi.advanceTimersByTime(STOP_DELAY_MS);

      expect(mocks.execStop).toHaveBeenCalledTimes(1);
      expect(mocks.execStop).toHaveBeenLastCalledWith("all");
      expect(mocks.glitchState.glitch).toEqual({
        CHAT: false,
        PLAYBACK: false,
        TIMELAPSE: false,
      });
      expect(mocks.sampleRateState.randomrate.CHAT).toBe(false);
      expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(false);
      expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
      expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);
    },
  );

  it("事前に CHAT / PLAYBACK の randomrate が有効な場合、surprised の停止後も維持する", async () => {
    mocks.sampleRateState.randomrate.CHAT = true;
    mocks.sampleRateState.randomrate.PLAYBACK = true;

    await succeed("surprised", "c1");

    expect(mocks.sampleRateState.randomrate.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(true);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);

    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);

    expect(mocks.sampleRateState.randomrate.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(true);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);
  });

  it("事前に CHAT のみ randomrate が有効な場合、surprised は PLAYBACK だけ停止時に解除する", async () => {
    mocks.sampleRateState.randomrate.CHAT = true;

    await succeed("surprised", "c1");

    expect(mocks.sampleRateState.randomrate.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(true);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(true);

    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);

    expect(mocks.sampleRateState.randomrate.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(false);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);
  });

  it("事前に GLITCH.CHAT が有効な場合、負の表情は PLAYBACK だけ有効化し、停止後も CHAT を維持する", async () => {
    mocks.glitchState.glitch.CHAT = true;

    await succeed("sad", "c1");

    expect(mocks.glitchState.glitch.CHAT).toBe(true);
    expect(mocks.glitchState.glitch.PLAYBACK).toBe(true);
    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.glitchState.glitch.CHAT).toBe(true);
    expect(mocks.glitchState.glitch.PLAYBACK).toBe(false);
  });

  it("事前に GLITCH.PLAYBACK が有効な場合、負の表情は CHAT だけ有効化し、停止後も PLAYBACK を維持する", async () => {
    mocks.glitchState.glitch.PLAYBACK = true;

    await succeed("angry", "c1");

    expect(mocks.glitchState.glitch.CHAT).toBe(true);
    expect(mocks.glitchState.glitch.PLAYBACK).toBe(true);
    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.glitchState.glitch.CHAT).toBe(false);
    expect(mocks.glitchState.glitch.PLAYBACK).toBe(true);
  });

  it.each(["neutral", "happy", "surprised"])(
    "%s は事前に有効な GLITCH.CHAT / GLITCH.PLAYBACK を解除する",
    async (expression) => {
      mocks.glitchState.glitch.CHAT = true;
      mocks.glitchState.glitch.PLAYBACK = true;

      await succeed(expression, "c1");

      expect(mocks.glitchState.glitch.CHAT).toBe(false);
      expect(mocks.glitchState.glitch.PLAYBACK).toBe(false);
      await failTwice("c1");
      vi.advanceTimersByTime(STOP_DELAY_MS);
      expect(mocks.glitchState.glitch.CHAT).toBe(false);
      expect(mocks.glitchState.glitch.PLAYBACK).toBe(false);
    },
  );

  it("負の表情の実行中に GLITCH.CHAT を無効化した場合、停止時に再度有効化しない", async () => {
    await succeed("sad", "c1");
    expect(mocks.glitchState.glitch.CHAT).toBe(true);

    mocks.glitchState.glitch.CHAT = false;
    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);

    expect(mocks.glitchState.glitch.CHAT).toBe(false);
  });

  it("負の表情の実行中に GLITCH.PLAYBACK を無効化した場合、停止時に再度有効化しない", async () => {
    await succeed("sad", "c1");
    expect(mocks.glitchState.glitch.PLAYBACK).toBe(true);

    mocks.glitchState.glitch.PLAYBACK = false;
    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);

    expect(mocks.glitchState.glitch.PLAYBACK).toBe(false);
  });

  it("expression が無い場合は録画と停止判定だけ行う", async () => {
    await receiveFaceDetectResult({
      detected: true,
      detectedClientId: "c1",
    });

    expect(mocks.execStop).not.toHaveBeenCalled();
    expect(mocks.recordEmit).toHaveBeenCalledWith("c1", false);
    expect(mocks.startWebRtcCall).not.toHaveBeenCalled();
    expect(mocks.execStreamPreparation).not.toHaveBeenCalled();
    expect(mocks.chatReqEmit).not.toHaveBeenCalled();
    expect(mocks.currentState.stream.CHAT).toBe(false);
    expect(mocks.glitchState.glitch.CHAT).toBe(false);
    expect(mocks.sampleRateState.randomrate.CHAT).toBe(false);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(false);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);

    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
    expect(mocks.execStop).toHaveBeenLastCalledWith("all");
  });

  it("1回の失敗では停止せず、次の成功で継続する", async () => {
    await succeed("neutral", "c1");

    await fail("c1");
    await succeed("neutral", "c1");
    await fail("c1");
    await succeed("neutral", "c1");

    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).not.toHaveBeenCalled();
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);
  });

  it("アクティブ端末が2回連続失敗した時点から5秒後に停止する", async () => {
    await succeed("neutral", "c1");

    await fail("c1");
    expect(mocks.execStop).not.toHaveBeenCalled();
    await fail("c1");

    vi.advanceTimersByTime(STOP_DELAY_MS - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
    expect(mocks.execStop).toHaveBeenLastCalledWith("all");
  });

  it("5秒待機中でも同一端末の再検出では停止をキャンセルしない", async () => {
    await succeed("neutral", "c1");
    await failTwice("c1");

    vi.advanceTimersByTime(1000);
    await succeed("neutral", "c1");

    vi.advanceTimersByTime(STOP_DELAY_MS - 1000 - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
    // 待機中の再検出ではセットアップをやり直さない。
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);

    // 停止後の次の検出は新しいシナリオとして開始する。
    await succeed("neutral", "c1");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(2);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
  });

  it("停止待ち中に別端末が検出すると、その端末で初回処理をやり直して停止をキャンセルする", async () => {
    await succeed("neutral", "c1");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);

    await failTwice("c1");
    vi.advanceTimersByTime(1000);

    await succeed("happy", "c2");

    // 停止はキャンセルされ、c2 で録画・WebRTC・CHAT がやり直される。
    expect(mocks.execStop).not.toHaveBeenCalled();
    expect(mocks.recordEmit).toHaveBeenCalledTimes(2);
    expect(mocks.recordEmit).toHaveBeenLastCalledWith("c2", false);
    expect(mocks.startWebRtcCall).toHaveBeenCalledWith("c2", "faceDetect");
    expect(mocks.endWebRtcCallIfOrigin).toHaveBeenCalledWith(
      "faceDetect",
      "takeover",
    );
    expect(mocks.chatReqEmit).toHaveBeenLastCalledWith("c2");
    expect(mocks.streamState.target.CHAT).toEqual(["c1", "c2"]);
    expect(mocks.currentState.stream.CHAT).toBe(true);

    // 交代後は c2 がアクティブ。5秒経過しても停止しない。
    vi.advanceTimersByTime(STOP_DELAY_MS - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    // c2 が2回失敗すると、そこから5秒で停止する。
    await failTwice("c2");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
  });

  it("交代後は旧端末の失敗通知では停止せず、新アクティブ端末の失敗で停止する", async () => {
    await succeed("neutral", "c1");
    await failTwice("c1");
    vi.advanceTimersByTime(1000);

    await succeed("neutral", "c2");
    expect(mocks.execStop).not.toHaveBeenCalled();

    // 旧アクティブ端末 c1 の失敗は無視される。
    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).not.toHaveBeenCalled();

    // 新アクティブ端末 c2 の失敗で停止する。
    await failTwice("c2");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
  });

  it("停止待ち中の交代を繰り返せる", async () => {
    await succeed("neutral", "c1");
    await failTwice("c1");
    vi.advanceTimersByTime(1000);

    await succeed("neutral", "c2");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(2);

    await failTwice("c2");
    vi.advanceTimersByTime(1000);

    await succeed("neutral", "c1");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(3);
    expect(mocks.execStop).not.toHaveBeenCalled();

    // 最後はアクティブ端末 c1 の失敗で停止する。
    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
  });

  it("実行中は非アクティブ端末の成功を ignored として扱う", async () => {
    await succeed("neutral", "c1");

    await expect(succeed("neutral", "c2")).resolves.toBe("ignored");
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);
  });

  it("停止待ち中の別端末の成功は started を返す（カウンタ加算対象）", async () => {
    await succeed("neutral", "c1");
    await failTwice("c1");
    vi.advanceTimersByTime(1000);

    await expect(succeed("neutral", "c2")).resolves.toBe("started");
  });

  it("交代時は faceDetect 由来の通話を終了し、新端末が happy でなければ再開しない", async () => {
    await succeed("happy", "c1");
    expect(mocks.startWebRtcCall).toHaveBeenCalledTimes(1);

    await failTwice("c1");
    vi.advanceTimersByTime(1000);

    await succeed("neutral", "c2");

    expect(mocks.endWebRtcCallIfOrigin).toHaveBeenCalledWith(
      "faceDetect",
      "takeover",
    );
    expect(mocks.startWebRtcCall).toHaveBeenCalledTimes(1);
    expect(mocks.recordEmit).toHaveBeenLastCalledWith("c2", false);
  });

  it("停止待ち中に別端末が検出しても、CHAT の宛先は全端末のまま維持する", async () => {
    await succeed("neutral", "c1");
    await failTwice("c1");
    vi.advanceTimersByTime(1000);

    await succeed("neutral", "c2");

    expect(mocks.streamState.target.CHAT).toEqual(["c1", "c2"]);

    // 旧端末の3秒後コールバックで新端末だけに狭めない。
    vi.advanceTimersByTime(START_CHAT_DELAY_MS);
    expect(mocks.streamState.target.CHAT).toEqual(["c1", "c2"]);
  });

  it("交代しても surprised の randomrate 所有権を維持し、停止時に解除する", async () => {
    await succeed("surprised", "c1");

    await failTwice("c1");
    vi.advanceTimersByTime(1000);

    await succeed("neutral", "c2");
    expect(mocks.sampleRateState.randomrate.CHAT).toBe(true);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(true);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(true);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(true);

    await failTwice("c2");
    vi.advanceTimersByTime(STOP_DELAY_MS);

    expect(mocks.sampleRateState.randomrate.CHAT).toBe(false);
    expect(mocks.sampleRateState.randomrate.PLAYBACK).toBe(false);
    expect(mocks.faceDetectRandomRateState.CHAT).toBe(false);
    expect(mocks.faceDetectRandomRateState.PLAYBACK).toBe(false);
  });

  it("交代しても負の表情の GLITCH.CHAT / GLITCH.PLAYBACK 所有権を維持し、停止時に解除する", async () => {
    await succeed("sad", "c1");
    expect(mocks.glitchState.glitch.CHAT).toBe(true);
    expect(mocks.glitchState.glitch.PLAYBACK).toBe(true);

    await failTwice("c1");
    vi.advanceTimersByTime(1000);

    await succeed("angry", "c2");
    expect(mocks.glitchState.glitch.CHAT).toBe(true);
    expect(mocks.glitchState.glitch.PLAYBACK).toBe(true);

    await failTwice("c2");
    vi.advanceTimersByTime(STOP_DELAY_MS);

    expect(mocks.glitchState.glitch.CHAT).toBe(false);
    expect(mocks.glitchState.glitch.PLAYBACK).toBe(false);
  });

  it("通知途絶で停止待ちに入った後も、別端末の検出で交代できる", async () => {
    await succeed("neutral", "c1");

    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS);
    expect(mocks.execStop).not.toHaveBeenCalled();

    await succeed("neutral", "c2");
    expect(mocks.execStop).not.toHaveBeenCalled();
    expect(mocks.recordEmit).toHaveBeenLastCalledWith("c2", false);

    vi.advanceTimersByTime(STOP_DELAY_MS - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();
  });

  it("アクティブ端末以外の失敗通知は無視する", async () => {
    await succeed("neutral", "c1");

    await failTwice("c2");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).not.toHaveBeenCalled();

    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
  });

  it("検出通知が途絶えた場合も、猶予後に停止する", async () => {
    await succeed("neutral", "c1");

    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    // 通知途絶を検知して停止待ちに入る。
    vi.advanceTimersByTime(1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(STOP_DELAY_MS - 1);
    expect(mocks.execStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
    expect(mocks.execStop).toHaveBeenLastCalledWith("all");
  });

  it("20秒経過しても検出が続いていれば停止しない", async () => {
    await succeed("neutral", "c1");

    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(2000);
      await succeed("neutral", "c1");
    }

    expect(mocks.execStop).not.toHaveBeenCalled();
    expect(mocks.recordEmit).toHaveBeenCalledTimes(1);
  });

  it("セットアップ中に例外が起きても、検出停止後に停止して再実行できる", async () => {
    mocks.recordEmit.mockImplementationOnce(() => {
      throw new Error("record failed");
    });

    await expect(succeed("neutral", "c1")).rejects.toThrow("record failed");
    expect(mocks.execStop).not.toHaveBeenCalled();

    await failTwice("c1");
    vi.advanceTimersByTime(STOP_DELAY_MS);
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
    expect(mocks.execStop).toHaveBeenLastCalledWith("all");

    // 停止後は再実行できる。
    await succeed("neutral", "c2");
    expect(mocks.execStop).toHaveBeenCalledTimes(1);
    expect(mocks.recordEmit).toHaveBeenCalledTimes(2);
  });
});
