// Bigin Pilot side panel: three tabs, Chat, Design and Changes.
// The page-side engine (lens.js) owns the state; this file draws it and sends commands over a port.
// The page-side engine (lens.js) owns the state; this file only draws it and sends commands over a port.
const ui = {
  tab: 'chat', stab: 'design', open: {}, cq: '', cls: { status: 'idle', groups: null, names: [] },
  snap: null, status: 'connecting', error: '', lastNav: 0, lastFocus: 0, pickerSent: null,
  chat: { draft: '', error: '', images: [], elements: [] }, chatPick: false, pageOrigins: null, pageTabId: null,
};
// Like Bigin Studio: Light is the default, Dark and System (follows the OS) are the other choices, and the choice is remembered.
const THEMES = ['light', 'dark', 'system'];
const theme = { current: THEMES.includes(localStorage.getItem('lens-theme')) ? localStorage.getItem('lens-theme') : 'light' };
const app = document.getElementById('app');
let savedRev = null; // the page revision that was last saved or copied
let port = null;
const dirty = () => !!ui.snap && ui.snap.totalEdits > 0 && ui.snap.rev !== savedRev;
const send = (m) => { try { port?.postMessage(m); } catch { /* disconnected */ } };

// ---------- Connection to the page ----------
async function connect() {
  const old = port; port = null;
  if (old) { try { old.postMessage({ cmd: 'park' }); } catch { /* gone */ } old.disconnect(); } // moving tabs: keep the edits
  ui.status = 'connecting'; ui.snap = null; ui.error = ''; ui.pickerSent = null; ui.keepSent = null; paint();
  // The side panel follows the tab in front. Opened as a plain page with ?tab=<id> (for testing), it follows that tab.
  const fixed = Number(new URLSearchParams(location.search).get('tab'));
  const [tab] = Number.isInteger(fixed) && fixed > 0 ? [await chrome.tabs.get(fixed).catch(() => null)] : await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) { ui.status = 'blocked'; return paint(); }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['lens.js'] });
  } catch (e) { ui.status = 'blocked'; ui.error = e.message || String(e); return paint(); }
  window.PageTools?.startConsole(tab.id);
  const p = chrome.tabs.connect(tab.id, { name: 'lens' });
  port = p;
  p.onMessage.addListener((m) => {
    if (m.type === 'sheets') { loadClasses(m); return; }
    if (m.type === 'inspect') { addPickedElement(m.info && { ...m.info, changeId: m.id }); return; }
    if (m.type !== 'snap') return;
    ui.snap = m.snap; ui.status = 'ok';
    // Picking in the chat: each newly picked element becomes a pill. Ask the page for its details.
    if (ui.tab === 'chat' && ui.chatPick && m.snap.selected != null && m.snap.nav !== ui.lastPickNav) { ui.lastPickNav = m.snap.nav; send({ cmd: 'inspect', id: m.snap.selected }); }
    if (m.snap.nav !== ui.lastNav) { ui.lastNav = m.snap.nav; if (m.snap.selected != null && !(ui.tab === 'chat' && ui.chatPick)) ui.tab = 'design'; }
    paint();
  });
  p.onDisconnect.addListener(() => { if (port === p) { port = null; ui.snap = null; ui.status = 'lost'; paint(); } });
}
chrome.tabs.onActivated.addListener(() => { connect(); refreshPageOrigins(); });
chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if (info.status === 'loading' && tab.active) window.PageTools?.startConsole(id); // record the console from the start of a page load
  if (info.status === 'complete' && tab.active) { connect(); refreshPageOrigins(); }
});

// ---------- Theme ----------
const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
prefersDark.addEventListener('change', () => { if (theme.current === 'system') paint(); });
function setTheme(value) {
  if (!THEMES.includes(value)) return;
  theme.current = value;
  try { localStorage.setItem('lens-theme', value); } catch { /* storage unavailable: keep it for this session */ }
  paint();
}
function cycleTheme() { setTheme(THEMES[(THEMES.indexOf(theme.current) + 1) % THEMES.length]); }

// ---------- Small DOM helpers ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v !== false && v !== undefined) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}

const ic = (name, cls) => window.svgIcon(name, cls);

function field(label, value, onChange, options, extra = {}) {
  if (options && value && !options.includes(String(value))) options = [...options, String(value)];
  const input = options
    ? h('select', { 'data-f': label, onchange: (e) => onChange(e.target.value) }, ...options.map((o) => h('option', { value: o }, o === '' ? '(default)' : String(o))))
    : h('input', { 'data-f': label, placeholder: extra.placeholder || '', onchange: (e) => onChange(e.target.value) });
  input.value = value ?? '';
  return h('div', { class: 'ctl' }, h('label', {}, label), input);
}

function colorField(label, value, onChange, now) {
  const text = h('input', { 'data-f': label, placeholder: now || 'e.g. #25a45a', onchange: (e) => onChange(e.target.value) });
  text.value = value ?? '';
  const pick = h('input', { type: 'color', class: 'swatch', title: label, oninput: (e) => { text.value = e.target.value; }, onchange: (e) => onChange(e.target.value) });
  const shown = /^#[0-9a-f]{6}$/i.test(value || '') ? value : /^#[0-9a-f]{6}$/i.test(now || '') ? now : '';
  if (shown) pick.value = shown;
  return h('div', { class: 'ctl' }, h('label', {}, label), h('div', { class: 'row tight' }, text, pick));
}

const section = (title, ...kids) => h('div', { class: 'sec' }, h('h4', {}, title), ...kids);

// ---------- Design: nothing selected ----------
function emptyDesign() {
  return [h('div', { class: 'empty' },
    h('div', { class: 'empty-ico' }, ic('cursor')),
    h('h3', {}, 'Pick something to design'),
    h('p', {}, 'Click an element on the page to change its layout, spacing, text, colours and more. You see each change on the page right away; nothing changes in your code until you save them.'))];
}

// ---------- Settings (Content / Style / Advanced) ----------
const selected = () => ui.snap?.changes.find((c) => c.id === ui.snap.selected);

function elementName(c) { return c.type === 'add' ? c.name : (c.target.text || c.target.key).slice(0, 28); }

function contentTab(c) {
  const set = (key) => (value) => send({ cmd: 'patch', id: c.id, key, value });
  const out = [];
  if (c.type === 'add') {
    out.push(h('span', { class: 'muted' }, `${c.place.pos} ${c.place.key} · ${c.place.region || 'region unknown'}`), field('Label', c.label, set('label')));
  } else if (c.type === 'edit') {
    // Pre-filled with the text the element shows now. Only a different value counts as an edit.
    const now = ui.snap.selInfo?.text ?? c.target.text ?? '';
    const setLabel = (value) => { if (value === now && c.label === undefined) return; set('label')(value); };
    out.push(h('span', { class: 'muted' }, `${c.target.key} · ${c.target.region || 'region unknown'}`), field('New label', c.label ?? now, setLabel));
    if (c.move) out.push(h('span', { class: 'muted' }, `moves ${c.move.pos} ${c.move.key}`));
  } else {
    out.push(h('span', { class: 'muted' }, 'This element will be removed. Claude will first search for what else uses it.'));
  }
  return out;
}

function advancedTab(c) {
  const set = (key) => (value) => send({ cmd: 'patch', id: c.id, key, value });
  const out = [];
  if (c.type !== 'delete') {
    out.push(section('On click', field('Action name', c.onClick, set('onClick'))));
    if (c.onClick) {
      out.push(field('Opens existing (component name)', c.opens, set('opens')),
        field('Open as', c.openKind || 'modal', set('openKind'), ['modal', 'popover']),
        field('What it does (plain words)', c.does, set('does')));
    }
    out.push(section('Developer', field('Note for the developer', c.note, set('note'))));
  }
  out.push(h('div', { class: 'row' },
    c.type === 'add' && h('button', { 'data-a': 'duplicate', onclick: () => send({ cmd: 'duplicate', id: c.id }) }, 'Duplicate'),
    c.type !== 'add' && h('button', { 'data-a': 'delete', onclick: () => send({ cmd: 'toggleDelete', id: c.id }) }, c.type === 'delete' ? 'Keep it' : 'Delete element'),
    h('button', { 'data-a': 'discard', onclick: () => send({ cmd: 'discard', id: c.id }) }, 'Discard change')));
  return out;
}

// ---------- Design tab ----------
const rgbToHex = (v) => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(v || ''); if (!m || (m[4] !== undefined && +m[4] === 0)) return ''; return '#' + [m[1], m[2], m[3]].map((n) => (+n).toString(16).padStart(2, '0')).join(''); };

function det(title, ...kids) {
  const d = h('details', { class: 'dsec' }, h('summary', {}, title, ic('chevron')), h('div', { class: 'dbody' }, ...kids));
  d.open = ui.open[title] !== false;
  d.addEventListener('toggle', () => { ui.open[title] = d.open; });
  return d;
}

// Margin / padding like a design tool: one combined value, and an expander for each side.
const SPACING = ['0px', '2px', '4px', '6px', '8px', '10px', '12px', '16px', '20px', '24px', '32px', '40px', '48px', 'auto'];
function spacing(c, kind, title) {
  const st = c.style || {}, css = ui.snap.selInfo?.css || {};
  const sides = ['Top', 'Right', 'Bottom', 'Left'];
  const openKey = 'sides-' + kind, expanded = !!ui.open[openKey];
  const main = h('input', { 'data-f': title, list: 'spacing-list', placeholder: css[kind] || '0', onchange: (e) => {
    const values = { [kind]: e.target.value }; // the combined value replaces any per-side values
    for (const s of sides) values[kind + s] = '';
    send({ cmd: 'styles', id: c.id, values });
  } });
  main.value = st[kind] ?? css[kind] ?? '';
  const toggle = h('button', { class: 'ico expand' + (expanded ? ' on' : ''), title: 'Set each side separately', 'data-a': openKey, onclick: () => { ui.open[openKey] = !expanded; paint(); } }, ic('expand'));
  return h('div', { class: 'ctl' }, h('label', {}, title), h('div', { class: 'row tight' }, main, toggle),
    expanded ? h('div', { class: 'sides' }, ...sides.map((s) => {
      const i = h('input', { 'data-f': `${title} ${s.toLowerCase()}`, list: 'spacing-list', placeholder: css[kind + s] || '0', onchange: (e) => send({ cmd: 'style', id: c.id, key: kind + s, value: e.target.value }) });
      i.value = st[kind + s] ?? css[kind + s] ?? '';
      return h('div', {}, h('label', {}, s), i);
    })) : null);
}

function designTab(c) {
  if (c.type === 'delete') return [h('span', { class: 'muted' }, 'A deleted element has no style.')];
  const st = c.style || {};
  const css = ui.snap.selInfo?.css || {};
  const set = (key) => (value) => send({ cmd: 'style', id: c.id, key, value });
  // `cur` is the element's current value: shown in the field until you change it.
  const f = (label, key, ph, now, cur) => h('div', { class: 'ctl' }, h('label', {}, label), (() => {
    const i = h('input', { 'data-f': label, placeholder: ph, onchange: (e) => set(key)(e.target.value) }); i.value = st[key] ?? cur ?? ''; return i;
  })(), now ? h('small', { class: 'now' }, 'Now ' + now) : null);

  const mode = st.display === 'none' ? '' : (st.display || css.display) === 'grid' ? 'grid'
    : /flex/.test(st.display || css.display || '') ? ((st.flexDirection || css.flexDirection) === 'column' ? 'col' : 'row') : 'block';
  const modes = [['block', 'block', 'Block', { display: 'block', flexDirection: '' }], ['row', 'columns', 'Flex row', { display: 'flex', flexDirection: 'row' }],
    ['col', 'rows', 'Flex column', { display: 'flex', flexDirection: 'column' }], ['grid', 'grid', 'Grid', { display: 'grid', flexDirection: '' }]];
  const seg = h('div', { class: 'seg' }, ...modes.map(([id, ico, title, values]) => h('button', { class: mode === id ? 'on' : '', title, 'data-mode': id, onclick: () => send({ cmd: 'styles', id: c.id, values }) }, ic(ico))));

  const op = Math.round(parseFloat(st.opacity !== undefined ? st.opacity : css.opacity) * 100);
  const hidden = st.hidden === 'true';
  return [
    det('Layout', seg,
      h('div', { class: 'grid2' }, f('W', 'width', 'Auto', css.width), f('H', 'height', 'Auto', css.height)),
      h('div', { class: 'grid4' }, f('Min W', 'minWidth', 'auto', null, css.minWidth), f('Max W', 'maxWidth', 'none', null, css.maxWidth), f('Min H', 'minHeight', 'auto', null, css.minHeight), f('Max H', 'maxHeight', 'none', null, css.maxHeight)),
      spacing(c, 'margin', 'Margin'), spacing(c, 'padding', 'Padding'),
      h('datalist', { id: 'spacing-list' }, ...SPACING.map((v) => h('option', { value: v })))),
    det('Text', h('div', { class: 'grid2' }, field('Align', st.align ?? css.textAlign, set('align'), ['', 'start', 'left', 'center', 'right', 'end', 'justify']),
      field('Weight', st.fontWeight ?? css.fontWeight, set('fontWeight'), ['', '300', '400', '500', '600', '700'])),
      h('div', { class: 'grid2' }, f('Size', 'fontSize', css.fontSize || '14px', null, css.fontSize), colorField('Color', st.color || rgbToHex(css.color), set('color'), rgbToHex(css.color)))),
    det('Fill', colorField('Background', st.background || rgbToHex(css.background), set('background'), rgbToHex(css.background) || 'transparent')),
    det('Border', h('div', { class: 'grid2' }, f('Radius', 'radius', css.radius || '0px', null, css.radius), f('Width', 'borderWidth', css.borderWidth || '0px', null, css.borderWidth)),
      h('div', { class: 'grid2' }, field('Style', st.borderStyle ?? css.borderStyle, set('borderStyle'), ['', 'none', 'solid', 'dashed', 'dotted']), colorField('Colour', st.borderColor || rgbToHex(css.borderColor), set('borderColor'), rgbToHex(css.borderColor)))),
    det('Appearance', h('div', { class: 'ctl' }, h('label', {}, 'Opacity %'), (() => {
      const i = h('input', { 'data-f': 'Opacity', type: 'number', min: 0, max: 100, placeholder: String(Math.round((parseFloat(css.opacity) || 1) * 100)), onchange: (e) => set('opacity')(e.target.value === '' ? '' : String(Math.max(0, Math.min(100, +e.target.value)) / 100)) });
      i.value = Number.isFinite(op) ? op : 100; return i; })()),
      h('button', { class: 'wide', 'data-a': 'hide', onclick: () => set('hidden')(hidden ? '' : 'true') }, ic(hidden ? 'eye' : 'eyeOff'), hidden ? 'Show this element' : 'Hide this element')),
    classSection(c),
  ];
}

// ---------- Design system: the project's real CSS classes ----------
const CLASS_GROUPS = ['Size', 'Font', 'Colour', 'Fill', 'Margin', 'Padding', 'Radius', 'Layout', 'Border', 'Other'];

function classify(name, style) {
  const has = (...ps) => ps.some((p) => style.getPropertyValue(p));
  const val = (...ps) => { for (const p of ps) { const v = style.getPropertyValue(p); if (v) return v; } return ''; };
  if (has('font-size')) return ['Size', val('font-size')];
  if (has('font-weight', 'font-family', 'font-style')) return ['Font', val('font-weight', 'font-family')];
  if (has('color')) return ['Colour', val('color')];
  if (has('background', 'background-color')) return ['Fill', val('background-color', 'background')];
  if (has('margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left')) return ['Margin', val('margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left')];
  if (has('padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left')) return ['Padding', val('padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left')];
  if (has('border-radius')) return ['Radius', val('border-radius')];
  if (has('display', 'flex', 'flex-direction', 'justify-content', 'align-items', 'position')) return ['Layout', ''];
  if (has('border', 'border-top', 'border-bottom', 'border-left', 'border-right', 'outline')) return ['Border', ''];
  return ['Other', ''];
}

async function loadClasses(m) {
  if (ui.cls.status === 'loading' || ui.cls.status === 'ready') return;
  ui.cls.status = 'loading'; paint();
  try {
    const res = await new Promise((resolve) => chrome.runtime.sendMessage({ type: 'css', urls: m.urls }, resolve));
    const texts = [...(m.inline || []), ...((res && res.texts) || [])];
    const seen = new Map();
    for (const text of texts) {
      const sheet = new CSSStyleSheet();
      try { sheet.replaceSync(text.replace(/@import[^;]+;/g, '')); } catch { continue; }
      for (const rule of sheet.cssRules) {
        if (rule.type !== 1) continue; // style rules only: media queries would double-count responsive overrides
        for (const sel of rule.selectorText.split(',')) {
          const mm = /^\.([A-Za-z_][\w-]*)$/.exec(sel.trim());
          if (!mm || seen.has(mm[1])) continue;
          const [group, value] = classify(mm[1], rule.style);
          seen.set(mm[1], { name: mm[1], group, value });
        }
      }
    }
    const names = [...seen.values()];
    const groups = Object.fromEntries(CLASS_GROUPS.map((g) => [g, []]));
    for (const cl of names) groups[cl.group].push(cl);
    ui.cls = { status: names.length ? 'ready' : 'failed', groups, names };
  } catch { ui.cls = { status: 'failed', groups: null, names: [] }; }
  paint();
}

function classSection(c) {
  const have = ui.snap.selInfo?.classes || [];
  const known = (n) => ui.cls.names.find((x) => x.name === n) || { name: n, group: '', value: '' };
  if (ui.cls.status === 'idle') { ui.cls.status = 'requested'; send({ cmd: 'sheets' }); }

  const dot = (cl) => (cl.group === 'Colour' || cl.group === 'Fill') && cl.value ? h('i', { class: 'dot', style: `background:${cl.value}` }) : null;
  // The tokens (CSS classes) this element has. Click one to take it off.
  const chip = (n) => {
    const cl = known(n);
    return h('button', { class: 'chip on', title: `${cl.group ? cl.group + ': ' : ''}${n} (click to remove)`, 'data-class': n, onclick: () => send({ cmd: 'class', id: c.id, name: n, action: 'remove' }) },
      dot(cl), n, cl.value && cl.group !== 'Colour' && cl.group !== 'Fill' ? h('small', {}, cl.value.slice(0, 18)) : null, ic('close', 'chip-x'));
  };
  const body = [
    h('h5', {}, 'On this element'),
    have.length ? h('div', { class: 'chips' }, ...have.map(chip)) : h('span', { class: 'muted' }, 'This element has no classes.'),
  ];

  // Adding a class: nothing but the element's own tokens is listed until you search.
  const ready = ui.cls.status === 'ready';
  const search = h('input', { placeholder: ready ? 'Add a class…' : 'Reading the page’s stylesheets…', disabled: !ready, 'data-f': 'class-search',
    oninput: (e) => { ui.cq = e.target.value; const pos = e.target.selectionStart; paint(); const el = mainEl.querySelector('[data-f="class-search"]'); el?.focus(); el?.setSelectionRange(pos, pos); } });
  search.value = ui.cq;
  body.push(h('h5', {}, 'Add'), search);
  const q = ui.cq.trim().toLowerCase();
  if (ready && q) {
    const hits = ui.cls.names.filter((x) => x.name.toLowerCase().includes(q) && !have.includes(x.name)).slice(0, 12);
    body.push(h('div', { class: 'chips' }, ...hits.map((cl) => h('button', { class: 'chip', title: `${cl.group}: ${cl.name} (click to add)`, 'data-class': cl.name, onclick: () => { ui.cq = ''; send({ cmd: 'class', id: c.id, name: cl.name, action: 'add' }); } },
      dot(cl), cl.name, cl.value && cl.group !== 'Colour' && cl.group !== 'Fill' ? h('small', {}, cl.value.slice(0, 18)) : null))),
      hits.length ? null : h('span', { class: 'muted' }, 'No other class matches.'));
  }
  if (ui.cls.status === 'failed') body.push(h('span', { class: 'muted' }, 'Could not read the page’s stylesheets.'), h('button', { onclick: () => { ui.cls.status = 'idle'; paint(); } }, 'Try again'));
  return det('Design system', ...body);
}

// ---------- Edits tab ----------
function editsSummary(c) {
  const rows = [];
  for (const [k, v] of Object.entries(c.style || {})) rows.push(h('div', { class: 'edit-row' }, h('span', {}, `${k}: ${v}`), h('button', { class: 'mini', title: 'Undo this edit', onclick: () => send({ cmd: 'style', id: c.id, key: k, value: '' }) }, ic('close'))));
  for (const n of c.addClass || []) rows.push(h('div', { class: 'edit-row' }, h('span', {}, `+ class ${n}`), h('button', { class: 'mini', title: 'Undo this edit', onclick: () => send({ cmd: 'class', id: c.id, name: n, action: 'remove' }) }, ic('close'))));
  for (const n of c.removeClass || []) rows.push(h('div', { class: 'edit-row' }, h('span', {}, `− class ${n}`), h('button', { class: 'mini', title: 'Undo this edit', onclick: () => send({ cmd: 'class', id: c.id, name: n, action: 'add' }) }, ic('close'))));
  return rows.length ? [h('h4', {}, 'Style edits'), ...rows] : [];
}

function settingsView() {
  const c = selected();
  if (!c) return emptyDesign();
  return ui.stab === 'design' ? designTab(c) : [...editsSummary(c), ...contentTab(c), ...advancedTab(c)];
}

function crumbBar() {
  const info = ui.snap?.selInfo, c = selected();
  const nav = (dir, glyph, title, on) => h('button', { class: 'ico', title, disabled: !info || !on, 'data-nav': dir, onclick: () => send({ cmd: 'nav', dir }) }, ic(glyph));
  const cls = info?.classes?.[0];
  return [
    nav('up', 'arrowUp', 'Parent', info?.canUp), nav('down', 'arrowDown', 'First child', info?.canDown), nav('prev', 'arrowLeft', 'Previous sibling', info?.canPrev), nav('next', 'arrowRight', 'Next sibling', info?.canNext),
    h('span', { class: 'crumb' + (info || c ? '' : ' none'), title: info ? `${info.tag}${info.classes.map((x) => '.' + x).join('')}` : '' }, info ? info.tag + (cls ? '.' + cls : '') : c ? elementName(c) : 'Nothing selected'),
    h('span', { class: 'dim' }, info ? `${info.w}×${info.h}` : ''),
    h('button', { class: 'ico', title: 'Undo', 'data-a': 'undo', disabled: !ui.snap?.hist.past.length, onclick: () => send({ cmd: 'undo' }) }, ic('undo')),
    h('button', { class: 'ico', title: 'Redo', 'data-a': 'redo', disabled: !ui.snap?.hist.future.length, onclick: () => send({ cmd: 'redo' }) }, ic('redo')),
  ];
}

// ---------- Changes: what you changed, the steps, and the brief for Claude ----------
// ---------- Changes tab: what changed in the project's working tree ----------
const wt = { notice: '', files: null, branch: '', error: '', loading: false, sel: null, diff: null, diffError: '', at: 0 };
const STATUS_TITLE = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', U: 'New file (not tracked yet)', '!': 'Conflict' };
async function refreshWorktree({ quiet = false } = {}) {
  if (!window.LensChat?.connected) { wt.files = null; wt.error = ''; return; }
  if (wt.loading) return;
  const before = wt.files ? wt.files.length : -1;
  const shape = () => JSON.stringify([wt.files, wt.branch, wt.total, wt.error]);
  const was = shape();
  wt.loading = true; if (!quiet) paint();
  try {
    const result = await window.LensChat.gitStatus();
    wt.files = result.files; wt.branch = result.branch || ''; wt.error = ''; wt.total = result.total;
    if (wt.sel && !wt.files.some((file) => file.path === wt.sel)) { wt.sel = null; wt.diff = null; }
  } catch (e) { wt.error = e.message || 'Could not read the changes.'; wt.files = null; }
  wt.loading = false; wt.at = Date.now();
  // The poll runs every few seconds: redraw only when the files changed, so the lists keep their scroll position.
  if (ui.tab === 'changes') { if (wt.sel) await loadDiff(wt.sel, { keep: true }); if (!quiet || shape() !== was) paint(); }
  else if ((wt.files ? wt.files.length : -1) !== before) paint(); // the count on the tab
}
async function loadDiff(path, { keep = false } = {}) {
  wt.sel = path; if (!keep) { wt.diff = null; wt.diffError = ''; paint(); }
  const was = JSON.stringify([wt.diff, wt.diffError]);
  try { const result = await window.LensChat.gitDiff(path); if (wt.sel === path) { wt.diff = result; wt.diffError = ''; } }
  catch (e) { if (wt.sel === path) { wt.diff = null; wt.diffError = e.message || 'Could not read this file.'; } }
  if (ui.tab === 'changes' && (!keep || JSON.stringify([wt.diff, wt.diffError]) !== was)) paint();
}
function splitPath(path) { const i = path.lastIndexOf('/'); return i < 0 ? ['', path] : [path.slice(0, i + 1), path.slice(i + 1)]; }
function diffEl(diff, file) {
  if (!diff) return h('div', { class: 'wt-empty' }, h('span', { class: 'spinner' }), 'Loading…');
  if (diff.binary) return h('div', { class: 'wt-empty' }, 'This is a binary file, so there is no text to compare.');
  if (!diff.diff) return h('div', { class: 'wt-empty' }, 'No text changes in this file.');
  const raw = diff.diff.split('\n');
  // Each "@@" block is one change; a modified file can revert them one by one.
  const canHunk = diff.status === 'M';
  const hunkText = (from) => { let to = from + 1; while (to < raw.length && !raw[to].startsWith('@@')) to += 1; return raw.slice(from, to).join('\n').replace(/\n+$/, ''); };
  let hunkNo = -1;
  const lines = raw.map((line, at) => {
    const kind = line.startsWith('@@') ? 'hunk' : line.startsWith('+++') || line.startsWith('---') ? 'meta' : /^(diff |index |new file|deleted file|similarity|rename |old mode|new mode)/.test(line) ? 'meta' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'ctx';
    if (kind !== 'hunk') return h('div', { class: 'dl ' + kind }, line || ' ');
    hunkNo += 1;
    const index = hunkNo, text = hunkText(at);
    return h('div', { class: 'dl hunk' }, h('span', {}, line),
      canHunk && file && h('button', { type: 'button', class: 'hunk-revert', disabled: chatBusy(), title: chatBusy() ? 'Wait for Claude to finish' : 'Revert this change', onclick: () => revertHunk(file, index, text) }, ic('revert'), 'Revert'));
  });
  return h('div', { class: 'wt-diff' }, ...lines, diff.truncated ? h('div', { class: 'dl hunk' }, 'The rest of this diff is not shown.') : null);
}

function confirmDialog({ title, body, confirm = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const done = (value) => { back.remove(); document.removeEventListener('keydown', onKey, true); resolve(value); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); } };
    const cancel = h('button', { type: 'button', class: 'ghost', onclick: () => done(false) }, 'Cancel');
    const ok = h('button', { type: 'button', class: danger ? 'danger-btn' : '', onclick: () => done(true) }, confirm);
    const back = h('div', { class: 'modal-back', onclick: (e) => { if (e.target === back) done(false); } },
      h('div', { class: 'modal confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { class: 'modal-head' }, h('b', {}, title)),
        h('div', { class: 'modal-section' }, ...[].concat(body).map((line) => h('p', { class: 'confirm-text' }, line))),
        h('div', { class: 'modal-foot confirm-actions' }, cancel, ok)));
    shell.append(back);
    document.addEventListener('keydown', onKey, true);
    cancel.focus();
  });
}
// Revert: the files go back to their last commit (a new file is deleted). It never stages or unstages anything.
async function revertFiles(files) {
  if (!files.length || chatBusy()) return;
  const one = files.length === 1;
  const news = files.filter((f) => f.status === 'U' || f.status === 'A').length;
  const yes = await confirmDialog({
    title: one ? `Revert ${splitPath(files[0].path)[1]}?` : `Revert ${files.length} files?`, danger: true, confirm: one ? 'Revert' : 'Revert all',
    body: [one ? 'This discards your changes to this file and puts back the last committed version.' : 'This discards your changes to all of these files and puts back their last committed versions.',
      news ? `${news === 1 ? 'A new file' : `${news} new files`} will be deleted.` : '', 'This cannot be undone.'].filter(Boolean) });
  if (!yes) return;
  try {
    const result = await window.LensChat.gitRevert(files.map((f) => f.path));
    wt.notice = result.skipped?.length ? `${result.skipped.length} file${result.skipped.length === 1 ? ' was' : 's were'} not reverted: ${result.skipped[0].reason}` : '';
    if (wt.sel && result.reverted.includes(wt.sel)) { wt.sel = null; wt.diff = null; }
  } catch (e) { wt.notice = e.message || 'Could not revert.'; }
  await refreshWorktree({ quiet: true }); paint();
}
// Reverts one change inside a modified file. The other changes stay; nothing is staged or unstaged.
async function revertHunk(path, index, hunk) {
  if (chatBusy()) return;
  const yes = await confirmDialog({ title: 'Revert this change?', danger: true, confirm: 'Revert', body: [`This discards just this change in ${splitPath(path)[1]} and puts back the last committed lines. Your other changes in the file stay.`, 'This cannot be undone.'] });
  if (!yes) return;
  try { await window.LensChat.gitRevertHunk(path, index, hunk); wt.notice = ''; }
  catch (e) { wt.notice = e.message || 'Could not revert this change.'; }
  await refreshWorktree({ quiet: true }); paint();
}
// Rebuilding the Changes view puts every scroll box back at the top. Remember where each one was (the page, the file
// list, the diff) and restore it, as long as the same file is still open.
const WT_SCROLLERS = ['.wt-list', '.wt-detail', '.wt-diff'];
function repaintKeepingScroll(build) {
  const was = !!mainEl.querySelector('.wt'); // coming from another tab: nothing to restore
  const saved = [mainEl.scrollTop, ...WT_SCROLLERS.map((sel) => mainEl.querySelector(sel)?.scrollTop ?? 0)];
  const savedLeft = mainEl.querySelector('.wt-diff')?.scrollLeft ?? 0;
  const sameFile = mainEl.querySelector('.wt-file')?.textContent === wt.sel;
  build();
  if (!was) return;
  mainEl.scrollTop = saved[0];
  WT_SCROLLERS.forEach((sel, i) => {
    const el = mainEl.querySelector(sel);
    if (!el || (sel !== '.wt-list' && !sameFile)) return;
    el.scrollTop = saved[i + 1];
    if (sel === '.wt-diff') el.scrollLeft = savedLeft;
  });
}
function worktreeView() {
  let body;
  if (!window.LensChat?.connected) body = h('div', { class: 'wt-empty' }, 'Start Pilot for a project to see what changed in its files.');
  else if (wt.error) body = h('div', { class: 'wt-empty' }, wt.error);
  else if (!wt.files) body = h('div', { class: 'wt-empty' }, h('span', { class: 'spinner' }), 'Reading changes…');
  else {
    const head = h('div', { class: 'wt-head' },
      h('b', {}, 'Changes'),
      wt.branch ? h('span', { class: 'wt-branch', title: 'Current branch' }, wt.branch) : null,
      wt.files.length > 0 && h('button', { class: 'linkbtn danger wt-revert-all', disabled: chatBusy(), title: chatBusy() ? 'Wait for Claude to finish' : 'Discard all changes', onclick: () => revertFiles(wt.files) }, ic('revert'), 'Revert all'),
      h('span', { class: 'wt-count', title: `${wt.total ?? wt.files.length} changed file${wt.files.length === 1 ? '' : 's'}` }, String(wt.total ?? wt.files.length)),
      h('button', { class: 'ico', title: 'Refresh', 'aria-label': 'Refresh', onclick: () => refreshWorktree() }, ic('refresh')));
    const list = wt.files.length
      ? h('div', { class: 'wt-list' }, ...wt.files.map((file) => {
          const [dir, name] = splitPath(file.path);
          return h('div', { class: 'wt-item' },
            h('button', { class: 'wt-row' + (wt.sel === file.path ? ' on' : ''), title: file.path, onclick: () => loadDiff(file.path) },
              h('span', { class: 'wt-st st-' + (file.status === '!' ? 'c' : file.status), title: STATUS_TITLE[file.status] }, file.status),
              h('span', { class: 'wt-name' }, name),
              dir ? h('span', { class: 'wt-dir' }, dir.replace(/\/$/, '')) : null),
            file.status !== '!' && h('button', { class: 'wt-revert', type: 'button', disabled: chatBusy(), title: chatBusy() ? 'Wait for Claude to finish' : 'Revert this file', 'aria-label': `Revert ${name}`, onclick: () => revertFiles([file]) }, ic('revert')));
        }))
      : h('div', { class: 'wt-empty' }, 'The working tree is clean. When Claude edits files they show up here.');
    const detail = wt.sel
      ? h('div', { class: 'wt-detail' }, h('div', { class: 'wt-file' }, wt.sel), wt.diffError ? h('div', { class: 'wt-empty' }, wt.diffError) : diffEl(wt.diff, wt.sel))
      : wt.files.length ? h('div', { class: 'wt-empty' }, ic('file'), 'Select a file to see what changed.') : null;
    body = h('div', { class: 'wt' }, head, wt.notice ? h('div', { class: 'wt-notice' }, wt.notice) : null, list, detail);
  }
  return [body];
}
let wtTimer = null;
// The Changes count must be right before the tab is opened: poll while connected (faster while the tab is showing).
setInterval(() => {
  if (document.hidden || !window.LensChat?.connected) return;
  if (Date.now() - wt.at > (ui.tab === 'changes' ? 4000 : 8000)) refreshWorktree({ quiet: true });
}, 2000);

// ---------- Which project is the page in the tab from? ----------
// The origins the page loads from, looked at again whenever the tab changes. Matching them with the projects'
// live dev servers is in match.js; it needs Bigin Studio running with the project's server up.
const pageMatchTab = () => { const id = Number(new URLSearchParams(location.search).get('tab')); return Number.isInteger(id) && id > 0 ? id : null; };
let originsToken = 0;
async function refreshPageOrigins() {
  const token = ++originsToken;
  let origins = null, tabId = null;
  try {
    const tab = pageMatchTab() ? await chrome.tabs.get(pageMatchTab()) : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    tabId = tab?.id ?? null;
    if (tabId && /^https?:/.test(tab.url || '')) {
      const run = chrome.scripting.executeScript({ target: { tabId }, func: window.PageMatch.collectOrigins, injectImmediately: true });
      const [result] = await Promise.race([run, new Promise((resolve) => setTimeout(() => resolve([]), 2000))]);
      origins = result?.result || null;
    }
  } catch { origins = null; }
  if (token !== originsToken) return;
  ui.pageOrigins = origins; ui.pageTabId = tabId;
  if (ui.tab === 'chat') { chatDirty = true; renderChat(); }
}
// The local servers (localhost / 127.0.0.1) the page loads from: shown when none of them is a running project.
const localLoads = () => (ui.pageOrigins || []).map((o) => { try { return new URL(o); } catch { return null; } }).filter((u) => u && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)).map((u) => u.host);
// Claude's read-only page tools (the server asks through chat.js; pagetools.js looks at the tab).
if (window.LensChat) window.LensChat.onPageRequest = ({ tool, args }) => window.PageTools.run(tool, args, pageMatchTab());
const pageMatched = () => window.PageMatch.pageProjects(chatState().launcher?.projects, ui.pageOrigins);

// ---------- Chat (talks to the local Pilot server through chat.js) ----------
const projBarEl = h('div', { class: 'projbar' });
const bodyEl = h('div', { class: 'chat-body' });
const chatEl = h('div', { class: 'chat' }, projBarEl, bodyEl);
let chatDirty = true;
const SUGGESTIONS = ['Describe what should change on this page', 'Explain how this screen is built', 'Make the header spacing consistent', 'Find and fix any obvious bugs'];
const chatState = () => window.LensChat.state;
const chatBusy = () => !!window.LensChat?.connected && chatState().running;

const MAX_PICKED = 5;
function addPickedElement(info) {
  if (!info) return;
  const at = ui.chat.elements.findIndex((e) => e.selector === info.selector);
  if (at >= 0) ui.chat.elements.splice(at, 1);
  ui.chat.elements.push(info);
  if (ui.chat.elements.length > MAX_PICKED) ui.chat.elements.shift();
  // The picker stays on after a pick, so several elements can be picked in a row; the user turns it off with the cursor button.
  chatDirty = true; paint();
}
// A picked element as a pill. Click it for its details; the x (only before sending) removes it.
function elementPill(info, { onRemove } = {}) {
  const text = `${info.tag}${info.label ? ` · ${info.label}` : ''}`;
  return h('span', { class: 'epill', title: info.selector },
    h('button', { type: 'button', class: 'epill-main', 'aria-label': `Details of ${text}`, onclick: (e) => { e.stopPropagation(); openElementDetails(info); } }, ic('cursor'), h('span', { class: 'epill-text' }, text)),
    onRemove && h('button', { type: 'button', class: 'epill-x', title: 'Remove', 'aria-label': 'Remove element', onclick: (e) => { e.stopPropagation(); onRemove(); } }, ic('close')));
}
// The details of a picked element in a dialog: what it is, where it sits, how it is styled, and its code.
function openElementDetails(info) {
  closePreview();
  const copy = (text, label) => h('button', { type: 'button', class: 'ghost small', onclick: (e) => navigator.clipboard.writeText(text).then(() => { e.target.textContent = 'Copied'; setTimeout(() => { e.target.textContent = label; }, 1400); }) }, label);
  const kv = (rows) => h('dl', { class: 'ekv' }, ...rows.filter(([, v]) => v !== '' && v != null).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, String(v))]));
  const place = info.placement || {};
  const section = (title, ...kids) => h('section', { class: 'esec' }, h('h4', {}, title), ...kids);
  const body = h('div', { class: 'edetails' },
    section('Element', kv([['Tag', `<${info.tag}>`], ['Text', info.label], ['Classes', (info.classes || []).join(' ')], ['data-zcqa', info.zcqa], ...Object.entries(info.attributes || {}).filter(([k]) => k !== 'class' && k !== 'data-zcqa').slice(0, 10)])),
    section('Placement', kv([['Selector', info.selector], ['Region', info.region], ['Inside', info.component], ['Order', place.position], ['Size', place.width != null ? `${place.width} × ${place.height}px` : ''], ['Offset', place.x != null ? `${place.x}, ${place.y}` : ''], ['Parents', (place.parents || []).join(' ‹ ')], ['Route', place.route]])),
    section('Design', Object.keys(info.design || {}).length ? kv(Object.entries(info.design)) : h('p', { class: 'muted' }, 'No styles to show.')),
    section('Code', h('div', { class: 'ecode-head' }, h('b', {}, 'HTML'), copy(info.html || '', 'Copy')), h('pre', { class: 'ecode' }, info.html || ''),
      h('div', { class: 'ecode-head' }, h('b', {}, 'CSS (computed)'), copy(info.css || '', 'Copy')), h('pre', { class: 'ecode' }, info.css || '')));
  const dialog = h('div', { class: 'modal preview elem', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Element details' },
    h('div', { class: 'modal-head' }, h('b', { title: info.selector }, `<${info.tag}> ${info.label || ''}`.trim()), h('button', { class: 'ico', title: 'Close', 'aria-label': 'Close', onclick: closePreview }, ic('close'))),
    h('div', { class: 'preview-body' }, body));
  previewEl = h('div', { class: 'modal-back preview-back', onclick: (e) => { if (e.target === previewEl) closePreview(); } }, dialog);
  shell.append(previewEl);
  document.addEventListener('keydown', onPreviewKey, true);
  dialog.querySelector('button')?.focus();
}

function chatContext() {
  const s = ui.snap;
  const elements = ui.chat.elements.slice();
  return s ? { route: s.route, selected: s.selected, changes: s.changes, brief: s.brief, elements } : { route: '', selected: null, changes: [], brief: '', elements };
}

// The same four modes, in the same order and words, as Claude Code's own mode menu.
const MODES = [['manual', 'Manual', 'Asks before edits and most commands'], ['edits', 'Accept edits', 'Edits and deletes project files without asking'], ['plan', 'Plan', 'Explores and presents a plan before editing'], ['auto', 'Auto', 'Runs what it judges lower-risk, blocks the rest, rarely asks']];
// Short names: Claude Code maps each to the latest model of that kind, so this list does not go stale.
const MODELS = [['', 'Default'], ['sonnet', 'Sonnet', 'Latest Sonnet'], ['opus', 'Opus', 'Latest Opus'], ['haiku', 'Haiku', 'Latest Haiku'], ['fable', 'Fable', 'Latest Fable (needs usage credits)']];
const EFFORTS = [['', 'Default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max']];
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGES = 5, MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const labelOf = (list, value) => (list.find(([v]) => v === value) || list[0])[1];

async function chatSend() {
  const text = ui.chat.draft.trim();
  if (!text || chatBusy()) return;
  ui.chat.error = '';
  try {
    jumpToSent = userCount();
    await window.LensChat.send({ messages: [{ role: 'user', text }], context: chatContext(), images: ui.chat.images.map(({ mediaType, data }) => ({ mediaType, data })) });
    ui.chat.draft = ''; ui.chat.images = []; ui.chat.elements = []; compactBox = true;
  } catch (e) { ui.chat.error = e.message || String(e); }
  renderChat(); syncChatBox(); paint();
}
async function chatAction(fn) {
  try { ui.chat.error = ''; await fn(); } catch (e) { ui.chat.error = e.message || String(e); }
  renderChat();
}

// Pictures the user attaches (button, drop or paste) are read here and sent with the next message.
function addImages(files) {
  for (const file of files) {
    if (!IMAGE_TYPES.includes(file.type)) { ui.chat.error = 'Only PNG, JPEG, GIF and WebP images can be attached.'; continue; }
    if (file.size > MAX_IMAGE_BYTES) { ui.chat.error = 'An image is larger than 5 MB.'; continue; }
    if (ui.chat.images.length >= MAX_IMAGES) { ui.chat.error = `At most ${MAX_IMAGES} images per message.`; break; }
    const reader = new FileReader();
    reader.onload = () => { ui.chat.images.push({ id: Math.random().toString(36).slice(2), mediaType: file.type, data: String(reader.result).split(',')[1], url: String(reader.result) }); syncChatBox(); };
    reader.readAsDataURL(file);
  }
  renderChat();
}

// A dropdown that opens upward from its button. One is open at a time; a click elsewhere closes it.
let openMenu = null;
document.addEventListener('click', (e) => { if (openMenu && !openMenu.el.contains(e.target)) { openMenu.close(); } });
function menuButton({ icon, title, sections, align = 'left', onOpen }) {
  const label = h('span', { class: 'tool-label' });
  const sub = h('span', { class: 'tool-sub' });
  const button = h('button', { class: 'chat-tool', title, type: 'button' }, ic(icon), label, sub, ic('chevron'));
  const pop = h('div', { class: 'menu', hidden: true });
  const el = h('div', { class: `menu-wrap ${align}` }, button, pop);
  const menu = { el, close() { pop.hidden = true; if (openMenu === menu) openMenu = null; }, refresh() { if (!pop.hidden) { renderPop(); place(); } } };
  button.addEventListener('click', () => {
    if (!pop.hidden) { menu.close(); return; }
    openMenu?.close(); openMenu = menu;
    renderPop(); pop.hidden = false; place();
    onOpen?.(menu);
  });
  // Keep the popup inside the panel: as wide as fits, shifted back in when it would pass an edge, and no taller than the room above the button.
  function place() {
    const edge = 10;
    Object.assign(pop.style, { transform: '', maxWidth: `${innerWidth - edge * 2}px`, maxHeight: `${Math.max(140, button.getBoundingClientRect().top - edge - 8)}px` });
    const r = pop.getBoundingClientRect();
    if (r.left < edge) pop.style.transform = `translateX(${edge - r.left}px)`;
    else if (r.right > innerWidth - edge) pop.style.transform = `translateX(${innerWidth - edge - r.right}px)`;
  }
  function renderPop() {
    pop.replaceChildren(...sections().flatMap((section) => [
      section.heading && h('div', { class: 'menu-head' }, section.heading),
      ...section.options.map(([value, text, hint]) => h('button', { class: `menu-item${value === section.value ? ' on' : ''}`, type: 'button',
        onclick: () => { menu.close(); chatAction(() => section.pick(value)); } },
        h('span', { class: 'menu-check' }, value === section.value ? ic('check') : ''),
        h('span', {}, text, hint && h('small', {}, hint)))),
      section.more && h('button', { class: 'menu-more', type: 'button', 'aria-expanded': String(section.more.open), onclick: () => { section.more.toggle(); renderPop(); place(); } }, section.more.text, ic('chevron')),
      ...(section.more?.open ? section.more.options.map(([value, text, hint]) => h('button', { class: `menu-item${value === section.value ? ' on' : ''}`, type: 'button',
        onclick: () => { menu.close(); chatAction(() => section.pick(value)); } },
        h('span', { class: 'menu-check' }, value === section.value ? ic('check') : ''),
        h('span', {}, text, hint && h('small', {}, hint)))) : []),
    ]).filter(Boolean));
  }
  return { el, label, sub, menu };
}

// The text is drawn on a layer behind the (see-through) textarea so a leading /command can be highlighted.
const mirrorEl = h('div', { class: 'chat-mirror', 'aria-hidden': 'true' });
function paintMirror() {
  const text = chatTa.value;
  const m = /^\/[^\s]+/.exec(text);
  const known = m && (!slash.all.length || slash.all.some((c) => c.name === m[0].slice(1)));
  mirrorEl.replaceChildren(...(known ? [h('span', { class: 'slash-token' }, m[0]), text.slice(m[0].length)] : [text]), text.endsWith('\n') ? '\u200b' : '');
  const cs = getComputedStyle(chatTa);
  Object.assign(mirrorEl.style, { font: cs.font, lineHeight: cs.lineHeight, padding: cs.padding, letterSpacing: cs.letterSpacing });
  mirrorEl.scrollTop = chatTa.scrollTop;
}
// Slash commands: typing "/" at the start of the message lists what Claude Code offers (its commands and skills).
const slash = { all: [], items: [], index: 0, open: false, query: null, dismissed: false };
const slashEl = h('div', { class: 'slash-menu', role: 'listbox', 'aria-label': 'Slash commands', hidden: true });
// Picking a command writes "/name" plus one space and puts the caret after it, ready for the arguments.
function slashPick(cmd) {
  ui.chat.draft = `/${cmd.name} `;
  syncChatBox();
  chatTa.focus();
  const end = () => { chatTa.setSelectionRange(chatTa.value.length, chatTa.value.length); chatTa.scrollTop = chatTa.scrollHeight; paintMirror(); };
  end(); requestAnimationFrame(end);
}
function slashUpdate() {
  const m = /^\/([^\s]*)$/.exec(ui.chat.draft);
  if (!m) { slash.query = null; slash.dismissed = false; slash.open = false; slashEl.hidden = true; return; }
  if (!slash.all.length) { loadModels(); slash.open = false; slashEl.hidden = true; return; }
  const q = m[1].toLowerCase();
  if (q !== slash.query) { slash.query = q; slash.index = 0; slash.dismissed = false; }
  const starts = slash.all.filter((c) => c.name.toLowerCase().startsWith(q));
  const rest = slash.all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
  slash.items = [...starts, ...rest].slice(0, 8);
  slash.open = slash.items.length > 0 && !slash.dismissed;
  slashEl.hidden = !slash.open;
  if (!slash.open) return;
  slash.index = Math.min(slash.index, slash.items.length - 1);
  slashEl.replaceChildren(...slash.items.map((c, i) => h('button', { type: 'button', role: 'option', class: `menu-item${i === slash.index ? ' active' : ''}`, 'aria-selected': i === slash.index ? 'true' : 'false',
    onmousedown: (e) => { e.preventDefault(); slashPick(c); } },
    h('span', {}, h('b', {}, `/${c.name}`), c.hint ? h('span', { class: 'muted' }, ` ${c.hint}`) : null, c.description ? h('small', {}, c.description) : null))));
  slashEl.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

// The chat box is built once and lives in the footer, so typing is never interrupted by a redraw.
const chatTa = h('textarea', { class: 'chat-input', 'data-f': 'chat', rows: 1, placeholder: 'Ask Claude to build or change something…',
  oninput: (e) => { ui.chat.draft = e.target.value; compactBox = false; syncChatBox(); },
  onfocus: () => { compactBox = false; fitChatInput(); },
  onscroll: () => { mirrorEl.scrollTop = chatTa.scrollTop; }, onblur: () => fitChatInput(),
  onpaste: (e) => { const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/')); if (files.length) { e.preventDefault(); addImages(files); } },
  onkeydown: (e) => {
    if (slash.open && !e.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); slash.index = (slash.index + (e.key === 'ArrowDown' ? 1 : slash.items.length - 1)) % slash.items.length; slashUpdate(); return; }
      if (e.key === 'Escape') { e.preventDefault(); slash.dismissed = true; slashUpdate(); return; }
      // Enter on a half-typed name completes it; on a complete name it sends.
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && slash.items[slash.index].name.toLowerCase() !== slash.query)) { e.preventDefault(); slashPick(slash.items[slash.index]); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); chatSend(); }
  } });
// One line while it isn't in use, about three when focused, and as tall as the text (up to a limit) when there is more.
// The height is set in pixels so the CSS transition animates it; the text is measured on a hidden copy.
let fitCopy = null;
// After a message is sent the box goes back to one line even if it still has focus, until the user types or focuses it again.
let compactBox = false;
// After sending, jump to the new message even if the user had scrolled up; cleared once that message is drawn.
let jumpToSent = null;
let smoothUntil = 0;
const userCount = () => (chatState().items || []).filter((i) => i.kind === 'user').length;
function fitChatInput() {
  if (!chatTa.isConnected) return;
  const cs = getComputedStyle(chatTa);
  const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
  const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  fitCopy ||= Object.assign(document.createElement('textarea'), { tabIndex: -1, rows: 1 });
  Object.assign(fitCopy.style, { position: 'absolute', visibility: 'hidden', pointerEvents: 'none', height: '0', minHeight: '0', overflow: 'hidden', left: '-9999px', width: `${chatTa.clientWidth}px`, font: cs.font, lineHeight: cs.lineHeight, padding: cs.padding, border: '0', boxSizing: 'border-box' });
  fitCopy.value = chatTa.value || ' ';
  chatTa.parentNode.appendChild(fitCopy);
  const content = fitCopy.scrollHeight;
  fitCopy.remove();
  const focused = document.activeElement === chatTa && !compactBox;
  const min = line * (focused ? 3 : 1) + pad;
  const max = line * 8 + pad;
  const height = Math.round(Math.min(Math.max(content, min), max));
  chatTa.style.height = `${height}px`;
  chatTa.style.overflowY = content > max ? 'auto' : 'hidden';
}
const fileInput = h('input', { type: 'file', accept: IMAGE_TYPES.join(','), multiple: true, hidden: true, onchange: (e) => { addImages([...e.target.files]); e.target.value = ''; } });
const attachBtn = h('button', { class: 'chat-tool icon-only', type: 'button', title: 'Attach an image', onclick: () => fileInput.click() }, ic('plus'));
const pickBtn = h('button', { class: 'chat-tool icon-only', type: 'button', title: 'Select an element on the page', onclick: (e) => { e.currentTarget.blur(); ui.chatPick = !ui.chatPick; ui.lastPickNav = ui.snap?.nav ?? null; paint(); } }, ic('cursor'));
// The eye: lets Claude see the page in the tab (screenshots and text). Off until you turn it on.
const seeBtn = h('button', { class: 'chat-tool icon-only see', type: 'button', 'data-a': 'see-page', onclick: () => chatAction(() => window.LensChat.setSettings({ redact: chatState().settings.redact === false })) }, ic('eyeOff'));
let seeOn = null;
const modeMenu = menuButton({ icon: 'shield', title: 'Mode: how Claude asks before changing files or running commands',
  sections: () => [{ value: chatState().settings.mode, options: MODES, pick: (mode) => window.LensChat.setSettings({ mode }) }] });
// The model menu is Claude Code's own: the server asks the CLI which models it offers (and the effort levels each supports).
// Until that answers, or if it cannot, the short built-in list above is used.
const EFFORT_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const modelState = { list: null, loading: false, tried: false, more: false };
async function loadModels() {
  if (modelState.list || modelState.loading || modelState.tried || !window.LensChat?.connected) return;
  modelState.loading = true; modelState.tried = true;
  try { const { models, commands } = await window.LensChat.models(); if (models?.length) modelState.list = models; if (commands?.length) slash.all = commands; } catch { /* built-in list */ }
  modelState.loading = false;
  modelMenu.menu.refresh(); syncChatBox();
}
const currentModel = () => modelState.list?.find((m) => m.value === chatState().settings.model) || null;
const modelMenu = menuButton({ icon: 'bot', title: 'Model and effort', align: 'right', onOpen: () => loadModels(),
  sections: () => {
    const settings = chatState().settings;
    if (!modelState.list) return [
      { heading: modelState.loading ? 'Model (loading the list...)' : 'Model', value: settings.model, options: MODELS, pick: (model) => window.LensChat.setSettings({ model }) },
      { heading: 'Effort', value: settings.effort, options: EFFORTS, pick: (effort) => window.LensChat.setSettings({ effort }) }];
    const row = (m) => [m.value, m.name, m.description];
    const efforts = currentModel()?.efforts || [];
    const overflow = modelState.list.filter((m) => m.overflow);
    return [
      { heading: 'Model', value: settings.model, options: modelState.list.filter((m) => !m.overflow).map(row),
        more: overflow.length ? { text: 'More models', open: modelState.more, toggle: () => { modelState.more = !modelState.more; }, options: overflow.map(row) } : null,
        pick: (model) => {
          const next = modelState.list.find((m) => m.value === model);
          const keep = !settings.effort || next?.efforts.includes(settings.effort);
          return window.LensChat.setSettings({ model, ...(keep ? {} : { effort: '' }) });
        } },
      efforts.length ? { heading: 'Effort', value: settings.effort, options: [['', 'Default'], ...efforts.map((e) => [e, EFFORT_NAMES[e] || e])], pick: (effort) => window.LensChat.setSettings({ effort }) } : null,
    ].filter(Boolean);
  } });
const chatSendBtn = h('button', { class: 'chat-send', 'data-a': 'chat-send', onclick: () => (chatBusy() ? chatAction(() => window.LensChat.stop()) : chatSend()) }, ic('arrowUp'));
const thumbsEl = h('div', { class: 'thumbs' });
const pillsEl = h('div', { class: 'epills' });
const chatBoxEl = h('div', { class: 'chat-box',
  ondragover: (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); },
  ondrop: (e) => { const files = [...(e.dataTransfer?.files || [])]; if (files.length) { e.preventDefault(); addImages(files); } } },
  slashEl, pillsEl, thumbsEl, h('div', { class: 'chat-input-wrap' }, mirrorEl, chatTa), fileInput,
  h('div', { class: 'chat-bar' }, h('span', { class: 'chat-left' }, attachBtn, pickBtn, seeBtn, modeMenu.el, modelMenu.el), chatSendBtn));
let sendIcon = 'arrowUp';

function syncChatBox() {
  if (chatTa.value !== ui.chat.draft) chatTa.value = ui.chat.draft;
  fitChatInput();
  paintMirror();
  slashUpdate();
  const on = !!window.LensChat?.connected;
  const busy = chatBusy();
  chatSendBtn.disabled = busy ? false : (!ui.chat.draft.trim() || !on);
  chatSendBtn.title = busy ? 'Stop' : 'Send';
  const icon = busy ? 'stop' : 'arrowUp';
  if (icon !== sendIcon) { sendIcon = icon; chatSendBtn.replaceChildren(ic(icon)); }
  chatSendBtn.classList.toggle('stop', busy);
  if (on) {
    const settings = chatState().settings;
    // A Pilot server started before the modes changed still says 'ask': it needs a restart, so say so instead of showing Manual.
    modeMenu.label.textContent = MODES.some(([v]) => v === settings.mode) ? labelOf(MODES, settings.mode) : 'Restart Pilot server';
    if (!window.LensChat?.connected) modelState.tried = false; else loadModels(); // the list is asked for once per connection
    modelMenu.label.textContent = modelState.list ? (currentModel()?.name || settings.model || 'Default').replace(' (recommended)', '') : labelOf(MODELS, settings.model);
    modelMenu.sub.textContent = settings.effort ? labelOf(EFFORTS, settings.effort) : '';
  }
  const sees = chatState().settings.redact === false;
  seeBtn.classList.toggle('on', sees);
  seeBtn.setAttribute('aria-pressed', String(sees));
  seeBtn.title = sees ? 'Claude can see your page (screenshots and text). Click to switch off.' : 'Let Claude see the page: it can take screenshots and read the text of your open tab';
  if (sees !== seeOn) { seeOn = sees; seeBtn.replaceChildren(ic(sees ? 'eye' : 'eyeOff')); }
  pickBtn.classList.toggle('on', !!ui.chatPick);
  pickBtn.disabled = ui.status !== 'ok';
  pickBtn.title = ui.status !== 'ok' ? 'Open a BiginClient page to select elements' : ui.chatPick ? 'Stop selecting. Arrow keys: up outer, down inner, left/right neighbours; Enter selects; Alt picks the whole row' : 'Select an element on the page';
  attachBtn.disabled = ui.chat.images.length >= MAX_IMAGES;
  pillsEl.style.display = ui.chat.elements.length ? '' : 'none';
  pillsEl.replaceChildren(...ui.chat.elements.map((info) => elementPill(info, { onRemove: () => { ui.chat.elements = ui.chat.elements.filter((x) => x !== info); syncChatBox(); paint(); } })));
  thumbsEl.style.display = ui.chat.images.length ? '' : 'none';
  thumbsEl.replaceChildren(...ui.chat.images.map((image) => h('div', { class: 'thumb' }, previewable(h('img', { src: image.url, alt: 'Attached image' }), { type: 'image', src: image.url, name: 'Attached image' }),
    h('button', { type: 'button', title: 'Remove', onclick: () => { ui.chat.images = ui.chat.images.filter((x) => x.id !== image.id); syncChatBox(); } }, ic('close')))));
}

const summarize = (item) => {
  const input = item.input || {};
  const known = input.file_path || input.path || input.command || input.pattern || input.url;
  if (known) return known;
  // Any other tool: show its arguments rather than an empty line, so the approval is never a blind one.
  const keys = Object.keys(input);
  if (!keys.length) return '';
  try { return clipText(JSON.stringify(input), 200); } catch { return ''; }
};
// AskUserQuestion carries the questions Claude wants answered.
const questionsOf = (item) => (Array.isArray(item.input?.questions) ? item.input.questions.filter((q) => q && q.question) : []);
// What the user has picked so far, kept per request so a redraw while Claude streams does not lose it.
const askDrafts = new Map();
const draftOf = (item) => { let d = askDrafts.get(item.id); if (!d) { d = { picks: {}, other: {}, otherOn: {} }; askDrafts.set(item.id, d); } return d; };
const answerOf = (d, q) => {
  const picks = [...(d.picks[q.question] || [])];
  const other = (d.other[q.question] || '').trim();
  if (d.otherOn[q.question] && other) picks.push(other);
  return picks.join(', ');
};
// The question card: one row of buttons per question (toggles when several answers are allowed), an "Other" field, and Submit.
function questionCardEl(item) {
  const list = questionsOf(item);
  const d = draftOf(item);
  const pending = item.status === 'pending';
  const done = item.answers || Object.fromEntries(list.map((q) => [q.question, answerOf(d, q)]).filter(([, v]) => v));
  let submit;
  const refresh = () => { if (submit) submit.disabled = !list.every((q) => answerOf(d, q)); };
  const rows = list.map((q) => {
    const multi = q.multiSelect === true;
    const opts = Array.isArray(q.options) ? q.options : [];
    const chosen = () => d.picks[q.question] || (d.picks[q.question] = new Set());
    const buttons = [];
    const sync = () => buttons.forEach(([btn, label]) => { const on = label === null ? d.otherOn[q.question] : chosen().has(label); btn.classList.toggle('picked', Boolean(on)); btn.setAttribute('aria-pressed', on ? 'true' : 'false'); });
    const field = h('input', { type: 'text', class: 'ask-other', placeholder: 'Type your answer', hidden: !d.otherOn[q.question], value: d.other[q.question] || '', 'aria-label': `Your own answer to: ${q.question}`,
      oninput: (e) => { d.other[q.question] = e.target.value; refresh(); } });
    const choose = (label) => {
      const set = chosen();
      if (multi) { if (set.has(label)) set.delete(label); else set.add(label); }
      else { set.clear(); set.add(label); d.otherOn[q.question] = false; field.hidden = true; }
      sync(); refresh();
    };
    const optBtn = (label, description) => { const btn = h('button', { type: 'button', class: 'ghost ask-opt', title: description || '', 'aria-pressed': 'false', disabled: !pending, onclick: () => choose(label) }, h('b', {}, label), description ? h('span', { class: 'muted' }, description) : null); buttons.push([btn, label]); return btn; };
    const otherBtn = h('button', { type: 'button', class: 'ghost ask-opt', 'aria-pressed': 'false', disabled: !pending, onclick: () => {
      d.otherOn[q.question] = !d.otherOn[q.question];
      if (!multi && d.otherOn[q.question]) chosen().clear();
      field.hidden = !d.otherOn[q.question]; sync(); refresh(); if (!field.hidden) field.focus();
    } }, h('b', {}, 'Other…'));
    buttons.push([otherBtn, null]);
    const row = h('div', { class: 'ask-q' },
      q.header && h('span', { class: 'chip' }, q.header),
      h('div', { class: 'ask-text' }, q.question, multi ? h('span', { class: 'muted' }, ' (choose any)') : null),
      pending
        ? h('div', { class: 'ask-opts' }, ...opts.map((o) => optBtn(String(o.label ?? ''), o.description)), otherBtn, field)
        : h('div', { class: 'ask-done' }, done[q.question] ? `You chose: ${done[q.question]}` : 'No answer'));
    sync();
    return row;
  });
  const head = h('div', {}, h('b', {}, 'Claude has a question for you'));
  if (!pending) return h('div', { class: `req ${item.status}` }, head, h('div', { class: 'ask-list' }, ...rows), item.status !== 'allowed' && h('div', { class: 'muted' }, { denied: 'Skipped', cancelled: 'Cancelled' }[item.status] || item.status));
  submit = h('button', { type: 'button', disabled: true, onclick: () => {
    const answers = {}; list.forEach((q) => { answers[q.question] = answerOf(d, q); });
    chatAction(() => window.LensChat.answer(item.id, 'allow', false, answers)).then(() => { if (ui.chat.error) return; });
  } }, 'Submit');
  refresh();
  return h('div', { class: 'req pending' }, head, h('div', { class: 'ask-list' }, ...rows),
    h('div', { class: 'row' }, submit, h('button', { class: 'ghost', onclick: () => chatAction(() => window.LensChat.answer(item.id, 'deny')) }, 'Skip')));
}

// One DOM element per item; rebuilt only when that item changed, so streaming does not redraw the whole chat.
const itemCache = new Map();
const thinkingEl = h('div', { class: 'thinking', role: 'status', 'aria-live': 'polite' }, h('span', { class: 'dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), h('span', {}, 'Claude is working…'));
// What Claude's page tools are called in the conversation.
const ACCESS_VERBS = { page_info: 'check the page', page_screenshot: 'take a screenshot', page_read: 'read the page', page_element: 'inspect an element', page_console: 'read the console', page_click: 'click on the page', page_type: 'type on the page', page_key: 'press a key', page_scroll: 'scroll the page', page_select: 'choose an option', page_navigate: 'open another page' };
const clipText = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const PAGE_TOOL_LABELS = { page_info: 'Checked the page', page_screenshot: 'Took a screenshot', page_read: 'Read the page', page_element: 'Inspected an element', page_console: 'Read the console', page_click: 'Clicked on the page', page_type: 'Typed on the page', page_key: 'Pressed a key', page_scroll: 'Scrolled the page', page_select: 'Chose an option', page_navigate: 'Opened a page' };
// What each acting tool is about to do, in words, for the approval card.
const ACT_VERBS = { page_click: 'click', page_type: 'type into', page_key: 'press a key on', page_scroll: 'scroll', page_select: 'choose an option in', page_navigate: 'open' };
const actionOf = (toolName) => { const name = String(toolName).replace(/^mcp__pilot__/, ''); return ACT_VERBS[name] ? name : null; };
// The approval card for an action on the page: says what will happen and to which element, and has no "always allow" except for scrolling.
function actionRequestEl(item, action) {
  const input = item.input || {};
  const target = h('b', { class: 'act-target' }, action === 'page_navigate' ? String(input.url || '').slice(0, 300) : input.selector ? 'Looking for the element…' : 'the page');
  const warn = h('div', { class: 'act-warn', hidden: true });
  if (action === 'page_navigate') {
    window.PageTools.currentUrl(pageMatchTab()).then((current) => {
      try { const to = new URL(String(input.url || ''), current); target.textContent = to.href; if (current && to.origin !== new URL(current).origin) { warn.textContent = `This leaves ${new URL(current).host} and opens ${to.host}.`; warn.hidden = false; } } catch { warn.textContent = 'This is not a valid address.'; warn.hidden = false; }
    });
  } else if (input.selector) window.PageTools.describe(input.selector, pageMatchTab()).then((text) => { target.textContent = text; });
  const detail = [
    action === 'page_type' && h('div', { class: 'act-detail' }, 'Text: ', h('code', {}, String(input.text ?? '').slice(0, 300)), input.submit ? ' then press Enter' : ''),
    action === 'page_key' && h('div', { class: 'act-detail' }, 'Key: ', h('code', {}, String(input.key ?? ''))),
    action === 'page_scroll' && h('div', { class: 'act-detail' }, 'Direction: ', h('code', {}, String(input.direction ?? ''))),
    action === 'page_select' && h('div', { class: 'act-detail' }, 'Option: ', h('code', {}, String(input.value ?? ''))),
    input.selector && h('div', { class: 'act-detail muted' }, input.selector),
    action === 'page_navigate' && warn,
  ].filter(Boolean);
  if (item.status !== 'pending') return h('div', { class: `req act ${item.status}` }, h('div', {}, h('b', {}, toolLabel(item.toolName)), ' ', target), ...detail, h('div', { class: 'muted' }, { allowed: 'Allowed', denied: 'Denied', cancelled: 'Cancelled' }[item.status] || item.status));
  const may = action === 'page_scroll';
  return h('div', { class: 'req act pending' }, h('div', {}, 'Claude wants to ', h('b', {}, ACT_VERBS[action]), ' ', target), ...detail,
    h('div', { class: 'row' },
      h('button', { onclick: () => chatAction(() => window.LensChat.answer(item.id, 'allow')) }, 'Allow once'),
      may && h('button', { class: 'ghost', onclick: () => chatAction(() => window.LensChat.answer(item.id, 'allow', true)) }, 'Always allow'),
      h('button', { class: 'ghost', onclick: () => chatAction(() => window.LensChat.answer(item.id, 'deny')) }, 'Deny')));
}
const toolLabel = (name) => PAGE_TOOL_LABELS[String(name).replace(/^mcp__pilot__/, '')] || name;
// A screenshot Claude took: shown small in the conversation, in the preview when clicked.
function shotEl(item) {
  const src = `data:${item.image.mime};base64,${item.image.data}`;
  const img = h('img', { src, alt: 'Screenshot of the page that Claude looked at', loading: 'lazy' });
  return previewable(h('figure', { class: 'shot', title: 'Click to preview' }, img, h('figcaption', {}, 'What Claude saw')), { type: 'image', src, name: 'What Claude saw' });
}
// A popup with the diff of one file of a turn: only what that prompt changed.
async function changeDiffPopup(item, file) {
  const [dir, name] = splitPath(file.path);
  const body = h('div', { class: 'chg-pop-body' }, diffEl(null));
  const done = () => { back.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(); } };
  const back = h('div', { class: 'modal-back preview-back', onclick: (e) => { if (e.target === back) done(); } },
    h('div', { class: 'modal chg-pop', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Changes in ${name}` },
      h('div', { class: 'modal-head' }, h('div', { class: 'chg-pop-title' }, h('b', { title: file.path }, name), dir && h('span', { class: 'muted' }, dir),
        h('span', { class: 'chg-num' }, file.added ? h('i', { class: 'add' }, `+${file.added}`) : null, file.removed ? h('i', { class: 'del' }, `−${file.removed}`) : null)),
        h('button', { type: 'button', class: 'ico', title: 'Close', 'aria-label': 'Close', onclick: done }, ic('close'))),
      body));
  shell.append(back);
  document.addEventListener('keydown', onKey, true);
  try { body.replaceChildren(diffEl(await window.LensChat.changeDiff(item.uid, file.path))); }
  catch (e) { body.replaceChildren(h('div', { class: 'wt-empty' }, e.message || 'Could not load this diff.')); }
}
// "N files changed" under Claude's reply: each file opens to the diff of what this turn changed (not the whole working tree).
function changesEl(item) {
  const open = h('button', { type: 'button', class: 'ghost chg-open', title: 'See all changes in the project, and revert them', onclick: () => { ui.tab = 'changes'; refreshWorktree({ quiet: true }); paint(); } }, 'Review all');
  const gone = item.reverted || [];
  const left = item.files.filter((file) => !gone.includes(file.path));
  const note = h('div', { class: 'chg-note muted', hidden: true });
  const undo = left.length > 0 && h('button', { type: 'button', class: 'ghost chg-open', disabled: chatBusy(), title: chatBusy() ? 'Wait for Claude to finish' : 'Put these files back as they were before this prompt', onclick: async () => {
    const yes = await confirmDialog({ title: left.length === 1 ? `Undo the change to ${splitPath(left[0].path)[1]}?` : `Undo changes to ${left.length} files?`, danger: true, confirm: 'Undo',
      body: ['The files go back to how they were before this prompt. New files it created are deleted.', 'A file you or Claude edited after this prompt is left alone.', 'This cannot be undone.'] });
    if (!yes) return;
    try {
      const result = await window.LensChat.undoChanges(item.uid);
      if (result.skipped?.length) { note.textContent = `${result.skipped.length} file${result.skipped.length === 1 ? ' was' : 's were'} not undone: ${result.skipped[0].reason}`; note.hidden = false; }
    } catch (e) { note.textContent = e.message || 'Could not undo.'; note.hidden = false; }
    refreshWorktree({ quiet: true });
  } }, ic('revert'), 'Undo');
  const rows = item.files.map((file) => {
    const [dir, name] = splitPath(file.path);
    return h('button', { type: 'button', class: `chg-file${gone.includes(file.path) ? ' reverted' : ''}`, title: 'See what changed in this file', onclick: () => changeDiffPopup(item, file) },
      h('span', { class: `chg-st st-${file.status}`, title: STATUS_TITLE[file.status] || '' }, file.status === 'A' ? 'N' : file.status),
      h('span', { class: 'chg-name', title: file.path }, h('b', {}, name), dir && h('span', { class: 'muted' }, ` ${dir}`)),
      gone.includes(file.path) ? h('span', { class: 'chg-num muted' }, 'undone') : file.binary ? h('span', { class: 'chg-num muted' }, 'binary')
        : h('span', { class: 'chg-num' }, file.added ? h('i', { class: 'add' }, `+${file.added}`) : null, file.removed ? h('i', { class: 'del' }, `−${file.removed}`) : null));
  });
  const more = item.total > item.files.length ? h('div', { class: 'chg-more muted' }, `and ${item.total - item.files.length} more files`) : null;
  return h('div', { class: 'changes-card' },
    h('div', { class: 'chg-head' }, ic('file'), h('b', {}, `${item.total} file${item.total === 1 ? '' : 's'} changed`),
      h('span', { class: 'chg-num' }, h('i', { class: 'add' }, `+${item.added}`), h('i', { class: 'del' }, `−${item.removed}`)), undo || null, open),
    note, ...rows, more);
}
function itemEl(item) {
  switch (item.kind) {
    case 'changes': return changesEl(item);
    case 'user': {
      const images = (item.payload?.images || []).filter((image) => image?.data && /^image\//.test(image.mediaType || ''));
      const picked = (item.payload?.elements || []).filter((e) => e && typeof e === 'object' && e.tag);
      return h('div', { class: 'msg user md-msg' }, window.Markdown.render(item.text),
        picked.length > 0 && h('div', { class: 'epills sent' }, ...picked.map((info) => elementPill(info))),
        images.length > 0 && h('div', { class: 'sent-thumbs' }, ...images.map((image, i) => { const src = `data:${image.mediaType};base64,${image.data}`; return previewable(h('img', { src, alt: `Attached image ${i + 1}` }), { type: 'image', src, name: `Attached image ${i + 1}` }); })));
    }
    case 'assistant': return h('div', { class: 'msg assistant md-msg' }, item.text ? window.Markdown.render(item.text) : '…');
    case 'notice': return h('div', { class: `msg notice${item.level === 'error' ? ' error' : ''}` }, item.text,
      item.level === 'error' && h('button', { class: 'ghost', onclick: () => chatAction(() => window.LensChat.retry()) }, 'Retry'));
    case 'shot': return shotEl(item);
    case 'access': {
      // Claude needs to see the page but the eye is off: ask first.
      const what = ACCESS_VERBS[String(item.tool).replace(/^mcp__pilot__/, '')] || 'look at the page';
      const done = { allowed: 'Allowed. The page view is now on; switch it off with the eye button.', denied: 'Denied. Claude cannot see the page.', cancelled: 'Cancelled.' }[item.status];
      return h('div', { class: `req access ${item.status}` },
        h('div', { class: 'access-head' }, ic(item.status === 'allowed' ? 'eye' : 'eyeOff'), h('b', {}, item.status === 'pending' ? 'Claude needs to see your page' : 'Page access')),
        h('div', { class: 'access-text' }, item.status === 'pending'
          ? `To ${what}, Bigin Pilot has to turn on page view. Claude will be able to take screenshots and read the text of your open tab until you switch it off with the eye button.`
          : done),
        item.status === 'pending' && h('div', { class: 'row' },
          h('button', { onclick: () => chatAction(() => window.LensChat.answer(item.id, 'allow')) }, 'Allow'),
          h('button', { class: 'ghost', onclick: () => chatAction(() => window.LensChat.answer(item.id, 'deny')) }, 'Deny')));
    }
    case 'tool': {
      // Page tools fail on purpose while "see the page" is off: say that plainly instead of a red "failed".
      const off = item.status === 'error' && /switched off/i.test(item.error || '');
      return h('div', { class: `tool ${off ? 'blocked' : item.status}` }, h('b', {}, toolLabel(item.name)), ' ', h('span', { class: 'muted' }, summarize(item)),
        item.status === 'running' ? ' …' : '',
        off ? h('div', { class: 'tool-why' }, ic('eyeOff'), 'The page view is off. Turn on the eye button in the chat box to let Claude see the page.')
          : item.status === 'error' ? h('div', { class: 'tool-why bad' }, item.error ? clipText(item.error, 160) : 'This step failed.') : null);
    }
    case 'request': {
      const action = actionOf(item.toolName);
      if (action) return actionRequestEl(item, action);
      if (item.toolName === 'AskUserQuestion' && questionsOf(item).length) return questionCardEl(item);
      const head = h('div', {}, h('b', {}, item.toolName), ' ', h('span', { class: 'muted' }, summarize(item)));
      if (item.status !== 'pending') return h('div', { class: `req ${item.status}` }, head, h('div', { class: 'muted' }, { allowed: 'Allowed', denied: 'Denied', cancelled: 'Cancelled' }[item.status] || item.status));
      return h('div', { class: 'req pending' }, h('div', {}, 'Claude wants to use'), head,
        h('div', { class: 'row' },
          h('button', { onclick: () => chatAction(() => window.LensChat.answer(item.id, 'allow')) }, 'Allow'),
          h('button', { class: 'ghost', onclick: () => chatAction(() => window.LensChat.answer(item.id, 'allow', true)) }, 'Always allow'),
          h('button', { class: 'ghost', onclick: () => chatAction(() => window.LensChat.answer(item.id, 'deny')) }, 'Deny')));
    }
    default: return null;
  }
}

// ---------- Project picker ----------
const PALETTE = ['#2f9e6e', '#3b82c4', '#8b5cc4', '#d9822b', '#c4476b', '#2b9aa0'];
const colorOf = (text) => PALETTE[[...text].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % PALETTE.length];
// "/Users/me/Documents/bigin-studio/Dumps" -> "bigin-studio / Dumps": the last two folders are enough to tell them apart.
const shortPath = (p) => p.split('/').filter(Boolean).slice(-2).join(' / ');
const rank = (p, here) => (here.has(p.path) ? -1 : p.copilot.running ? 0 : p.open ? 1 : 2);

function projectCard(project, launcher, here) {
  const busy = launcher.busy && launcher.busyDir === project.path;
  // Studio's API forgets a crashed server, so chat.js infers the crash (it started, then vanished without running).
  const failed = launcher.studio.running && !project.liveServerRunning && (project.liveServerStatus === 'error' || Boolean(window.LensChat.isCrashed?.(project.path)));
  const studio = launcher.studio.running;
  const canStartServer = studio && project.open && !project.liveServerRunning;
  const canStopServer = studio && project.open && project.liveServerRunning;
  const live = project.copilot.running || project.liveServerRunning;
  // Dev server: not started -> Start dev server; starting (Studio reports a port before the server answers) -> Booting server, read-only; up -> Stop server.
  const booting = studio && !failed && !project.liveServerRunning && (project.liveServerStatus === 'starting' || (project.liveServerStatus !== 'stopped' && (project.livePort != null || window.LensChat.isBooting?.(project.path))));
  // Row 2, left: what is true about the project. Short labels; the title says the rest.
  const chips = [
    project.branch && h('span', { class: 'chip branch', title: `Branch: ${project.branch}` }, ic('branch'), h('span', { class: 'chip-text' }, project.branch)),
    project.liveServerRunning && h('span', { class: 'chip ok', title: 'Dev server running' }, h('span', { class: 'port' }, `Port: ${project.livePort}`)),
    here && h('span', { class: 'chip here', title: 'This page: the tab you are on is served by this project' }, 'This page'),
    failed && h('span', { class: 'chip bad', title: 'Bigin Studio reports that the dev server stopped with an error. Check its Terminal in Studio.' }, h('i', { class: 'dot' }), 'Crashed'),
    !failed && !project.liveServerRunning && project.livePort != null && studio && h('span', { class: 'chip warn', title: 'Dev server is booting' }, h('span', { class: 'port' }, `Port: ${project.livePort}`)),
    project.copilot.running && h('span', { class: 'chip ok', title: 'Pilot is running for this project' }, 'Pilot'),
    !project.open && h('span', { class: 'chip quiet', title: 'This project has no tab open in Bigin Studio' }, 'Tab not open'),
  ].filter(Boolean);
  // Row 2, right: icon buttons for the dev server and Studio.
  const server = booting
    ? h('span', { class: 'ibtn booting', role: 'status', 'aria-label': 'Booting server', title: 'The dev server is starting. This can take a little while.' }, h('i', { class: 'spin' }), h('span', { class: 'ibtn-label' }, 'Booting server'))
    : canStopServer
      ? h('button', { class: 'ibtn danger', disabled: launcher.busy, 'aria-label': 'Stop server', title: 'Stop the Lyte dev server that Bigin Studio runs for this project', onclick: () => window.LensChat.stopServices(project.path) }, h('i', { class: 'sq' }), h('span', { class: 'ibtn-label' }, 'Stop server'))
      : canStartServer
        ? h('button', { class: 'ibtn', disabled: launcher.busy, 'aria-label': failed ? 'Restart server' : 'Start dev server', title: failed ? 'Restart the dev server in Bigin Studio' : 'Ask Bigin Studio to start the Lyte dev server', onclick: () => window.LensChat.startServices(project.path) }, ic(failed ? 'refresh' : 'play'), h('span', { class: 'ibtn-label' }, failed ? 'Restart server' : 'Start dev server'))
        : null;
  const open = studio && h('button', { class: 'ibtn', disabled: launcher.busy, 'aria-label': 'Open in Studio', title: project.open ? 'Show this project\'s tab in Bigin Studio' : 'Open this project in a new tab in Bigin Studio (its dev server starts too)', onclick: () => window.LensChat.openInStudio(project.path) }, ic('external'), h('span', { class: 'ibtn-label' }, 'Open in Studio'));
  const tools = [server, open].filter(Boolean);
  return h('div', { class: `pcard${live ? ' live' : ''}${here ? ' here' : ''}` },
    h('div', { class: `avatar${live ? ' live' : ''}`, title: live ? 'Running' : 'Not running' }, ic('folder')),
    h('div', { class: 'pcard-body' },
      h('div', { class: 'pcard-row' },
        h('div', { class: 'pcard-titlecol' },
          h('div', { class: 'pcard-title' },
            h('div', { class: 'pcard-name', title: `${project.name}\n${project.path}` }, project.name)),
          h('div', { class: 'pcard-path', title: project.path }, shortPath(project.path))),
        project.copilot.running && h('button', { class: 'pcard-stop', disabled: launcher.busy, title: 'Stop the Pilot server for this project', 'aria-label': 'Stop Pilot', onclick: () => window.LensChat.stopProject(project.path) }, ic('stop')),
        h('button', { class: 'pcard-go', disabled: launcher.busy, title: project.copilot.running ? 'Connect to this project' : 'Start Pilot for this project', onclick: () => window.LensChat.startProject(project.path) },
          busy ? 'Starting…' : project.copilot.running ? 'Connect' : 'Start', !busy && ic('arrowRight'))),
      (chips.length > 0 || tools.length > 0) && h('div', { class: 'pcard-row' },
        h('div', { class: 'chips' }, ...chips),
        tools.length > 0 && h('div', { class: 'ibtns' }, ...tools))));
}

function setupCard() {
  const launcher = chatState().launcher;
  const lead = (title, ...rest) => h('div', { class: 'picker lead' }, h('h3', { class: 'picker-title' }, title), ...rest);
  const hero = (title, ...rest) => h('div', { class: 'picker' }, h('div', { class: 'picker-hero' }, h('div', { class: 'empty-ico logo' }, h('img', { src: 'images/bigin-logo.png', alt: 'Bigin', width: '52', height: '52' })), h('h3', {}, title)), ...rest);
  const skip = h('button', { class: 'linkbtn center', onclick: () => { ui.tab = 'design'; paint(); } }, 'Continue without chat');
  if (!launcher || launcher.available === null) return loaderEl('Bigin Pilot', 'Looking for the Pilot launcher…');
  if (!launcher.available) {
    return hero('Set up the launcher',
      h('p', { class: 'picker-sub' }, 'The Pilot launcher is not installed, so projects cannot be started from here.'),
      h('p', { class: 'picker-sub' }, 'Run in a terminal, then reload this panel:'),
      h('code', { class: 'picker-code' }, 'node launcher/bin/install-host.js'),
      launcher.error && h('p', { class: 'picker-sub small' }, launcher.error),
      h('div', { class: 'row center' }, h('button', { onclick: () => window.LensChat.refreshLauncher() }, 'Try again')), skip);
  }
  const claude = launcher.claude;
  const warn = !claude?.installed ? 'Claude Code is not installed. Install it, then refresh.'
    : !claude.signedIn ? 'Claude Code is not signed in. Run `claude` in a terminal and sign in.' : '';
  const q = (ui.pq || '').trim().toLowerCase();
  const here = new Set(pageMatched().map((p) => p.path));
  const projects = launcher.projects.filter((p) => !q || `${p.name} ${p.branch || ''}`.toLowerCase().includes(q)).sort((a, b) => rank(a, here) - rank(b, here) || a.name.localeCompare(b.name));
  const hereNames = launcher.projects.filter((p) => here.has(p.path)).map((p) => p.name);
  const f = ui.pf || 'all';
  const isRunning = (p) => p.copilot.running || p.liveServerRunning;
  const counts = { all: launcher.projects.length, running: launcher.projects.filter(isRunning).length, tab: launcher.projects.filter((p) => p.open).length };
  const shown = projects.filter((p) => f === 'all' || (f === 'running' ? isRunning(p) : p.open));
  const redraw = () => { renderChat(); };
  return lead('Choose a project',
    hereNames.length
      ? h('p', { class: 'picker-sub' }, hereNames.length === 1 ? 'The page you are on is served by ' : 'The page you are on is served by one of: ', h('b', {}, hereNames.join(', ')), '.')
      : h('p', { class: 'picker-sub left' }, 'Claude will work in the ', h('code', {}, 'BiginClient'), ' folder of the project you pick.'),
    h('div', { class: 'stats' },
      h('span', { class: 'stat' }, ic('folder'), `${counts.all} Project${counts.all === 1 ? '' : 's'}`),
      h('span', { class: 'stat ok' }, h('i', { class: 'dot' }), `${launcher.projects.filter((p) => p.liveServerRunning).length} Active Servers`)),
    !hereNames.length && localLoads().length > 0 && h('p', { class: 'picker-sub small' }, `This page loads code from ${localLoads().join(', ')}, but no running project serves it. Start that project's dev server in Bigin Studio.`),
    !launcher.studio.running && h('div', { class: `studio-card${launcher.launching ? ' starting' : ''}`, role: 'status' },
      h('span', { class: 'studio-ico' }, ic('alert'), h('i', { class: 'studio-dot' })),
      h('div', { class: 'studio-body' },
        h('div', { class: 'studio-title' }, h('b', {}, launcher.launching ? 'Opening Bigin Studio' : 'Bigin Studio is not running'), h('span', { class: 'chip warn' }, launcher.launching ? 'Starting' : 'Offline')),
        h('p', {}, launcher.launching ? 'This can take a few seconds.' : 'Start Bigin Studio to manage browser tabs and dev servers from here.')),
      h('button', { class: 'studio-open', disabled: launcher.busy || launcher.launching, onclick: () => window.LensChat.launchStudio() }, launcher.launching ? h('span', { class: 'spin' }) : ic('external'), launcher.launching ? 'Opening…' : 'Open Bigin Studio')),
    warn && h('div', { class: 'banner bad' }, warn),
    launcher.error && h('div', { class: 'banner bad' }, launcher.error),
    launcher.projects.length > 0 && h('label', { class: 'searchbox' }, ic('search'),
      h('input', { class: 'picker-search', 'data-f': 'project-search', placeholder: 'Search projects, branches…', value: ui.pq || '',
        oninput: (e) => { ui.pq = e.target.value; const pos = e.target.selectionStart; renderChat(); const el = bodyEl.querySelector('[data-f="project-search"]'); el?.focus(); el?.setSelectionRange(pos, pos); } }),
      ui.pq && h('button', { type: 'button', class: 'search-clear', title: 'Clear search', 'aria-label': 'Clear search', onclick: () => { ui.pq = ''; renderChat(); bodyEl.querySelector('[data-f="project-search"]')?.focus(); } }, ic('close')),
      h('kbd', { class: 'kbd', title: 'Press to search' }, IS_MAC ? '⌘K' : 'Ctrl K')),
    launcher.projects.length > 0 && h('div', { class: 'filters', role: 'group', 'aria-label': 'Filter projects' },
      ...[['all', `All (${counts.all})`], ['running', `Running (${counts.running})`], ['tab', `Tab open (${counts.tab})`]].map(([id, text]) =>
        h('button', { class: 'fchip' + (f === id ? ' on' : ''), 'aria-pressed': String(f === id), onclick: () => { ui.pf = id; redraw(); } }, text))),
    shown.length
      ? h('div', { class: 'plist' }, ...shown.map((p) => projectCard(p, launcher, here.has(p.path))))
      : launcher.projects.length
        ? h('div', { class: 'empty-card' },
            h('div', { class: 'empty-card-ico' }, ic('searchOff')),
            h('b', {}, 'No matching projects'),
            h('p', {}, 'Try adjusting your search query or switching to a different filter tab.'),
            h('button', { class: 'pcard-go', onclick: () => { ui.pq = ''; ui.pf = 'all'; renderChat(); } }, 'Reset filters'))
        : h('p', { class: 'picker-sub' }, 'No projects found. Open or create one in Bigin Studio first.'),
    h('div', { class: 'row center' }, h('button', { class: 'ghost', onclick: () => window.LensChat.refreshLauncher() }, 'Refresh')), skip);
}

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const picking = () => ui.tab === 'chat' && !window.LensChat?.connected;

// The bar above the conversation: which project this chat is for, and the way back to the project list.
// Under the header: only a hint, when the page in the tab belongs to another project than the one connected.
// The dev server of the connected project stopped or crashed: said on every tab, since the page no longer reloads after an edit.
function paintServerAlert() {
  const launcher = chatState().launcher;
  const project = window.LensChat?.connected && launcher?.projects?.find((p) => p.name === chatState().project?.name);
  const alert = project && window.LensChat.serverAlert?.(project.path);
  alertEl.hidden = !alert;
  if (!alert) { alertEl.replaceChildren(); return; }
  const studio = launcher.studio?.running;
  alertEl.replaceChildren(
    h('div', { class: 'srv-alert-text' }, h('b', {}, 'The dev server stopped.'),
      h('span', {}, studio ? ' It may have crashed or been stopped in Bigin Studio. The page will not reload with Claude\'s edits until it runs again.' : ' Bigin Studio is not running, so the page will not reload with Claude\'s edits.')),
    h('div', { class: 'row' },
      studio && h('button', { type: 'button', disabled: launcher.busy, onclick: () => window.LensChat.startServices(project.path) }, ic('refresh'), launcher.busy ? 'Starting…' : 'Restart server'),
      h('button', { type: 'button', class: 'ghost', onclick: () => window.LensChat.dismissAlert(project.path) }, 'Dismiss')));
}
function paintProjBar() {
  paintServerAlert();
  paintHeader();
  const connected = !!window.LensChat?.connected;
  const matched = connected ? pageMatched() : [];
  const otherProject = matched.length && !matched.some((p) => p.name === chatState().project?.name) ? matched[0] : null;
  projBarEl.style.display = otherProject ? '' : 'none';
  if (!otherProject) { projBarEl.replaceChildren(); return; }
  projBarEl.replaceChildren(h('span', { class: 'projbar-note' }, `This page is served by ${otherProject.name}.`),
    h('button', { class: 'hint', disabled: chatBusy(), title: 'Back to the project list', onclick: () => window.LensChat.disconnect() }, `Switch to ${otherProject.name}`));
}

function renderChat() {
  const connected = !!window.LensChat?.connected;
  const items = connected ? chatState().items : [];
  paintProjBar();
  if (!connected) {
    // The list redraws when Studio's state changes; keep what is being typed in the search box.
    const search = bodyEl.querySelector('.picker-search');
    const keep = search && document.activeElement === search ? { start: search.selectionStart, end: search.selectionEnd } : null;
    const scroll = bodyEl.scrollTop;
    bodyEl.replaceChildren(setupCard()); itemCache.clear(); syncChatBox();
    bodyEl.scrollTop = scroll;
    if (keep) { const next = bodyEl.querySelector('.picker-search'); next?.focus(); try { next?.setSelectionRange(keep.start, keep.end); } catch { /* not a text input */ } }
    return;
  }
  let msgs = bodyEl.querySelector('.msgs');
  if (!items.length && !ui.chat.error) {
    itemCache.clear();
    bodyEl.replaceChildren(h('div', { class: 'empty' },
      h('div', { class: 'empty-ico logo' }, h('img', { src: 'images/bigin-logo.png', alt: 'Bigin', width: '52', height: '52' })),
      h('h3', {}, 'What should we build?'),
      h('p', {}, 'Describe a change. Claude uses what you changed in Design and Changes as context.'),
      h('div', { class: 'suggest' }, ...SUGGESTIONS.map((s) => h('button', { onclick: () => { ui.chat.draft = s; syncChatBox(); chatTa.focus(); } }, s)))));
    syncChatBox(); return;
  }
  if (!msgs) { msgs = h('div', { class: 'msgs' }); bodyEl.replaceChildren(msgs); itemCache.clear(); }
  const keep = new Set();
  const els = [];
  for (const item of items) {
    const sig = JSON.stringify([item.kind, item.text, item.status, item.level, item.name, item.error, item.reverted, item.kind === 'changes' && chatBusy()]);
    let cached = itemCache.get(item.uid);
    if (!cached || cached.sig !== sig) { const el = itemEl(item); cached = { sig, el }; itemCache.set(item.uid, cached); }
    if (cached.el) { els.push(cached.el); keep.add(item.uid); }
  }
  for (const uid of [...itemCache.keys()]) if (!keep.has(uid)) itemCache.delete(uid);
  // While Claude works and nothing is streaming yet (thinking, or running a tool), show that it is busy.
  let forceStick = false;
  const last = items[items.length - 1];
  const streaming = last?.kind === 'assistant' && last.streaming && last.text;
  if (connected && chatBusy() && !streaming && !items.some((item) => (item.kind === 'request' || item.kind === 'access') && item.status === 'pending')) {
    els.push(thinkingEl);
  }
  if (ui.chat.error) els.push(h('div', { class: 'msg notice error' }, ui.chat.error));
  if (jumpToSent !== null && items.filter((i) => i.kind === 'user').length > jumpToSent) (jumpToSent = null, forceStick = true, smoothUntil = Date.now() + 700);
  const stick = forceStick || msgs.scrollTop + msgs.clientHeight >= msgs.scrollHeight - 40;
  els.forEach((el, i) => { if (msgs.children[i] !== el) msgs.insertBefore(el, msgs.children[i] || null); });
  while (msgs.children.length > els.length) msgs.lastChild.remove();
  // Right after sending, glide down instead of jumping; re-aim while the reply grows so the glide is not cut short.
  if (stick) { if (Date.now() < smoothUntil) msgs.scrollTo({ top: msgs.scrollHeight, behavior: 'smooth' }); else msgs.scrollTop = msgs.scrollHeight; }
  syncChatBox();
}

let wasPicking = null;
let lastPaintedTab = null;
let wasRunning = false;
window.LensChat?.subscribe(() => {
  paintHeader(); paintServerAlert();
  const running = chatBusy(); if (wasRunning && !running) refreshWorktree({ quiet: true }); wasRunning = running; // Claude just finished: its edits are in the files now
  if (picking() !== wasPicking) { chatDirty = true; paint(); return; } // the tabs and chat box appear or go away
  if (ui.tab === 'chat') renderChat(); else chatDirty = true;
});

// The same loader as the Bigin Studio splash screen, with the message below it.
function loaderEl(title, text) {
  return h('div', { class: 'loader', role: 'status', 'aria-live': 'polite' },
    h('img', { src: 'images/page-loader.gif', alt: '', width: 65, height: 65 }),
    h('b', {}, title), text && h('span', {}, text));
}

function statusBody() {
  const msg = {
    connecting: ['Connecting…', 'Reaching the page in this tab.'],
    blocked: ['Bigin Pilot cannot run here', 'Switch to your BiginClient tab (Chrome pages and the Web Store are off limits), then press Try again.'],
    lost: ['Page reloaded', 'Press Try again to reconnect to this tab.'],
  }[ui.status] || ['', ''];
  if (ui.status === 'connecting') return [loaderEl(msg[0], msg[1])];
  return [h('div', { class: 'status' }, h('b', {}, msg[0]), msg[1], ui.error && h('div', { class: 'muted', style: 'margin-top:8px' }, ui.error), ui.status !== 'connecting' && h('div', { class: 'row' }, h('button', { onclick: connect }, 'Try again')))];
}

// ---------- Render ----------
const topEl = h('header'), tabbarEl = h('div', { class: 'tabbar' }), crumbEl = h('div', { class: 'crumbs' }), tabsEl = h('div', { class: 'tabs' }), mainEl = h('main'), footEl = h('footer');
const creditEl = h('div', { class: 'credit' }, h('span', {}, 'Crafted with care by Bigin UI Team'),
  h('a', { href: 'https://bigin-studio.onslate.in/', target: '_blank', rel: 'noopener' }, 'Part of Bigin Studio'));
const alertEl = h('div', { class: 'srv-alert', role: 'alert', hidden: true });
const shell = h('div', { class: 'p', 'data-theme': 'light' }, topEl, tabbarEl, alertEl, crumbEl, tabsEl, mainEl, footEl, creditEl);
app.append(shell);

async function moveToChat() {
  const s = ui.snap;
  if (!s || !s.brief) { ui.chat.draft = ui.chat.draft || 'I have not changed anything yet.'; }
  else ui.chat.draft = 'Please implement the changes described in the brief.';
  ui.tab = 'chat'; chatDirty = true; paint();
  chatTa.focus();
}

async function saveChanges(btn) {
  const s = ui.snap; if (!s) return;
  const payload = { route: s.route, brief: s.brief };
  const was = btn.textContent;
  try {
    if (typeof window.LensChat?.save === 'function') await window.LensChat.save(payload);
    else await navigator.clipboard.writeText(s.brief);
    savedRev = s.rev; paintHeader();
    btn.textContent = typeof window.LensChat?.save === 'function' ? 'Saved' : 'Brief copied';
  } catch (e) { btn.textContent = 'Could not save'; }
  setTimeout(() => { btn.textContent = was; }, 1800);
}

// The logo, built like the one on bigin-studio.onslate.in: the mark, a thin divider, then the name.
const brandEl = (() => {
  const mark = h('img', { class: 'brand__mark', src: 'images/bigin-logo.png', alt: '', width: '30', height: '30' });
  mark.addEventListener('error', () => mark.replaceWith(h('span', { class: 'brand__mark fallback' }, 'B'))); // offline: a plain mark
  return h('a', { class: 'brand', href: 'https://bigin-studio.onslate.in/', target: '_blank', rel: 'noopener', title: 'Bigin Studio' },
    mark, h('span', { class: 'brand__sep', 'aria-hidden': 'true' }),
    h('span', { class: 'brand__name' }, h('span', {}, 'Bigin'), h('span', { class: 'brand__studio' }, 'Pilot')));
})();

// ---------- Updates ----------
// The launcher checks the release feed and installs; the panel only asks. `update` is the last answer, kept in
// chrome.storage.local so a check is not repeated more than every 6 hours.
const update = { info: null, checking: false, installing: false, error: '', done: false };
const UPDATE_EVERY_MS = 6 * 3600 * 1000;
async function checkUpdate({ force = false } = {}) {
  if (update.checking || update.installing) return;
  const saved = await chrome.storage.local.get('updateCheck').then((v) => v.updateCheck).catch(() => null);
  if (!force && saved && Date.now() - saved.at < UPDATE_EVERY_MS) { update.info = saved.info; paintHeader(); return; }
  update.checking = true; update.error = ''; refreshUpdateCard();
  try {
    const { type, ok, ...info } = await window.LensChat.native({ type: 'update-check' });
    update.info = info;
    chrome.storage.local.set({ updateCheck: { at: Date.now(), info } }).catch(() => {});
  } catch (e) {
    // Only a manual check shows why it failed; the quiet one at startup stays quiet (no launcher, offline, ...).
    if (force) update.error = e.code === 'UNKNOWN_MESSAGE' ? 'Reinstall Bigin Pilot once (install-host) to get updates from here.' : (e.message || 'Could not check for updates.');
  }
  update.checking = false; refreshUpdateCard(); paintHeader();
}
async function installUpdate() {
  if (update.installing || !update.info?.available) return;
  if (dirty() && !confirm('You have unsaved edits. Updating reloads Bigin Pilot and they would be lost. Update anyway?')) return;
  update.installing = true; update.error = ''; refreshUpdateCard();
  try {
    await window.LensChat.native({ type: 'update-apply' });
    update.done = true; update.info = null;
    await chrome.storage.local.remove('updateCheck').catch(() => {});
    refreshUpdateCard();
    setTimeout(() => chrome.runtime.reload(), 1200); // Chrome re-reads the extension folder; the panel closes and reopens with the new version
  } catch (e) { update.installing = false; update.error = e.message || 'The update failed.'; refreshUpdateCard(); }
}
let updateCardEl = null;
function updateCard() {
  const info = update.info;
  const row = (label, value) => h('div', { class: 'about-row' }, h('span', {}, label), h('b', {}, value));
  const body = [row('Installed version', chrome.runtime.getManifest().version)];
  let action;
  if (update.done) body.push(h('p', { class: 'modal-note' }, 'Updated. Bigin Pilot is reloading…'));
  else {
    if (info?.available) {
      body.push(row('Latest version', info.latest));
      if (info.required) body.push(h('p', { class: 'modal-note' }, 'This version is no longer supported. Please update.'));
      if (info.releaseNotes?.length) body.push(h('ul', { class: 'update-notes' }, ...info.releaseNotes.map((n) => h('li', {}, n))));
      action = h('button', { class: 'btn primary', type: 'button', disabled: update.installing, onclick: installUpdate }, update.installing ? 'Updating…' : `Update to ${info.latest}`);
    } else if (info) body.push(h('p', { class: 'modal-note' }, 'You have the latest version.'));
    if (update.error) body.push(h('p', { class: 'modal-note update-error', role: 'alert' }, update.error));
    if (!action) action = h('button', { class: 'btn', type: 'button', disabled: update.checking, onclick: () => checkUpdate({ force: true }) }, update.checking ? 'Checking…' : 'Check for updates');
  }
  return [...body, action].filter(Boolean);
}
function refreshUpdateCard() { if (updateCardEl?.isConnected) updateCardEl.replaceChildren(...updateCard()); }

// The header: the Bigin Pilot logo, or (once a project is picked) the project with its status, then the settings button.
function paintHeader() {
  const connected = !!window.LensChat?.connected;
  const launcher = chatState().launcher;
  const busy = chatBusy();
  const project = chatState().project?.name || '';
  const left = connected
    ? [launcher?.available && h('button', { class: 'ico back-ico', disabled: busy, title: busy ? 'Wait for Claude to finish, or press Stop' : 'Back to the project list', 'aria-label': 'Back to the project list', onclick: () => window.LensChat.disconnect() }, ic('arrowLeft')),
      h('span', { class: 'proj-tile', 'aria-hidden': 'true' }, project.slice(0, 1).toUpperCase() || 'B'),
      h('b', { class: 'proj-name', title: project }, project),
      h('span', { class: `status-pill${busy ? ' busy' : ''}`, title: busy ? 'Claude is working' : 'Connected to the Pilot server' }, h('i', { class: 'dot' }), busy ? 'Working' : 'Connected')]
    : [brandEl];
  topEl.replaceChildren(...[...left, h('span', { class: 'spacer' }),
    dirty() ? h('span', { class: 'dirty', title: 'You have edits that are not saved' }, '● Unsaved') : null,
    h('button', { class: `ico${update.info?.available ? ' has-update' : ''}`, title: update.info?.available ? `Settings (update ${update.info.latest} available)` : 'Settings', 'aria-label': update.info?.available ? 'Settings, an update is available' : 'Settings', 'data-a': 'settings', onclick: () => openSettings(update.info?.available ? 'about' : 'settings') }, ic('gear'))].filter(Boolean));
}

// Preview: an image or video (or another file) opened big in a dialog. Click outside, X or Esc closes it.
let previewEl = null;
function closePreview() { previewEl?.querySelector('video')?.pause(); previewEl?.remove(); previewEl = null; document.removeEventListener('keydown', onPreviewKey, true); }
function onPreviewKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePreview(); } }
function openPreview({ type = 'image', src, name = '' }) {
  closePreview();
  const safe = /^(data:(image|video)\/[a-z0-9.+-]+;base64,|https?:|blob:)/i.test(src || '');
  let media;
  if (!safe) media = h('p', { class: 'muted' }, 'This file cannot be previewed.');
  else if (type === 'video') media = h('video', { src, controls: true, autoplay: true, playsinline: true });
  else if (type === 'image') media = h('img', { src, alt: name || 'Preview' });
  else media = h('a', { class: 'btn', href: src, target: '_blank', rel: 'noopener' }, 'Open in a new tab');
  const dialog = h('div', { class: 'modal preview', role: 'dialog', 'aria-modal': 'true', 'aria-label': name || 'Preview' },
    h('div', { class: 'modal-head' }, h('b', { title: name }, name || (type === 'video' ? 'Video' : 'Preview')), h('button', { class: 'ico', title: 'Close', 'aria-label': 'Close', onclick: closePreview }, ic('close'))),
    h('div', { class: 'preview-body' }, media));
  previewEl = h('div', { class: 'modal-back preview-back', onclick: (e) => { if (e.target === previewEl || e.target.classList.contains('preview-body')) closePreview(); } }, dialog);
  shell.append(previewEl);
  document.addEventListener('keydown', onPreviewKey, true);
  dialog.querySelector('button')?.focus();
}
// Makes an element open the preview when clicked or activated from the keyboard.
function previewable(el, info) {
  el.classList.add('previewable');
  el.setAttribute('tabindex', '0'); el.setAttribute('role', 'button');
  el.addEventListener('click', (e) => { e.stopPropagation(); openPreview(info); });
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPreview(info); } });
  return el;
}

// Where Bigin Pilot opens: the side panel, or a window of its own (background.js keeps the choice and moves it there).
const IN_WINDOW = new URLSearchParams(location.search).get('window') === '1';
async function placeTargetTab() {
  const fixed = Number(new URLSearchParams(location.search).get('tab'));
  if (Number.isInteger(fixed) && fixed > 0) return fixed;
  return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id ?? null;
}
async function choosePlace(place) {
  if ((place === 'window') === IN_WINDOW) return;
  const tab = await placeTargetTab();
  if (tab == null) { toast("There is no tab to open Bigin Pilot for."); return; }
  if (place === 'window') {
    const r = await chrome.runtime.sendMessage({ pilotPlace: { tab, place } }).catch(() => null);
    if (r?.ok) window.close(); else toast("Couldn't open a window.");
    return;
  }
  // Asked for here, in the click: Chrome opens a side panel only while the click counts as your gesture.
  let opened;
  try {
    chrome.sidePanel.setOptions({ tabId: tab, path: 'panel.html', enabled: true }).catch(() => {});
    opened = chrome.sidePanel.open({ tabId: tab }).then(() => true, () => false);
  } catch { opened = Promise.resolve(false); }
  if (!(await opened)) { toast("This browser didn't show the side panel, so Bigin Pilot stays in this window."); return; }
  await chrome.runtime.sendMessage({ pilotPlace: { tab, place } }).catch(() => {}); // the window closes
}
// A window fits itself in beside the browser window once it is open.
if (IN_WINDOW) placeTargetTab().then((tab) => chrome.runtime.sendMessage({ pilotDock: { tab, screen: { left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight } } })).catch(() => {});

// A short message at the bottom of the panel.
function toast(text) {
  const el = h('div', { class: 'toast', role: 'status' }, text);
  shell.append(el);
  setTimeout(() => el.remove(), 4000);
}

// Settings: a small dialog. The theme lives here now.
let settingsEl = null;
function closeSettings() { settingsEl?.remove(); settingsEl = null; updateCardEl = null; document.removeEventListener('keydown', onSettingsKey, true); }
function onSettingsKey(e) { if (e.key === 'Escape') { e.preventDefault(); closeSettings(); } }
function openSettings(start = 'settings') {
  if (settingsEl) { closeSettings(); return; }
  const layer = (tone) => h('span', { class: `tp-layer ${tone}` }, h('span', { class: 'tp-panel' }, h('b', {}, 'Aa')));
  const themes = [['light', 'Light', [layer('light')]], ['dark', 'Dark', [layer('dark')]], ['system', 'System', [layer('dark'), layer('light')]]];
  const pickTheme = (value) => { setTheme(value); content.querySelectorAll('.theme-option').forEach((el) => { const on = el.dataset.themeMode === theme.current; el.classList.toggle('active', on); el.setAttribute('aria-checked', String(on)); }); };
  const card = (title, ...body) => h('section', { class: 'settings-card' }, h('div', { class: 'settings-card-head' }, h('h3', {}, title)), ...body);
  // Same sections as Bigin Studio's Settings: a nav on the left (a row of tabs when the panel is narrow), cards on the right.
  const appearanceCard = () => card('Appearance',
      h('div', { class: 'theme-options', role: 'radiogroup', 'aria-label': 'Theme' },
        ...themes.map(([mode, label, layers]) => h('button', { type: 'button', class: `theme-option${theme.current === mode ? ' active' : ''}`, role: 'radio', 'aria-checked': String(theme.current === mode), 'data-theme-mode': mode, onclick: () => pickTheme(mode) },
          h('span', { class: `theme-preview ${mode}` }, ...layers, h('span', { class: 'tp-check', 'aria-hidden': 'true' }, ic('check'))),
          h('span', { class: 'theme-label' }, label)))));
  const windowCard = () => card('Open Bigin Pilot in',
      h('p', { class: 'modal-note' }, "The side panel, inside the browser window. Or a window of its own beside it, for browsers that don't show side panels for extensions, such as Arc. Either way, Bigin Pilot works with the tab you clicked its icon on."),
      h('div', { class: 'place-seg', role: 'radiogroup', 'aria-label': 'Open Bigin Pilot in' },
        ...[['side', 'Side panel', 'sidepanel'], ['window', 'Window', 'popout']].map(([value, label, icon]) => h('button', { type: 'button', class: `seg-btn${(value === 'window') === IN_WINDOW ? ' active' : ''}`, role: 'radio', 'aria-checked': String((value === 'window') === IN_WINDOW), 'data-place': value, onclick: () => choosePlace(value) }, ic(icon), label))));
  const sections = [
    { id: 'settings', label: 'Preferences', icon: 'sliders', render: () => h('div', { class: 'settings-stack' }, appearanceCard(), windowCard()) },
    { id: 'about', label: 'About Pilot', icon: 'info', render: () => {
      updateCardEl = h('div', { class: 'about-rows' }, ...updateCard());
      return card('About Pilot', updateCardEl);
    } },
  ];
  let section = sections.some((s) => s.id === start) ? start : 'settings';
  const nav = h('nav', { class: 'settings-nav', 'aria-label': 'Settings sections' }, h('p', { class: 'settings-nav-label' }, 'Settings'));
  const content = h('div', { class: 'settings-content' });
  const show = (id) => {
    section = id;
    nav.querySelectorAll('.settings-nav-item').forEach((el) => { const on = el.dataset.section === id; el.classList.toggle('active', on); on ? el.setAttribute('aria-current', 'page') : el.removeAttribute('aria-current'); });
    content.replaceChildren(sections.find((s) => s.id === id).render());
    content.scrollTop = 0;
  };
  for (const s of sections) nav.append(h('button', { type: 'button', class: 'settings-nav-item', 'data-section': s.id, onclick: () => show(s.id) }, ic(s.icon), s.label));
  const dialog = h('div', { class: 'modal settings-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings' },
    h('div', { class: 'settings-heading' }, h('h2', {}, 'Settings'), h('button', { class: 'settings-close', title: 'Close', 'aria-label': 'Close Settings', onclick: closeSettings }, ic('close'))),
    h('div', { class: 'settings-body' }, nav, content));
  settingsEl = h('div', { class: 'modal-back settings-back', onclick: (e) => { if (e.target === settingsEl) closeSettings(); } }, dialog);
  shell.append(settingsEl);
  show(section);
  document.addEventListener('keydown', onSettingsKey, true);
  nav.querySelector('.settings-nav-item.active')?.focus();
}

// If Chrome honours it, closing the panel with unsaved edits asks first.
window.addEventListener('beforeunload', (e) => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });

// History: the saved conversations of the connected project (Claude Code keeps them on disk); pick one to continue it.
let historyEl = null;
function closeHistory() { historyEl?.remove(); historyEl = null; document.removeEventListener('keydown', onHistoryKey, true); }
function onHistoryKey(e) { if (e.key === 'Escape') { e.preventDefault(); closeHistory(); } }
const ago = (ms) => {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  const d = Math.round(m / 1440);
  return d < 30 ? `${d} d ago` : new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};
// Groups for the list: Today, Yesterday, This week, then by month.
function dayGroup(ms) {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const days = Math.floor((start.getTime() - ms) / 86400000) + 1;
  if (ms >= start.getTime()) return 'Today';
  if (days <= 1) return 'Yesterday';
  if (days <= 7) return 'This week';
  return new Date(ms).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}
async function openHistory() {
  if (historyEl) { closeHistory(); return; }
  let sessions = [], current = '', query = '';
  const list = h('div', { class: 'hist2-list' });
  const countEl = h('span', { class: 'hist2-count' }, '');
  // The same search box as the project list: icon, input, and a clear button while there is text.
  const clearBtn = h('button', { type: 'button', class: 'search-clear', title: 'Clear search', 'aria-label': 'Clear search', hidden: true, onclick: () => { search.value = ''; query = ''; clearBtn.hidden = true; draw(); search.focus(); } }, ic('close'));
  const search = h('input', { class: 'picker-search', placeholder: 'Search chats…', 'aria-label': 'Search chats', 'data-f': 'history-search', oninput: (e) => { query = e.target.value.trim().toLowerCase(); clearBtn.hidden = !e.target.value; draw(); } });
  const say = (text) => list.replaceChildren(h('div', { class: 'hist2-empty' }, text));
  const startNew = async () => { closeHistory(); await newChatClicked(); };
  const dialog = h('div', { class: 'modal hist2', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Chat history' },
    h('div', { class: 'hist2-head' },
      h('span', { class: 'hist2-badge' }, ic('history')), h('b', {}, 'Chat history'), countEl,
      h('span', { class: 'hist2-spacer' }),
      h('button', { class: 'ico', title: 'Close', 'aria-label': 'Close', onclick: closeHistory }, ic('close'))),
    h('label', { class: 'searchbox hist2-search' }, ic('search'), search, clearBtn),
    list,
    h('div', { class: 'hist2-foot' }, h('span', {}, 'Click a thread to resume'), h('button', { class: 'hist2-new', onclick: startNew }, ic('plus'), 'New chat')));
  historyEl = h('div', { class: 'modal-back', onclick: (e) => { if (e.target === historyEl) closeHistory(); } }, dialog);
  shell.append(historyEl);
  document.addEventListener('keydown', onHistoryKey, true);

  function draw() {
    const shown = sessions.filter((s) => !query || `${s.title} ${s.preview}`.toLowerCase().includes(query));
    if (!shown.length) { say(sessions.length ? 'No chats match.' : 'No saved chats for this project yet.'); return; }
    const nodes = [];
    let group = '';
    for (const s of shown) {
      const g = dayGroup(s.updatedAt);
      if (g !== group) { group = g; nodes.push(h('div', { class: 'hist2-group' }, g)); }
      const active = s.id === current;
      nodes.push(h('button', { type: 'button', class: 'hist2-card' + (active ? ' current' : ''), 'data-session': s.id, title: s.preview,
        onclick: async () => {
          try { await window.LensChat.resume(s.id); ui.tab = 'chat'; ui.chat.error = ''; closeHistory(); lastPaintedTab = null; chatDirty = true; paint(); }
          catch (e) { say(e.message); }
        } },
        active && h('span', { class: 'hist2-dot', title: 'Active chat', 'aria-label': 'Active chat' }),
        h('span', { class: 'hist2-title' }, s.title),
        h('span', { class: 'hist2-when' }, ago(s.updatedAt)),
        s.messages > 0 && h('span', { class: 'hist2-msgs' }, `${s.messages} msgs`)));
    }
    list.replaceChildren(...nodes);
  }

  if (!window.LensChat?.connected) { say('Pick a project first. Its saved chats are listed here.'); return; }
  say('Loading...');
  try {
    ({ sessions, current } = await window.LensChat.sessions());
    if (!historyEl) return;
    countEl.textContent = String(sessions.length);
    draw();
  } catch (e) { say(e.message); }
}

// New chat: start over, staying on the same project (the project chip in the header switches projects).
async function newChatClicked() {
  ui.tab = 'chat'; ui.chat.error = ''; ui.chat.draft = '';
  try {
    if (window.LensChat?.connected) {
      await window.LensChat.newChat();
    }
  } catch (e) { ui.chat.error = e.message; }
  chatDirty = true; paint();
}

function paint() {
  wasPicking = picking();
  const snap = ui.snap, ok = ui.status === 'ok' && !!snap;
  const sel = ok ? selected() : null;
  const isDark = theme.current === 'dark' || (theme.current === 'system' && prefersDark.matches);
  shell.setAttribute('data-theme', isDark ? 'dark' : 'light');

  const count = wt.files ? wt.files.length : 0;
  paintHeader(); paintServerAlert();

  tabbarEl.style.display = picking() ? 'none' : '';
  tabbarEl.replaceChildren(
    h('div', { class: 'seg3' }, ...[['chat', 'Chat'], ['design', 'Design'], ['changes', 'Changes']].map(([id, text]) =>
      h('button', { class: ui.tab === id ? 'on' : '', 'data-tab': id, onclick: () => { ui.tab = id; paint(); } }, text, id === 'changes' && count > 0 && h('span', { class: 'tab-count', 'aria-label': `${count} changed files` }, String(count))))),
    h('button', { class: 'ico', title: 'Chat history', 'aria-label': 'Chat history', 'data-a': 'history', onclick: openHistory }, ic('history')),
    h('button', { class: 'ico', title: 'New chat', 'data-a': 'new-chat', onclick: newChatClicked }, ic('plus')));

  const design = ui.tab === 'design';
  crumbEl.style.display = design && ok ? '' : 'none';
  if (design && ok) crumbEl.replaceChildren(...crumbBar());
  tabsEl.style.display = design && ok ? '' : 'none';
  tabsEl.replaceChildren(...[['design', 'Design'], ['edits', 'Edits']].map(([id, text]) => h('button', { class: ui.stab === id ? 'on' : '', 'data-tab': id, onclick: () => { ui.stab = id; paint(); } }, ic(id === 'design' ? 'sliders' : 'spark'), text)));

  if (ui.tab === 'chat') {
    if (chatDirty || !bodyEl.firstChild) { renderChat(); chatDirty = false; }
    if (mainEl.firstChild !== chatEl || mainEl.childNodes.length !== 1) mainEl.replaceChildren(chatEl);
  }
  else if (ui.tab === 'changes') { if (!wt.files && !wt.loading && !wt.error) refreshWorktree({ quiet: true }); repaintKeepingScroll(() => mainEl.replaceChildren(...worktreeView())); }
  else if (!ok) mainEl.replaceChildren(...statusBody());
  else mainEl.replaceChildren(...settingsView());
  // Coming back to the chat (from Design or Changes) or opening it: show the latest message.
  if (ui.tab === 'chat' && lastPaintedTab !== 'chat') {
    // The chat box below is laid out (and animates its height) after this point, which shrinks the list: scroll again once it has settled.
    const toBottom = () => { const msgs = bodyEl.querySelector('.msgs'); if (msgs) msgs.scrollTop = msgs.scrollHeight; };
    toBottom(); requestAnimationFrame(() => { toBottom(); requestAnimationFrame(toBottom); }); setTimeout(toBottom, 260);
  }
  lastPaintedTab = ui.tab;
  mainEl.classList.toggle('flush', ui.tab === 'chat');
  mainEl.classList.toggle('flat', ui.tab === 'changes');

  // The picker on the page works only on the Design tab.
  const wantPicker = ok && (ui.tab === 'design' || (ui.tab === 'chat' && ui.chatPick));
  if (ok && wantPicker !== ui.pickerSent) { ui.pickerSent = wantPicker; send({ cmd: 'picker', value: wantPicker }); }
  // The page keeps the green outline on what was picked for the chat, even with the picker off, until the pill is removed or sent.
  const wantKeep = ok && ui.tab === 'chat' ? ui.chat.elements.map((e) => e.changeId).filter((id) => id != null) : [];
  if (ok && JSON.stringify(wantKeep) !== ui.keepSent) { ui.keepSent = JSON.stringify(wantKeep); send({ cmd: 'keep', value: wantKeep }); }

  // Footer: Design has its tools, Chat has the chat box, Changes has none.
  footEl.style.display = ui.tab === 'changes' || picking() ? 'none' : '';
  footEl.classList.toggle('chat-foot', ui.tab === 'chat');
  if (ui.tab === 'chat') {
    syncChatBox();
    if (footEl.firstChild !== chatBoxEl || footEl.childNodes.length !== 1) footEl.replaceChildren(chatBoxEl);
  } else if (ui.tab === 'design') {
    const building = snap?.mode !== 'use';
    footEl.replaceChildren(
      h('button', { class: 'ico tool' + (building ? ' on' : ''), 'data-a': 'mode', disabled: !ok, title: building ? 'Selecting on the page: click to use the app instead' : 'Using the app: click to select elements again', onclick: () => send({ cmd: 'mode', value: building ? 'use' : 'build' }) }, ic('cursor')),
      h('button', { class: 'ghost', 'data-a': 'to-chat', title: 'Put the brief for Claude into the chat', onclick: moveToChat }, ic('chat'), 'Move to chat'),
      h('button', { class: 'publish', 'data-a': 'save', disabled: !ok, title: 'Saves the changes (copies the brief for Claude until Save is connected)', onclick: (e) => saveChanges(e.currentTarget) }, 'Save changes'));
  }

  // A double-click on the page asks for a field to be focused (the label of an element).
  if (ok && snap.focus && snap.focus.n !== ui.lastFocus) {
    ui.lastFocus = snap.focus.n;
    ui.tab = 'design'; ui.stab = 'edits';
    requestAnimationFrame(() => { mainEl.querySelector(`[data-f="${snap.focus.field}"]`)?.focus(); });
  }
}

// Cmd+K (Ctrl+K elsewhere) jumps to the project search while the project list is showing.
window.addEventListener('keydown', (e) => {
  if (!(e.key.toLowerCase() === 'k' && (IS_MAC ? e.metaKey : e.ctrlKey)) || e.altKey || e.shiftKey) return;
  const search = bodyEl.querySelector('[data-f="project-search"]');
  if (!picking() || !search) return;
  e.preventDefault();
  search.focus(); search.select();
});
// While picking, the arrow keys and Enter move and choose the outlined element on the page (focus is in this panel).
window.addEventListener('keydown', (e) => {
  const picking = ui.status === 'ok' && (ui.tab === 'design' || (ui.tab === 'chat' && ui.chatPick));
  if (!picking || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) return;
  if (document.activeElement && document.activeElement !== document.body) return; // a field or button has the key
  e.preventDefault(); send({ cmd: 'pickkey', key: e.key });
});
window.addEventListener('keydown', (e) => {
  if (e.target.matches?.('input,textarea,select')) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); send({ cmd: e.shiftKey ? 'redo' : 'undo' }); }
});

// ---------- Start ----------
paint();
connect();
refreshPageOrigins();
setTimeout(() => checkUpdate(), 3000); // quietly, once the panel has settled
