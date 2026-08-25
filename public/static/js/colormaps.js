// ============ Scientific colormap engine (cmocean-inspired) ============

const STOPS = {
  thermal: ['#042333','#12356f','#3e3891','#71408f','#a04a7f','#c95b63','#e97a41','#f9a628','#ebd444','#e8fa5b'],
  haline:  ['#2a186c','#20309f','#14559c','#20708b','#328587','#3c9a84','#55b47e','#87ca6b','#c4dc6a','#fdef9a'],
  speed:   ['#172313','#15432b','#14652c','#3a8617','#7aa00c','#bcb43a','#e6cd73','#fff1c2'],
  algae:   ['#122414','#15503a','#146e45','#129454','#3fae52','#7cc873','#b3de9a','#d7f9d0'],
  ice:     ['#04052e','#1c1e4d','#26294a','#3f4b6e','#54718e','#699dab','#8ac8c2','#b7e4d0','#eafcf5'],
  deep:    ['#fdfdcd','#c3e6a5','#7fc99b','#4ba290','#3d7b8f','#40538c','#3d2e6b','#28193f','#0d0a1e'],
  balance: ['#181c43','#10437a','#0c6ba1','#59a1c9','#b3d4e3','#f2efee','#e7b9a2','#d98a6a','#c05138','#8f1d1a','#3c0912'],
  turbo:   ['#30123b','#4145ab','#4675ed','#39a2fc','#1bcfd4','#24eca6','#61fc6c','#a4fc3b','#d1e834','#f3c63a','#fe9b2d','#f36315','#d93806','#b11901','#7a0402'],
  oxy:     ['#400505','#850c0c','#c22f2f','#65656a','#8c8c90','#b5b5b8','#dcdcdc','#e8e37e','#ddaf1e','#cc7a00'],
  matter:  ['#feedb0','#f7b37c','#eb7858','#d5495c','#a9336f','#772b6f','#452a5c','#2f0f3e'],
  viridis: ['#440154','#46327e','#365c8d','#277f8e','#1fa187','#4ac16d','#a0da39','#fde725']
};

function hex2rgb(h) {
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}

export const PALETTES = Object.keys(STOPS).map(id => ({ id, name: id.charAt(0).toUpperCase() + id.slice(1) }));

export function evalColormap(id, t, reversed = false) {
  const stops = STOPS[id] || STOPS.thermal;
  t = Math.min(1, Math.max(0, t));
  if (reversed) t = 1 - t;
  const x = t * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const a = hex2rgb(stops[i]), b = hex2rgb(stops[i + 1]);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

export function cmapCSS(id, reversed = false) {
  const stops = STOPS[id] || STOPS.thermal;
  const arr = reversed ? [...stops].reverse() : stops;
  return `linear-gradient(90deg, ${arr.join(',')})`;
}

/** 256x1 RGBA Uint8 lookup for GPU textures */
export function cmapBytes(id, reversed = false) {
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = evalColormap(id, i / 255, reversed);
    data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = 255;
  }
  return data;
}

export function drawColorbar(canvas, id, reversed = false) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  const img = ctx.createImageData(w, h);
  for (let x = 0; x < w; x++) {
    const [r, g, b] = evalColormap(id, x / (w - 1), reversed);
    for (let y = 0; y < h; y++) {
      const o = (y * w + x) * 4;
      img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

export function cssColor(id, t, reversed = false) {
  const [r, g, b] = evalColormap(id, t, reversed);
  return `rgb(${r | 0},${g | 0},${b | 0})`;
}
