// 検出用フレームの回転設定。値はフレームへ適用する時計回りの角度。
export type FaceRotation = 0 | 90 | 270;

/**
 * サーバーから受け取った値を検出用の回転角へ正規化する。
 * 想定外の値は補正なし（0）として扱う。
 */
export const normalizeFaceRotation = (value: unknown): FaceRotation => {
  return value === 90 || value === 270 ? value : 0;
};

/**
 * 元フレームの幅・高さから、回転後のキャンバス寸法を返す。
 * 90 / 270 度では幅と高さが入れ替わる。
 */
export const rotatedDimensions = (
  width: number,
  height: number,
  rotation: FaceRotation,
): { width: number; height: number } => {
  if (rotation === 90 || rotation === 270) {
    return { width: height, height: width };
  }
  return { width, height };
};
