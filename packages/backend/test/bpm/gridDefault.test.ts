import { describe, expect, test } from "vitest";
import { bpmStreamGridDefault } from "../../src/state/states/bpmState";

describe("bpmStreamGridDefault", () => {
  test("PLAYBACK だけ既定でグリッドを有効にする", () => {
    expect(bpmStreamGridDefault("PLAYBACK")).toBe(true);
    expect(bpmStreamGridDefault("CHAT")).toBe(false);
    expect(bpmStreamGridDefault("TIMELAPSE")).toBe(false);
    expect(bpmStreamGridDefault("UPLOAD")).toBe(false);
  });
});
