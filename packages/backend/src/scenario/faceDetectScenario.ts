import {
  clientState,
  currentState,
  faceDetectRandomRateState,
  glitchState,
  sampleRateState,
  streamState,
} from "../state";
import { execStop } from "../cmd/execStop";
import { execStreamPreparation } from "../cmd/execStreamPreparation";
import { recordEmit } from "../stream/recordEmit";
import { chatReqEmit } from "../socket/ioEmit";
import { chatsRedis } from "../redis/streamsRedis";
import { endWebRtcCallIfOrigin, startWebRtcCall } from "../webRTC/callSession";
import type { FaceExpression } from "../faceExpression";

// 顔認識が途切れたと判定してから停止するまでの猶予。
const STOP_DELAY_MS = 5 * 1000;
// 検出結果の連続失敗がこの回数に達したら「顔認識が途切れた」と判定する。
// 1回の取りこぼしでは停止せず、2回に1回成功していれば継続とみなす。
const CONSECUTIVE_MISS_LIMIT = 2;
// 検出結果の通知自体が途絶えた場合（切断・顔検出OFFなど）の保険。
// 通常は失敗通知が届くため、このタイマーより先に停止判定される。
const SILENCE_TIMEOUT_MS = 10 * 1000;

const START_CHAT_DELAY_MS = 3000;

// 顔認識シナリオが randomrate を操作するストリーム。
const RANDOM_RATE_STREAMS = ["CHAT", "PLAYBACK"] as const;

// 負の表情で CHAT / PLAYBACK のグリッチを揃えて有効化する対象。
const GLITCH_STREAMS = ["CHAT", "PLAYBACK"] as const;

export type FaceDetectResult = {
  detected: boolean;
  expression?: FaceExpression;
  detectedClientId?: string;
};

export type FaceDetectScenarioStatus = "started" | "continued" | "ignored";

let scenarioActive = false;
// 停止判定後、5秒後の停止を待っている状態。この間、アクティブ端末の
// 再検出では停止をキャンセルしない。アクティブ端末以外の検出は、その端末へ
// シナリオを交代して停止をキャンセルする。
let stopPending = false;
let stopTimer: ReturnType<typeof setTimeout> | null = null;
let silenceTimer: ReturnType<typeof setTimeout> | null = null;
let consecutiveMisses = 0;
// このシナリオが GLITCH.CHAT / GLITCH.PLAYBACK を有効化した場合だけ、
// 停止時に戻す。事前に有効化されていた場合は上書きしない。
const releaseGlitch = {
  CHAT: false,
  PLAYBACK: false,
};
const releaseRandomRate = {
  CHAT: false,
  PLAYBACK: false,
};
// 遅延実行する startChat などが、停止後の新しいシナリオへ影響しないための世代番号。
let scenarioGeneration = 0;
// 現在のシナリオを進行している端末。失敗判定と交代判定の基準になる。
// シナリオ開始時と、停止待ち中の交代時に更新する。
let activeClientId: string | undefined;

const clearTimer = (timer: ReturnType<typeof setTimeout> | null): null => {
  if (timer !== null) clearTimeout(timer);
  return null;
};

// CHAT を開始する。検出端末があればその端末へ、なければ全体へ要求する。
// keepTarget は停止待ち中の交代用。既に全端末へ広がっている CHAT の宛先を
// 新端末だけに狭めず、そのまま全端末へ送り続ける。
const startChat = (
  detectedClientId: string | undefined,
  generation: number,
  keepTarget = false,
): void => {
  if (keepTarget) {
    streamState.target.CHAT = Object.keys(clientState.client);
  } else {
    streamState.target.CHAT = detectedClientId
      ? [detectedClientId]
      : streamState.target.CHAT;
  }
  currentState.stream.CHAT = true;
  if (detectedClientId !== undefined && detectedClientId !== null) {
    chatReqEmit(detectedClientId);
  } else {
    chatReqEmit();
  }
  if (keepTarget) return;
  setTimeout(() => {
    // 停止済み、停止待ち、または次のシナリオが始まっていたら何もしない。
    if (generation !== scenarioGeneration || stopPending) return;
    streamState.target.CHAT = Object.keys(clientState.client);
  }, START_CHAT_DELAY_MS);
};

const stopScenario = (): void => {
  if (!scenarioActive) return;
  // 停止後の遅延コールバックを無効にする。
  scenarioGeneration++;
  try {
    execStop("all");
  } finally {
    // 顔認識から開始した通話だけを終了する（WEBRTC コマンド由来は維持）。
    endWebRtcCallIfOrigin("faceDetect", "guard");
    // 停止後に古いチャットが再生されないよう、Redis の chats を空にする。
    // 停止処理は同期のため、完了は待たずに失敗だけログへ残す。
    void chatsRedis.clear().catch((error) => {
      console.error("[faceDetectScenario] failed to clear chats:", error);
    });
    for (const stream of GLITCH_STREAMS) {
      if (!releaseGlitch[stream]) continue;
      glitchState.glitch[stream] = false;
    }
    for (const stream of RANDOM_RATE_STREAMS) {
      if (!releaseRandomRate[stream]) continue;
      sampleRateState.randomrate[stream] = false;
      faceDetectRandomRateState[stream] = false;
    }
    scenarioActive = false;
    stopPending = false;
    consecutiveMisses = 0;
    activeClientId = undefined;
    for (const stream of GLITCH_STREAMS) {
      releaseGlitch[stream] = false;
    }
    for (const stream of RANDOM_RATE_STREAMS) {
      releaseRandomRate[stream] = false;
    }
    silenceTimer = clearTimer(silenceTimer);
    stopTimer = clearTimer(stopTimer);
    console.log(
      `[faceDetectScenario] stopped (${STOP_DELAY_MS}ms after detection lost)`,
    );
  }
};

const beginStopCountdown = (reason: string): void => {
  if (!scenarioActive || stopPending) return;
  stopPending = true;
  silenceTimer = clearTimer(silenceTimer);
  stopTimer = setTimeout(stopScenario, STOP_DELAY_MS);
  console.log(
    `[faceDetectScenario] detection lost (${reason}); stop in ${STOP_DELAY_MS}ms`,
  );
};

// 成功通知が来なくなった場合の保険。通常は失敗通知の連続で判定する。
const armSilenceTimer = (): void => {
  silenceTimer = clearTimer(silenceTimer);
  silenceTimer = setTimeout(() => {
    silenceTimer = null;
    beginStopCountdown("no detection reports");
  }, SILENCE_TIMEOUT_MS);
};

const handleMiss = (clientId: string | undefined): void => {
  if (!scenarioActive || stopPending) return;
  // アクティブ端末以外の失敗は、このシナリオの継続判定に影響させない。
  // clientId が無い通知は後方互換のためアクティブ端末の失敗として扱う。
  if (clientId !== undefined && clientId !== activeClientId) return;
  consecutiveMisses++;
  if (consecutiveMisses >= CONSECUTIVE_MISS_LIMIT) {
    beginStopCountdown(`${CONSECUTIVE_MISS_LIMIT} consecutive misses`);
  }
};

// CHAT / PLAYBACK のグリッチは常に揃える。無効なストリームだけ有効化し、
// このシナリオが有効化したストリームだけ停止時に戻す。
const enableGlitch = (): void => {
  for (const stream of GLITCH_STREAMS) {
    if (glitchState.glitch[stream]) continue;
    glitchState.glitch[stream] = true;
    releaseGlitch[stream] = true;
  }
};

// 既存の GLITCH.CHAT / GLITCH.PLAYBACK を解除する（停止時の解除対象にはしない）。
const disableGlitch = (): void => {
  for (const stream of GLITCH_STREAMS) {
    glitchState.glitch[stream] = false;
  }
};

// CHAT / PLAYBACK の randomrate は事前に無効な場合だけ有効化し、
// ストリームごとに所有権マーカーを立てる。既に有効な場合は解除しない。
const enableRandomRate = (): void => {
  for (const stream of RANDOM_RATE_STREAMS) {
    if (sampleRateState.randomrate[stream]) continue;
    faceDetectRandomRateState[stream] = true;
    sampleRateState.randomrate[stream] = true;
    releaseRandomRate[stream] = true;
  }
};

// 顔認識成立時の共通処理。
// 1. 検出端末への30チャンク録画リクエスト
// 2. expression の分岐
//    - neutral / surprised は CHAT と PLAYBACK を開始
//      （surprised は CHAT / PLAYBACK の randomrate も有効化）
//    - sad / angry / fearful / disgusted は GLITCH.CHAT / GLITCH.PLAYBACK を
//      有効化して neutral と同じ CHAT + PLAYBACK を開始
//      （グリッチはこのシナリオが有効化したストリームだけ解除）
//    - happy は WebRTC 通話と CHAT を同時に開始
//    - neutral / surprised / happy は既存の GLITCH.CHAT / GLITCH.PLAYBACK を解除
// keepChatTarget は停止待ち中の交代時に true にする。
const runScenarioSetup = async (
  expression: FaceExpression | undefined,
  detectedClientId: string | undefined,
  generation: number,
  keepChatTarget: boolean,
): Promise<void> => {
  // 顔認識した端末に30チャンク分の録画リクエストを送る。
  // 操作者が録画中なら、そのウィンドウを顔認識で上書きしない。
  if (!currentState.RECORD) {
    recordEmit(detectedClientId, false);
  }

  // 表情ごとに分岐する。
  switch (expression) {
    case "neutral":
    case "surprised": {
      if (expression === "surprised") {
        enableRandomRate();
      }
      // neutral / surprised は既存のグリッチを解除する。
      disableGlitch();

      startChat(detectedClientId, generation, keepChatTarget);
      try {
        await execStreamPreparation("PLAYBACK", detectedClientId ?? "all");
      } catch (error) {
        console.error("[faceDetectScenario] failed to start PLAYBACK:", error);
      }
      break;
    }
    case "sad":
    case "angry":
    case "fearful":
    case "disgusted": {
      // 負の感情では CHAT / PLAYBACK のグリッチ効果を有効化する。
      // 既に有効なストリームは、このシナリオの終了で解除しない。
      enableGlitch();
      startChat(detectedClientId, generation, keepChatTarget);
      try {
        await execStreamPreparation("PLAYBACK", detectedClientId ?? "all");
      } catch (error) {
        console.error("[faceDetectScenario] failed to start PLAYBACK:", error);
      }
      break;
    }
    case "happy": {
      // happy は既存のグリッチを解除する。
      disableGlitch();

      // 検出端末とランダムなもう1台の間で通話を開始し、同時に CHAT も開始する。
      startWebRtcCall(detectedClientId, "faceDetect");
      if (generation !== scenarioGeneration || stopPending) return;
      startChat(detectedClientId, generation, keepChatTarget);
      break;
    }
    default:
      break;
  }
};

// 顔認識成立時の処理。シナリオが無い状態から開始する。
const startScenario = async (
  expression?: FaceExpression,
  detectedClientId?: string,
): Promise<void> => {
  scenarioActive = true;
  stopPending = false;
  consecutiveMisses = 0;
  for (const stream of GLITCH_STREAMS) {
    releaseGlitch[stream] = false;
  }
  for (const stream of RANDOM_RATE_STREAMS) {
    releaseRandomRate[stream] = false;
  }
  activeClientId = detectedClientId;
  const generation = ++scenarioGeneration;

  // 通知が途絶えた場合に備え、セットアップの成否に依存させずタイマーを設置する。
  armSilenceTimer();

  // 認識時はストリームを停止しない。停止は検出が途切れた後の停止動作で行う。
  await runScenarioSetup(expression, detectedClientId, generation, false);
};

// 停止待ち中にアクティブ端末以外が検出したときの交代処理。
// 停止カウントダウンを解除し、新しい端末で初回処理をやり直す。
// GLITCH.CHAT / GLITCH.PLAYBACK / randomrate の所有権は交代前の状態を引き継ぎ、最終停止時に解除する。
const takeOverScenario = async (
  expression: FaceExpression | undefined,
  detectedClientId: string,
): Promise<void> => {
  stopPending = false;
  stopTimer = clearTimer(stopTimer);
  consecutiveMisses = 0;
  activeClientId = detectedClientId;
  const generation = ++scenarioGeneration;
  armSilenceTimer();

  // 顔認識から開始した通話だけを終了する。新しい表情が happy なら
  // runScenarioSetup 内で新しい通話を開始する。
  endWebRtcCallIfOrigin("faceDetect", "takeover");

  // 既に CHAT が動いている場合、expression の有無にかかわらず
  // 交代後も全端末へ送り続ける。
  if (currentState.stream.CHAT) {
    streamState.target.CHAT = Object.keys(clientState.client);
  }

  await runScenarioSetup(expression, detectedClientId, generation, true);
};

// 検出結果（成功・失敗の両方）を受け取るエントリポイント。
// 成功:
//   - シナリオが無ければ開始する。
//   - 実行中でアクティブ端末なら連続失敗回数をリセットする（セットアップは再実行しない）。
//   - 実行中でアクティブ端末以外なら何もしない。
//   - 停止待ち中でアクティブ端末以外なら、その端末で初回処理をやり直して交代する。
// 失敗:
//   - 実行中かつアクティブ端末の失敗だけを加算し、2回連続で停止判定に入る。
export const receiveFaceDetectResult = async (
  result: FaceDetectResult,
): Promise<FaceDetectScenarioStatus> => {
  if (!result.detected) {
    handleMiss(result.detectedClientId);
    return "ignored";
  }

  // 停止待ち中の再検出で延長できるのは、アクティブ端末以外だけ。
  if (stopPending) {
    if (
      result.detectedClientId !== undefined &&
      result.detectedClientId !== activeClientId
    ) {
      await takeOverScenario(result.expression, result.detectedClientId);
      return "started";
    }
    return "ignored";
  }

  if (scenarioActive) {
    if (activeClientId === undefined && result.detectedClientId !== undefined) {
      // 端末ID無しで開始したシナリオを、最初にID付きで成功した端末が引き継ぐ。
      activeClientId = result.detectedClientId;
    } else if (
      result.detectedClientId !== undefined &&
      result.detectedClientId !== activeClientId
    ) {
      // アクティブ端末以外の成功は、失敗カウントやタイマーに影響させない。
      return "ignored";
    }
    consecutiveMisses = 0;
    armSilenceTimer();
    return "continued";
  }

  await startScenario(result.expression, result.detectedClientId);
  return "started";
};
