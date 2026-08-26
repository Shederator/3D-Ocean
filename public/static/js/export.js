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
