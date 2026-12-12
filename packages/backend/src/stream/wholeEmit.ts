import { wholeParams } from "../data/list/wholeParams";
import { streamList, streamsRedis, chatsRedis } from "../data";
import { wholeCmdOption } from "../../../../types";
import { genEmptyBuff } from "./genEmptyBuff";
import { clientState, cmdState, sampleRateState, glitchState, currentState, bpmState } from "../state";
import { wholeCmdEmit } from "../socket/ioEmit";
import { gridTimeoutVal } from "./gridTimeoutVal";
import { randomRateForStream } from "./sampleRateRandomize";
import { faceMaskService } from "../faceMask";

export const wholeEmit = async () => {
  if (!currentState.WHOLE) {
    console.log("wholeEmit: currentState.WHOLE is false, skipping emit");
    return;
  }
  console.log("wholeEmit");

  const durationArr = [8192 / 176400, 8192 / 132300 * 1000, 8192 / 88200 * 1000, 8192 / 44100 * 1000, 8192 / 22050 * 1000, 8192 / 11025 * 1000, 8192 / 5512 * 1000, 8192 / 2756 * 1000];

  if (wholeParams.targetArr.length === 0) {
    wholeParams.targetArr = ["FEEDBACK", "WHITENOISE", "CLICK", "BASS", ...streamList];
  }
  const chatsLen = await chatsRedis.length();
  if (!wholeParams.targetArr.includes("CHAT") && chatsLen > 0) {
    wholeParams.targetArr.push("CHAT");
  }

  // PLAYBACKは白抜き済みのフレームだけを選ぶ。処理中・未処理しかない場合は
  // 映像を出さず、別のターゲットへ回す。
  const pickPlayablePlayback = async (): Promise<
    Awaited<ReturnType<typeof streamsRedis.getRandom>>
  > => {
    for (let i = 0; i < 10; i++) {
      const entry = await streamsRedis.getRandom("PLAYBACK");
      if (!entry) return null;
      if (!faceMaskService.isEntryBlocked(entry)) return entry;
      void faceMaskService.ensureEntryQueued(entry);
    }
    return null;
  };

  const candidates = [...wholeParams.targetArr];
  let targetCmd = "";
  let playbackEntry: Awaited<ReturnType<typeof streamsRedis.getRandom>> = null;
  while (candidates.length > 0) {
    const candidate = candidates.splice(
      Math.floor(Math.random() * candidates.length),
      1,
    )[0];
    if (candidate === "PLAYBACK") {
      playbackEntry = await pickPlayablePlayback();
      if (!playbackEntry) continue;
    }
    targetCmd = candidate;
    break;
  }

  let option: wholeCmdOption;
  if (targetCmd === "SINEWAVE") {
    option = {
      type: "sinewave",
      cmd: "SINEWAVE",
      frequency: wholeParams.frequency.min + Math.random() * (wholeParams.frequency.max - wholeParams.frequency.min),
      duration: durationArr[Math.floor(Math.random() * durationArr.length)],
      gain: cmdState.GAIN.SINEWAVE,
    };
  } else if (targetCmd === "FEEDBACK" || targetCmd === "WHITENOISE" || targetCmd === "CLICK" || targetCmd === "BASS") {
    option = {
      type: "other",
      cmd: targetCmd,
      duration: durationArr[Math.floor(Math.random() * durationArr.length)],
      gain: cmdState.GAIN[targetCmd] !== undefined ? <number>cmdState.GAIN[targetCmd] : 1,
    };
  } else if (streamList.includes(targetCmd)) {
    const buffLen = await streamsRedis.getLength(targetCmd);
    const entry =
      targetCmd === "PLAYBACK"
        ? playbackEntry
        : targetCmd !== "EMPTY" && buffLen > 0
          ? await streamsRedis.getRandom(targetCmd)
          : null;
    const audio = entry?.audio ?? genEmptyBuff();
    const video = entry?.video;
    const bufferSize = entry?.bufferSize ?? 8192;
    option = {
      type: "stream",
      source: targetCmd,
      audio,
      video,
      bufferSize,
      sampleRate: randomRateForStream(targetCmd),
      glitch: Math.random() < 0.5 ? true : false,
      duration: bufferSize / sampleRateState.sampleRate[targetCmd] * 1000,
    };
    if (option.glitch) {
      option.sampleRate = glitchState.glitchSampleRate;
      option.duration = bufferSize / option.sampleRate * 1000;
    }
  } else if (targetCmd === "CHAT" && chatsLen > 0) {
    const index = Math.floor(Math.random() * chatsLen);
    const chat = await chatsRedis.get(index);
    if (chat) {
      option = {
        type: "stream",
        source: "CHAT",
        audio: chat.audio,
        video: chat.video,
        bufferSize: chat.bufferSize,
        sampleRate: sampleRateState.sampleRate["CHAT"],
        glitch: glitchState.glitch["CHAT"],
        duration: chat.bufferSize / sampleRateState.sampleRate["CHAT"] * 1000,
      };
    }
  }

  if (!option) {
    option = {
      type: "sinewave",
      cmd: "SINEWAVE",
      frequency: wholeParams.frequency.min + Math.random() * (wholeParams.frequency.max - wholeParams.frequency.min),
      duration: wholeParams.length.min + Math.random() * (wholeParams.length.max - wholeParams.length.min),
      gain: cmdState.GAIN.SINEWAVE,
    };
  }

  // /nosound の制御端末など、bpmState を持たないクライアントは
  // 音声を再生できないため宛先から除く。
  const targetClientArr = Object.keys(clientState.client).filter(
    (clientId) => bpmState[clientId] !== undefined,
  );
  if (targetClientArr.length === 0) {
    console.warn("[wholeEmit] no target client with bpmState");
    return;
  }
  const target = targetClientArr[Math.floor(Math.random() * targetClientArr.length)];
  const source = option.type === "stream" ? option.source : option.cmd;
  if (!bpmState[target]?.stream?.[source]?.gridFlag) {
    wholeCmdEmit(option, target);
  } else {
    const timeOutVal = gridTimeoutVal(source, target);
    setTimeout(() => {
      if (currentState.WHOLE) {
        wholeCmdEmit(option, target);
      }
    }, timeOutVal);
  }
};
