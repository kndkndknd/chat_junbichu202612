export type FaceMaskJobState =
  | "recording"
  | "pending"
  | "processing"
  | "ready"
  | "failed";

export type FaceMaskRotation = 0 | 90 | 270;

export type FaceMaskRecordStatus = {
  recordIndex: number;
  status: FaceMaskJobState;
  total: number;
  processed: number;
  masked: number;
  noFace: number;
  failedCount: number;
  rotation?: FaceMaskRotation;
  rotationSource?: "metadata" | "auto" | "manual";
  lastChunkAt?: number;
  startedAt?: number;
  updatedAt?: number;
  error?: string | null;
};

export type FaceMaskSidecarResult = {
  facesDetected: number;
  masked: boolean;
  imageBase64?: string;
  width?: number;
  height?: number;
  rotationUsed: FaceMaskRotation;
  processingMs: number;
  wireframe?: boolean;
};

export type FaceMaskSidecarInput = {
  base64: string;
  rotation: FaceMaskRotation;
  requestId: string;
  detectOnly?: boolean;
  upperArchInset?: number;
  jpegQuality?: number;
  wireframe?: boolean;
};
