import { useState } from "react";
import {
  readSafeAreaCollisionPadding,
  type CollisionPadding,
} from "../lib/safeAreaCollisionPadding.ts";

/**
 * The `collisionPadding` for a floating popup's positioner: Base UI's edge gap
 * plus the device's safe-area insets, so the popup (and its
 * `--available-height`) stays on the tappable part of the screen. Read once
 * per mount; popups mount when they open, so a rotation is picked up next
 * time.
 */
export function useSafeAreaCollisionPadding(): CollisionPadding {
  const [padding] = useState(readSafeAreaCollisionPadding);
  return padding;
}
