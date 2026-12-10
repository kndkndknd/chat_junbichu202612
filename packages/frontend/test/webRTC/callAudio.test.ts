import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  contextState: { audioContext: null as any },
  gainState: { webRtcGain: null as any },
}));

vi.mock("../../src/state", () => ({
  contextState: mocks.contextState,
  gainState: mocks.gainState,
}));

type CallAudioModule = typeof import("../../src/webRTC/callAudio");

const makeTrack = (kind = "audio") => {
  const listeners = new Map<string, () => void>();
  return {
    kind,
    readyState: "live" as MediaStreamTrackState,
    addEventListener: vi.fn((type: string, listener: () => void) => {
      listeners.set(type, listener);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    }),
    dispatchEnded: () => listeners.get("ended")?.(),
  };
};

const makeNode = () => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  gain: {
    setValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
  },
});

const makeContext = (state: AudioContextState = "running") => {
  const source = makeNode();
  const context = {
    currentTime: 1,
    state,
    destination: {},
    createMediaStreamSource: vi.fn(() => source),
    resume: vi.fn(async () => {}),
  };
  return { context, source };
};

let callAudio: CallAudioModule;
let gain: ReturnType<typeof makeNode>;

class FakeMediaStream {
  tracks: MediaStreamTrack[];
  constructor(tracks: MediaStreamTrack[] = []) {
    this.tracks = tracks;
  }
  getAudioTracks(): MediaStreamTrack[] {
    return this.tracks.filter((track) => track.kind === "audio");
  }
}

describe("webRTC/callAudio", () => {
  beforeEach(async () => {
    vi.resetModules();
    mocks.contextState.audioContext = null;
    mocks.gainState.webRtcGain = null;
    (globalThis as any).MediaStream = FakeMediaStream;
    callAudio = await import("../../src/webRTC/callAudio");
    callAudio.detachCallAudio();
    gain = makeNode();
  });

  afterEach(() => {
    callAudio.detachCallAudio();
  });

  it("audio track を webRtcGain に接続する", () => {
    const { context, source } = makeContext();
    mocks.contextState.audioContext = context;
    mocks.gainState.webRtcGain = gain;
    const track = makeTrack();

    expect(callAudio.attachCallAudio(track as any)).toBe(true);
    expect(context.createMediaStreamSource).toHaveBeenCalledTimes(1);
    expect(source.connect).toHaveBeenCalledWith(gain);
    expect(callAudio.isCallAudioRouted()).toBe(true);
    expect(track.addEventListener).toHaveBeenCalledWith("ended", expect.any(Function));
  });

  it("video track では接続しない", () => {
    const { context } = makeContext();
    mocks.contextState.audioContext = context;
    mocks.gainState.webRtcGain = gain;

    expect(callAudio.attachCallAudio(makeTrack("video") as any)).toBe(false);
    expect(context.createMediaStreamSource).not.toHaveBeenCalled();
    expect(callAudio.isCallAudioRouted()).toBe(false);
  });

  it("AudioContext / webRtcGain が未初期化なら false を返す", () => {
    expect(callAudio.attachCallAudio(makeTrack() as any)).toBe(false);
    expect(callAudio.isCallAudioRouted()).toBe(false);

    mocks.contextState.audioContext = makeContext().context;
    expect(callAudio.attachCallAudio(makeTrack() as any)).toBe(false);
  });

  it("AudioContext が suspended なら resume を試し、要素音声へフォールバックする", () => {
    const { context } = makeContext("suspended");
    mocks.contextState.audioContext = context;
    mocks.gainState.webRtcGain = gain;

    expect(callAudio.attachCallAudio(makeTrack() as any)).toBe(false);
    expect(context.resume).toHaveBeenCalledTimes(1);
    expect(callAudio.isCallAudioRouted()).toBe(false);
  });

  it("source の生成に失敗したら false を返し、状態を残さない", () => {
    const { context } = makeContext();
    context.createMediaStreamSource = vi.fn(() => {
      throw new Error("unsupported");
    });
    mocks.contextState.audioContext = context;
    mocks.gainState.webRtcGain = gain;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(callAudio.attachCallAudio(makeTrack() as any)).toBe(false);
    expect(callAudio.isCallAudioRouted()).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("detach で source を切断し、ended リスナーを外す", () => {
    const { context, source } = makeContext();
    mocks.contextState.audioContext = context;
    mocks.gainState.webRtcGain = gain;
    const track = makeTrack();

    callAudio.attachCallAudio(track as any);
    callAudio.detachCallAudio();

    expect(source.disconnect).toHaveBeenCalledTimes(1);
    expect(track.removeEventListener).toHaveBeenCalledWith(
      "ended",
      expect.any(Function),
    );
    expect(callAudio.isCallAudioRouted()).toBe(false);
  });

  it("track の ended で自動的に切断する", () => {
    const { context, source } = makeContext();
    mocks.contextState.audioContext = context;
    mocks.gainState.webRtcGain = gain;
    const track = makeTrack();

    callAudio.attachCallAudio(track as any);
    track.dispatchEnded();

    expect(source.disconnect).toHaveBeenCalledTimes(1);
    expect(callAudio.isCallAudioRouted()).toBe(false);
  });
});
