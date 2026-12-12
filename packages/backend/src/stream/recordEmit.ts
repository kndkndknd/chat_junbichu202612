import { currentState, cmdState } from "../state";
import { pushStateStream } from "./pushStateStream";
import { streamsRedis } from "../redis/streamsRedis";
import { recordReqEmit, voiceEmit } from "../socket/ioEmit";
import { faceMaskService } from "../faceMask";

let recordIndex = 0;

export const getRecordIndex = (): number => recordIndex;

// サーバ起動時に呼ぶ。recordIndex はプロセスメモリ常駐のため、再起動すると 0 に戻る。
// 一方 Redis には過去セッションの recordIndex が残っているので、そのまま 0 から
// 採番し直すと既存バッファと index が衝突する（再生グルーピングが壊れる）。
// 起動時に保存済みの最大 recordIndex + 1 から再開して衝突を防ぐ。
export const initRecordIndex = async (): Promise<void> => {
  try {
    const max = await streamsRedis.getMaxRecordIndex("PLAYBACK");
    recordIndex = max === null ? 0 : max + 1;
    console.log(
      `[initRecordIndex] restored recordIndex = ${recordIndex} (stored max = ${max})`,
    );
  } catch (e) {
    console.error("[initRecordIndex] failed, fallback to 0", e);
    recordIndex = 0;
  }
};

// 録画は時間ではなく、クライアントが送信する録画チャンク数で区切る。
export const RECORD_CHUNK_COUNT = 30;

// 30チャンクが届かない場合（切断・AudioContext suspend・録画対象の不在など）に
// RECORD が恒久 true にならないための保険。チャンク間隔を約500msと見積もる。
export const RECORD_FALLBACK_MS = RECORD_CHUNK_COUNT * 500 + 5_000;

type RecordWindow = {
  source: string;
  index?: number;
  chunkCount: number;
  // target 指定時は、その端末以外のチャンクを数えない。
  target?: string;
  // クライアントごとの受信チャンク数。全端末へ録画要求しても合算で
  // 早く終わらないよう、端末単位で数える。いずれかの端末が規定数に
  // 達した時点で録画ウィンドウを閉じる（各端末は自分で 30 個で止まる）。
  received: Map<string, number>;
  timer: ReturnType<typeof setTimeout> | null;
};

let recordWindow: RecordWindow | null = null;

const clearRecordTimer = (window: RecordWindow | null): void => {
  if (window?.timer === null || window?.timer === undefined) return;
  clearTimeout(window.timer);
  window.timer = null;
};

const startRecordWindow = (
  source: string,
  index?: number,
  target?: string,
): void => {
  // 新しい録画要求で前のウィンドウを置き換える場合、前のindexも
  // 白抜きジョブの完了判定へ進める。
  if (recordWindow?.index !== undefined) {
    void faceMaskService.finishRecording(recordWindow.index);
  }
  clearRecordTimer(recordWindow);
  const window: RecordWindow = {
    source,
    index,
    target,
    chunkCount: RECORD_CHUNK_COUNT,
    received: new Map(),
    timer: null,
  };
  window.timer = setTimeout(() => {
    if (recordWindow !== window) return;
    recordWindow = null;
    currentState.RECORD = false;
    if (index !== undefined) {
      void faceMaskService.finishRecording(index);
    }
    console.warn(
      `[recordEmit] record window timed out (source=${source}, index=${index})`,
    );
  }, RECORD_FALLBACK_MS);
  (window.timer as { unref?: () => void }).unref?.();
  recordWindow = window;
};

export const cancelRecordWindow = (): void => {
  const window = recordWindow;
  clearRecordTimer(window);
  recordWindow = null;
  currentState.RECORD = false;
  if (window?.index !== undefined) {
    void faceMaskService.finishRecording(window.index);
  }
};

// 録画対象の端末が切断したら、その録画ウィンドウを閉じる。
// 全端末録画の場合は他の端末が継続できるため、target 指定時だけ対象にする。
export const handleRecordClientDisconnect = (clientId: string): void => {
  const window = recordWindow;
  if (window === null) return;
  if (window.target !== clientId) return;
  console.warn(`[recordEmit] record target disconnected: ${clientId}`);
  cancelRecordWindow();
};

// クライアントから届いた録画チャンクを数え、規定数に達したら RECORD を戻す。
export const recordChunkReceived = (
  clientId: string,
  source: string,
  index?: number,
): void => {
  const window = recordWindow;
  if (window === null || window.source !== source) return;
  // target 指定時は対象端末のチャンクだけを数える。
  if (window.target !== undefined && window.target !== clientId) return;
  // index 付きの録画要求（PLAYBACK）は、古い index のチャンクを数えない。
  if (window.index !== undefined && window.index !== index) return;

  const count = (window.received.get(clientId) ?? 0) + 1;
  window.received.set(clientId, count);
  if (count < window.chunkCount) return;

  clearRecordTimer(window);
  recordWindow = null;
  currentState.RECORD = false;
  if (window.index !== undefined) {
    void faceMaskService.finishRecording(window.index);
  }
};

export const recordEmit = (target?: string, textPrint?: boolean) => {
  console.log("target", target);
  // if (!currentState.RECORD) {
  currentState.RECORD = true;
  const index = recordIndex;
  void faceMaskService.beginRecording(index);
  startRecordWindow("PLAYBACK", index, target);
  if (target && target !== undefined) {
    console.log(`target: ${target}`);
    recordReqEmit({source: "PLAYBACK", chunkCount: RECORD_CHUNK_COUNT, timeout: RECORD_FALLBACK_MS, index: index, textPrint: textPrint ?? true}, target);
  } else {
    console.log("all");
    recordReqEmit({source: "PLAYBACK", chunkCount: RECORD_CHUNK_COUNT, timeout: RECORD_FALLBACK_MS, index: index, textPrint: textPrint ?? true});
  }
  recordIndex++;
  // クライアントは受信したチャンク数で録画を止める。サーバ側も同じ数を
  // 受信した時点で RECORD を戻す（古い index のチャンクは数えない）。
  if (cmdState.VOICE.length > 0) {
    cmdState.VOICE.forEach((element) => {
      //          io.to(element).emit('voiceFromServer', 'RECORD')
      voiceEmit("RECORD", element);
    });
  }
};

export const recordAsOtherEmit = (
  // state: cmdStateType,
  source: string,
  target?: string,
) => {
  // TIMELAPSE は新規記録しない。既存バッファの再生のみサポートする。
  if (source === "TIMELAPSE") {
    console.warn("TIMELAPSE is not recorded");
    return;
  }
  // PLAYBACK は recordIndex の採番が必要。通常の RECORD 経路に寄せる。
  if (source === "PLAYBACK") {
    if (!currentState.RECORD) {
      recordEmit(target);
    } else {
      cancelRecordWindow();
    }
    return;
  }

  console.log("target", target);
  if (!currentState.RECORD) {
    console.log(`start record as ${source}`);
    currentState.RECORD = true;
    startRecordWindow(source, undefined, target);
    pushStateStream(source);
    if (target && target !== undefined) {
      console.log(`target: ${target}`);
      recordReqEmit({source: source, chunkCount: RECORD_CHUNK_COUNT, timeout: RECORD_FALLBACK_MS}, target);
    } else {
      console.log("all");
      recordReqEmit({source: source, chunkCount: RECORD_CHUNK_COUNT, timeout: RECORD_FALLBACK_MS});
    }
    if (cmdState.VOICE.length > 0) {
      cmdState.VOICE.forEach((element) => {
        //          io.to(element).emit('voiceFromServer', 'RECORD')
        voiceEmit(source, element);
      });
    }
  } else {
    console.log(`stop record as ${source}`);
    cancelRecordWindow();
  }
};
