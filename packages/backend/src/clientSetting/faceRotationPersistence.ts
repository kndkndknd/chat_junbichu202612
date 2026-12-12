import { clientState } from "../state";

export type FaceRotation = 0 | 90 | 270;

/**
 * 検出用フレーム回転の保存キー。
 * FACEDETECT と同じく、端末IDがあれば「端末ID + URL パス」で識別する。
 * 端末ID未対応のクライアントは従来どおり IP + URL パスを使う。
 */
export const faceRotationKey = (
  ipAddress: string,
  urlPathName: string,
  deviceId?: string,
): string =>
  JSON.stringify(
    deviceId
      ? ["device", deviceId, urlPathName ?? ""]
      : [ipAddress ?? "", urlPathName ?? ""],
  );

/**
 * 保存済みの回転角を返す。未保存なら defaultValue を返す。
 * FACEDETECT と同様に、端末ID導入前の IP + パスキーも初回だけ参照する。
 */
export const getPersistedFaceRotation = (
  ipAddress: string,
  urlPathName: string,
  defaultValue: FaceRotation,
  deviceId?: string,
): FaceRotation => {
  if (deviceId) {
    const saved =
      clientState.faceRotationCommand?.[
        faceRotationKey(ipAddress, urlPathName, deviceId)
      ];
    if (saved === 0 || saved === 90 || saved === 270) return saved;

    const legacy =
      clientState.faceRotationCommand?.[
        faceRotationKey(ipAddress, urlPathName)
      ];
    if (legacy === 0 || legacy === 90 || legacy === 270) return legacy;
    return defaultValue;
  }

  const saved =
    clientState.faceRotationCommand?.[
      faceRotationKey(ipAddress, urlPathName)
    ];
  return saved === 0 || saved === 90 || saved === 270
    ? saved
    : defaultValue;
};

/**
 * 現在の検出用フレーム回転角を clientState.faceRotationCommand に保存する。
 * この領域は createPersistedState で Redis に同期される。
 */
export const persistFaceRotation = (client: {
  ipAddress: string;
  urlPathName: string;
  deviceId?: string;
  faceRotation?: FaceRotation;
}): void => {
  if (!clientState.faceRotationCommand) return;
  const key = faceRotationKey(
    client.ipAddress,
    client.urlPathName,
    client.deviceId,
  );
  clientState.faceRotationCommand[key] = client.faceRotation ?? 0;
};
