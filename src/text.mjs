// 终端文本工具：中文按 2 列算宽，表格靠这个对齐。
// 手写列宽对不齐会让两列粘在一起，屏幕上看像多了一个值（见铁律 107）。

export function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    if (cp === 0x200d || (cp >= 0x0300 && cp <= 0x036f)) continue;
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

export function padRight(str, width) {
  const s = String(str);
  return s + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

export function truncate(str, width) {
  const s = String(str);
  if (displayWidth(s) <= width) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

// 列宽由内容决定，但不允许某一列吃满整行：超出就截断。
export function table(rows, { max = 44, gap = 2 } = {}) {
  if (rows.length === 0) return '';
  const cols = Math.max(...rows.map((r) => r.length));
  const widths = [];
  for (let c = 0; c < cols; c += 1) {
    widths[c] = Math.max(...rows.map((r) => displayWidth(String(r[c] ?? ''))));
    widths[c] = Math.min(widths[c], max);
  }
  return rows
    .map((r) =>
      r
        .map((cell, i) => (i === r.length - 1 ? truncate(cell ?? '', widths[i]) : padRight(truncate(cell ?? '', widths[i]), widths[i])))
        .join(' '.repeat(gap))
        .replace(/\s+$/, ''),
    )
    .join('\n');
}
