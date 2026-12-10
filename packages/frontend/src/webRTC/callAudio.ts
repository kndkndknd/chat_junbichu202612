// WebRTC 通話の受信音声を WebAudio に接続する。
//
// 映像は従来どおり #callVideo で再生し、WebAudio 経由にできた場合だけ
// callClient 側で video.muted を true にして二重再生を防ぐ。
// 音量は GAIN WEBRTC（gainState.webRtcGain）で制御する。
import { contextState, gainState } from "../state";

let source: MediaStreamAudioSourceNode | null = null;
let audioStream: MediaStream | null = null;
let activeTrack: MediaStreamTrack | null = null;
let endedHandler: (() => void) | null = null;
let routed = false;

const log = (message: string): void => {
  console.log("[webRtcCall]", message);
};

const removeEndedListener = (): void => {
  if (activeTrack && endedHandler) {
    try {
      activeTrack.removeEventListener("ended", endedHandler);
    } catch (error) {
      console.warn("[webRtcCall] failed to remove ended listener:", error);
    }
  }
  activeTrack = null;
  endedHandler = null;
};

export const detachCallAudio = (): void => {
  removeEndedListener();
  if (source) {
    try {
      source.disconnect();
    } catch (error) {
      console.warn("[webRtcCall] failed to disconnect call audio:", error);
    }
    source = null;
  }
  audioStream = null;
  routed = false;
};

export const isCallAudioRouted = (): boolean => routed;

// 受信 audio track を webRtcGain に接続する。WebAudio を使えない場合は
// false を返し、呼び出し側は #callVideo の音声をそのまま使う。
export const attachCallAudio = (track: MediaStreamTrack): boolean => {
  if (!track || track.kind !== "audio") return false;
  if (track.readyState === "ended") return false;

  const ctx = contextState.audioContext;
  const gain = gainState.webRtcGain;
  if (!ctx || !gain) return false;
  if (typeof ctx.createMediaStreamSource !== "function") {
    console.warn("[webRtcCall] createMediaStreamSource is not supported");
    return false;
  }
  if (ctx.state === "closed") return false;
  if (ctx.state !== "running") {
    // 自動再生制限などで AudioContext が止まっている間は要素音声へ
    // フォールバックする。running へ戻った後の再試行は次の track 到着時。
    void ctx.resume().catch((error) => {
      console.warn("[webRtcCall] audio context resume failed:", error);
    });
    return false;
  }

  if (source && activeTrack === track) return true;

  detachCallAudio();

  let stream: MediaStream;
  try {
    stream = new MediaStream([track]);
  } catch (error) {
    console.warn("[webRtcCall] failed to create audio stream:", error);
    return false;
  }

  try {
    source = ctx.createMediaStreamSource(stream);
    if (!source) {
      audioStream = null;
      return false;
    }
    source.connect(gain);
  } catch (error) {
    console.warn("[webRtcCall] failed to set up call audio:", error);
    detachCallAudio();
    return false;
  }

  audioStream = stream;
  activeTrack = track;
  endedHandler = () => detachCallAudio();
  if (typeof track.addEventListener === "function") {
    track.addEventListener("ended", endedHandler);
  }
  routed = true;
  log("call audio routed to webRtcGain");
  return true;
};
