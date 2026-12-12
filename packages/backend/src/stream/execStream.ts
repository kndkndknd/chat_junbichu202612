import { buffStateType } from "../../../../types";
import {
  currentState,
  streamState,
  glitchState,
  sampleRateState,
  clientState,
  bpmState,
} from "../state";
import { streamsRedis } from "../data";
import { resolveStreamTarget } from "./resolveStreamTarget";
import { pickupPaStreamTarget } from "./pickupStreamTarget";
import { glitchStream } from "./glitchStream";
import { gridTimeoutVal } from "./gridTimeoutVal";
import { streamEmit, stringEmit } from "../socket/ioEmit";
import { tileMeta } from "../clientSetting/tileLayout";
import { randomRateForStream } from "./sampleRateRandomize";
import { faceMaskService } from "../faceMask";

export const execStream = async (
  source: string,
  from?: string,
  timestamp?: number,
  index?: number,
  target?: string,
): Promise<boolean> => {
  const targetId = resolveStreamTarget(source, from, target);
  if (targetId === "") {
    console.log("no target", source, "from:", from, "target:", target);
    return false;
  }

  // 明示indexのPLAYBACKは、処理完了まで再生しない。
  // 状態がない古い録画はここでキューに積む。
  if (source === "PLAYBACK" && index !== undefined) {
    const playable = await faceMaskService.ensurePlayable(index);
    if (!playable) {
      stringEmit(`PLAYBACK ${index}: FACE MASK PROCESSING`, true);
      return false;
    }
  }

  currentState.stream[source] = true;

  console.log(`debug ${source} targetArr`, streamState.target[source]);
  console.log("from:", from);
  console.log("targetId", targetId);

  let buff: buffStateType;
  const buffLen = await streamsRedis.getLength(source);

  const pickRandom = async (): Promise<buffStateType | null> => {
    for (let i = 0; i < 10; i++) {
      const entry = await streamsRedis.getRandom(source);
      if (!entry) return null;
      if (
        source !== "PLAYBACK" ||
        !faceMaskService.isEntryBlocked(entry)
      ) {
        return entry;
      }
      void faceMaskService.ensureEntryQueued(entry);
    }
    return null;
  };

  const pickSequential = async (): Promise<buffStateType | null> => {
    const start = await streamsRedis.getIndex(source);
    for (let i = 0; i < buffLen; i++) {
      const pos = (start + i) % buffLen;
      const entry = await streamsRedis.get(source, pos);
      if (!entry) continue;
      if (
        source !== "PLAYBACK" ||
        !faceMaskService.isEntryBlocked(entry)
      ) {
        await streamsRedis.setIndex(source, (pos + 1) % buffLen);
        return entry;
      }
      void faceMaskService.ensureEntryQueued(entry);
    }
    return null;
  };

  if (source === "EMPTY") {
    const audioBuff = new Float32Array(streamState.basisBufferSize);
    for (let i = 0; i < streamState.basisBufferSize; i++) {
      audioBuff[i] = 1.0;
    }
    const shifted = await streamsRedis.shift(source);
    buff = {
      source: source,
      bufferSize: streamState.basisBufferSize,
      audio: audioBuff.buffer,
      video: shifted?.video ?? "",
      duration: streamState.basisBufferSize / 44100,
    };
  } else {
    console.log("buff length:", buffLen);
    if (buffLen > 0) {
      // recordIndex 指定時はランダム再生より index 再生を優先する。
      if (!streamState.random[source] || index !== undefined) {
        if (index !== undefined) {
          // index は recordIndex（録音セッションID）。同一recordIndexの
          // バッファをタイムスタンプ昇順（古い順）で1つずつ送信する。
          // positions は getPositionsByRecordIndex により timestamp 昇順。
          const positions = await streamsRedis.getPositionsByRecordIndex(
            source,
            index,
          );
          if (positions.length > 0) {
            // recordIndex 専用カーソルで送出位置を管理する。
            // from === undefined は実行開始なので先頭（最古）から。
            // 継続時は前回の続き。末尾まで送ったら先頭に戻る。
            const ordinal =
              from === undefined
                ? 0
                : (await streamsRedis.getRecordCursor(source, index)) %
                  positions.length;
            const pos = positions[ordinal];
            const entry = await streamsRedis.get(source, pos);
            // recordIndexの状態がreadyでも、処理完了後に届いた遅延チャンクは
            // エントリ自身が未処理のため再生しない。
            if (
              source === "PLAYBACK" &&
              faceMaskService.isEntryBlocked(entry)
            ) {
              void faceMaskService.ensureEntryQueued(entry);
              stringEmit(`PLAYBACK ${index}: FACE MASK PROCESSING`, true);
              return false;
            }
            await streamsRedis.setRecordCursor(
              source,
              index,
              (ordinal + 1) % positions.length,
            );
            const bufferSize = entry?.bufferSize ?? streamState.basisBufferSize;
            buff = {
              source: source,
              bufferSize: bufferSize,
              audio: entry?.audio ?? new Float32Array(bufferSize).buffer,
              video: entry?.video ?? "",
              duration: entry?.duration ?? bufferSize / 44100,
            };
            console.log(
              `recordIndex ${index} seek -> listPos ${pos} (${ordinal + 1}/${positions.length})`,
            );
          }
        } else if (timestamp !== undefined) {
          const closest = await streamsRedis.findClosestByTimestamp(source, timestamp);
          if (closest !== null) {
            if (
              source === "PLAYBACK" &&
              faceMaskService.isEntryBlocked(closest.entry)
            ) {
              void faceMaskService.ensureEntryQueued(closest.entry);
            } else {
              await streamsRedis.setIndex(source, closest.firstIndex);
              const bufferSize = closest.entry.bufferSize ?? streamState.basisBufferSize;
              buff = {
                source: source,
                bufferSize: bufferSize,
                audio: closest.entry.audio ?? new Float32Array(bufferSize).buffer,
                video: closest.entry.video ?? "",
                duration: closest.entry.duration ?? bufferSize / 44100,
              };
              if (closest.firstIndex < buffLen - 1) {
                await streamsRedis.incrementIndex(source);
              } else {
                await streamsRedis.setIndex(source, 0);
              }
              console.log("timestamp seek index:", await streamsRedis.getIndex(source));
            }
          }
        }
        if (buff === undefined) {
          const entry = await pickSequential();
          if (entry) {
            const bufferSize = entry.bufferSize ?? streamState.basisBufferSize;
            buff = {
              source: source,
              bufferSize: bufferSize,
              audio: entry.audio ?? new Float32Array(bufferSize).buffer,
              video: entry.video ?? "",
              duration: entry.duration ?? bufferSize / 44100,
            };
            console.log("index:", await streamsRedis.getIndex(source));
          }
        }
      } else {
        const entry = await pickRandom();
        if (entry) {
          const bufferSize = entry.bufferSize ?? streamState.basisBufferSize;
          buff = {
            source: source,
            bufferSize: bufferSize,
            audio: entry.audio ?? new Float32Array(bufferSize).buffer,
            video: entry.video ?? "",
            duration: entry.duration ?? bufferSize / 44100,
          };
        } else {
          stringEmit("NO BUFFER", true);
        }
      }
    } else {
      stringEmit("NO BUFFER", true);
    }
  }
  if (buff) {
    const stream = {
      source: source,
      sampleRate: sampleRateState.sampleRate[source],
      glitch: glitchState.glitch[source] ? glitchState.glitch[source] : false,
      filter: streamState.filter[source],
      ...buff,
      ...(index !== undefined ? { index } : {}),
    };
    if (glitchState.glitch[source] && stream.video && stream.video.length > 0) {
      stream.video = await glitchStream(stream.video);
    }

    if (sampleRateState.randomrate[source]) {
      stream.sampleRate = randomRateForStream(source);
    }
    // console.log("sampleRateState", sampleRateState);
    if (!stream.video) console.log("not video");
    // console.log(
    //   "bpmState, gridFlag:",
    //   bpmState[targetId]?.stream?.[source]?.gridFlag,
    // );
    if (!bpmState[targetId]?.stream?.[source]?.gridFlag) {
      ioEmitStreamFromServer(stream, targetId, source);
    } else {
      const timeOutVal = gridTimeoutVal(source, targetId);
      setTimeout(() => {
        if (currentState.stream[source]) {
          ioEmitStreamFromServer(stream, targetId, source);
        }
      }, timeOutVal);
    }
    return true;
  }
  console.log("no buffer");
  return false;
};

const projectionTargetId = (): string | undefined =>
  Object.keys(clientState.client).find(
    (key) => clientState.client[key].projection,
  );

const ioEmitStreamFromServer = async (stream, targetId, source) => {
  console.log("targetId", targetId);

  // TILEモード（旧 floating を統合）。映像フレームを投影先クライアントの
  // タイルとして描画する。投影先自身が送出先の場合もタイル情報を付与して
  // 送り、通常の最大化描画・消去パスに流れないようにする。
  const tileEnabled = streamState.tile || streamState.floating;
  const projectionId = projectionTargetId();

  if (tileEnabled && projectionId !== undefined) {
    const meta = tileMeta(source, stream.from ?? stream.id);
    if (targetId === projectionId) {
      // 投影先自身が送出先。タイル描画後に投影先から次のフレームを
      // 要求させるため request を付与する（ストリームを止めないため）。
      streamEmit({ ...stream, ...meta, request: true }, targetId);
    } else {
      // 通常クライアントへ送出（次フレームはこのクライアントが要求する）。
      // 投影先へは映像のみのミラーを送る（音声は通常クライアントが担当）。
      streamEmit(stream, targetId);
      streamEmit({ ...stream, ...meta, mirror: true }, projectionId);
    }
    return;
  }

  streamEmit(stream, targetId);
};

export const paStreamEmit = async (
  source: string,
) => {
  currentState.stream[source] = true;
  console.log(`debug ${source} targetArr`, streamState.target[source]);
  const targetId = pickupPaStreamTarget();
  if (targetId === "") {
    return;
  }

  let buff: buffStateType;
  const buffLen = await streamsRedis.getLength(source);

  if (source === "EMPTY") {
    const audioBuff = new Float32Array(streamState.basisBufferSize);
    for (let i = 0; i < streamState.basisBufferSize; i++) {
      audioBuff[i] = 1.0;
    }
    const shifted = await streamsRedis.shift(source);
    buff = {
      source: source,
      bufferSize: streamState.basisBufferSize,
      audio: audioBuff.buffer,
      video: shifted?.video ?? "",
      duration: streamState.basisBufferSize / 44100,
    };
  } else {
    console.log("buff length:", buffLen);
    if (buffLen > 0) {
      if (!streamState.random[source]) {
        const index = await streamsRedis.getIndex(source);
        const entry = index < buffLen ? await streamsRedis.get(source, index) : null;
        if (
          source === "PLAYBACK" &&
          faceMaskService.isEntryBlocked(entry)
        ) {
          void faceMaskService.ensureEntryQueued(entry);
          if (index < buffLen - 1) {
            await streamsRedis.incrementIndex(source);
          } else {
            await streamsRedis.setIndex(source, 0);
          }
          return;
        }
        const bufferSize = entry?.bufferSize ?? streamState.basisBufferSize;
        buff = {
          source: source,
          bufferSize: bufferSize,
          audio: entry?.audio ?? new Float32Array(bufferSize).buffer,
          video: entry?.video ?? "",
          duration: entry?.duration ?? bufferSize / 44100,
        };
        if (index < buffLen - 1) {
          await streamsRedis.incrementIndex(source);
        } else {
          await streamsRedis.setIndex(source, 0);
        }
        console.log("index:", await streamsRedis.getIndex(source));
      } else {
        const entry = await streamsRedis.getRandom(source);
        if (
          source === "PLAYBACK" &&
          faceMaskService.isEntryBlocked(entry)
        ) {
          void faceMaskService.ensureEntryQueued(entry);
          return;
        }
        const bufferSize = entry?.bufferSize ?? streamState.basisBufferSize;
        buff = {
          source: source,
          bufferSize: bufferSize,
          audio: entry?.audio ?? new Float32Array(bufferSize).buffer,
          video: entry?.video ?? "",
          duration: entry?.duration ?? bufferSize / 44100,
        };
      }
    } else {
      stringEmit("NO BUFFER", true);
    }
  }
  if (buff) {
    const stream = {
      source: source,
      sampleRate: sampleRateState.sampleRate[source],
      glitch: glitchState.glitch[source] ? glitchState.glitch[source] : false,
      filter: streamState.filter[source],
      ...buff,
    };
    if (glitchState.glitch[source] && stream.video && stream.video.length > 0) {
      stream.video = await glitchStream(stream.video);
    }

    if (sampleRateState.randomrate[source]) {
      stream.sampleRate = randomRateForStream(source);
    }
    console.log("sampleRateState", sampleRateState);
    if (!stream.video) console.log("not video");
    console.log(
      "bpmState, gridFlag:",
      bpmState[targetId]?.stream?.[source]?.gridFlag
    );
    if (!bpmState[targetId]?.stream?.[source]?.gridFlag) {
      ioEmitStreamFromServer(stream, targetId, source);
    } else {
      const timeOutVal = gridTimeoutVal(source, targetId);
      setTimeout(() => {
        if (currentState.stream[source]) {
          ioEmitStreamFromServer(stream, targetId, source);
        }
      }, timeOutVal);
    }
  } else {
    console.log("no buffer");
  }
};
