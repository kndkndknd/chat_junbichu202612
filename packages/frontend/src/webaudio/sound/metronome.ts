import { metronomeState } from "../../state";
import { textPrint } from "../../canvasEvent";
import { click } from "./click";
import { getGlobalGainValue } from "../params/applyGlobalGain";

export const metronome = (flag: boolean, latency: number, gain: number) => {
  // 停止要求で interval が無い場合、以前は latency=undefined のまま
  // 0ms interval を開始していた。停止は必ず先に処理する。
  if (!flag) {
    if (metronomeState.intervalId !== null) {
      console.log("metronome stop");
      clearInterval(metronomeState.intervalId);
      metronomeState.intervalId = null;
    }
    return;
  }
  if (!Number.isFinite(latency) || latency <= 0) {
    console.warn("[metronome] invalid latency:", latency);
    return;
  }

  metronomeState.bar = 4 * latency;
  if (metronomeState.intervalId === null) {
    console.log("metronome init");
    textPrint("METRONOME");
    metronomeState.intervalId = window.setInterval(() => {
      // 各tickで最新のグローバル音量を読む。
      click(getGlobalGainValue("METRONOME"), 440);
      textPrint("CLICK", { timeout: true });
      // setTimeout(() => {
      //   erasePrint();
      // }, 500);
    }, latency);
  } else {
    textPrint("METRONOME");
    console.log("metronome change");
    clearInterval(metronomeState.intervalId);
    metronomeState.intervalId = window.setInterval(() => {
      click(getGlobalGainValue("METRONOME"), 440);
      textPrint("CLICK", { timeout: true });
      // setTimeout(() => {
      //   erasePrint();
      // }, 500);
    }, latency);
  }
};
