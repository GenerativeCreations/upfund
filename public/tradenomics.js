// The moving dots in the orange circles. Decoration only: without this the circles are plain orange.
const BACK = [255, 77, 0], FRONT = [255, 122, 54], CELL = 3;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((n) => (n + 0.5) / 16);
const still = matchMedia('(prefers-reduced-motion: reduce)');

/** How light a spot is, 0 to 1. x and y run from -1 to 1 across the circle. */
const SHAPES = {
  warp(x, y, t) {
    for (let i = 1; i < 4; i++) { x += (0.55 / i) * Math.cos(i * 2.1 * y + t); y += (0.55 / i) * Math.cos(i * 1.6 * x + t * 0.8); }
    return 0.42 + 0.5 * Math.sin(x * 1.9 + y * 1.3);
  },
  sphere(x, y, t) {
    const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
    return 0.3 + 0.45 * (x * Math.cos(t) * 0.7 - y * 0.5 + z * Math.sin(t) * 0.4);
  },
};

const all = [...document.querySelectorAll('canvas[data-dither]')].map((el, i) => ({ el, light: SHAPES[el.dataset.dither], from: i * 2.7, seen: false }));

function draw({ el, light, from }, t) {
  const n = Math.round(el.clientWidth / CELL);
  if (!n) return;
  if (el.width !== n) el.width = el.height = n;
  const ctx = el.getContext('2d'), img = ctx.createImageData(n, n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const c = light((2 * x) / n - 1, (2 * y) / n - 1, from + t) > BAYER[(y % 4) * 4 + (x % 4)] ? FRONT : BACK, p = (y * n + x) * 4;
    img.data[p] = c[0]; img.data[p + 1] = c[1]; img.data[p + 2] = c[2]; img.data[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

let last = 0, frame = 0;
function tick(now) {
  frame = 0;
  const seen = all.filter((c) => c.seen);
  // Fifteen pictures a second is enough for dots this slow.
  if (now - last > 66) { last = now; for (const c of seen) draw(c, now / 4000); }
  if (seen.length && !still.matches) frame = requestAnimationFrame(tick);
}
const wake = () => { if (!frame) frame = requestAnimationFrame(tick); };

// Out of sight, they stop.
const see = new IntersectionObserver((list) => {
  for (const e of list) { const c = all.find((a) => a.el === e.target); c.seen = e.isIntersecting; if (c.seen && still.matches) draw(c, 0); }
  wake();
});
for (const c of all) see.observe(c.el);
still.addEventListener('change', wake);
addEventListener('resize', () => { if (still.matches) for (const c of all) draw(c, 0); });
