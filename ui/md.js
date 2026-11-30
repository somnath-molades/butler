// Minimal, escaped Markdown → HTML for chat messages (bold/italic/code/headings/lists/links).
// shortcut: handles the common chat subset, not tables/blockquotes/nested lists; upgrade if needed.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// inline spans, run AFTER escaping so our own tags survive
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

export function mdToHtml(src) {
  if (!src) return '';
  const parts = esc(src).split('```'); // even = prose, odd = fenced code
  let html = '';
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      html += `<pre><code>${part.replace(/^[^\n]*\n/, '').replace(/\n$/, '')}</code></pre>`;
      return;
    }
    const lines = part.split('\n');
    let list = null; // 'ul' | 'ol' | null
    const close = () => { if (list) { html += `</${list}>`; list = null; } };
    let para = [];
    const flush = () => { if (para.length) { html += `<p>${inline(para.join('<br>'))}</p>`; para = []; } };
    for (const ln of lines) {
      const h = ln.match(/^(#{1,4})\s+(.*)$/);
      const ul = ln.match(/^\s*[-*]\s+(.*)$/);
      const ol = ln.match(/^\s*\d+\.\s+(.*)$/);
      if (h) { flush(); close(); html += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`; }
      else if (ul) { flush(); if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(ul[1])}</li>`; }
      else if (ol) { flush(); if (list !== 'ol') { close(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(ol[1])}</li>`; }
      else if (!ln.trim()) { flush(); close(); }
      else { if (list) close(); para.push(ln); }
    }
    flush(); close();
  });
  return html;
}
