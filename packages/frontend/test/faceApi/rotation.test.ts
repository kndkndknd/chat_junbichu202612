import { describe, expect, test } from "vitest";
import {
  normalizeFaceRotation,
  rotatedDimensions,
} from "../../src/faceApi/rotation";

describe("normalizeFaceRotation", () => {
  test("0 / 90 / 270 はそのまま返す", () => {
    expect(normalizeFaceRotation(0)).toBe(0);
    expect(normalizeFaceRotation(90)).toBe(90);
    expect(normalizeFaceRotation(270)).toBe(270);
  });

  test("想定外の値は補正なしの0にする", () => {
    expect(normalizeFaceRotation(180)).toBe(0);
    expect(normalizeFaceRotation("90")).toBe(0);
    expect(normalizeFaceRotation(undefined)).toBe(0);
    expect(normalizeFaceRotation(null)).toBe(0);
  });
});

describe("rotatedDimensions", () => {
  test("回転なしは元の寸法を返す", () => {
    expect(rotatedDimensions(640, 360, 0)).toEqual({
      width: 640,
      height: 360,
    });
  });

  test("90 / 270 度は幅と高さを入れ替える", () => {
    expect(rotatedDimensions(640, 360, 90)).toEqual({
      width: 360,
      height: 640,
    });
    expect(rotatedDimensions(640, 360, 270)).toEqual({
      width: 360,
      height: 640,
    });
  });
});
