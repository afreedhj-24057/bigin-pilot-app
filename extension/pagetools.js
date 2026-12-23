// What Claude's page tools do in the user's tab (the Pilot server asks, this answers).
// Reading tools run freely; the acting ones (click, type, key, scroll, select) only run after the user approved a card.
// The functions that start with `in` run inside the page (chrome.scripting.executeScript) and must stand alone.
(function () {
  const MAX_TEXT = 30000;

  function inInfo() {
    return { url: location.href, title: document.title, viewport: `${innerWidth}x${innerHeight}`, scroll: `${Math.round(scrollX)},${Math.round(scrollY)} of ${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`, devicePixelRatio: devicePixelRatio };
  }

  function inRead(selector, maxText) {
    const root = selector ? document.querySelector(selector) : document.body;
    if (!root) return { error: `No element matches ${selector}.` };
    const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const pathOf = (el) => {
      if (el.id) return `#${CSS.escape(el.id)}`;
      const qa = el.getAttribute('data-zcqa'); if (qa) return `[data-zcqa="${qa}"]`;
      const parts = [];
      for (let node = el; node && node.nodeType === 1 && node !== document.body && parts.length < 4; node = node.parentElement) {
        const tag = node.tagName.toLowerCase();
        const cls = [...node.classList].slice(0, 2).map((c) => `.${CSS.escape(c)}`).join('');
        parts.unshift(tag + cls);
      }
      return parts.join(' > ');
    };
    const labelOf = (el) => (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const controls = [];
    for (const el of root.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="link"], [role="option"], [role="menuitemradio"], nav li, [data-zcqa]')) {
      if (controls.length >= 160) break;
      if (!visible(el)) continue;
      const type = el.tagName.toLowerCase() + (el.type && el.tagName === 'INPUT' ? `[${el.type}]` : '');
      controls.push(`- ${type} "${el.type === 'password' ? '' : labelOf(el)}" ${pathOf(el)}${el.disabled ? ' (disabled)' : ''}${el.tagName === 'A' ? ` -> ${el.getAttribute('href').slice(0, 100)}` : ''}`);
    }
    const headings = [...root.querySelectorAll('h1, h2, h3')].filter(visible).slice(0, 20).map((el) => `${el.tagName.toLowerCase()}: ${labelOf(el)}`);
    const text = (root.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
    return { text: `Page: ${document.title} (${location.href})${selector ? `\nScope: ${selector}` : ''}\n\nHeadings:\n${headings.join('\n') || '(none)'}\n\nVisible text:\n${text.slice(0, maxText)}${text.length > maxText ? '\n…(cut)' : ''}\n\nControls:\n${controls.join('\n') || '(none)'}` };
  }

  function inElement(selector) {
    const el = document.querySelector(selector);
    if (!el) return { error: `No element matches ${selector}.` };
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const props = ['display', 'position', 'width', 'height', 'margin', 'padding', 'border', 'border-radius', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'flex-direction', 'justify-content', 'align-items', 'gap', 'overflow', 'z-index', 'opacity'];
    const attrs = [...el.attributes].filter((a) => !(el.type === 'password' && a.name === 'value')).slice(0, 20).map((a) => `${a.name}="${a.value.slice(0, 120)}"`);
    const info = {
      tag: el.tagName.toLowerCase(), attributes: attrs, text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      children: el.children.length, styles: Object.fromEntries(props.map((p) => [p, style.getPropertyValue(p)]))
    };
    return { text: JSON.stringify(info, null, 2) };
  }

  // Console messages: a small recorder is put into the page itself (its "main world", where the page's own code logs).
  // From then on it keeps the last 200 errors and warnings, uncaught errors, rejected promises and files that failed to load.
  // Both functions run inside the page and must stand alone.
  function inConsoleHook() {
    if (window.__pilotConsole) return;
    const store = { entries: [], since: Date.now() };
    window.__pilotConsole = store;
    const push = (level, text) => { store.entries.push({ t: Date.now(), level, text: String(text).slice(0, 800) }); if (store.entries.length > 200) store.entries.shift(); };
    const fmt = (args) => args.map((x) => { try { return x instanceof Error ? (x.stack || x.message) : typeof x === 'string' ? x : JSON.stringify(x); } catch { return String(x); } }).join(' ');
    for (const level of ['error', 'warn']) {
      const original = console[level];
      console[level] = function (...args) { try { push(level, fmt(args)); } catch { /* never break the page */ } return original.apply(this, args); };
    }
    window.addEventListener('error', (e) => {
      if (e.target && e.target !== window) push('error', `Failed to load <${e.target.localName}> ${e.target.src || e.target.href || ''}`);
      else push('error', `${e.message} (${e.filename}:${e.lineno}:${e.colno})`);
    }, true);
    window.addEventListener('unhandledrejection', (e) => push('error', `Unhandled promise rejection: ${fmt([e.reason])}`));
  }
  function inConsoleRead(level) {
    const store = window.__pilotConsole;
    if (!store) return { text: 'Console capture is not on for this page.' };
    const rows = store.entries.filter((m) => level === 'all' || m.level === level || (level === 'error' && m.level === 'error'));
    const head = `Console ${level === 'all' ? 'errors and warnings' : `${level}s`} on ${location.href}, recorded since Bigin Pilot started watching this page ${Math.round((Date.now() - store.since) / 1000)} s ago (${rows.length}). Anything logged before that, such as while the page first loaded, is not included.`;
    return { text: rows.length ? `${head}\n\n${rows.map((m) => `[${new Date(m.t).toLocaleTimeString()}] ${m.level.toUpperCase()}: ${m.text}`).join('\n')}` : `${head}\n\nNothing has been logged.` };
  }
  const inMain = async (tab, func, args = []) => {
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func, args });
    if (!result) throw new Error('The page did not answer.');
    return result.result;
  };
  // Starts the recorder in a tab (harmless to repeat). The panel calls it when it attaches and when the page reloads.
  async function startConsole(tabId = null) { try { await inMain(await targetTab(tabId), inConsoleHook); } catch { /* not a page it can record */ } }

  // The address of the tab, so an approval card can tell whether a navigation leaves the site.
  async function currentUrl(tabId = null) { try { return (await targetTab(tabId)).url; } catch { return ''; } }

  // Names an element the way a person would: <button> "Save deal". Runs in the page.
  function inDescribe(selector) {
    let el = null;
    try { el = selector ? document.querySelector(selector) : null; } catch { return '(that selector is not valid)'; }
    if (!el) return '(no element matches this selector right now)';
    const label = el.type === 'password' ? '' : (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return `<${el.tagName.toLowerCase()}${el.tagName === 'INPUT' ? ` ${el.type}` : ''}> "${label}"`;
  }

  // Click, type, key, scroll and select. Runs in the page and must stand alone.
  function inAct(kind, a) {
    const fail = (error) => ({ error });
    let el = null;
    if (a.selector) {
      try { el = document.querySelector(a.selector); } catch { return fail('That selector is not valid.'); }
      if (!el) return fail(`No element matches ${a.selector}. Read the page again to get a current selector.`);
    }
    const labelOf = (node) => (node.getAttribute('aria-label') || node.innerText || node.value || node.placeholder || node.title || node.getAttribute('alt') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const name = (node) => `<${node.tagName.toLowerCase()}> "${node.type === 'password' ? '' : labelOf(node)}"`;
    const visible = (node) => { const r = node.getBoundingClientRect(); const st = getComputedStyle(node); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
    const key = (node, k, type) => node.dispatchEvent(new KeyboardEvent(type, { key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, bubbles: true, cancelable: true }));
    const press = (node, k) => { const down = key(node, k, 'keydown'); key(node, k, 'keypress'); key(node, k, 'keyup'); return down; };

    if (kind === 'click') {
      if (!visible(el)) return fail('That element is not visible, so it cannot be clicked.');
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return fail('That element is disabled.');
      if (el.tagName === 'INPUT' && el.type === 'file') return fail('File pickers cannot be opened from here.');
      if (a.text && !labelOf(el).toLowerCase().includes(String(a.text).toLowerCase().trim())) return fail(`The element no longer says "${a.text}": it says "${labelOf(el)}". Read the page again.`);
      const link = el.closest('a[href]');
      if (link && link.origin !== location.origin && !/^(javascript|#)/.test(link.getAttribute('href'))) return fail(`That link leaves this site (${link.origin}). Ask the user to open it.`);
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, view: window, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2, button: 0 };
      for (const type of ['pointerdown', 'mousedown']) el.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, at));
      if (el.focus) el.focus({ preventScroll: true });
      for (const type of ['pointerup', 'mouseup']) el.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, at));
      el.click();
      return { text: `Clicked ${name(el)}.` };
    }
    if (kind === 'type') {
      const editable = el.isContentEditable;
      if (el.tagName === 'INPUT' && /^(password|file|hidden)$/.test(el.type)) return fail('Typing into password, file or hidden fields is not allowed. Ask the user to do it.');
      if (/password/i.test(el.getAttribute('autocomplete') || '')) return fail('Typing into password fields is not allowed. Ask the user to do it.');
      if (!editable && !/^(INPUT|TEXTAREA)$/.test(el.tagName)) return fail('That element cannot take text.');
      if (el.disabled || el.readOnly) return fail('That field is disabled or read-only.');
      el.scrollIntoView({ block: 'center' }); el.focus();
      if (editable) { document.execCommand('selectAll', false); document.execCommand('insertText', false, String(a.text)); }
      else {
        const setter = Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set;
        setter.call(el, String(a.text));
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(a.text) }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      let note = '';
      if (a.submit) { if (press(el, 'Enter') && el.form) { el.form.requestSubmit(); } note = ' and pressed Enter'; }
      return { text: `Typed ${String(a.text).length} characters into ${name(el)}${note}.` };
    }
    if (kind === 'key') {
      const target = el || document.activeElement || document.body;
      press(target, a.key);
      return { text: `Pressed ${a.key} on ${name(target)}.` };
    }
    if (kind === 'scroll') {
      const target = el || document.scrollingElement;
      const step = Math.round((el ? el.clientHeight : innerHeight) * 0.8);
      const top = a.direction === 'top' ? 0 : a.direction === 'bottom' ? target.scrollHeight : target.scrollTop + (a.direction === 'up' ? -step : step);
      target.scrollTo({ top, behavior: 'instant' });
      return { text: `Scrolled ${a.direction}; now at ${Math.round(target.scrollTop)} of ${target.scrollHeight}.` };
    }
    if (kind === 'select') {
      if (el.tagName !== 'SELECT') return fail('That element is not a <select>.');
      const want = String(a.value).toLowerCase().trim();
      const option = [...el.options].find((o) => o.value.toLowerCase() === want) || [...el.options].find((o) => o.text.trim().toLowerCase() === want);
      if (!option) return fail(`No option matches "${a.value}". Options: ${[...el.options].slice(0, 20).map((o) => `"${o.text.trim()}"`).join(', ')}.`);
      el.value = option.value;
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      return { text: `Chose "${option.text.trim()}" in ${name(el)}.` };
    }
    return fail('Unknown action.');
  }

  async function targetTab(tabId) {
    const tab = tabId ? await chrome.tabs.get(tabId) : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    if (!tab || !/^https?:/.test(tab.url || '')) throw new Error('There is no web page open in this tab to look at.');
    return tab;
  }

  const inPage = async (tab, func, args = []) => {
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
    if (!result) throw new Error('The page did not answer.');
    return result.result;
  };

  // A screenshot of the visible part of the tab, scaled down so it stays small.
  async function screenshot(tab) {
    if (!tab.active) throw new Error('That tab is not in front, so it cannot be captured. Ask the user to switch to it.');
    const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const image = await new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error('The screenshot could not be read.')); img.src = url; });
    const scale = Math.min(1, 1280 / image.width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * scale); canvas.height = Math.round(image.height * scale);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return { image: { data: canvas.toDataURL('image/jpeg', 0.72).split(',')[1], mime: 'image/jpeg' } };
  }

  // Opens an address in the tab and waits for it to finish loading. Only http(s); a path stays on the current site.
  async function navigate(tab, raw) {
    let target;
    try { target = new URL(String(raw || '').trim().slice(0, 2000), tab.url); } catch { throw new Error('That is not a valid address.'); }
    if (!/^https?:$/.test(target.protocol)) throw new Error('Only http and https addresses can be opened.');
    await chrome.tabs.update(tab.id, { url: target.href });
    await new Promise((resolve) => {
      const done = () => { chrome.tabs.onUpdated.removeListener(listener); clearTimeout(timer); resolve(); };
      const listener = (id, info) => { if (id === tab.id && info.status === 'complete') done(); };
      const timer = setTimeout(done, 12000);
      chrome.tabs.onUpdated.addListener(listener);
    });
    const now = await chrome.tabs.get(tab.id);
    return { text: `Opened ${target.href}.\nThe page is now: ${now.title || '(no title)'} (${now.url})` };
  }

  const ACTIONS = { page_click: { kind: 'click', needs: true }, page_type: { kind: 'type', needs: true }, page_key: { kind: 'key' }, page_scroll: { kind: 'scroll' }, page_select: { kind: 'select', needs: true } };
  const KEYS = ['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Backspace'];

  // Names the element a pending action is aimed at, for the approval card.
  async function describe(selector, tabId = null) {
    try { return await inPage(await targetTab(tabId), inDescribe, [String(selector || '').slice(0, 300)]); } catch { return '(the page could not be read)'; }
  }

  async function run(tool, args = {}, tabId = null) {
    const tab = await targetTab(tabId);
    const selector = typeof args.selector === 'string' ? args.selector.slice(0, 300) : '';
    let out;
    if (tool === 'page_info') out = { text: JSON.stringify(await inPage(tab, inInfo), null, 2) };
    else if (tool === 'page_screenshot') out = await screenshot(tab);
    else if (tool === 'page_read') out = await inPage(tab, inRead, [selector, MAX_TEXT]);
    else if (tool === 'page_element') { if (!selector) throw new Error('A selector is required.'); out = await inPage(tab, inElement, [selector]); }
    else if (tool === 'page_console') { await inMain(tab, inConsoleHook); out = await inMain(tab, inConsoleRead, [['error', 'warn', 'all'].includes(args.level) ? args.level : 'all']); }
    else if (tool === 'page_navigate') out = await navigate(tab, args.url);
    else if (ACTIONS[tool]) {
      if (ACTIONS[tool].needs && !selector) throw new Error('A selector is required.');
      const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
      const key = clip(args.key, 20);
      if (tool === 'page_key' && !KEYS.includes(key)) throw new Error(`Only these keys are allowed: ${KEYS.join(', ')}.`);
      if (tool === 'page_scroll' && !['up', 'down', 'top', 'bottom'].includes(args.direction)) throw new Error('direction must be up, down, top or bottom.');
      out = await inPage(tab, inAct, [ACTIONS[tool].kind, { selector, text: clip(args.text, 5000), submit: args.submit === true, key, direction: args.direction, value: clip(args.value, 300) }]);
      if (!out?.error) { await new Promise((resolve) => setTimeout(resolve, 400)); const now = await inPage(tab, inInfo).catch(() => null); if (now) out = { text: `${out.text}\nThe page is now: ${now.title} (${now.url})` }; }
    }
    else throw new Error('Unknown page tool.');
    if (out?.error) throw new Error(out.error);
    return out;
  }

  window.PageTools = { run, describe, currentUrl, startConsole };
})();
