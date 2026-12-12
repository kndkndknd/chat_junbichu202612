"""Geometry helpers for the MediaPipe face mask.

The sidecar receives the original (possibly sideways) JPEG, rotates it only
for detection, and composites the resulting mask back in the original
orientation.  The face oval indices below are the standard MediaPipe
FaceMesh 468/478 contour ordering.
"""

from __future__ import annotations

from typing import Sequence

import cv2
import numpy as np


# MediaPipe FaceMesh face-oval contour, in order.
FACE_OVAL_INDICES: tuple[int, ...] = (
    10,
    338,
    297,
    332,
    284,
    251,
    389,
    356,
    454,
    323,
    361,
    288,
    397,
    365,
    379,
    378,
    400,
    377,
    152,
    148,
    176,
    149,
    150,
    136,
    172,
    58,
    132,
    93,
    234,
    127,
    162,
    21,
    54,
    103,
    67,
    109,
)

VALID_ROTATIONS = (0, 90, 270)


def normalize_rotation(value: object) -> int:
    """Return 0 / 90 / 270, rejecting booleans and other values."""
    if isinstance(value, bool):
        raise ValueError("rotation must be 0, 90 or 270")
    try:
        rotation = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError) as exc:
        raise ValueError("rotation must be 0, 90 or 270") from exc
    if rotation not in VALID_ROTATIONS:
        raise ValueError("rotation must be 0, 90 or 270")
    return rotation


def inverse_rotation(rotation: int) -> int:
    if rotation == 0:
        return 0
    if rotation == 90:
        return 270
    if rotation == 270:
        return 90
    raise ValueError("rotation must be 0, 90 or 270")


def rotate_image(image: np.ndarray, rotation: int) -> np.ndarray:
    """Apply a clockwise rotation used for detection."""
    if rotation == 0:
        return image
    if rotation == 90:
        return cv2.rotate(image, cv2.ROTATE_90_CLOCKWISE)
    if rotation == 270:
        return cv2.rotate(image, cv2.ROTATE_90_COUNTERCLOCKWISE)
    raise ValueError("rotation must be 0, 90 or 270")


def face_oval_points(
    landmarks: Sequence[object],
    width: int,
    height: int,
) -> list[tuple[int, int]]:
    points: list[tuple[int, int]] = []
    for index in FACE_OVAL_INDICES:
        if index >= len(landmarks):
            continue
        landmark = landmarks[index]
        x = int(round(float(landmark.x) * width))  # type: ignore[attr-defined]
        y = int(round(float(landmark.y) * height))  # type: ignore[attr-defined]
        points.append((x, y))
    return points


def build_face_mask(
    shape: tuple[int, ...],
    landmarks: Sequence[object],
    upper_arch_inset: float = 0.12,
    expand_ratio: float = 0.02,
) -> np.ndarray | None:
    """Build a white-fill mask for one face.

    ``upper_arch_inset`` lowers the upper half of the face oval toward the
    eyebrow line.  0 keeps the full face oval; 0.12 is a reasonable starting
    point for the existing Swift-like look.
    """
    height, width = int(shape[0]), int(shape[1])
    points = face_oval_points(landmarks, width, height)
    if len(points) < 3:
        return None

    polygon = np.asarray(points, dtype=np.float32)
    min_y = float(polygon[:, 1].min())
    max_y = float(polygon[:, 1].max())
    center_y = (min_y + max_y) / 2.0
    face_width = max(1.0, float(polygon[:, 0].max() - polygon[:, 0].min()))

    inset = max(0.0, min(0.45, float(upper_arch_inset)))
    upper = polygon[:, 1] < center_y
    polygon[upper, 1] = center_y - (center_y - polygon[upper, 1]) * (1.0 - inset)
    polygon = np.round(polygon).astype(np.int32)

    mask = np.zeros((height, width), dtype=np.uint8)
    cv2.fillPoly(mask, [polygon], 255, lineType=cv2.LINE_AA)

    # Expand slightly so the whiteout covers the jaw/face border.
    kernel_px = max(3, int(round(face_width * float(expand_ratio))))
    if kernel_px % 2 == 0:
        kernel_px += 1
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_px, kernel_px))
    return cv2.dilate(mask, kernel, iterations=1)


def composite_white(image: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """Return a copy of image with white pixels wherever mask is set."""
    result = image.copy()
    result[mask > 0] = (255, 255, 255)
    return result
