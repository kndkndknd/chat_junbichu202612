import {
  currentState,
  previousState,
  clientState,
  cmdState,
  bpmState,
} from "../../state";
import { cmdEmit, stringEmit } from "../../socket/ioEmit";
import { cmdList, streamList } from "../../data";
import { millisecondsPerBeat } from "../../util/bpmCalc";

export const solo = (stringArr: string[], arrTypeArr: string[]) => {
  if (Object.keys(cmdList).includes(stringArr[0])) {
    // コマンドソロ
    previousState.text = stringArr.join(" ");
    previousState.stream = currentState.stream;
    previousState.cmd = currentState.cmd;
    previousState.sinewave = currentState.sinewave;
    previousState.RECORD = currentState.RECORD;

    const cmd = cmdList[stringArr[0]];
    // 音声コマンドは cmdClient の音声端末だけを対象にする。
    // /nosound など AudioContext を持たない端末を選ばない。
    const audioClients = clientState.cmdClient.filter(
      (id) => clientState.client[id] !== undefined,
    );
    const currentTargets = (currentState.cmd[cmd] ?? []).filter((id) =>
      audioClients.includes(id),
    );
    const soloTarget =
      currentTargets.length > 0
        ? currentTargets[
            Math.floor(Math.random() * currentTargets.length)
          ]
        : audioClients[Math.floor(Math.random() * audioClients.length)];
    if (soloTarget === undefined) {
      stringEmit("SOLO: no audio client", true);
      return;
    }
    const payload: {
      cmd: string;
      flag: boolean;
      gain: number;
      solo: boolean;
      value?: number;
    } = {
      cmd: cmd,
      flag: true,
      gain: cmdState.GAIN[cmd],
      solo: true,
    };
    if (cmd === "METRONOME") {
      const bpm = bpmState[soloTarget]?.bpm;
      if (bpm === undefined) {
        stringEmit("SOLO: metronome target is unavailable", true);
        return;
      }
      payload.value = millisecondsPerBeat(bpm);
    }
    for (let stream in currentState.stream) {
      currentState.stream[stream] = false;
    }
    for (let currendCmd in currentState.cmd) {
      if (currendCmd === cmd) {
        currentState.cmd[currendCmd] = [soloTarget];
      } else {
        currentState.cmd[currendCmd] = [];
      }
    }
    cmdEmit(soloTarget, payload);
    console.log("solo: コマンドソロ", cmd, soloTarget);
  } else if (streamList.includes(stringArr[0])) {
    // STREAMソロ
  } else if (arrTypeArr[0] === "number") {
    // サイン波ソロ
  } else {
    console.log("solo: そのコマンドは存在しません");
  }
};
