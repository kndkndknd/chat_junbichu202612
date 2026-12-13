import { bpmClientStateType } from "../../../../../types";

export const bpmState: {
  [client: string]: bpmClientStateType;
} = {};

export const bpmStateDefault = {
  bpm: 160,
  beat: 4,
  gridFlag: false,
  quantizeFlag: false,
  latency: 60000 / 60 / 4,
  metronomeFlag: false,
  modulationFlag: false,
  torchBlinkFlag: false,
  torchType: <"STEADY" | "BLINK">"STEADY",
};

// クライアントの bpmState.stream[stream].gridFlag の既定値。
// PLAYBACK だけ既定でグリッド再生を有効にする。
export const bpmStreamGridDefault = (stream: string): boolean =>
  stream === "PLAYBACK" ? true : bpmStateDefault.gridFlag;
