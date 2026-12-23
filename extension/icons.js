// Bigin Pilot icons, drawn like the icon set on bigin-studio.onslate.in:
// a 24px grid, 1.8px strokes, round caps and joins, colored with currentColor.
// The sun, moon, system, spark, chevron, close and arrow icons are the site's own; the rest follow the same style.
(() => {
  const g = (d, w = 1.8) => `<g fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">${d}</g>`;
  const p = (d, w = 1.8) => g(`<path d="${d}"/>`, w);

  const ICONS = {
    // from the site
    sun: g('<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>'),
    moon: p('M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z'),
    system: g('<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8 20h8M12 16.5V20"/>'),
    spark: p('M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z'),
    chevron: p('m6 9 6 6 6-6', 2),
    eye: g('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
    eyeOff: g('<path d="M10.7 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.9 3.9M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 4.4-1M9.9 9.9a3 3 0 0 0 4.2 4.2M3 3l18 18"/>'),
    gear: g('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    close: p('m6 6 12 12M18 6 6 18', 2),
    arrowRight: p('M5 12h14m-6-6 6 6-6 6', 2),
    check: p('m5 12.5 4.5 4.5L19 7.5', 2.2),
    code: p('m8 7-5 5 5 5m8-10 5 5-5 5m-3.5-12-3 14'),
    layers: g('<path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 13 9 5 9-5"/>'),

    // in the same style
    arrowLeft: p('M19 12H5m6-6-6 6 6 6', 2),
    arrowUp: p('M12 19V5m-6 6 6-6 6 6', 2),
    arrowDown: p('M12 5v14m-6-6 6 6 6-6', 2),
    folder: p('M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-10z'),
    shield: p('M12 3l7 3v5.5c0 4.2-2.9 7.9-7 9.5-4.1-1.6-7-5.3-7-9.5V6l7-3z'),
    bot: g('<rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 4v4M9 13v1M15 13v1"/>'),
    stop: g('<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor"/>'),
    refresh: g('<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>'),
    file: g('<path d="M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M14 3v5h5"/>'),
    alert: g('<path d="M12 4 3 19.5h18z"/><path d="M12 10v4.5M12 17.2v.1"/>'),
    external: g('<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>'),
    play: g('<path d="M8 5.5v13l11-6.5z"/>'),
    search: g('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/>'),
    branch: g('<circle cx="6" cy="5.5" r="2"/><circle cx="6" cy="18.5" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7.5v9M18 10c0 4-6 3-11 7"/>'),
    searchOff: g('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4M8.5 8.5l5 5M13.5 8.5l-5 5"/>'),
    revert: g('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
    plus: p('M12 5v14M5 12h14', 2),
    undo: p('M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11'),
    redo: p('m15 14 5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13'),
    history: g('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    cursor: p('m5 4 14 6.5-6 2-2 6L5 4z'),
    chat: p('M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z'),
    expand: p('M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4'),
    pen: p('M4 20h4L19 9a2.1 2.1 0 0 0-4-4L4 16v4zM13.5 6.5l4 4'),
    eye: g('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>'),
    eyeOff: g('<path d="M3 3l18 18"/><path d="M10.6 6A9.7 9.7 0 0 1 12 5.5C18 5.5 21.5 12 21.5 12a17 17 0 0 1-3.2 4M6.6 7.3A17 17 0 0 0 2.5 12S6 18.5 12 18.5a9.6 9.6 0 0 0 4-.9"/>'),
    sliders: g('<path d="M4 7h9m4 0h3M4 17h3m4 0h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'),
    sidepanel: g('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M14.5 4.5v15"/>'),
    popout: g('<rect x="9" y="4.5" width="11.5" height="11" rx="2.5"/><path d="M15 19.5H6.5a3 3 0 0 1-3-3V8"/>'),
    palette: g('<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.7-.8 1.7-1.6 0-.5-.2-.9-.5-1.2a1.7 1.7 0 0 1 1.2-2.9H16a5 5 0 0 0 5-5C21 6.8 17 3 12 3z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7.5" r="1"/><circle cx="14.5" cy="7.5" r="1"/>'),
    info: g('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.1"/>'),
    // layout modes
    block: g('<rect x="5" y="5" width="14" height="14" rx="2.5"/>'),
    rows: g('<rect x="4" y="4.5" width="16" height="15" rx="2.5"/><path d="M4 9.5h16M4 14.5h16"/>'),
    columns: g('<rect x="4" y="4.5" width="16" height="15" rx="2.5"/><path d="M9.3 4.5v15M14.7 4.5v15"/>'),
    grid: g('<rect x="4" y="4.5" width="16" height="15" rx="2.5"/><path d="M12 4.5v15M4 12h16"/>'),
  };

  // svgIcon('sun') -> an <svg class="svg-ico"> element
  window.svgIcon = (name, cls = '') => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'svg-ico' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = ICONS[name] || '';
    return s;
  };
})();
