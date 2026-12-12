// 1 対 1 WebRTC 通話のシグナリング。
//
// サーバはメディアを中継せず、offer / answer / ICE をクライアント間で
// 転送するだけ。TURN は使わず、ICE サーバも設定しない（同一 LAN 前提）。
//
// 通話は faceDetectScenario の happy と WEBRTC コマンドから開始する。
// 相手はランダム選択のほか、startWebRtcCall の targetId で指定できる。
// 顔認識由来の通話は検出停止から5秒後の endWebRtcCallIfOrigin("faceDetect", "guard")
// で終了する。相手端末が切断した場合も終了する。

import { randomUUID } from "crypto";
import type {
  webRtcCallOriginType,
  webRtcCallType,
} from "../../../../types";
import { clientState } from "../state";
import {
  webRtcAnswerEmit,
  webRtcCallEndEmit,
  webRtcCallStartEmit,
  webRtcIceEmit,
  webRtcOfferEmit,
} from "../socket/ioEmit";
import type { IceCandidate, SdpDescription } from "../socket/validateMessage";

export type WebRtcCallOrigin = webRtcCallOriginType;

export type WebRtcCall = webRtcCallType;

// answer が返らないまま通話を保持しない。顔認識由来は検出停止後に終了し、
// コマンド由来は明示終了まで残るため、シグナリング段階のタイムアウトを設ける。
export const WEBRTC_ANSWER_TIMEOUT_MS = 15_000;

// faceDetect 由来の通話も answerer の承諾を必須にする。
// 自動応答を維持したい会場だけが明示的に有効化する。
export const WEBRTC_FACE_DETECT_AUTO_ANSWER =
  process.env.WEBRTC_FACE_DETECT_AUTO_ANSWER === "true";

let activeCall: WebRtcCall | null = null;
let answerTimer: ReturnType<typeof setTimeout> | null = null;
// offer / answer を1回ずつに制限する。重複した setRemoteDescription による
// 不要な通話終了や、answer の先着を防ぐ。
type WebRtcSignalingPhase = "waiting-offer" | "waiting-answer" | "answered";
let signalingPhase: WebRtcSignalingPhase = "waiting-offer";

export const getActiveWebRtcCall = (): WebRtcCall | null => activeCall;

const clearAnswerTimer = (): void => {
  if (answerTimer === null) return;
  clearTimeout(answerTimer);
  answerTimer = null;
};

const scheduleAnswerTimeout = (call: WebRtcCall): void => {
  clearAnswerTimer();
  answerTimer = setTimeout(() => {
    answerTimer = null;
    // 置換・終了済みの通話を誤って終了しない。
    if (activeCall?.callId !== call.callId) return;
    endWebRtcCall("timeout");
  }, WEBRTC_ANSWER_TIMEOUT_MS);
  (answerTimer as { unref?: () => void }).unref?.();
};

// WebRTC 通話の相手になれる端末か。snowLeopard / noStream は除外する。
// requireConsent のときは、承諾 UI に対応していると申告した端末だけを選ぶ。
// 旧クライアントは origin を無視して自動応答するため、承諾なしの通話先にしない。
const isEligiblePeer = (
  id: string,
  excludeId: string,
  requireConsent: boolean,
): boolean => {
  if (id === excludeId) return false;
  const client = clientState.client[id];
  if (!client) return false;
  if (client.snowLeopard) return false;
  // 投影専用端末はカメラ・マイクを持たない前提で候補から外す。
  if (client.projection) return false;
  if (client.stream === false) return false;
  if (requireConsent && client.supportsCallConsent !== true) return false;
  return true;
};

// 指定された targetId があればそれを優先する。targetId が自分自身の場合は
// 「自分の数字が指定された」とみなしてランダム選択にフォールバックする。
// 指定された targetId が通話不可の場合は、ランダムで別の相手を選ばず null を返す。
const pickPeer = (
  excludeId: string,
  targetId: string | undefined,
  requireConsent: boolean,
): string | undefined => {
  if (targetId !== undefined && targetId !== excludeId) {
    return isEligiblePeer(targetId, excludeId, requireConsent)
      ? targetId
      : undefined;
  }

  const candidates = Object.keys(clientState.client).filter((id) =>
    isEligiblePeer(id, excludeId, requireConsent),
  );
  if (candidates.length === 0) return undefined;
  return candidates[Math.floor(Math.random() * candidates.length)];
};

export const startWebRtcCall = (
  initiatorId?: string,
  origin: WebRtcCallOrigin = "faceDetect",
  targetId?: string,
): WebRtcCall | null => {
  if (!initiatorId || !clientState.client[initiatorId]) {
    console.log("[webRtcCall] skip: initiator is not registered");
    return null;
  }

  // faceDetect 由来は既定で承諾必須。サーバ設定で自動応答を有効化した場合だけ
  // autoAnswer=true を送る。command は常に承諾 UI を出す。
  const autoAnswer =
    origin === "faceDetect" && WEBRTC_FACE_DETECT_AUTO_ANSWER;
  // 自動応答を許可した faceDetect 以外は、承諾 UI 対応端末だけを相手にする。
  // command も旧クライアントの自動応答を避ける。
  const requireConsent = origin === "command" || !autoAnswer;

  // 新しい相手が確定してから既存通話を閉じる。候補がいない場合に
  // 現在の通話を失わないようにする。
  const peerId = pickPeer(initiatorId, targetId, requireConsent);
  if (!peerId) {
    console.log(
      targetId && targetId !== initiatorId
        ? `[webRtcCall] skip: target is not available (${targetId})`
        : requireConsent
          ? "[webRtcCall] skip: no consent-capable peer available"
          : "[webRtcCall] skip: no peer available",
    );
    return null;
  }

  // 通話は同時に1件だけ保持する。残っている場合は先に閉じる。
  if (activeCall) endWebRtcCall("replaced");

  const call: WebRtcCall = {
    callId: randomUUID(),
    offererId: initiatorId,
    answererId: peerId,
    origin,
  };
  activeCall = call;
  signalingPhase = "waiting-offer";
  webRtcCallStartEmit(call.offererId, {
    callId: call.callId,
    peerId: call.answererId,
    role: "offerer",
    origin: call.origin,
    autoAnswer,
  });
  webRtcCallStartEmit(call.answererId, {
    callId: call.callId,
    peerId: call.offererId,
    role: "answerer",
    origin: call.origin,
    autoAnswer,
  });
  scheduleAnswerTimeout(call);
  console.log(
    `[webRtcCall] start ${call.callId} (${origin}): offerer=${call.offererId} answerer=${call.answererId}`,
  );
  return call;
};

export const endWebRtcCall = (reason = "ended"): void => {
  clearAnswerTimer();
  signalingPhase = "waiting-offer";
  const call = activeCall;
  if (!call) return;
  activeCall = null;
  webRtcCallEndEmit(call.offererId, { callId: call.callId, reason });
  webRtcCallEndEmit(call.answererId, { callId: call.callId, reason });
  console.log(`[webRtcCall] end ${call.callId}: ${reason}`);
};

// 特定の発生元（顔認識の検出停止処理など）の通話だけを終了する。
export const endWebRtcCallIfOrigin = (
  origin: WebRtcCallOrigin,
  reason = "ended",
): void => {
  if (activeCall?.origin !== origin) return;
  endWebRtcCall(reason);
};

const isParticipant = (call: WebRtcCall, id: string): boolean =>
  call.offererId === id || call.answererId === id;

const otherId = (call: WebRtcCall, id: string): string =>
  call.offererId === id ? call.answererId : call.offererId;

const findCall = (from: string, callId: string): WebRtcCall | null => {
  const call = activeCall;
  if (!call || call.callId !== callId) {
    console.warn("[webRtcCall] signal for unknown call:", callId, "from:", from);
    return null;
  }
  if (!isParticipant(call, from)) {
    console.warn("[webRtcCall] signal from non-participant:", from, callId);
    return null;
  }
  return call;
};

export const relayWebRtcOffer = (
  from: string,
  callId: string,
  to: string,
  offer: SdpDescription,
): void => {
  const call = findCall(from, callId);
  if (!call) return;
  if (call.offererId !== from || call.answererId !== to) {
    console.warn("[webRtcCall] invalid offer route:", from, "->", to);
    return;
  }
  if (signalingPhase !== "waiting-offer") {
    console.warn("[webRtcCall] duplicate offer:", callId, "from:", from);
    return;
  }
  signalingPhase = "waiting-answer";
  webRtcOfferEmit(to, { callId, from, offer });
};

export const relayWebRtcAnswer = (
  from: string,
  callId: string,
  to: string,
  answer: SdpDescription,
): void => {
  const call = findCall(from, callId);
  if (!call) return;
  if (call.answererId !== from || call.offererId !== to) {
    console.warn("[webRtcCall] invalid answer route:", from, "->", to);
    return;
  }
  if (signalingPhase !== "waiting-answer") {
    console.warn("[webRtcCall] unexpected answer:", callId, "from:", from);
    return;
  }
  signalingPhase = "answered";
  // answer が届いたため、開始待ちのタイムアウトを解除する。
  clearAnswerTimer();
  webRtcAnswerEmit(to, { callId, from, answer });
};

export const relayWebRtcIce = (
  from: string,
  callId: string,
  to: string,
  candidate: IceCandidate,
): void => {
  const call = findCall(from, callId);
  if (!call) return;
  if (to !== otherId(call, from)) {
    console.warn("[webRtcCall] invalid ICE route:", from, "->", to);
    return;
  }
  webRtcIceEmit(to, { callId, from, candidate });
};

export const endWebRtcCallFromClient = (from: string, callId: string): void => {
  const call = findCall(from, callId);
  if (!call) return;
  endWebRtcCall("hangup");
};

export const handleWebRtcDisconnect = (id: string): void => {
  const call = activeCall;
  if (!call || !isParticipant(call, id)) return;
  endWebRtcCall("peer-disconnected");
};
