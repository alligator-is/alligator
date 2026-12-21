# App icon of Alligator (PLANUNG R10), drawn with signed distances (numpy), antialiased.
# Development tool only: python draw-icon.py source.png, then `npx tauri icon src-tauri/icons/source.png -o src-tauri/icons`.
# Side view of an alligator head, facing right: rounded jaws, snout with nostril, even teeth,
# eye with yellow iris, slit pupil and lid, scutes on the head, gradients and a soft shadow.
import sys
import numpy as np
from PIL import Image

N = 1024
y, x = np.mgrid[0:N, 0:N].astype(np.float64)
x = (x + 0.5) / N
y = (y + 0.5) / N
px = 1.0 / N

def cover(d, soft=1.0):
    """Coverage from a signed distance (negative inside), antialiased over about one pixel."""
    return np.clip(0.5 - d / (px * soft), 0.0, 1.0)

def circle(cx, cy, r):
    return np.hypot(x - cx, y - cy) - r

def ellipse(cx, cy, rx, ry):
    # approximate distance, good enough for drawing
    k = np.hypot((x - cx) / rx, (y - cy) / ry)
    return (k - 1.0) * min(rx, ry)

def capsule(ax, ay, bx, by, ra, rb):
    """Segment a→b with a radius that changes from ra to rb (a tapered capsule)."""
    vx, vy = bx - ax, by - ay
    t = np.clip(((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy), 0.0, 1.0)
    d = np.hypot(x - (ax + t * vx), y - (ay + t * vy))
    return d - (ra + (rb - ra) * t)

def smooth_union(a, b, k):
    h = np.clip(0.5 + 0.5 * (b - a) / k, 0.0, 1.0)
    return b * (1 - h) + a * h - k * h * (1 - h)

def rounded_box(cx, cy, hw, hh, r):
    qx = np.abs(x - cx) - (hw - r)
    qy = np.abs(y - cy) - (hh - r)
    return np.hypot(np.maximum(qx, 0), np.maximum(qy, 0)) + np.minimum(np.maximum(qx, qy), 0) - r

def triangle(p0, p1, p2):
    """Signed distance to a triangle (Inigo Quilez)."""
    def seg(a, b):
        ex, ey = b[0] - a[0], b[1] - a[1]
        wx, wy = x - a[0], y - a[1]
        t = np.clip((wx * ex + wy * ey) / (ex * ex + ey * ey), 0, 1)
        dx, dy = wx - ex * t, wy - ey * t
        return dx * dx + dy * dy, ex * wy - ey * wx
    d0, s0 = seg(p0, p1)
    d1, s1 = seg(p1, p2)
    d2, s2 = seg(p2, p0)
    d = np.sqrt(np.minimum(np.minimum(d0, d1), d2))
    inside = ((s0 >= 0) & (s1 >= 0) & (s2 >= 0)) | ((s0 <= 0) & (s1 <= 0) & (s2 <= 0))
    return np.where(inside, -d, d)

img = np.zeros((N, N, 4))

def paint(alpha, rgb):
    a = alpha[..., None]
    col = np.broadcast_to(np.asarray(rgb, dtype=np.float64), img[..., :3].shape) if np.ndim(rgb) == 1 else rgb
    img[..., :3] = img[..., :3] * (1 - a) + col * a
    img[..., 3] = img[..., 3] * (1 - alpha) + alpha

def mix(c0, c1, t):
    t = np.clip(t, 0, 1)[..., None]
    return np.asarray(c0) * (1 - t) + np.asarray(c1) * t

# --- background: rounded square, deep green gradient with a light from the top left
bg = rounded_box(0.5, 0.5, 0.46, 0.46, 0.2)
grad = mix([0.09, 0.42, 0.27], [0.04, 0.24, 0.16], (y - 0.04) / 0.92)
light = np.exp(-((x - 0.25) ** 2 + (y - 0.15) ** 2) / 0.09)[..., None] * 0.10
paint(cover(bg), np.clip(grad + light, 0, 1))
inside_bg = cover(bg)

# --- the head as shapes
def upper_edge(xx):
    """y of the bottom edge of the upper jaw (the mouth opens towards the front)."""
    return 0.525 - 0.055 * (xx - 0.30) / 0.52
def lower_edge(xx):
    """y of the top edge of the lower jaw."""
    return 0.545 + 0.02 * (xx - 0.30) / 0.52

skull = ellipse(0.36, 0.43, 0.20, 0.15)
snout = capsule(0.40, 0.42, 0.80, 0.445, 0.105, 0.068)
upper = smooth_union(skull, snout, 0.06)
upper = smooth_union(upper, circle(0.80, 0.385, 0.045), 0.03)   # nostril bump
upper = smooth_union(upper, circle(0.44, 0.285, 0.085), 0.05)   # eye bump
upper = np.maximum(upper, y - upper_edge(x) - 4.0 * np.maximum(0.0, 0.34 - x) ** 1.5)  # the jaw ends at the mouth
lower = capsule(0.34, 0.605, 0.78, 0.59, 0.07, 0.048)
lower = smooth_union(lower, ellipse(0.34, 0.59, 0.11, 0.075), 0.04)
lower = np.maximum(lower, lower_edge(x) - y - 4.0 * np.maximum(0.0, 0.34 - x) ** 1.5)
head = np.minimum(upper, lower)

# soft shadow below the head
shadow_mask = cover(np.roll(np.roll(head, 20, axis=0), 12, axis=1), soft=36) * 0.35 * inside_bg
paint(shadow_mask, [0.0, 0.08, 0.04])

# mouth interior between the jaws (behind the teeth), only up to the snout tip
mouth = np.maximum(triangle((0.29, 0.535), (0.86, upper_edge(0.86) - 0.01), (0.86, lower_edge(0.86) + 0.02)), ellipse(0.53, 0.53, 0.27, 0.09))
paint(cover(mouth), [0.36, 0.08, 0.10])
paint(cover(np.maximum(mouth + 0.006, y - (lower_edge(x) - 0.004))) * 0.6, [0.55, 0.16, 0.18])  # tongue

# teeth: even, from the jaw edges into the mouth
for k in range(7):
    xa = 0.43 + k * 0.058
    ya = upper_edge(xa)
    paint(cover(triangle((xa - 0.019, ya - 0.02), (xa + 0.019, ya - 0.02), (xa + 0.002, ya + 0.034))), [0.98, 0.97, 0.92])
for k in range(6):
    xb = 0.46 + k * 0.058
    yb = lower_edge(xb)
    paint(cover(triangle((xb - 0.017, yb + 0.02), (xb + 0.017, yb + 0.02), (xb, yb - 0.03))), [0.98, 0.97, 0.92])

# skin: lower jaw first (lighter belly), then the upper jaw over it at the hinge
paint(cover(lower), mix([0.56, 0.78, 0.34], [0.80, 0.90, 0.58], (y - 0.55) / 0.10))
paint(cover(np.abs(lower + 0.008) - 0.008) * cover(lower) * 0.18 * (y < lower_edge(x) + 0.02), [0.20, 0.38, 0.12])
paint(cover(upper), mix([0.55, 0.78, 0.32], [0.36, 0.60, 0.20], (y - 0.25) / 0.30))
# darker band along the edge of the upper jaw, a highlight on top
band = np.clip(1 - np.abs(upper + 0.014) / 0.014, 0, 1) * np.clip((y - 0.40) / 0.06, 0, 1)
paint(band * 0.30 * cover(upper), [0.15, 0.32, 0.10])
gloss = cover(capsule(0.30, 0.365, 0.72, 0.395, 0.016, 0.008), soft=10) * cover(upper) * 0.28
paint(gloss, [0.85, 0.95, 0.70])

# scutes on the head (row of bumps behind the eye)
for cx, cy, r in [(0.22, 0.375, 0.022), (0.27, 0.345, 0.02), (0.32, 0.32, 0.018)]:
    paint(cover(circle(cx, cy, r)) * cover(upper), [0.30, 0.52, 0.17])
    paint(cover(circle(cx - 0.005, cy - 0.006, r * 0.45), soft=3) * 0.5, [0.70, 0.88, 0.50])

# nostril
paint(cover(ellipse(0.815, 0.375, 0.016, 0.010)), [0.12, 0.22, 0.08])

# eye: white rim, yellow iris, slit pupil, highlight, lid
paint(cover(circle(0.445, 0.285, 0.055)), [0.97, 0.96, 0.88])
iris = circle(0.45, 0.285, 0.044)
paint(cover(iris), mix([0.99, 0.84, 0.25], [0.90, 0.60, 0.10], (y - 0.25) / 0.07))
paint(cover(ellipse(0.452, 0.287, 0.010, 0.036)), [0.07, 0.07, 0.05])
paint(cover(circle(0.435, 0.27, 0.010), soft=2), [1.0, 1.0, 1.0])
lid = np.maximum(circle(0.445, 0.285, 0.060), y - 0.262)
paint(cover(lid), [0.40, 0.64, 0.22])
paint(cover(np.abs(y - 0.262) - 0.004) * cover(circle(0.445, 0.285, 0.058)), [0.22, 0.40, 0.12])

out = (np.clip(img, 0, 1) * 255 + 0.5).astype(np.uint8)
# keep the transparent corners clean
Image.fromarray(out, "RGBA").save(sys.argv[1])
