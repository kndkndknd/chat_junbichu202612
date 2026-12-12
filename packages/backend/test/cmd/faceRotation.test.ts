import { describe, expect, test } from "vitest";
import {
  parseFaceRotationCommand,
  resolveNextFaceRotation,
} from "../../src/cmd/faceRotation";

describe("parseFaceRotationCommand", () => {
  test("90DEG / 270DEG / 0DEG を角度として解釈する", () => {
    expect(parseFaceRotationCommand("90DEG")).toBe(90);
    expect(parseFaceRotationCommand("270DEG")).toBe(270);
    expect(parseFaceRotationCommand("0DEG")).toBe(0);
  });

  test("小文字の deg は受け付けない", () => {
    expect(parseFaceRotationCommand("90deg")).toBeUndefined();
    expect(parseFaceRotationCommand("270Deg")).toBeUndefined();
  });

  test("対象外の文字列は undefined", () => {
    expect(parseFaceRotationCommand("180DEG")).toBeUndefined();
    expect(parseFaceRotationCommand("90")).toBeUndefined();
    expect(parseFaceRotationCommand("ROTATE")).toBeUndefined();
  });
});

describe("resolveNextFaceRotation", () => {
  test("別の角度を指定するとその角度へ切り替える", () => {
    expect(resolveNextFaceRotation(0, 90)).toBe(90);
    expect(resolveNextFaceRotation(90, 270)).toBe(270);
    expect(resolveNextFaceRotation(270, 90)).toBe(90);
  });

  test("同じ角度をもう一度指定すると解除する", () => {
    expect(resolveNextFaceRotation(90, 90)).toBe(0);
    expect(resolveNextFaceRotation(270, 270)).toBe(0);
  });

  test("0DEG は常に解除", () => {
    expect(resolveNextFaceRotation(90, 0)).toBe(0);
    expect(resolveNextFaceRotation(undefined, 0)).toBe(0);
  });
});
