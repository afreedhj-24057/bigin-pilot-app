// Which Bigin Studio project is the page in the tab from?
//
// A BiginClient page that runs from a project's dev server loads its code from that server: the Lyte server of the
// project, on a port of its own (3000-3005). Bigin Studio reports each running project's server (hosts and port).
// So a page belongs to the project whose server host:port shows up among the origins the page loads from
// (its own origin and its scripts'). Only a running dev server can be matched; otherwise the answer is "unknown".
(function () {
  const LOCAL = (hostname) => hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localzoho.com');

  // Runs inside the page (chrome.scripting.executeScript): its own origin and the origins of its scripts.
  function collectOrigins() {
    const seen = new Set([location.origin]);
    const add = (value) => { try { const url = new URL(value, location.href); if (/^https?:$/.test(url.protocol) && /\.m?js$/.test(url.pathname)) seen.add(url.origin); } catch { /* not a URL */ } };
    for (const script of document.scripts) if (script.src) add(script.src);
    for (const entry of performance.getEntriesByType('resource')) add(entry.name);
    return [...seen].slice(0, 50);
  }

  // `project` is one entry of the launcher's `suggest`: { liveServerRunning, livePort, liveHosts }.
  function matches(project, origins) {
    if (!project?.liveServerRunning || !Array.isArray(origins)) return false;
    return origins.some((origin) => {
      let url;
      try { url = new URL(origin); } catch { return false; }
      if ((project.liveHosts || []).includes(url.host)) return true;
      return Boolean(project.livePort) && url.port === String(project.livePort) && LOCAL(url.hostname);
    });
  }

  // The projects (from `suggest`) that the page loading from `origins` belongs to; [] when it cannot be told.
  function pageProjects(projects, origins) {
    return (projects || []).filter((project) => matches(project, origins));
  }

  window.PageMatch = { collectOrigins, matches, pageProjects };
})();
