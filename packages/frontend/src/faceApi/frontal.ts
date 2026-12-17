// 顔の正面（左右の向き）判定。
// 見下ろし・見上げなどの縦の傾き（pitch）は判定に使わない。

export type FaceLandmarkPoint = { x: number; y: number };

/**
 * 鼻先の水平オフセットを返す。顔の中心 = 0、真横 = ±1。
 * 鼻先の y は意図的に使わない。見下ろし・見上げでも左右が正面なら 0 付近になる。
 */
export const horizontalNoseOffset = (
  leftJaw: FaceLandmarkPoint,
  rightJaw: FaceLandmarkPoint,
  noseTip: FaceLandmarkPoint,
): number => {
  const halfFaceWidth = (rightJaw.x - leftJaw.x) / 2;
  if (!(halfFaceWidth > 0)) return 1;
  const faceCenterX = (leftJaw.x + rightJaw.x) / 2;
  return (noseTip.x - faceCenterX) / halfFaceWidth;
};

/**
 * 68点ランドマークの左右の向きが正面の許容範囲内か。
 * 鼻先の y（縦の傾き）は見ないため、見下ろし・見上げは正面として扱う。
 */
export const isFrontalYaw = (
  positions: readonly FaceLandmarkPoint[],
  ratio: number,
): boolean => {
  const leftJaw = positions[0];
  const rightJaw = positions[16];
  const noseTip = positions[30];
  if (!leftJaw || !rightJaw || !noseTip) return false;
  return Math.abs(horizontalNoseOffset(leftJaw, rightJaw, noseTip)) <= ratio;
};
