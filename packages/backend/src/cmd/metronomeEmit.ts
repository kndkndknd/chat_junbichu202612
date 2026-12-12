import { cmdEmit } from "../socket/ioEmit";
import { notTargetEmit } from "./notTargetEmit";
import { millisecondsPerBeat } from "../util/bpmCalc";
import { currentState, cmdState, bpmState, clientState } from "../state";
import { pickupCmdTarget } from "./pickupCmdTarget";

// 永続化された METRONOME 配列には、旧実装の delete による穴（JSON では null）や
// 切断済みクライアントが残っている可能性がある。参照前に必ず掃除する。
const normalizeTargets = (): string[] => {
  const targets = currentState.cmd.METRONOME.filter(
    (id): id is string =>
      typeof id === "string" && bpmState[id] !== undefined,
  );
  if (targets.length !== currentState.cmd.METRONOME.length) {
    currentState.cmd.METRONOME = targets;
  }
  return targets;
};

const hasBpmTarget = (id: string | undefined): id is string =>
  typeof id === "string" && bpmState[id] !== undefined;

export const metronomeEmit = (cmd?, target?) => {
  cmd = {
    cmd: "METRONOME",
  };

  if (target) {
    // /nosound の制御端末など、bpmState を持たないクライアントには送らない。
    // ここで既定 bpmState を作ると、音声を初期化していない端末に
    // METRONOME が届いてしまう。
    if (!hasBpmTarget(target)) {
      console.warn("[metronomeEmit] target has no bpmState:", target);
      return;
    }
    if (currentState.cmd[cmd.cmd].includes(target)) {
      cmd.flag = false;
      cmd.gain = cmdState.GAIN.METRONOME;
      // 配列の delete は穴を残し、後続の shift() が undefined を返して
      // bpmState[undefined].bpm で落ちる。filter で詰める。
      currentState.cmd.METRONOME = currentState.cmd.METRONOME.filter(
        (id) => id !== target,
      );
      cmd.value = millisecondsPerBeat(bpmState[target].bpm);
      console.log(currentState.cmd.METRONOME);
    } else {
      cmd.flag = true;
      cmd.gain = cmdState.GAIN.METRONOME;
      currentState.cmd.METRONOME.push(target);
      cmd.value = millisecondsPerBeat(bpmState[target].bpm);
    }
  } else {
    const targets = normalizeTargets();
    if (targets.length === 0) {
      cmd.flag = true;
      cmd.gain = cmdState.GAIN.METRONOME;
      const targetIdArr = pickupCmdTarget("METRONOME");
      const pickedTarget = targetIdArr?.[0];
      // /nosound の制御端末など、bpmState を持たないクライアントを
      // メトロノームの宛先にしない（bpmState[target].bpm の参照で落ちる）。
      const fallbackTargets = Object.keys(clientState.client).filter(
        (clientId) => bpmState[clientId] !== undefined,
      );
      if (hasBpmTarget(pickedTarget)) {
        target = pickedTarget;
      } else if (fallbackTargets.length > 0) {
        target =
          fallbackTargets[Math.floor(Math.random() * fallbackTargets.length)];
      } else {
        console.warn("[metronomeEmit] no target client with bpmState");
        return;
      }
      currentState.cmd[cmd.cmd].push(target);
      cmd.value = millisecondsPerBeat(bpmState[target].bpm);
    } else {
      cmd.flag = false;
      cmd.gain = cmdState.GAIN.METRONOME;
      const nextTarget = targets[0];
      currentState.cmd.METRONOME = targets.slice(1);
      if (!hasBpmTarget(nextTarget)) {
        console.warn("[metronomeEmit] no valid target");
        return;
      }
      target = nextTarget;
      cmd.value = millisecondsPerBeat(bpmState[target].bpm);
    }
  }
  cmdEmit([target], cmd);
  notTargetEmit(target, Object.keys(clientState.client));
  console.log("metronome");
};
