import type { FaceRotation } from "../clientSetting/faceRotationPersistence";

// 90DEG / 270DEG で検出用フレームの回転モードに入る。
// 0DEG はモード解除。同じ角度をもう一度入力した場合も解除する。
export const FACE_ROTATION_COMMAND = /^(0|90|270)DEG$/;

export const parseFaceRotationCommand = (
  value: string,
): FaceRotation | undefined => {
  const match = FACE_ROTATION_COMMAND.exec(value);
  if (!match) return undefined;
  return Number(match[1]) as FaceRotation;
};

export const resolveNextFaceRotation = (
  current: FaceRotation | undefined,
  requested: FaceRotation,
): FaceRotation => {
  if (requested === 0) return 0;
  return current === requested ? 0 : requested;
};
