import { describe, expect, it } from "vitest";
import {
  horizontalNoseOffset,
  isFrontalYaw,
  type FaceLandmarkPoint,
} from "../../src/faceApi/frontal";

const landmarks = (nose: FaceLandmarkPoint): FaceLandmarkPoint[] => {
  const positions = Array.from({ length: 68 }, () => ({ x: 50, y: 50 }));
  positions[0] = { x: 10, y: 60 };
  positions[16] = { x: 110, y: 60 };
  positions[30] = nose;
  return positions;
};

describe("faceApi frontal", () => {
  it("鼻先が中央なら正面とみなす", () => {
    expect(isFrontalYaw(landmarks({ x: 60, y: 60 }), 0.4)).toBe(true);
  });

  it("見下ろし・見上げで鼻先の y が変わっても判定は変わらない", () => {
    // 縦の傾きだけを与える（鼻先の x は中央のまま）。
    expect(isFrontalYaw(landmarks({ x: 60, y: 5 }), 0.4)).toBe(true);
    expect(isFrontalYaw(landmarks({ x: 60, y: 115 }), 0.4)).toBe(true);
  });

  it("鼻先が左右に寄っていれば正面ではない", () => {
    // 半幅50に対して+30（60%）ずらす。
    expect(isFrontalYaw(landmarks({ x: 90, y: 60 }), 0.4)).toBe(false);
    expect(isFrontalYaw(landmarks({ x: 30, y: 60 }), 0.4)).toBe(false);
  });

  it("縦の傾きと横の向きが同時でも、横の向きだけで判定する", () => {
    expect(isFrontalYaw(landmarks({ x: 70, y: 5 }), 0.4)).toBe(true);
    expect(isFrontalYaw(landmarks({ x: 95, y: 115 }), 0.4)).toBe(false);
  });

  it("顔の幅が0以下なら正面ではない", () => {
    const positions = landmarks({ x: 60, y: 60 });
    positions[16] = { x: 10, y: 60 };
    expect(
      horizontalNoseOffset(positions[0], positions[16], positions[30]),
    ).toBe(1);
    expect(isFrontalYaw(positions, 0.4)).toBe(false);
  });
});
