type Pt = [number, number];

/**
 * Where the ball sits at a carrier's feet: `reach` metres ahead of him in the direction he is
 * running, so it never trails behind him. Standing still, it sits toward the goal he attacks
 * (`attack` is +1 for x = 105, -1 for x = 0); in between the two directions blend.
 */
export function feet(p: Pt, v: Pt, attack: 1 | -1, reach: number): Pt {
  const sp = Math.hypot(v[0], v[1]), w = Math.min(sp / 2, 1);
  let dx = (sp > 0 ? v[0] / sp : 0) * w + attack * (1 - w), dy = (sp > 0 ? v[1] / sp : 0) * w;
  let n = Math.hypot(dx, dy);
  // turning back on himself mid-blend: follow his feet
  if (n < 0.2 && sp > 0) { dx = v[0] / sp; dy = v[1] / sp; n = 1; }
  if (n === 0) { dx = attack; n = 1; }
  return [p[0] + (dx / n) * reach, p[1] + (dy / n) * reach];
}
