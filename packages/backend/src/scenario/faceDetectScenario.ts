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

// .env のミリ秒指定を読む。未設定・不正値は既定値。
// setTimeout が即時発火になる上限を超える値は clamp する。
const MAX_TIMEOUT_MS = 2_147_483_647;
const parseEnvMs = (raw: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.min(parsed, MAX_TIMEOUT_MS)
    : fallback;
};

// 顔認識が途切れたと判定してから停止するまでの猶予。
// .env の STOP_DELAY_MS で変更できる。未設定・不正値は既定の5秒。
const STOP_DELAY_MS = parseEnvMs(process.env.STOP_DELAY_MS, 5 * 1000);

// 顔認識セッションの上限ルール。FACE_DETECT_SESSION_LIMIT_ENABLED=true で有効。
// 有効時は「停止判定から猶予内の再開を許す」「開始から最大時間で強制停止」
// 「最大時間停止後はクールダウン中、検出結果を無視する」。
const SESSION_LIMIT_ENABLED =
  (process.env.FACE_DETECT_SESSION_LIMIT_ENABLED ?? "false")
    .trim()
    .toLowerCase() === "true";
// 停止判定から再開を許す猶予。ルール無効時は STOP_DELAY_MS を使う。
const RESUME_GRACE_MS = parseEnvMs(
  process.env.FACE_DETECT_RESUME_GRACE_MS,
  7 * 1000,
);
// 1セッションの最大時間。最初の検出（シナリオ開始）から数える。
const MAX_SESSION_MS = parseEnvMs(
  process.env.FACE_DETECT_MAX_SESSION_MS,
  90 * 1000,
);
// 最大時間で停止した後、次のセッションを始めない時間。
const COOLDOWN_MS = parseEnvMs(
  process.env.FACE_DETECT_COOLDOWN_MS,
  30 * 1000,
);
// ルール有効時の停止までの猶予。7秒を下限とし、STOP_DELAY_MS が長ければそちらを優先。
const STOP_COUNTDOWN_MS = SESSION_LIMIT_ENABLED
  ? Math.max(STOP_DELAY_MS, RESUME_GRACE_MS)
  : STOP_DELAY_MS;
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
// 停止判定後、猶予時間後の停止を待っている状態。ルール無効時はアクティブ端末の
// 再検出では停止をキャンセルしない。ルール有効時は猶予内ならキャンセルする。
// アクティブ端末以外の検出は、その端末へシナリオを交代して停止をキャンセルする。
let stopPending = false;
let stopTimer: ReturnType<typeof setTimeout> | null = null;
let silenceTimer: ReturnType<typeof setTimeout> | null = null;
// セッション開始から MAX_SESSION_MS 後に強制停止するタイマー。
// 停止待ち中の交代ではリセットしない。
let maxSessionTimer: ReturnType<typeof setTimeout> | null = null;
// 最大時間停止後のクールダウン終了時刻（epoch ms）。0 はクールダウンなし。
let cooldownUntil = 0;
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

type StopReason = "detection-lost" | "max-session";

const stopScenario = (reason: StopReason, detail?: string): void => {
  if (!scenarioActive) return;
  // 停止後の遅延コールバックを無効にする。
  scenarioGeneration++;
  try {
    execStop("all");
  } finally {
    // 顔認識から開始した通話だけを終了する（WEBRTC コマンド由来は維持）。
    endWebRtcCallIfOrigin("faceDetect", "guard");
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
    maxSessionTimer = clearTimer(maxSessionTimer);
    const stopDetail =
      reason === "max-session"
        ? `max session ${MAX_SESSION_MS}ms reached`
        : (detail ??
          `grace ${STOP_COUNTDOWN_MS}ms elapsed after detection lost`);
    console.log(`[faceDetectScenario] stopped (${stopDetail})`);
    // クールダウンは最大時間による停止だけに適用する。
    // 検出途絶による早期停止では、次の検出でそのまま新しいセッションを始める。
    if (SESSION_LIMIT_ENABLED && reason === "max-session") {
      cooldownUntil = Date.now() + COOLDOWN_MS;
      if (COOLDOWN_MS > 0) {
        console.log(`[faceDetectScenario] cooldown ${COOLDOWN_MS}ms`);
      }
    }
  }
};

const cancelStopCountdown = (): void => {
  stopPending = false;
  stopTimer = clearTimer(stopTimer);
};

const beginStopCountdown = (reason: string): void => {
  if (!scenarioActive || stopPending) return;
  stopPending = true;
  silenceTimer = clearTimer(silenceTimer);
  stopTimer = setTimeout(
    () =>
      stopScenario(
        "detection-lost",
        `${reason}; grace ${STOP_COUNTDOWN_MS}ms elapsed`,
      ),
    STOP_COUNTDOWN_MS,
  );
  console.log(
    `[faceDetectScenario] detection lost (${reason}); stop in ${STOP_COUNTDOWN_MS}ms`,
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
  cooldownUntil = 0;
  const generation = ++scenarioGeneration;

  // セッション開始（最初の検出）から最大時間を数える。
  // 停止待ち中の交代ではこのタイマーをリセットしない。
  maxSessionTimer = clearTimer(maxSessionTimer);
  if (SESSION_LIMIT_ENABLED) {
    maxSessionTimer = setTimeout(() => {
      if (!scenarioActive) return;
      stopScenario("max-session");
    }, MAX_SESSION_MS);
  }

  // 前回のシナリオで録画したチャットが次回の再生に混ざらないよう、
  // 録画要求の前にキューを空にする。失敗してもシナリオは継続する。
  try {
    await chatsRedis.clear();
  } catch (error) {
    console.error("[faceDetectScenario] failed to clear chats:", error);
  }

  // クリア待ちの間に停止していたら、停止後のセットアップを続けない。
  if (generation !== scenarioGeneration || !scenarioActive) return;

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
  cancelStopCountdown();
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
//   - 停止待ち中でルール有効かつアクティブ端末なら、猶予内の再開として停止をキャンセルする。
//   - 停止待ち中でアクティブ端末以外なら、その端末で初回処理をやり直して交代する。
// 失敗:
//   - 実行中かつアクティブ端末の失敗だけを加算し、2回連続で停止判定に入る。
// 最大時間停止後のクールダウン中は、成功・失敗とも何もしない。
export const receiveFaceDetectResult = async (
  result: FaceDetectResult,
): Promise<FaceDetectScenarioStatus> => {
  if (SESSION_LIMIT_ENABLED) {
    if (Date.now() < cooldownUntil) return "ignored";
    cooldownUntil = 0;
  }

  if (!result.detected) {
    handleMiss(result.detectedClientId);
    return "ignored";
  }

  // 停止待ち中の再検出で延長できるのは、ルール有効時のアクティブ端末と、
  // 常にアクティブ端末以外（交代）。
  if (stopPending) {
    if (
      SESSION_LIMIT_ENABLED &&
      result.detectedClientId !== undefined &&
      result.detectedClientId === activeClientId
    ) {
      cancelStopCountdown();
      consecutiveMisses = 0;
      armSilenceTimer();
      console.log("[faceDetectScenario] resumed within grace (same client)");
      return "continued";
    }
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
