// ============================================================================
// VARUNA — data export utilities (CSV / JSON downloads)
// Operational requirement: forecasters need to pull numbers out of the view.
// ============================================================================

function download(filename, mime, content) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** rows: array of arrays; header: array of column names */
export function downloadCSV(filename, header, rows, metaLines = []) {
  const esc = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    ...metaLines.map(l => `# ${l}`),
    header.map(esc).join(','),
    ...rows.map(r => r.map(esc).join(','))
  ];
  download(filename, 'text/csv;charset=utf-8', lines.join('\n'));
}

export function downloadJSON(filename, obj) {
  download(filename, 'application/json', JSON.stringify(obj, null, 1));
}

/**
 * Export a chart canvas as PNG — re-composited on an opaque panel background
 * with a caption strip so the file stands alone in a report or slide deck.
 */
export function downloadCanvasPNG(canvas, filename, caption = '') {
  const pad = 14, capH = caption ? 26 : 0;
  const out = document.createElement('canvas');
  out.width = canvas.width + pad * 2;
  out.height = canvas.height + pad * 2 + capH;
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(canvas, pad, pad + capH);
  if (caption) {
    ctx.fillStyle = '#a8b2c0';
    ctx.font = '600 12px Inter, system-ui, sans-serif';
    ctx.fillText(caption, pad, pad + 12);
    ctx.fillStyle = '#4a525e';
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'right';
    ctx.fillText('VARUNA · Indian Ocean Digital Twin', out.width - pad, pad + 12);
  }
  out.toBlob(blob => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }, 'image/png');
}
