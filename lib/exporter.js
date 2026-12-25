// Report export: Markdown, standalone HTML and PDF, with no extra dependencies.
// Covers the Markdown LitPay reports use: headings, lists, paragraphs, bold,
// italics, code and links.

const escapeHtml = (s) => s
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function parseBlocks(markdown) {
  const blocks = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ type: 'p', text: paragraph.join(' ') });
    paragraph = [];
  };
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const bullet = line.match(/^[-*+]\s+(.*)$/);
    const numbered = line.match(/^(\d+)[.)]\s+(.*)$/);
    if (!line) flush();
    else if (heading) { flush(); blocks.push({ type: 'h', level: heading[1].length, text: heading[2] }); }
    else if (bullet) { flush(); blocks.push({ type: 'li', text: bullet[1] }); }
    else if (numbered) { flush(); blocks.push({ type: 'li', number: numbered[1], text: numbered[2] }); }
    else paragraph.push(line);
  }
  flush();
  return blocks;
}

function inlineHtml(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
}

function toHtml(markdown, title = 'LitPay report') {
  let list = null;
  const out = [];
  const close = () => { if (list) out.push(`</${list}>`); list = null; };
  for (const b of parseBlocks(markdown)) {
    if (b.type === 'li') {
      const tag = b.number ? 'ol' : 'ul';
      if (list !== tag) { close(); out.push(`<${tag}>`); list = tag; }
      out.push(`<li>${inlineHtml(b.text)}</li>`);
      continue;
    }
    close();
    out.push(b.type === 'h'
      ? `<h${b.level}>${inlineHtml(b.text)}</h${b.level}>`
      : `<p>${inlineHtml(b.text)}</p>`);
  }
  close();
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.6 Georgia,serif;max-width:42rem;margin:2rem auto;padding:0 1rem;color:#111}code{font-size:.9em}</style>
</head><body>
${out.join('\n')}
</body></html>
`;
}

// --- PDF -------------------------------------------------------------------

const PAGE = { width: 612, height: 792, margin: 56 };
// Characters outside Latin-1 that the built-in PDF fonts can still show
const WIN_ANSI = {
  '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92,
  '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99
};

function pdfString(text) {
  let out = '';
  for (const ch of text) {
    const code = WIN_ANSI[ch] ?? ch.codePointAt(0);
    if (ch === '(' || ch === ')' || ch === '\\') out += `\\${ch}`;
    else if (code >= 32 && code < 127) out += ch;
    else if (code >= 128 && code < 256) out += `\\${code.toString(8)}`;
    else out += '?';
  }
  return `(${out})`;
}

const plainText = (text) => text
  .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)')
  .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1').replace(/`([^`]+)`/g, '$1');

function wrap(text, size, width) {
  const max = Math.floor(width / (size * 0.56)); // digit width in Helvetica; prose is narrower
  const lines = [];
  let line = '';
  for (let word of text.split(/\s+/)) {
    while (word.length > max) { // long DOIs and hashes
      if (line) { lines.push(line); line = ''; }
      lines.push(word.slice(0, max));
      word = word.slice(max);
    }
    if (line && line.length + 1 + word.length > max) { lines.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

function toPdf(markdown) {
  const pages = [[]];
  let y = PAGE.height - PAGE.margin;
  const usable = PAGE.width - 2 * PAGE.margin;
  const draw = (text, font, size, x) => {
    const leading = size * 1.4;
    if (y - leading < PAGE.margin) { pages.push([]); y = PAGE.height - PAGE.margin; }
    y -= leading;
    pages[pages.length - 1].push(`BT /${font} ${size} Tf ${x} ${y.toFixed(1)} Td ${pdfString(text)} Tj ET`);
  };
  for (const b of parseBlocks(markdown)) {
    const size = b.type === 'h' ? [20, 15, 13, 12, 11, 11][b.level - 1] : 11;
    const indent = b.type === 'li' ? 18 : 0;
    y -= b.type === 'h' ? size * 0.8 : 4;
    wrap(plainText(b.text), size, usable - indent).forEach((line, i) => {
      const marker = b.type === 'li' && i === 0;
      const x = PAGE.margin + indent;
      draw(line, b.type === 'h' ? 'F2' : 'F1', size, x);
      if (marker) {
        const label = b.number ? `${b.number}.` : '•';
        pages[pages.length - 1].push(
          `BT /F1 ${size} Tf ${PAGE.margin} ${y.toFixed(1)} Td ${pdfString(label)} Tj ET`);
      }
    });
  }

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'
  ];
  pages.forEach((ops, i) => {
    const stream = ops.join('\n');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    );
  });
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const FORMATS = {
  md: { contentType: 'text/markdown; charset=utf-8', render: (md) => md },
  html: { contentType: 'text/html; charset=utf-8', render: toHtml },
  pdf: { contentType: 'application/pdf', render: toPdf }
};

module.exports = { FORMATS, toHtml, toPdf };
