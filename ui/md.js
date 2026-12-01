// Minimal, escaped Markdown → HTML for chat messages.
// Covers the chat subset: headings, bold/italic, inline + fenced code, lists, links, tables, blockquotes.
// shortcut: no nested lists / footnotes / images; add if users need them.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function inline(s) {
  return s
    .replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

const cells = (row) => row.replace(/^\s*\|?|\|?\s*$/g, '').split('|').map((c) => c.trim());
const isTableSep = (l) => /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(l);

export function mdToHtml(src) {
  if (!src) return '';
  const parts = esc(src).split('```'); // even = prose, odd = fenced code
  let html = '';
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const lang = nl > 0 ? part.slice(0, nl).trim() : '';
      const body = (nl >= 0 ? part.slice(nl + 1) : part).replace(/\n$/, '');
      html += `<pre data-lang="${lang}"><code>${body}</code></pre>`;
      return;
    }
    const lines = part.split('\n');
    let list = null;
    const close = () => { if (list) { html += `</${list}>`; list = null; } };
    let para = [];
    const flush = () => { if (para.length) { html += `<p>${inline(para.join('<br>'))}</p>`; para = []; } };
    for (let j = 0; j < lines.length; j++) {
      const ln = lines[j];
      // table: a header row with pipes, then a |---| separator
      if (ln.includes('|') && j + 1 < lines.length && isTableSep(lines[j + 1])) {
        flush(); close();
        const head = cells(ln);
        let rows = '';
        j += 2;
        for (; j < lines.length && lines[j].includes('|') && lines[j].trim(); j++) {
          rows += '<tr>' + cells(lines[j]).map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>';
        }
        j--;
        html += `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;
        continue;
      }
      const h = ln.match(/^(#{1,4})\s+(.*)$/);
      const ul = ln.match(/^\s*[-*]\s+(.*)$/);
      const ol = ln.match(/^\s*\d+\.\s+(.*)$/);
      const bq = ln.match(/^\s*&gt;\s?(.*)$/); // '>' is already HTML-escaped at this point
      if (h) { flush(); close(); html += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`; }
      else if (bq) { flush(); close(); html += `<blockquote>${inline(bq[1])}</blockquote>`; }
      else if (ul) { flush(); if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(ul[1])}</li>`; }
      else if (ol) { flush(); if (list !== 'ol') { close(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(ol[1])}</li>`; }
      else if (!ln.trim()) { flush(); close(); }
      else { if (list) close(); para.push(ln); }
    }
    flush(); close();
  });
  return html;
}
