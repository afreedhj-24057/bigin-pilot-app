// A small, safe Markdown renderer for the chat. It builds DOM nodes (never innerHTML), so nothing in a message can
// run as HTML. Supports headings, paragraphs, bold, italic, strikethrough, inline code, fenced code blocks, lists
// (nested), task lists, tables, block quotes, rules and http(s)/mailto links. `window.Markdown.render(text)` returns a node.
(function () {
  const isBlank = (line) => !line.trim();
  const FENCE = /^\s*(```+|~~~+)\s*([\w+#.-]*)\s*$/;
  const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
  const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const QUOTE = /^\s{0,3}>\s?(.*)$/;
  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

  // ---- inline ----------------------------------------------------------------------------------------------
  function inline(text) {
    const out = [];
    let buffer = '';
    const flush = () => { if (buffer) { out.push({ t: 'text', v: buffer }); buffer = ''; } };
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length && /[\\`*_{}\[\]()#+\-.!|~>]/.test(text[i + 1])) { buffer += text[i + 1]; i += 2; continue; }
      if (ch === '`') {
        const ticks = /^`+/.exec(text.slice(i))[0];
        const end = text.indexOf(ticks, i + ticks.length);
        if (end > i + ticks.length - 1 && end !== -1) { flush(); out.push({ t: 'code', v: text.slice(i + ticks.length, end).replace(/^ (.*) $/, '$1') }); i = end + ticks.length; continue; }
      }
      if (ch === '[') {
        const m = /^\[((?:[^\[\]]|\[[^\]]*\])*)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/.exec(text.slice(i));
        if (m) { flush(); out.push({ t: 'a', href: m[2], c: inline(m[1]) }); i += m[0].length; continue; }
      }
      if ((ch === '*' || ch === '_') && text[i + 1] === ch) {
        const end = text.indexOf(ch + ch, i + 2);
        if (end > i + 2 && !/\s/.test(text[i + 2])) { flush(); out.push({ t: 'strong', c: inline(text.slice(i + 2, end)) }); i = end + 2; continue; }
      }
      if (ch === '~' && text[i + 1] === '~') {
        const end = text.indexOf('~~', i + 2);
        if (end > i + 2) { flush(); out.push({ t: 'del', c: inline(text.slice(i + 2, end)) }); i = end + 2; continue; }
      }
      if ((ch === '*' || ch === '_') && text[i + 1] && !/\s/.test(text[i + 1]) && (ch === '*' || !/\w/.test(text[i - 1] || ' '))) {
        let end = i + 1;
        for (;;) { end = text.indexOf(ch, end); if (end === -1 || text[end + 1] !== ch) break; end += 2; }
        if (end > i + 1 && !/\s/.test(text[end - 1]) && (ch === '*' || !/\w/.test(text[end + 1] || ' '))) { flush(); out.push({ t: 'em', c: inline(text.slice(i + 1, end)) }); i = end + 1; continue; }
      }
      if (ch === 'h' && /^https?:\/\//i.test(text.slice(i, i + 8))) {
        const m = /^https?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?]/.exec(text.slice(i));
        if (m) { flush(); out.push({ t: 'a', href: m[0], c: [{ t: 'text', v: m[0] }] }); i += m[0].length; continue; }
      }
      if (ch === '\n') { flush(); out.push({ t: 'br' }); i += 1; continue; }
      buffer += ch; i += 1;
    }
    flush();
    return out;
  }

  // ---- blocks ----------------------------------------------------------------------------------------------
  const cells = (line) => { let s = line.trim(); if (s.startsWith('|')) s = s.slice(1); if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1); return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim()); };
  const startsBlock = (line, next) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || LIST.test(line) || (line.includes('|') && next != null && TABLE_SEP.test(next));
  const indentOf = (line) => line.match(/^\s*/)[0].replace(/\t/g, '    ').length;

  function blocks(lines) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) { i += 1; continue; }
      let m = FENCE.exec(line);
      if (m) {
        const body = []; i += 1;
        while (i < lines.length && !(new RegExp(`^\\s*${m[1][0]}{${m[1].length},}\\s*$`)).test(lines[i])) body.push(lines[i++]);
        i += 1; // the closing fence (a streaming reply may not have one yet)
        out.push({ t: 'fence', lang: m[2], v: body.join('\n') });
        continue;
      }
      if ((m = HEADING.exec(line))) { out.push({ t: 'h', n: m[1].length, c: inline(m[2]) }); i += 1; continue; }
      if (RULE.test(line)) { out.push({ t: 'hr' }); i += 1; continue; }
      if (QUOTE.test(line)) {
        const inner = [];
        while (i < lines.length && QUOTE.test(lines[i])) inner.push(QUOTE.exec(lines[i++])[1]);
        out.push({ t: 'quote', c: blocks(inner) });
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
        const head = cells(line);
        const aligns = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : /^:-/.test(c) ? 'left' : ''));
        i += 2;
        const rows = [];
        while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) rows.push(cells(lines[i++]));
        out.push({ t: 'table', head: head.map(inline), aligns, rows: rows.map((r) => head.map((_, k) => inline(r[k] ?? ''))) });
        continue;
      }
      if (LIST.test(line)) { const [node, next] = list(lines, i); out.push(node); i = next; continue; }
      const para = [line]; i += 1;
      while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines[i], lines[i + 1])) para.push(lines[i++]);
      out.push({ t: 'p', c: inline(para.map((l) => l.trim()).join('\n')) });
    }
    return out;
  }

  function list(lines, start) {
    const first = LIST.exec(lines[start]);
    const base = indentOf(lines[start]);
    const ordered = /\d/.test(first[2]);
    const node = { t: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items: [] };
    let i = start;
    while (i < lines.length) {
      const m = LIST.exec(lines[i]);
      if (!m || indentOf(lines[i]) !== base || /\d/.test(m[2]) !== ordered) break;
      let body = m[3];
      let task = null;
      const tm = /^\[( |x|X)\]\s+(.*)$/.exec(body);
      if (tm) { task = tm[1] !== ' '; body = tm[2]; }
      const inner = [body];
      i += 1;
      while (i < lines.length) {
        if (isBlank(lines[i])) { if (i + 1 < lines.length && indentOf(lines[i + 1]) > base && !isBlank(lines[i + 1])) { inner.push(''); i += 1; continue; } break; }
        if (indentOf(lines[i]) > base) { inner.push(lines[i].slice(Math.min(indentOf(lines[i]), base + 2))); i += 1; continue; }
        break;
      }
      const kids = blocks(inner);
      // A one-paragraph item stays "tight": its text sits right in the bullet.
      node.items.push({ task, c: kids.length && kids[0].t === 'p' ? [{ t: 'inl', c: kids[0].c }, ...kids.slice(1)] : kids });
      if (i < lines.length && isBlank(lines[i]) && i + 1 < lines.length) { const n = LIST.exec(lines[i + 1]); if (n && indentOf(lines[i + 1]) === base && /\d/.test(n[2]) === ordered) i += 1; }
    }
    return [node, i];
  }

  const parse = (text) => blocks(String(text ?? '').replace(/\r\n?/g, '\n').split('\n'));

  // ---- DOM -------------------------------------------------------------------------------------------------
  const el = (tag, props, ...kids) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) if (v === true) node.setAttribute(k, ''); else if (v !== undefined && v !== '' && v !== false) node.setAttribute(k, v);
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) node.append(kid);
    return node;
  };
  function inlineDom(nodes) {
    return nodes.map((n) => {
      switch (n.t) {
        case 'text': return document.createTextNode(n.v);
        case 'code': return el('code', { class: 'md-code' }, n.v);
        case 'strong': return el('strong', {}, inlineDom(n.c));
        case 'em': return el('em', {}, inlineDom(n.c));
        case 'del': return el('del', {}, inlineDom(n.c));
        case 'br': return el('br');
        case 'a': return SAFE_LINK.test(n.href) ? el('a', { href: n.href, target: '_blank', rel: 'noopener noreferrer', title: n.href }, inlineDom(n.c)) : document.createTextNode(`${n.c.map((x) => x.v || '').join('')} (${n.href})`);
        default: return null;
      }
    });
  }
  function fenceDom(n) {
    const copy = el('button', { type: 'button', class: 'md-copy', title: 'Copy code' }, 'Copy');
    copy.addEventListener('click', () => navigator.clipboard.writeText(n.v).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1400); }));
    return el('div', { class: 'md-fence' }, el('div', { class: 'md-fence-head' }, el('span', {}, n.lang || 'code'), copy), el('pre', {}, el('code', {}, n.v)));
  }
  function blockDom(n) {
    switch (n.t) {
      case 'p': return el('p', {}, inlineDom(n.c));
      case 'inl': return inlineDom(n.c);
      case 'h': return el(`h${Math.min(6, n.n + 2)}`, { class: 'md-h' }, inlineDom(n.c)); // chat-sized: # becomes h3
      case 'hr': return el('hr');
      case 'fence': return fenceDom(n);
      case 'quote': return el('blockquote', {}, n.c.map(blockDom));
      case 'list': return el(n.ordered ? 'ol' : 'ul', { start: n.ordered && n.start !== 1 ? String(n.start) : '', class: n.items.some((x) => x.task !== null) ? 'md-tasks' : '' },
        n.items.map((item) => el('li', {}, item.task !== null && el('input', { type: 'checkbox', disabled: true, checked: item.task, 'aria-label': item.task ? 'Done' : 'Not done' }), item.c.map(blockDom))));
      case 'table': return el('div', { class: 'md-table' }, el('table', {},
        el('thead', {}, el('tr', {}, n.head.map((c, k) => el('th', { style: n.aligns[k] ? `text-align:${n.aligns[k]}` : '' }, inlineDom(c))))),
        el('tbody', {}, n.rows.map((r) => el('tr', {}, r.map((c, k) => el('td', { style: n.aligns[k] ? `text-align:${n.aligns[k]}` : '' }, inlineDom(c))))))));
      default: return null;
    }
  }
  function render(text) { return el('div', { class: 'md' }, parse(text).map(blockDom)); }

  window.Markdown = { render, parse };
})();
