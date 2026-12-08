import { renderCommunity } from "./community";
import { renderPersonalApps } from "./personal-apps";
import {
  here,
  SITE_TITLE,
  SITE_DESCRIPTION,
  OG_SITE_NAME,
  ORGANIZATION_URL,
  SIMPLYSYNC_CLOUD_URL,
  REPO_URL,
  REPO_BLOB_BASE,
  BRAND_MARK,
  APP_ICON_LINK,
  SEARCH_BUTTON,
  SEARCH_DIALOG,
  SEARCH_SCRIPT,
  THEME_SCRIPT,
  THEME_TOGGLE,
  MENU_TOGGLE,
  SITE_SCRIPT,
  type LangTab,
  type Page,
  CLIENT_API_TABS,
  REFERENCE_TABS,
  pages,
  NAV_GROUPS,
} from "./site";
import {
  CODE_THEME,
  highlighter,
  escapeHtml,
  type TocEntry,
  canonicalUrl,
} from "./markdown";

// The active page unfolds into its top-level sections, Evolu-style. Only h2s:
// the "On this page" rail carries the full outline on wide screens, and this is
// the only section list a phone gets, since the rail is hidden there. Links are
// same-page anchors, so a Client API variant lists its own sections even though
// the sidebar entry it highlights is the shared "Client API".
export function renderNavSections(toc: readonly TocEntry[]): string {
  const sections = toc.filter((entry) => entry.level === 2);
  if (sections.length < 2) return "";
  const links = sections
    .map(
      (entry) =>
        `<a class="nav-sub-link" data-nav-section="${entry.id}" href="#${entry.id}">${entry.text}</a>`,
    )
    .join("\n              ");
  return `
            <div class="nav-sub" role="group" aria-label="Sections on this page">
              ${links}
            </div>`;
}

export function renderNav(
  activeOut: string,
  currentOut = activeOut,
  toc: readonly TocEntry[] = [],
): string {
  // Keep the reader's language: from a Swift page, "Client API" and "API
  // reference" open their Swift variants, not the React ones.
  const lang = Math.max(
    0,
    ...[CLIENT_API_TABS, REFERENCE_TABS].map((tabs) => tabs.findIndex((tab) => tab.out === currentOut)),
  );
  const groups = NAV_GROUPS.map((group) => {
    const items = group.pages
      .map((item) => {
        const page = pages.find((candidate) => candidate.out === item);
        if (!page) return "";
        const active = page.out === activeOut ? " active" : "";
        const current = active ? ` aria-current="page"` : "";
        const sections = active ? renderNavSections(toc) : "";
        const href = page.langTabs?.[lang]?.out ?? page.out;
        return `<a class="nav-link${active}" href="${href}"${current}>${page.nav}</a>${sections}`;
      })
      .join("\n            ");
    return `<section class="nav-group">
          <p class="nav-label">${group.label}</p>
          <div class="nav-list">
            ${items}
          </div>
        </section>`;
  }).join("\n        ");

  return groups;
}

// Off-docs destinations and the theme switch, at the foot of the sidebar.
export function renderSidebarFoot(): string {
  return `<div class="sidebar-foot">
        <nav class="sidebar-links" aria-label="More">
          <a href="demo.html">Demo</a>
          <a href="apps.html">Apps</a>
          <a href="${SIMPLYSYNC_CLOUD_URL}">Cloud ↗</a>
          <a href="${REPO_URL}">Library source ↗</a>
        </nav>
        ${THEME_TOGGLE}
      </div>`;
}

// Compact page navigation above the prose switches between Client API variants.
// The active page is inert text; the others are links.
export function renderLangTabs(
  tabs: readonly LangTab[],
  activeOut: string,
): string {
  const items = tabs
    .map((tab) =>
      tab.out === activeOut
        ? `<span class="lang-tab active" aria-current="page">${tab.label}</span>`
        : `<a class="lang-tab" href="${tab.out}">${tab.label}</a>`,
    )
    .join("");
  return `<nav class="lang-tabs" aria-label="Client language">${items}</nav>`;
}

export function renderTopbar(showMenu: boolean, activePage?: "apps"): string {
  return `<header class="topbar">
    <div class="topbar-inner">
      ${showMenu ? MENU_TOGGLE : ""}
      <div class="brand-lockup">
        <a class="brand" href="index.html" aria-label="SimplySync home">${BRAND_MARK}<span class="brand-name">${SITE_TITLE}</span></a>
      </div>
      <nav class="topbar-links" aria-label="Primary">
        <a class="topbar-apps" href="apps.html"${activePage === "apps" ? ' aria-current="page"' : ""}>Apps</a>
        <a href="docs.html">Docs</a>
        <a href="demo.html">Demo</a>
        <a href="${SIMPLYSYNC_CLOUD_URL}">Cloud ↗</a>
        <a class="topbar-github" href="${REPO_URL}">Source ↗</a>
      </nav>
      ${THEME_TOGGLE}
    </div>
  </header>`;
}

export function renderFooter(extraClass = ""): string {
  const className = extraClass ? `site-footer ${extraClass}` : "site-footer";
  return `<footer class="${className}">
      <div class="footer-colophon">
        <p class="footer-statement"><strong>SimplySync</strong> is the open-source sync library for personal apps.</p>
        <div class="footer-meta">
          <span>Library licensed under MIT.</span>
          <nav class="footer-links" aria-label="Project resources">
            <a href="apps.html">Apps</a>
            <a href="${SIMPLYSYNC_CLOUD_URL}">Cloud ↗</a>
            <a href="${REPO_URL}">Library source ↗</a>
            <a href="${ORGANIZATION_URL}">GitHub organization ↗</a>
            <a href="${REPO_BLOB_BASE}/SECURITY.md">Security</a>
            <a href="llms.txt">llms.txt</a>
          </nav>
        </div>
      </div>
    </footer>`;
}

export const LANDING_DIRECTORY = [
  {
    title: "Core concepts",
    entries: [
      { out: "docs.html", title: "What & why", summary: "Decide whether the single-owner model fits." },
      { out: "architecture.html", title: "How it works", summary: "Follow local writes, clocks, encryption, and blobs." },
      { out: "sync.html", title: "Sync & relay", summary: "Inspect the HTTP protocol, quotas, and compaction." },
      { out: "sync.html#threat-model", title: "Security model", summary: "See what the relay can and cannot learn." },
    ],
  },
  {
    title: "Build & operate",
    entries: [
      { out: "guide.html", title: "Client API", summary: "Define schemas, mutations, queries, and React bindings." },
      { out: "native.html", title: "Native clients", summary: "Own the Swift and Kotlin source surfaces." },
      { out: "self-hosting.html", title: "Self-hosting", summary: "Run the relay on Cloudflare or on your own server." },
      { out: "agents.html", title: "For agents", summary: "Load the full invariant and implementation contract." },
    ],
  },
] as const;

// Pull the landing page's command block out of the README MARKDOWN, not the
// rendered HTML: the clone lines are wanted but the per-platform launch
// commands are not, and cutting highlighted HTML at a line boundary would slice
// through token markup. Cut the source, then highlight what's left.
export function extractLandingQuickstart(markdown: string): string {
  const heading = "## Quickstart: a source-owned React Native app";
  const sectionStart = markdown.indexOf(heading);
  if (sectionStart < 0) return "";
  const fenceStart = markdown.indexOf("```sh", sectionStart);
  const fenceClose =
    fenceStart >= 0 ? markdown.indexOf("```", fenceStart + 5) : -1;
  if (fenceStart < 0 || fenceClose < 0) return "";

  let command = markdown.slice(fenceStart + "```sh\n".length, fenceClose);
  const launchStart = command.indexOf("\n\n# iOS Simulator");
  if (launchStart >= 0) command = command.slice(0, launchStart);
  command = command.trimEnd();

  return highlighter
    ? highlighter.codeToHtml(command, { lang: "sh", theme: CODE_THEME })
    : `<pre class="shiki plain"><code>${escapeHtml(command)}</code></pre>`;
}

export function renderLandingDirectory(): string {
  const groups = LANDING_DIRECTORY.map((group) => {
    const entries = group.entries.map(
      (entry) => `<div class="directory-row">
          <a href="${entry.out}">${entry.title}</a>
          <span>${entry.summary}</span>
        </div>`,
    ).join("\n        ");
    return `<section class="directory-group">
        <h3>${group.title}</h3>
        ${entries}
      </section>`;
  }).join("\n      ");

  return `<nav class="landing-directory" aria-labelledby="directory-title">
    <h2 id="directory-title">Explore the docs</h2>
    <div class="directory-grid">
      ${groups}
    </div>
  </nav>`;
}

// The shared <head> block: title/description/canonical + OG/Twitter cards,
// the theme bootstrap, and the fingerprinted icon + stylesheet.
export function pageHead(options: {
  title: string;
  description: string;
  canonical: string;
  assetVersion: string;
  stylesheet?: string;
}): string {
  const stylesheet = options.stylesheet ?? `styles-${options.assetVersion}.css`;
  return `<meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>${options.title}</title>
  <meta name="description" content="${options.description}" />
  <link rel="canonical" href="${options.canonical}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="${OG_SITE_NAME}" />
  <meta property="og:title" content="${options.title}" />
  <meta property="og:description" content="${options.description}" />
  <meta property="og:url" content="${options.canonical}" />
  <meta name="twitter:card" content="summary" />
  <meta name="twitter:title" content="${options.title}" />
  <meta name="twitter:description" content="${options.description}" />
  ${THEME_SCRIPT}
  <link rel="icon" href="simplysync-mark-${options.assetVersion}.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="${stylesheet}" />`;
}

export function landingHtml(assetVersion: string, quickstart: string): string {
  const pageTitle = `${SITE_TITLE} · Private sync for personal apps`;
  const description = "Discover personal apps and build your own with SimplySync, the open-source library for offline storage and encrypted sync across devices.";
  const canonical = canonicalUrl("index.html");
  return `<!doctype html>
<html lang="en">
<head>
  ${pageHead({ title: pageTitle, description, canonical, assetVersion })}
</head>
<body class="landing-page">
  <a class="skip-link" href="#content">Skip to content</a>
  ${renderTopbar(false)}
  <main id="content" class="landing-main">
    <section class="landing-hero" aria-labelledby="landing-title">
      <header class="landing-hero-copy">
        <h1 id="landing-title">Private sync for personal apps.</h1>
        <p>SimplySync is an open-source library for apps that work offline and sync across your devices. Explore our apps for everyday life or build one of your own.</p>
        <div class="landing-actions">
          <a class="landing-primary" href="apps.html">Explore the apps</a>
          <a class="landing-secondary" href="guide.html">Build with SimplySync <span aria-hidden="true">→</span></a>
        </div>
      </header>
    </section>

    <figure class="landing-proof" aria-labelledby="proof-caption">
      <div class="flow-panel flow-device">
        <p class="flow-title">Device A · local SQLite</p>
        <table aria-label="Readable Todo row on device A">
          <thead><tr><th>id</th><th>title</th><th>done</th></tr></thead>
          <tbody><tr><td>42</td><td>Buy milk</td><td>0</td></tr></tbody>
        </table>
      </div>
      <span class="flow-connector" aria-hidden="true"></span>
      <div class="flow-panel flow-relay">
        <p class="flow-title">Relay · ciphertext only</p>
        <pre aria-label="Illustrative encrypted envelope"><code>{
  "eventId": "HLC",
  "nonce": "12-byte base64url",
  "ciphertext": "AES-GCM output"
}</code></pre>
      </div>
      <span class="flow-connector" aria-hidden="true"></span>
      <div class="flow-panel flow-device">
        <p class="flow-title">Device B · local SQLite</p>
        <table aria-label="Readable Todo row on device B">
          <thead><tr><th>id</th><th>title</th><th>done</th></tr></thead>
          <tbody><tr><td>42</td><td>Buy milk</td><td>0</td></tr></tbody>
        </table>
      </div>
      <figcaption id="proof-caption">Both devices keep readable SQLite. The relay receives routing metadata, a nonce, and ciphertext. <a href="demo.html">Try the live demo</a>.</figcaption>
    </figure>

    <section class="landing-quickstart" aria-labelledby="landing-quickstart-title">
      <header class="landing-section-head">
        <div>
          <h2 id="landing-quickstart-title">Quickstart</h2>
          <p>Clone the React Native client and the source it needs.</p>
        </div>
        <a href="docs.html#quickstart-a-source-owned-react-native-app">Continue setup <span aria-hidden="true">→</span></a>
      </header>
      ${quickstart}
    </section>

    ${renderLandingDirectory()}
  </main>
  ${renderFooter("home-footer")}
  ${SITE_SCRIPT}
</body>
</html>
`;
}

export function appsHtml(assetVersion: string): string {
  const pageTitle = `Personal apps · ${SITE_TITLE}`;
  const description =
    "Explore Simply Finance, Goalist, Simply Notes, and Simply Mail, and help choose which free personal app we build next.";
  const canonical = canonicalUrl("apps.html");
  return `<!doctype html>
<html lang="en">
<head>
  ${pageHead({ title: pageTitle, description, canonical, assetVersion })}
</head>
<body class="apps-page">
  <a class="skip-link" href="#content">Skip to content</a>
  ${renderTopbar(false, "apps")}
  <main id="content" class="apps-main">
    ${renderPersonalApps()}
    <div class="apps-next">
      ${renderCommunity(REPO_URL)}
      <section class="apps-build" aria-labelledby="build-app-title">
        <h2 id="build-app-title">Building your own app?</h2>
        <p>Simply Finance and Simply Notes use SimplySync to keep local edits in sync across devices. You can use the same open-source library in your app.</p>
        <a class="apps-link" href="guide.html">Build with SimplySync <span aria-hidden="true">→</span></a>
      </section>
    </div>
  </main>
  ${renderFooter("home-footer")}
  ${SITE_SCRIPT}
</body>
</html>
`;
}

export function notFoundHtml(assetVersion: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Page not found · ${SITE_TITLE}</title>
  <meta name="robots" content="noindex" />
  ${THEME_SCRIPT}
  <link rel="icon" href="simplysync-mark-${assetVersion}.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="styles-${assetVersion}.css" />
</head>
<body class="simple-page">
  <a class="skip-link" href="#content">Skip to content</a>
  ${renderTopbar(false)}
  <main id="content" class="simple-main">
    <h1>That page isn’t here.</h1>
    <p>Open the documentation or return to the SimplySync homepage.</p>
    <div class="simple-actions">
      <a href="docs.html">Read the docs</a>
      <a href="index.html">Return home</a>
    </div>
  </main>
  ${renderFooter("home-footer")}
  ${SITE_SCRIPT}
</body>
</html>
`;
}

export function insertAfterFirstParagraph(content: string, addition: string): string {
  if (!addition) return content;
  const paragraphEnd = content.indexOf("</p>");
  if (paragraphEnd < 0) return `${addition}${content}`;
  const split = paragraphEnd + "</p>".length;
  return `${content.slice(0, split)}${addition}${content.slice(split)}`;
}

export function renderPageNav(activeOut: string): string {
  const index = pages.findIndex((page) => page.out === activeOut);
  if (index < 0) return "";
  const previous = index > 0 ? pages[index - 1] : null;
  const next = index < pages.length - 1 ? pages[index + 1] : null;
  const previousLink = previous
    ? `<a class="page-nav-link previous" href="${previous.out}"><span class="page-nav-direction"><span aria-hidden="true">←</span> Previous</span><span class="page-nav-title">${previous.nav}</span></a>`
    : "";
  const nextLink = next
    ? `<a class="page-nav-link next" href="${next.out}"><span class="page-nav-direction">Next <span aria-hidden="true">→</span></span><span class="page-nav-title">${next.nav}</span></a>`
    : "";
  const edgeClass = previous ? (next ? "" : " only-previous") : " only-next";
  return `<nav class="page-nav${edgeClass}" aria-label="Adjacent documentation">${previousLink}${nextLink}</nav>`;
}

export function layout(options: {
  title: string;
  out: string; // built filename, used for canonical metadata
  activeOut: string; // sidebar highlight
  content: string;
  toc: TocEntry[];
  assetVersion: string;
  langTabs?: readonly LangTab[];
  langActiveOut?: string; // which language tab is active
}): string {
  const pageTitle = `${options.title} · ${SITE_TITLE} Docs`;
  const canonical = canonicalUrl(options.out);
  const langBar = options.langTabs
    ? renderLangTabs(options.langTabs, options.langActiveOut ?? options.activeOut)
    : "";
  const bodyContent = langBar
    ? insertAfterFirstParagraph(
        options.content,
        `<div class="article-tools">${langBar}</div>`,
      )
    : options.content;
  return `<!doctype html>
<html lang="en">
<head>
  ${pageHead({
    title: pageTitle,
    description: SITE_DESCRIPTION,
    canonical,
    assetVersion: options.assetVersion,
  })}
</head>
<body class="docs-page">
  <a class="skip-link" href="#content">Skip to content</a>
  <header class="docs-mobilebar">
    ${APP_ICON_LINK}
    ${MENU_TOGGLE}
  </header>
  <div class="shell">
    <aside id="docs-sidebar" class="sidebar" aria-label="Documentation sections">
      <div class="sidebar-icon">${APP_ICON_LINK}</div>
      ${SEARCH_BUTTON}
      <nav class="nav">
        ${renderNav(options.activeOut, options.out, options.toc)}
      </nav>
      ${renderSidebarFoot()}
    </aside>
    <main id="content" class="content">
      <article class="prose">
        ${bodyContent}
        ${renderPageNav(options.activeOut)}
      </article>
      ${renderFooter()}
    </main>
  </div>
  <button class="nav-scrim" type="button" aria-label="Close documentation navigation" onclick="window.ssToggleNav(false)"></button>
  ${SEARCH_DIALOG}
  ${SITE_SCRIPT}
  ${SEARCH_SCRIPT}
</body>
</html>
`;
}
