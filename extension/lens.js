// Bigin Pilot (page side): runs inside the BiginClient tab. It only changes what you see; a reload clears every preview.
(() => {
  if (window.__biginLens) return;

  // ---------- Knowledge about BiginClient's page regions (from its templates) ----------
  // Order matters: the first match walking up from an element wins.
  const REGIONS = [
    ['zt-header-section', 'app-header'],
    ['zt-new-left-section, zt-left-section, zt-settings-left-section', 'app-sidebar'],
    ['detailview-header', 'detail-header'],
    ['detailview-left-section', 'detail-left'],
    ['detailview-main-section', 'detail-main'],
    ['zt-view-header-tab', 'header'],
    ['zt-view-header-new, zt-view-header', 'view-header'],
    ['zt-view-left-menu', 'sidebar'],
    ['zt-view-footer-tab, zt-view-footer', 'view-footer'],
    ['zt-users-list-tab .ignite-listview-btn-header, #defaultactionright', 'view-header'],
    ['.setupsec-tabs lyte-tab-head', 'header'],
    ['#ztModuleViewMainContainer, zt-users-list, #ztSettingsMainSection', 'view-main'],
  ];

  const state = { open: false, mode: 'build', changes: [], selected: null, route: '', drag: null, nav: 0, focus: null, picker: true, keep: [] };
  let fseq = 0;
  const nodes = new Map();   // change id -> preview node
  const appliedTo = new Map(); // change id -> the page element an edit was applied to
  const undoers = new Map(); // change id -> function that restores the page
  let seq = 1;

  // ---------- Reading the page ----------
  function currentRoute() {
    const hash = location.hash.startsWith('#/') ? location.hash.slice(1) : '';
    const path = (hash || location.pathname).split('?')[0];
    const parts = path.split('/').filter(Boolean);
    let start = parts.findIndex((p) => ['settings', 'dashboards', 'approvals'].includes(p));
    if (start < 0) {
      const v = parts.findIndex((p) => ['list', 'kanban', 'sheet', 'calendar', 'bmlist'].includes(p));
      if (v > 0) start = v - 1;
    }
    return '/' + (start >= 0 ? parts.slice(start) : parts).join('/');
  }

  const isLens = (el) => !!el?.closest?.('[data-lens-root], [data-lens-preview]');
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 60);

  function stableZcqa(v) {
    // Record ids differ between orgs, so keep only the fixed part and mark it with *.
    const m = v.match(/^(.*?[_-]?)\d{5,}.*$/);
    return m && m[1] ? m[1] + '*' : v;
  }

  // A name for an element that also means something in the source templates.
  function keyOf(el) {
    const z = el.getAttribute('data-zcqa');
    if (z) return 'zcqa:' + stableZcqa(z);
    if (el.id && !/\d{3,}|^lyte|^Lyte/.test(el.id)) return 'id:' + el.id;
    const text = clean(el.textContent);
    const tag = el.localName;
    if (text && text.length <= 40) return `${tag}|text:${text}`;
    const cls = [...el.classList].find((c) => !/\d{3,}|^lyte|^dN$/.test(c));
    return cls ? `${tag}|class:${cls}` : tag;
  }

  // The element worth targeting: a control or a named block, not a span deep inside a button.
  function pick(el) {
    if (!el || el === document.body || el === document.documentElement || isLens(el)) return null;
    // A control wins; then the element you point at, unless its labelled parent says the same thing.
    const control = el.closest('lyte-button, button, a, link-to, lyte-menu-item, lyte-checkbox, li, th');
    if (control) return control;
    const z = el.closest('[data-zcqa]');
    const own = clean(el.textContent);
    if (z && (z === el || clean(z.textContent) === own)) return z;
    if (own && el.children.length === 0) return el;
    return z || el;
  }

  // Picking on the page, as RadiX does it: the exact element under the pointer (through open shadow roots, an SVG's
  // shapes counting as the <svg>), like the browser's inspector. Hold Alt (Option) for the whole control or row.
  // The arrow keys then move the outline: up = outer, down = back in, left / right = the neighbours; Enter selects it.
  const up = (n) => n.parentElement || (n.getRootNode() instanceof ShadowRoot ? n.getRootNode().host : null);
  const topAt = (root, x, y) => {
    const stack = root.elementsFromPoint(x, y).filter((n) => !isLens(n));
    let i = 0;
    // a pseudo-element painted over an element's children (a card's ::after) counts as the element: the child is what you point at
    while (i + 1 < stack.length && stack[i] !== stack[i + 1] && stack[i].contains(stack[i + 1])) i++;
    return stack[i] || null;
  };
  function under(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null; // an event with no position
    let el = topAt(document, x, y);
    while (el?.shadowRoot) { const inner = topAt(el.shadowRoot, x, y); if (!inner || inner === el) break; el = inner; }
    while (el?.ownerSVGElement) el = el.ownerSVGElement;
    return el;
  }
  const pickable = (el) => el && el !== document.body && el !== document.documentElement && !isLens(el);
  function pickAt(e) {
    const el = under(e.clientX, e.clientY);
    if (!pickable(el)) return null;
    return e.altKey ? pick(el) : el;
  }
  // One step further in at a point: the last child whose box holds it. Null at the innermost.
  function insideAt(el, x, y) {
    if ('ownerSVGElement' in el) return null;
    const holds = (k) => [...k.getClientRects()].some((r) => r.width > 0 && r.height > 0 && x >= r.left && x < r.right && y >= r.top && y < r.bottom);
    const kids = [...(el.shadowRoot?.children || []), ...el.children]
      .filter((k) => !/^(style|script|template|link|meta)$/.test(k.localName) && !isLens(k) && holds(k) && k.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
    return kids.pop() || null;
  }
  const shows = (el) => !/^(script|style|link|meta|template|noscript|head)$/.test(el.localName) && !isLens(el) && (() => { const r = el.getBoundingClientRect(); return r.width > 0 || r.height > 0; })();
  const sideOf = (n, dir) => {
    for (let s = dir < 0 ? n.previousElementSibling : n.nextElementSibling; s; s = dir < 0 ? s.previousElementSibling : s.nextElementSibling) if (shows(s)) return s;
    return null;
  };

  function componentOf(el) {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (/^(zt|bp)-/.test(n.localName)) return n.localName;
    }
    return '';
  }

  function regionOf(el) {
    for (const [selector, region] of REGIONS) if (el.closest(selector)) return region;
    return '';
  }

  function cssPath(el) {
    const parts = [];
    for (let n = el; n && n !== document.body && parts.length < 12; n = n.parentElement) {
      if (n.id && !/\d{3,}/.test(n.id)) { parts.unshift('#' + CSS.escape(n.id)); return parts.join(' > '); }
      const same = [...n.parentElement.children].filter((c) => c.localName === n.localName && !c.hasAttribute('data-lens-preview'));
      parts.unshift(same.length > 1 ? `${n.localName}:nth-of-type(${[...n.parentElement.children].filter((c) => c.localName === n.localName).indexOf(n) + 1})` : n.localName);
    }
    return 'body > ' + parts.join(' > ');
  }

  function find(ref) {
    let el = null;
    if (ref.node?.isConnected) return ref.node;
    try {
      if (ref.zcqa) el = document.querySelector(`[data-zcqa="${CSS.escape(ref.zcqa)}"]`);
      el = el || document.querySelector(ref.path);
    } catch { /* stale selector */ }
    return el;
  }

  const describe = (el) => ({
    key: keyOf(el), within: componentOf(el), region: regionOf(el), text: clean(el.textContent),
    zcqa: el.getAttribute('data-zcqa') || '', path: cssPath(el), node: el,
  });

  // ---------- Brief for Claude, built entirely in the browser from the list of changes ----------
  // Bigin Pilot never sees the source code, so the brief tells Claude how to find each thing in the checkout.
  function briefFor(route, changes) {
    const questions = [];
    const where = (p) => `\`${p.key}\`${p.within ? ` inside the component \`${p.within}\`` : ''}`;
    const steps = changes.map((c, i) => {
      const n = `Step ${i + 1}`;
      const out = [];
      if (c.type === 'add') {
        out.push(`## ${n}: add \`${c.tag}\``, `Insert it **${c.place.pos}** ${where(c.place)}.`);
        if (c.place.region) out.push(`- Page region: ${c.place.region}`);
        if (c.label) out.push(`- Visible text: ${JSON.stringify(c.label)}`);
        for (const [k, v] of Object.entries(c.props)) if (v !== '' && v !== undefined) out.push(`- Property \`${k}\` = ${JSON.stringify(v)}`);
      } else {
        out.push(`## ${n}: ${c.type} ${where(c.target)}`);
        if (c.target.text) out.push(`- On screen it currently reads: ${JSON.stringify(c.target.text)}`);
        if (c.type === 'delete') out.push('- Remove it. First search for its actions, flags and ids, and tell me what else uses them.');
        if (c.label !== undefined) out.push(`- Change the visible text to ${JSON.stringify(c.label)}`);
        if (c.move) out.push(`- Move it **${c.move.pos}** ${where(c.move)}`);
      }
      for (const n of c.addClass || []) out.push(`- Add the existing CSS class \`${n}\` (do not write new CSS for it)`);
      for (const n of c.removeClass || []) out.push(`- Remove the CSS class \`${n}\``);
      for (const [k, v] of Object.entries(c.style || {})) if (v) out.push(`- Style \`${k}\`: ${v} (use the project's existing CSS classes or variables where one fits)`);
      const spot = c.type === 'add' ? c.place : c.move || c.target;
      if (!spot.within) questions.push(`${n}: Bigin Pilot could not tell which component this is in. Find it and confirm with me.`);
      if (/\|(text|class):|^[a-z-]+$/.test(spot.key)) questions.push(`${n}: \`${spot.key}\` is identified only by tag, text or class. Confirm you found the right element.`);
      if (c.onClick) {
        out.push(`- On click, call the action \`${c.onClick}\` in the component script (reuse it if it already exists).`);
        if (c.opens) out.push(`  - Open the existing ${c.openKind || 'modal'} \`${c.opens}\``);
        if (c.does) out.push(`  - It should: ${c.does}`);
        if (!c.opens && !c.does) questions.push(`${n}: what should \`${c.onClick}\` do?`);
      }
      if (c.note) out.push(`- Note: ${c.note}`);
      return out.join('\n');
    });
    if (!steps.length) return '';
    return [
      `# Implementation brief: ${route}`,
      'Implement this in my local BiginClient checkout (Lyte framework). Make only the changes listed. Ask me about anything under "Open questions" before editing.',
      [
        '## How to find things',
        '- Screen: match the URL against `router.js`, then open the matching `Lyte.Router.registerRoute` file.',
        '- A component name such as `zt-example` has its template where `tag-name="zt-example"` appears, and its script where `Lyte.Component.register("zt-example"` appears.',
        '- `zcqa:name` is a `data-zcqa` attribute. In templates the end may be dynamic (`name_{{...}}`), and a trailing `*` stands for a record id.',
        '- `id:name` is an element id; `tag|text:...` is that tag showing that text, which may come from i18n or the script.',
        '- If something matches more than one place, or none, ask me. Do not guess.',
      ].join('\n'),
      ...steps,
      '## Conventions\n- Visible text goes through i18n: `I18n.getMsg(key)` in scripts, `{{getI18n(key)}}` in templates.\n- Mark non-translatable strings with `//No I18N`.\n- Give new clickable elements a `data-zcqa` value.\n- A new script file must be added to the matching `build/*-conf.json`.\n- Reuse existing components and helpers.',
      questions.length ? `## Open questions\n${questions.map((q) => '- ' + q).join('\n')}` : '',
    ].filter(Boolean).join('\n\n') + '\n';
  }

  // ---------- Previews (visual only) ----------
  function mock(c) {
    const container = document.createElement('div');
    container.setAttribute('data-lens-preview', c.id);
    container.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin:0 6px;vertical-align:middle;cursor:grab;min-height:32px;';

    // Try to render the actual component
    const renderComponent = () => {
      try {
        const component = document.createElement(c.tag);
        if (c.label) component.textContent = c.label || c.name;
        for (const [k, v] of Object.entries(c.props)) {
          if (v && v !== '') component.setAttribute(k, v);
        }
        component.style.cssText = 'pointer-events:none;';
        container.appendChild(component);
        return true;
      } catch (e) {
        return false;
      }
    };

    // Fallback to visual mock if real component fails
    if (!renderComponent()) {
      const base = 'display:inline-flex;align-items:center;gap:6px;font:13px/1.3 "Zoho Puvi",Arial,sans-serif;vertical-align:middle;cursor:grab;outline:2px dashed #1fb6c9;outline-offset:1px;';
      const looks = {
        'lyte-button': c.props['lt-prop-appearance'] === 'default' ? 'padding:6px 12px;border-radius:8px;background:#fff;border:1px solid #dfe6e2;color:#182126;' : 'padding:6px 12px;border-radius:8px;background:#25a45a;border:1px solid #25a45a;color:#fff;font-weight:600;',
        'lyte-checkbox': 'color:#182126;',
      };
      const field = 'padding:6px 8px;min-width:140px;border:1px solid #dfe6e2;border-radius:8px;background:#fff;color:#182126;';
      const isField = /text|picklist|number|date|search|time/.test(c.tag);
      container.style.cssText = base + (looks[c.tag] || (isField ? field : 'padding:8px 10px;border:1px solid #dfe6e2;background:#fff;color:#182126;border-radius:8px;'));
      container.textContent = (c.tag === 'lyte-checkbox' ? '☐ ' : '') + (c.label || c.props['f-place-holder'] || c.name) + (/picklist/.test(c.tag) ? ' ▾' : '');
    }

    container.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); select(c.id); }, true);
    return container;
  }

  function insert(node, ref, pos) {
    if (pos === 'inside') ref.appendChild(node);
    else ref.parentElement.insertBefore(node, pos === 'before' ? ref : ref.nextSibling);
  }

  const STYLE_CSS = {
    width: 'width', height: 'height', minWidth: 'minWidth', maxWidth: 'maxWidth', minHeight: 'minHeight', maxHeight: 'maxHeight',
    margin: 'margin', marginTop: 'marginTop', marginRight: 'marginRight', marginBottom: 'marginBottom', marginLeft: 'marginLeft',
    padding: 'padding', paddingTop: 'paddingTop', paddingRight: 'paddingRight', paddingBottom: 'paddingBottom', paddingLeft: 'paddingLeft', color: 'color', background: 'background', align: 'textAlign',
    fontSize: 'fontSize', fontWeight: 'fontWeight', radius: 'borderRadius', borderWidth: 'borderWidth', borderStyle: 'borderStyle',
    borderColor: 'borderColor', opacity: 'opacity', display: 'display', flexDirection: 'flexDirection',
  };
  function applyStyle(el, style, restore) {
    const side = (k) => /^(margin|padding)(Top|Right|Bottom|Left)$/.test(k); // sides go last so they win over the shorthand
    for (const [k, v] of Object.entries(style || {}).sort((a, b) => side(a[0]) - side(b[0]))) {
      if (!v) continue;
      if (k === 'hidden') { // "Hide this element"
        const was = el.style.getPropertyValue('display'), pr = el.style.getPropertyPriority('display');
        el.style.setProperty('display', 'none', 'important');
        restore.push(() => { if (was) el.style.setProperty('display', was, pr); else el.style.removeProperty('display'); });
        continue;
      }
      const prop = STYLE_CSS[k];
      if (!prop) continue;
      const was = el.style[prop];
      el.style[prop] = v;
      restore.push(() => { el.style[prop] = was; });
    }
  }
  // Existing project classes the user added or removed (from the Design system section).
  function applyClasses(el, c, restore) {
    for (const n of c.addClass || []) if (!el.classList.contains(n)) { el.classList.add(n); restore.push(() => el.classList.remove(n)); }
    for (const n of c.removeClass || []) if (el.classList.contains(n)) { el.classList.remove(n); restore.push(() => el.classList.add(n)); }
  }

  function unapply(id) {
    nodes.get(id)?.remove(); nodes.delete(id);
    undoers.get(id)?.(); undoers.delete(id); appliedTo.delete(id);
  }

  function apply(c) {
    unapply(c.id);
    if (c.type === 'add') {
      const ref = find(c.place);
      if (!ref) return;
      const el = mock(c);
      insert(el, ref, c.place.pos);
      applyStyle(el, c.style, []);
      applyClasses(el, c, []);
      nodes.set(c.id, el);
      return;
    }
    const el = find(c.target);
    if (!el) return;
    appliedTo.set(c.id, el);
    const restore = [];
    if (c.type === 'delete') {
      const before = [el.style.opacity, el.style.outline];
      el.style.opacity = '0.4'; el.style.outline = '2px dashed #e74c3c';
      restore.push(() => { [el.style.opacity, el.style.outline] = before; });
    } else {
      applyStyle(el, c.style, restore);
      applyClasses(el, c, restore);
      if (c.label !== undefined) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) });
        const text = walker.nextNode();
        if (text) { const was = text.textContent; text.textContent = c.label; restore.push(() => { text.textContent = was; }); }
      }
      if (c.move) {
        const ref = find(c.move);
        if (ref && ref !== el && !el.contains(ref)) {
          const mark = document.createComment('lens');
          el.before(mark);
          insert(el, ref, c.move.pos);
          restore.push(() => { if (mark.isConnected) mark.replaceWith(el); });
        }
      }
    }
    undoers.set(c.id, () => restore.reverse().forEach((f) => f()));
  }

  // ---------- Changes ----------
  // Edits live only for this session: they are kept in memory per route, never written to disk, and are
  // discarded when the panel closes (see "park" and "endSession" below).
  const session = new Map(); // route -> { changes, past, future }
  let rev = 0;               // goes up on every change: the panel uses it to tell if edits were saved
  const save = () => { rev++; };

  function stashRoute() {
    if (state.changes.length || hist.past.length || hist.future.length) session.set(state.route, { changes: state.changes, past: hist.past, future: hist.future });
    else session.delete(state.route);
  }

  function loadRoute() {
    state.changes.forEach((c) => unapply(c.id));
    stashRoute();
    state.route = currentRoute();
    const kept = session.get(state.route);
    state.changes = kept ? kept.changes : []; hist.past = kept ? kept.past : []; hist.future = kept ? kept.future : [];
    state.selected = null;
    seq = Math.max(seq, ...state.changes.map((c) => c.id + 1));
    if (state.open) state.changes.forEach(apply);
    render();
  }

  function endSession() {
    state.changes.forEach((c) => unapply(c.id));
    state.changes = []; state.selected = null; state.focus = null;
    hist.past = []; hist.future = [];
    session.clear(); rev++;
    push();
  }

  function commit(c) {
    if (!state.changes.includes(c)) state.changes.push(c);
    apply(c); state.selected = c.id; save(); render();
  }
  function remove(id) {
    unapply(id);
    state.changes = state.changes.filter((c) => c.id !== id);
    if (state.selected === id) state.selected = null;
    save(); render();
  }
  function select(id) { state.selected = id; state.nav++; render(); }

  function changeForElement(el) {
    const key = keyOf(el);
    let c = state.changes.find((x) => x.type !== 'add' && x.target.key === key && find(x.target) === el);
    if (!c) { c = { id: seq++, type: 'edit', target: describe(el) }; state.changes.push(c); }
    return c;
  }

  // ---------- Drag, drop and select on the page ----------
  const hi = document.createElement('div');
  hi.setAttribute('data-lens-root', '');
  hi.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;display:none;box-sizing:border-box;';
  const tip = document.createElement('div');
  tip.setAttribute('data-lens-root', '');
  tip.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;display:none;background:#1fb6c9;color:#fff;font:500 13px/20px "Zoho Puvi",Arial,sans-serif;padding:3px 10px;border-radius:4px 4px 0 0;white-space:nowrap;';

  const hide = () => { hi.style.display = tip.style.display = 'none'; };

  // Hover = thin cyan outline. While dragging: a drop line (before/after) or a dashed box (inside), as in Elementor.
  function outline(el, pos) {
    const r = el.getBoundingClientRect();
    hi.style.display = tip.style.display = 'block';
    hi.style.border = '0'; hi.style.borderRadius = '0'; hi.style.background = 'transparent';
    if (!pos) {
      Object.assign(hi.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', border: '1px solid #1fb6c9' });
    } else if (pos === 'inside') {
      Object.assign(hi.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', border: '2px dashed #25a45a', background: 'rgba(37,164,90,.10)' });
    } else {
      const cs = getComputedStyle(el), par = el.parentElement && getComputedStyle(el.parentElement);
      const row = /^inline/.test(cs.display) || cs.display === 'table-cell' || (par && /flex/.test(par.display) && !/column/.test(par.flexDirection));
      hi.style.background = '#25a45a'; hi.style.borderRadius = '2px';
      if (row) Object.assign(hi.style, { width: '4px', height: r.height + 'px', top: r.top + 'px', left: (pos === 'before' ? r.left - 2 : r.right - 2) + 'px' });
      else Object.assign(hi.style, { height: '4px', width: r.width + 'px', left: r.left + 'px', top: (pos === 'before' ? r.top - 2 : r.bottom - 2) + 'px' });
    }
    tip.textContent = [pos ? 'drop ' + pos : '', keyOf(el), regionOf(el) || componentOf(el)].filter(Boolean).join(' · ');
    tip.style.left = Math.max(0, r.left) + 'px'; tip.style.top = Math.max(0, r.top - 26) + 'px';
  }

  function dropSpot(e) {
    const el = pick(e.target);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = r.width ? (e.clientX - r.left) / r.width : 0.5;
    const container = el.children.length > 0 && !el.matches('lyte-button, button, a, link-to, li, th') && r.width > 200;
    const pos = container && x > 0.2 && x < 0.8 ? 'inside' : x < 0.5 ? 'before' : 'after';
    return { el, pos };
  }

  // ---------- History (undo / redo) ----------
  const hist = { past: [], future: [] };
  const cloneChanges = () => JSON.stringify(state.changes, (k, v) => (k === 'node' ? undefined : v));
  function mark(label) { hist.past.push({ label, data: cloneChanges() }); if (hist.past.length > 100) hist.past.shift(); hist.future = []; }
  function restoreChanges(data) {
    state.changes.forEach((c) => unapply(c.id));
    state.changes = JSON.parse(data);
    if (!state.changes.some((c) => c.id === state.selected)) state.selected = null;
    seq = Math.max(seq, ...state.changes.map((c) => c.id + 1));
    if (state.open) state.changes.forEach(apply);
    save(); push();
  }
  function undo() { const p = hist.past.pop(); if (!p) return; hist.future.push({ label: p.label, data: cloneChanges() }); restoreChanges(p.data); }
  function redo() { const f = hist.future.pop(); if (!f) return; hist.past.push({ label: f.label, data: cloneChanges() }); restoreChanges(f.data); }
  function jump(to) { while (hist.past.length > to && hist.past.length) undo(); while (hist.past.length < to && hist.future.length) redo(); }

  // ---------- Selection box and toolbar ----------
  const root = (css) => { const d = document.createElement('div'); d.setAttribute('data-lens-root', ''); d.style.cssText = css; return d; };
  const selBox = root('position:fixed;z-index:2147483645;pointer-events:none;display:none;box-sizing:border-box;border:2px solid #25a45a;');
  const bar = root('position:fixed;z-index:2147483646;display:none;background:#25a45a;border-radius:6px 6px 0 0;overflow:hidden;align-items:center;font:13px "Zoho Puvi",Arial,sans-serif;user-select:none;');
  // Toolbar icons, built as DOM nodes (not HTML strings), so a page that requires Trusted Types still allows them.
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const icon = (shapes, fill) => () => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const set = (el, attrs) => { for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };
    set(svg, { width: 15, height: 15, viewBox: '0 0 24 24', fill: fill ? 'currentColor' : 'none', stroke: fill ? 'none' : 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', style: 'display:block;pointer-events:none' });
    for (const [tag, attrs] of shapes) svg.append(set(document.createElementNS(SVG_NS, tag), attrs));
    return svg;
  };
  const ICONS = {
    grip: icon([[ 'circle', { cx: 9, cy: 6, r: 1.6 } ], [ 'circle', { cx: 15, cy: 6, r: 1.6 } ], [ 'circle', { cx: 9, cy: 12, r: 1.6 } ], [ 'circle', { cx: 15, cy: 12, r: 1.6 } ], [ 'circle', { cx: 9, cy: 18, r: 1.6 } ], [ 'circle', { cx: 15, cy: 18, r: 1.6 } ]], true),
    copy: icon([['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }], ['path', { d: 'M5 15V6a2 2 0 0 1 2-2h9' }]]),
    trash: icon([['path', { d: 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m5 5v6m4-6v6' }]]),
  };
  const barBtn = (label, title, onclick) => {
    const b = document.createElement('button');
    b.type = 'button'; b.title = title; b.setAttribute('aria-label', title);
    b.append(label()); // an icon node from ICONS
    b.style.cssText = 'all:unset;box-sizing:border-box;flex:none;width:28px;height:24px;display:inline-flex;align-items:center;justify-content:center;color:#fff;cursor:pointer;font-size:13px;line-height:1;';
    b.addEventListener('mouseenter', () => { b.style.background = '#1e8f4d'; });
    b.addEventListener('mouseleave', () => { b.style.background = ''; });
    if (onclick) b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onclick(); });
    return b;
  };
  const selChange = () => state.changes.find((x) => x.id === state.selected);
  const selNode = () => { const c = selChange(); return !c ? null : c.type === 'add' ? nodes.get(c.id) : find(c.target); };
  const handle = barBtn(ICONS.grip, 'Drag to move', null);
  handle.draggable = true; handle.style.cursor = 'grab';
  handle.addEventListener('dragstart', (e) => {
    const c = selChange(); if (!c) return;
    state.drag = c.type === 'add' ? { kind: 'preview', id: c.id } : { kind: 'existing', el: selNode() };
    e.dataTransfer.setData('text/plain', 'lens'); e.dataTransfer.effectAllowed = 'move';
  });
  const dupBtn = barBtn(ICONS.copy, 'Duplicate', () => onCmd({ cmd: 'duplicate', id: state.selected }));
  const delBtn = barBtn(ICONS.trash, 'Delete', () => onCmd({ cmd: 'toggleDelete', id: state.selected }));
  const nameTag = document.createElement('span');
  nameTag.style.cssText = 'color:#fff;flex:0 1 auto;min-width:0;padding:0 6px;font-weight:600;font-size:13px;line-height:24px;height:24px;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block;';
  bar.append(handle, nameTag, dupBtn, delBtn);

  function placeSel() {
    const c = selChange();
    // With the picker off, the picked element stays outlined (name only, no tools) while the chat still holds it.
    const el = state.open && state.mode === 'build' && (state.picker || state.keep.includes(state.selected)) && !state.drag ? selNode() : null;
    const r = el && el.isConnected ? el.getBoundingClientRect() : null;
    if (!r || (!r.width && !r.height)) { selBox.style.display = bar.style.display = 'none'; return; }
    Object.assign(selBox.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    bar.style.display = 'flex'; bar.style.left = Math.max(0, r.left - 2) + 'px'; bar.style.top = Math.max(0, r.top - 26) + 'px';
    nameTag.textContent = c.type === 'add' ? c.name : c.type === 'delete' ? 'Deleted' : (c.target.text || c.target.key).slice(0, 24);
    handle.style.display = state.picker ? '' : 'none';
    delBtn.style.display = state.picker ? '' : 'none';
    dupBtn.style.display = state.picker && c.type === 'add' ? '' : 'none';
    bar.style.pointerEvents = state.picker ? '' : 'none';
    delBtn.title = c.type === 'delete' ? 'Keep it' : 'Delete';
  }
  // Every element picked for the chat keeps its outline and name, not just the latest one.
  const keepMarks = new Map(); // change id -> { box, tag }
  function placeKeep() {
    const shown = state.selected != null && selBox.style.display !== 'none' ? state.selected : null;
    const ids = state.open && state.mode === 'build' && !state.drag ? state.keep.filter((id) => id !== shown) : [];
    for (const [id, mark] of keepMarks) if (!ids.includes(id)) { mark.box.style.display = mark.tag.style.display = 'none'; }
    for (const id of ids) {
      const c = state.changes.find((x) => x.id === id);
      const el = c ? (c.type === 'add' ? nodes.get(c.id) : find(c.target)) : null;
      const r = el && el.isConnected ? el.getBoundingClientRect() : null;
      let mark = keepMarks.get(id);
      if (!mark) {
        mark = { box: root('position:fixed;z-index:2147483645;pointer-events:none;display:none;box-sizing:border-box;border:2px solid #25a45a;'),
          tag: root('position:fixed;z-index:2147483646;pointer-events:none;display:none;background:#25a45a;color:#fff;border-radius:6px 6px 0 0;padding:0 10px;font:600 13px/24px "Zoho Puvi",Arial,sans-serif;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;') };
        document.documentElement.append(mark.box, mark.tag);
        keepMarks.set(id, mark);
      }
      if (!r || (!r.width && !r.height)) { mark.box.style.display = mark.tag.style.display = 'none'; continue; }
      Object.assign(mark.box.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
      mark.tag.textContent = c.type === 'add' ? c.name : (c.target.text || c.target.key || '').slice(0, 24);
      Object.assign(mark.tag.style, { display: 'block', left: Math.max(0, r.left - 2) + 'px', top: Math.max(0, r.top - 26) + 'px' });
    }
  }
  let loopId = 0;
  const loop = () => { placeSel(); placeKeep(); loopId = requestAnimationFrame(loop); };

  // ---------- Inline text editing (double-click) ----------
  function inlineEdit(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) });
    const text = walker.nextNode();
    const c = changeForElement(el);
    state.selected = c.id;
    // Edit in place only when one element holds all of the text; otherwise use the Label field in the panel.
    const host = text && text.parentElement;
    if (!host || clean(host.textContent) !== clean(el.textContent) || [...host.children].some((ch) => ch.textContent.trim())) {
      state.nav++; state.focus = { field: 'New label', n: ++fseq }; render(); return;
    }
    const orig = text.textContent, origHTML = host.innerHTML;
    host.setAttribute('contenteditable', 'true');
    host.focus();
    const range = document.createRange(); range.selectNodeContents(host);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const finish = (ok) => {
      host.removeEventListener('blur', onBlur); host.removeEventListener('keydown', onKey);
      host.removeAttribute('contenteditable');
      const val = host.textContent.replace(/\s+/g, ' ').trim();
      host.innerHTML = origHTML; // typing may have replaced the text node: put the original content back first
      if (ok && val && val !== orig.trim()) { mark('Edit text'); c.label = val; commit(c); }
      else render();
    };
    const onBlur = () => finish(true);
    const onKey = (e) => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } e.stopPropagation(); };
    host.addEventListener('blur', onBlur); host.addEventListener('keydown', onKey);
  }

  // Picking, hovering, dragging and double-click editing work only while the panel is on its Design tab.
  const active = () => state.open && state.mode === 'build' && state.picker;
  // Only elements already on the page can be dragged (to move them).
  const dragOf = () => state.drag;
  // The outlined element while picking: `hoverBase` is the one under the pointer, `hoverCur` the one outlined (the arrow
  // keys may have moved it), `hoverAt` where the pointer is.
  let hoverBase = null, hoverCur = null, hoverAt = null;
  function showHover(el) {
    hoverCur = el;
    outline(el);
    if (hoverAt && insideAt(el, hoverAt.x, hoverAt.y)) tip.textContent += ' · \u2193 more inside';
    if (el === selNode() && selBox.style.display !== 'none') tip.style.display = 'none'; // the selected element has its own label
  }
  const within = (outer, el) => { for (let n = el && up(el); n; n = up(n)) if (n === outer) return true; return false; };
  function selectEl(el) { if (el) { const c = changeForElement(el); select(c.id); } }
  // -> whether the key was used.
  function stepHover(key) {
    if (!active() || !hoverCur || !hoverCur.isConnected) return false;
    let next = null;
    if (key === 'ArrowUp') { const p = up(hoverCur); next = pickable(p) ? p : null; }
    else if (key === 'ArrowDown') {
      if (hoverBase && within(hoverCur, hoverBase)) { next = hoverBase; while (up(next) !== hoverCur) next = up(next); }
      else if (hoverAt) next = insideAt(hoverCur, hoverAt.x, hoverAt.y);
    }
    else if (key === 'ArrowLeft' || key === 'ArrowRight') next = sideOf(hoverCur, key === 'ArrowLeft' ? -1 : 1);
    else if (key === 'Enter') { selectEl(hoverCur); return true; }
    else return false;
    if (next) showHover(next);
    return true;
  }
  const handlers = {
    dragover(e) {
      if (!active() || !dragOf() || isLens(e.target)) return;
      const s = dropSpot(e);
      if (!s) return;
      e.preventDefault(); e.stopPropagation();
      outline(s.el, s.pos);
    },
    drop(e) {
      const d = dragOf();
      if (!active() || !d || isLens(e.target)) return;
      const s = dropSpot(e);
      state.drag = null; hide();
      if (!s) return;
      e.preventDefault(); e.stopPropagation();
      const place = { ...describe(s.el), pos: s.pos };
      if (d.kind === 'preview') {
        const c = state.changes.find((x) => x.id === d.id);
        if (c) { mark('Move ' + c.name); c.place = place; commit(c); }
      } else if (d.kind === 'existing' && d.el !== s.el && !d.el.contains(s.el)) {
        const existing = state.changes.find((x) => x.type !== 'add' && find(x.target) === d.el);
        if (existing?.type === 'delete') return;
        mark('Move ' + keyOf(d.el));
        const c = changeForElement(d.el);
        c.move = place; commit(c);
      }
      state.nav++; render();
    },
    mousemove(e) {
      if (!active() || state.drag || isLens(e.target)) { if (!state.drag) hide(); return; }
      hoverAt = { x: e.clientX, y: e.clientY };
      const el = pickAt(e);
      if (!el) return hide();
      if (el === hoverBase) return; // still the same element: what the arrow keys chose stays outlined
      hoverBase = el;
      showHover(el);
    },
    // In edit mode a click only selects. The app's own draggable elements must not start dragging, so a drag that
    // starts on the page is cancelled; moving an element is done with the handle on the selection toolbar.
    dragstart(e) {
      if (!active() || isLens(e.target)) return;
      e.preventDefault(); e.stopImmediatePropagation();
    },
    dragend() { state.drag = null; hide(); releaseDraggables(); },
    click(e) {
      if (!active() || isLens(e.target)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const el = pickAt(e);
      selectEl(el && el !== hoverBase ? el : hoverCur || el); // the outlined one, while the pointer is where the arrow keys began
    },
    dblclick(e) {
      if (!active() || e.target.closest?.('[data-lens-root]')) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const pv = e.target.closest?.('[data-lens-preview]');
      if (pv) { select(+pv.getAttribute('data-lens-preview')); state.focus = { field: 'Label', n: ++fseq }; render(); return; }
      const el = pick(e.target);
      if (el) inlineEdit(el);
    },
    keydown(e) {
      if (state.open && !e.target.isContentEditable && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || '') && !(e.altKey || e.ctrlKey || e.metaKey || e.shiftKey)
        && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key) && stepHover(e.key)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (!state.open || e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || '')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    },
    swallow(e) { if (active() && !isLens(e.target)) e.stopImmediatePropagation(); },
  };
  function releaseDraggables() {
    document.querySelectorAll('[data-lens-draggable]').forEach((el) => { el.removeAttribute('draggable'); el.removeAttribute('data-lens-draggable'); });
  }
  for (const t of ['dragover', 'drop', 'mousemove', 'dragstart', 'dragend', 'click', 'dblclick', 'keydown']) window.addEventListener(t, handlers[t], true);
  // Stop the app from reacting to presses while you build (dropdowns would otherwise open).
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) window.addEventListener(t, handlers.swallow, true);
  document.documentElement.append(hi, tip, selBox, bar);

  // ---------- Side panel link ----------
  // The UI lives in the Chrome side panel (panel.html). This script keeps the page state and
  // talks to it over a port; when the panel closes, every preview is taken off the page.
  let port = null;
  let parked = false; // set when the panel only moves to another tab, so edits are kept
  const isReal = (c) => c.type !== 'edit' || c.label !== undefined || c.move || c.onClick || c.note || (c.style && Object.keys(c.style).length) || c.addClass?.length || c.removeClass?.length;
  const real = () => state.changes.filter(isReal);
  const totalEdits = () => real().length + [...session].filter(([r]) => r !== state.route).reduce((n, [, v]) => n + v.changes.filter(isReal).length, 0);
  const plain = (c) => JSON.parse(JSON.stringify(c, (k, v) => (k === 'node' ? undefined : v)));

  // What the Design panel shows about the selected element.
  function selInfo() {
    const c = selChange(), el = c && selNode();
    if (!el || !el.isConnected) return null;
    const cs = getComputedStyle(el), r = el.getBoundingClientRect(), free = c.type !== 'add';
    const usable = (n) => n && !isLens(n);
    return {
      // the text an edit of the label would replace: the element's first piece of visible text
      text: (() => { const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) }); const t = w.nextNode(); return t ? t.textContent.replace(/\s+/g, ' ').trim().slice(0, 200) : ''; })(),
      tag: el.localName, classes: [...el.classList], w: Math.round(r.width), h: Math.round(r.height),
      canUp: free && usable(el.parentElement) && el.parentElement !== document.body,
      canDown: free && [...el.children].some(usable),
      canPrev: free && usable(el.previousElementSibling), canNext: free && usable(el.nextElementSibling),
      css: {
        display: cs.display, flexDirection: cs.flexDirection, width: cs.width, height: cs.height, minWidth: cs.minWidth, maxWidth: cs.maxWidth,
        minHeight: cs.minHeight, maxHeight: cs.maxHeight, margin: cs.margin, padding: cs.padding,
        marginTop: cs.marginTop, marginRight: cs.marginRight, marginBottom: cs.marginBottom, marginLeft: cs.marginLeft,
        paddingTop: cs.paddingTop, paddingRight: cs.paddingRight, paddingBottom: cs.paddingBottom, paddingLeft: cs.paddingLeft, color: cs.color, background: cs.backgroundColor,
        fontSize: cs.fontSize, fontWeight: cs.fontWeight, textAlign: cs.textAlign, radius: cs.borderRadius, borderWidth: cs.borderTopWidth,
        borderStyle: cs.borderTopStyle, borderColor: cs.borderTopColor, opacity: cs.opacity,
      },
    };
  }
  function sheets() {
    return {
      urls: [...document.styleSheets].map((x) => x.href).filter(Boolean),
      inline: [...document.querySelectorAll('style')].map((x) => x.textContent).filter((t) => t && t.length < 400000).slice(0, 20),
    };
  }

  // Everything Claude and the user may want to know about one element: what it is, where it sits, how it looks, its code.
  function inspect(el) {
    const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    const nameOf = (n) => n.tagName.toLowerCase() + (n.id ? `#${n.id}` : '') + [...n.classList].slice(0, 3).map((c) => `.${c}`).join('');
    const rect = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const props = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'background-image', 'border', 'border-radius', 'box-shadow', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'flex-direction', 'justify-content', 'align-items', 'gap', 'overflow', 'z-index', 'opacity'];
    const design = {};
    for (const prop of props) { const v = st.getPropertyValue(prop); if (v && v !== 'none' && v !== 'normal' && v !== 'auto' && v !== '0px' && v !== 'rgba(0, 0, 0, 0)' && v !== '0') design[prop] = clip(v, 120); }
    const attrs = {};
    for (const a of [...el.attributes].slice(0, 20)) if (a.name !== 'style' || a.value) attrs[a.name] = el.type === 'password' && a.name === 'value' ? '' : clip(a.value, 160);
    const parents = [];
    for (let n = el.parentElement; n && n !== document.documentElement && parents.length < 5; n = n.parentElement) parents.push(nameOf(n));
    const siblings = el.parentElement ? [...el.parentElement.children] : [];
    const clone = el.cloneNode(true);
    clone.querySelectorAll('[data-lens-root]').forEach((n) => n.remove());
    const html = clip(clone.outerHTML, 1500);
    return {
      tag: el.tagName.toLowerCase(), name: nameOf(el), label: clip(el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || '', 60),
      selector: cssPath(el), zcqa: el.getAttribute('data-zcqa') || '', component: componentOf(el) || '', region: regionOf(el) || '',
      classes: [...el.classList].slice(0, 20), attributes: attrs,
      placement: { x: Math.round(rect.x + scrollX), y: Math.round(rect.y + scrollY), width: Math.round(rect.width), height: Math.round(rect.height), parents, position: siblings.length ? `${siblings.indexOf(el) + 1} of ${siblings.length} in its parent` : '', route: state.route },
      design, css: Object.entries(design).map(([k, v]) => `${k}: ${v};`).join('\n'), html,
    };
  }

  function snapshot() {
    const r = real();
    return {
      mode: state.mode, picker: state.picker, route: state.route, selected: state.selected, nav: state.nav,
      changes: state.changes.map(plain), realCount: r.length, totalEdits: totalEdits(), rev, focus: state.focus, selInfo: selInfo(),
      hist: { past: hist.past.map((x) => x.label), future: hist.future.map((x) => x.label).reverse() },
      brief: briefFor(state.route, r),
    };
  }
  function push() { try { port?.postMessage({ type: 'snap', snap: snapshot() }); } catch { /* panel is gone */ } }
  function render() { push(); }

  function attach(p) {
    port?.disconnect();
    port = p; state.open = true;
    p.onMessage.addListener(onCmd);
    p.onDisconnect.addListener(() => {
      if (port !== p) return;
      if (!parked) endSession(); // the panel went away without parking: the session is over
      parked = false;
      detach();
    });
    state.changes.forEach(apply);
    cancelAnimationFrame(loopId); loop();
    push();
  }
  function detach() {
    cancelAnimationFrame(loopId); selBox.style.display = bar.style.display = 'none';
    for (const mark of keepMarks.values()) mark.box.style.display = mark.tag.style.display = 'none';
    port = null; state.open = false; state.drag = null;
    hide(); releaseDraggables();
    state.changes.forEach((c) => unapply(c.id));
  }

  function onCmd(m) {
    const c = state.changes.find((x) => x.id === m.id);
    switch (m.cmd) {
      case 'picker': state.picker = !!m.value; if (!state.picker) { hide(); releaseDraggables(); state.drag = null; } push(); break;
      case 'pickkey': stepHover(m.key); break;
      case 'keep': state.keep = Array.isArray(m.value) ? m.value.filter((id) => typeof id === 'string' || typeof id === 'number') : []; break;
      case 'mode': state.mode = m.value; hide(); releaseDraggables(); push(); break;
      case 'select': select(m.id); break;
      case 'inspect': { const el = c ? (c.type === 'add' ? nodes.get(c.id) : find(c.target)) : null; try { port?.postMessage({ type: 'inspect', id: m.id, info: el ? inspect(el) : null }); } catch { /* panel gone */ } break; }
      case 'deselect': state.selected = null; push(); break;
      case 'patch': if (c) { mark('Edit ' + m.key); if (m.value === '') delete c[m.key]; else c[m.key] = m.value; commit(c); } break;
      case 'prop': if (c) { mark('Edit ' + m.key); c.props[m.key] = m.value; commit(c); } break;
      case 'style': if (c) { mark('Style ' + m.key); c.style = { ...(c.style || {}) }; if (m.value === '') delete c.style[m.key]; else c.style[m.key] = m.value; if (!Object.keys(c.style).length) delete c.style; commit(c); } break;
      case 'styles': if (c) { mark('Style ' + Object.keys(m.values).join(', ')); c.style = { ...(c.style || {}) }; for (const [k, v] of Object.entries(m.values)) { if (v === '') delete c.style[k]; else c.style[k] = v; } if (!Object.keys(c.style).length) delete c.style; commit(c); } break;
      case 'class':
        if (c) {
          mark((m.action === 'add' ? 'Add class ' : 'Remove class ') + m.name);
          const add = new Set(c.addClass || []), rem = new Set(c.removeClass || []);
          if (m.action === 'add') { if (rem.has(m.name)) rem.delete(m.name); else add.add(m.name); }
          else if (add.has(m.name)) add.delete(m.name); else rem.add(m.name);
          if (add.size) c.addClass = [...add]; else delete c.addClass;
          if (rem.size) c.removeClass = [...rem]; else delete c.removeClass;
          commit(c);
        }
        break;
      case 'nav': {
        const el = selNode(), cur = selChange();
        if (!el || cur?.type === 'add') break;
        const n = m.dir === 'up' ? el.parentElement : m.dir === 'down' ? [...el.children].find((x) => !isLens(x)) : m.dir === 'prev' ? el.previousElementSibling : el.nextElementSibling;
        if (n && !isLens(n) && n !== document.body) { const next = changeForElement(n); select(next.id); }
        break;
      }
      case 'sheets': try { port?.postMessage({ type: 'sheets', ...sheets() }); } catch { /* panel gone */ } break;
      case 'duplicate': if (c && c.type === 'add') { mark('Duplicate ' + c.name); commit({ ...plain(c), id: seq++ }); } break;
      case 'toggleDelete':
        if (!c) break;
        if (c.type === 'add') { mark('Delete ' + c.name); remove(c.id); break; }
        if (c.type === 'delete') { mark('Keep'); remove(c.id); break; }
        mark('Delete');
        unapply(c.id);
        { const t = c.target, id = c.id; for (const k of Object.keys(c)) delete c[k]; Object.assign(c, { id, type: 'delete', target: t }); }
        commit(c); break;
      case 'discard': if (c) { mark('Discard'); remove(m.id); } break;
      case 'clear': mark('Clear all'); state.changes.slice().forEach((x) => remove(x.id)); break;
      case 'route': state.route = String(m.value).trim(); save(); push(); break;
      case 'park': parked = true; break;
      case 'endSession': endSession(); break;
      case 'undo': undo(); break;
      case 'redo': redo(); break;
      case 'jump': jump(m.to); break;
    }
  }

  window.__biginLens = { brief: () => briefFor(state.route, real()) };
  chrome.runtime.onConnect.addListener((p) => { if (p.name === 'lens') attach(p); });

  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) { lastUrl = location.href; loadRoute(); return; }
    // Lyte may redraw a part of the page and drop a preview: put it back.
    // (an edit waits for its element to appear: after a route change the page may not have redrawn yet)
    if (state.open && !state.drag) state.changes.forEach((c) => { if (c.type === 'add' ? !nodes.get(c.id)?.isConnected : !appliedTo.get(c.id)?.isConnected) apply(c); });
  }, 800);

  loadRoute();
})();
