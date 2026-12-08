import {
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { marked } from "marked";
import {
  here,
  docsDir,
  distDir,
  todoWebDir,
  SITE_TITLE,
  SITE_ORIGIN,
  SIMPLYSYNC_CLOUD_URL,
  BRAND_MARK,
  THEME_TOGGLE,
  SITE_SCRIPT,
  pages,
  allPages,
} from "./site";
import {
  diagrams,
  loadDiagrams,
  inlineDiagrams,
  describeDiagrams,
  addHeadingAnchors,
  type SearchEntry,
  rewriteLinks,
  firstHeading,
  canonicalUrl,
  initMarkdown,
  searchEntries,
} from "./markdown";
import {
  extractLandingQuickstart,
  pageHead,
  landingHtml,
  appsHtml,
  notFoundHtml,
  layout,
} from "./templates";

// The agent-readable views of these same docs (llmstxt.org): llms.txt is the
// index a crawler reads first, llms-full.txt the whole corpus in one fetch so an
// agent needs no crawl at all. Generated from the markdown, so they can't drift.
// The order is deliberate — the contract an agent must not violate comes first.
const LLMS_ORDER: readonly string[] = [
  "agents.md",
  "README.md",
  "guide.md",
  "schema.md",
  "architecture.md",
  "sync.md",
  "native.md",
  "icloud.md",
  "self-hosting.md",
  "guide.swift.md",
  "guide.kotlin.md",
  "reference.md",
  "reference.swift.md",
  "reference.kotlin.md",
  "pitfalls.md",
];

function llmsIndex(): string {
  const entries = LLMS_ORDER.map((src) => {
    const page = allPages.find((p) => p.src === src);
    if (!page) return null;
    // The three Client API variants share one nav label, so qualify them by
    // language — an index of three identical entries is useless to a crawler.
    const tab = page.langTabs?.find((t) => t.out === page.out);
    const label = tab ? `${page.nav} (${tab.label})` : page.nav;
    return `- [${label}](${page.out})`;
  })
    .filter(Boolean)
    .join("\n");
  return `# SimplySync

> App-owned, end-to-end-encrypted, local-first sync: apps write to a local
> SQLite database first and sync opportunistically through a relay that only
> ever sees ciphertext. The TypeScript, Kotlin, and Swift clients share one
> wire contract with both source-owned relays: Go + SQLite, or Cloudflare
> Workers.

For single-user apps across a person's own devices — notes, journals, personal
finance, health trackers, local AI chat. Not for live multi-user collaboration,
teams and sharing, or server-side reads of user data: conflicts resolve
row-level last-write-wins, and the relay cannot decrypt anything.

Start with "For agents" — it is the dense contract for writing correct app code.
Fetch llms-full.txt for every page below in a single request.

## Docs
${entries}
- [Everything, concatenated](llms-full.txt)
`;
}

function demoHtml(assetVersion: string, scriptName: string): string {
  const pageTitle = `Demo · ${SITE_TITLE}`;
  const description =
    "Run the SimplySync local-first, end-to-end-encrypted engine in your browser.";
  const canonical = canonicalUrl("demo.html");
  return `<!doctype html>
<html lang="en">
<head>
  ${pageHead({
    title: pageTitle,
    description,
    canonical,
    assetVersion,
    stylesheet: `demo-${assetVersion}.css`,
  })}
</head>
<body>
  <div class="pg-topnav">
    <div class="pg-brand-lockup">
      <a class="pg-back" href="index.html" aria-label="SimplySync home">${BRAND_MARK}<span>SimplySync</span></a>
    </div>
    <div class="pg-topnav-actions">
      <a class="pg-cloud-link" href="${SIMPLYSYNC_CLOUD_URL}">Cloud ↗</a>
      ${THEME_TOGGLE}
    </div>
  </div>
  <div id="app" data-disposable-relay></div>
  <script type="module" src="${scriptName}"></script>
  ${SITE_SCRIPT}
</body>
</html>
`;
}

// Bundles the React demo SPA into dist/ with Bun's bundler (no extra toolchain),
// copies sql.js's wasm next to it, and emits the host HTML. The TodoList web app
// lives with the other clients under apps/todolist/web.
async function buildDemo(
  assetVersion: string,
  versionedDemoCss: string,
): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(todoWebDir, "main.tsx")],
    outdir: distDir,
    target: "browser",
    minify: true,
    sourcemap: "none",
    naming: { entry: "demo-[hash].[ext]" },
    // React (and other libs) branch on this; browsers have no `process`.
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Demo bundle failed.");
  }
  const scriptName = basename(result.outputs[0]?.path ?? "");
  if (!scriptName) throw new Error("Demo bundle emitted no entrypoint.");

  // sql.js fetches its wasm at runtime via locateFile(() => "sql-wasm.wasm").
  await copyFile(
    Bun.resolveSync("sql.js/dist/sql-wasm.wasm", here),
    join(distDir, "sql-wasm.wasm"),
  );
  await writeFile(
    join(distDir, `demo-${assetVersion}.css`),
    versionedDemoCss,
    "utf8",
  );
  // Canonical aliases keep old links useful; current HTML always references
  // fingerprinted assets so a redeploy cannot mix an old bundle with new UI.
  await copyFile(join(todoWebDir, "styles.css"), join(distDir, "demo.css"));
  await copyFile(join(distDir, scriptName), join(distDir, "demo.js"));
  await writeFile(
    join(distDir, "demo.html"),
    demoHtml(assetVersion, scriptName),
    "utf8",
  );
  console.log(
    `  apps/todolist/web → dist/${scriptName}, demo-${assetVersion}.css, demo.html (+ aliases, wasm)`,
  );
}

async function build(): Promise<void> {
  const markdownFiles = (await readdir(docsDir))
    .filter((file) => file.endsWith(".md"))
    .sort();
  const renderedFiles = new Set(allPages.map((page) => page.src));
  const indexedFiles = new Set(LLMS_ORDER);
  const notRendered = markdownFiles.filter((file) => !renderedFiles.has(file));
  const notIndexed = markdownFiles.filter((file) => !indexedFiles.has(file));
  const unknownIndexed = LLMS_ORDER.filter(
    (file) => !renderedFiles.has(file),
  );
  if (
    notRendered.length > 0 ||
    notIndexed.length > 0 ||
    unknownIndexed.length > 0
  ) {
    throw new Error(
      [
        notRendered.length > 0
          ? `docs missing from the site: ${notRendered.join(", ")}`
          : "",
        notIndexed.length > 0
          ? `docs missing from llms-full.txt: ${notIndexed.join(", ")}`
          : "",
        unknownIndexed.length > 0
          ? `unknown docs in LLMS_ORDER: ${unknownIndexed.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }

  await rm(distDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });

  const tokenCss = await readFile(join(here, "tokens.css"), "utf8");
  const docsCss = await readFile(join(here, "styles.css"), "utf8");
  const demoCss = await readFile(join(todoWebDir, "styles.css"), "utf8");
  const brandMark = await readFile(join(here, "simplysync-mark.svg"), "utf8");
  const assetVersion = createHash("sha256")
    .update(tokenCss)
    .update(docsCss)
    .update(demoCss)
    .update(brandMark)
    .digest("hex")
    .slice(0, 12);
  const versionedTokenName = `tokens-${assetVersion}.css`;
  const versionedMarkName = `simplysync-mark-${assetVersion}.svg`;
  const versionCss = (css: string): string =>
    css
      .replace('@import "tokens.css";', `@import "${versionedTokenName}";`)
      .replaceAll(
        'url("simplysync-mark.svg")',
        `url("${versionedMarkName}")`,
      );
  const versionedDocsCss = versionCss(docsCss);
  const versionedDemoCss = versionCss(demoCss);

  await initMarkdown();

  const sources = new Map<string, string>();
  const search: SearchEntry[] = [];
  let landingQuickstart = "";

  await loadDiagrams(join(docsDir, "images"));
  // Also ship the files themselves, so a direct link to one still resolves.
  if (diagrams.size > 0) {
    await mkdir(join(distDir, "images"), { recursive: true });
    for (const name of diagrams.keys()) {
      await copyFile(join(docsDir, "images", name), join(distDir, "images", name));
    }
  }

  for (const page of allPages) {
    const markdown = await readFile(join(docsDir, page.src), "utf8");
    sources.set(page.src, describeDiagrams(markdown));
    const rendered = inlineDiagrams(await marked.parse(markdown), page.src);
    const { html: withAnchors, toc } = addHeadingAnchors(rendered);
    const content = rewriteLinks(withAnchors);
    // Language variants share a title, so name the language in their results.
    const variant = page.langTabs?.find((tab) => tab.out === page.out);
    const heading = firstHeading(markdown);
    const searchTitle = page.navActive && variant && !heading.includes(variant.label)
      ? `${heading} (${variant.label})`
      : heading;
    search.push(...searchEntries(searchTitle, page.out, content));
    if (page.src === "README.md") {
      landingQuickstart = extractLandingQuickstart(markdown);
    }
    const html = layout({
      title: firstHeading(markdown),
      out: page.out,
      activeOut: page.navActive ?? page.out, // sidebar highlight
      langTabs: page.langTabs,
      langActiveOut: page.out, // active tab is this page
      content,
      toc,
      assetVersion,
    });
    await writeFile(join(distDir, page.out), html, "utf8");
    console.log(`  ${page.src} → dist/${page.out}`);
  }

  await writeFile(join(distDir, "search.json"), JSON.stringify(search), "utf8");
  console.log(`  ${search.length} sections → dist/search.json`);

  if (!landingQuickstart) {
    throw new Error("README.md is missing the landing-page Quickstart command.");
  }
  await writeFile(
    join(distDir, "index.html"),
    landingHtml(assetVersion, landingQuickstart),
    "utf8",
  );
  console.log("  dedicated landing page → dist/index.html");
  await cp(join(here, "app-icons"), join(distDir, "app-icons"), { recursive: true });
  await writeFile(join(distDir, "apps.html"), appsHtml(assetVersion), "utf8");
  // Pages applies these redirects before serving assets. Also keep an HTML
  // fallback for static hosts that do not process _redirects.
  await writeFile(
    join(distDir, "_redirects"),
    "/showcase /apps 301\n/showcase.html /apps 301\n",
    "utf8",
  );
  await writeFile(
    join(distDir, "showcase.html"),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Personal apps · ${SITE_TITLE}</title>
  <link rel="canonical" href="${canonicalUrl("apps.html")}" />
  <meta http-equiv="refresh" content="0; url=apps.html" />
</head>
<body><a href="apps.html">Explore the apps</a></body>
</html>
`,
    "utf8",
  );
  console.log("  personal apps → dist/apps.html");

  // styles.css and demo.css both @import this shared token layer.
  await writeFile(
    join(distDir, "tokens.css"),
    tokenCss,
    "utf8",
  );
  await writeFile(join(distDir, versionedTokenName), versionCss(tokenCss), "utf8");
  await writeFile(
    join(distDir, "styles.css"),
    docsCss,
    "utf8",
  );
  await writeFile(
    join(distDir, `styles-${assetVersion}.css`),
    versionedDocsCss,
    "utf8",
  );
  await writeFile(join(distDir, "simplysync-mark.svg"), brandMark, "utf8");
  await writeFile(join(distDir, versionedMarkName), brandMark, "utf8");
  // SPA-style hosts (and GitHub Pages) need a real terminal page, not a copy of
  // either the product landing page or a documentation article.
  await writeFile(
    join(distDir, "404.html"),
    notFoundHtml(assetVersion),
    "utf8",
  );

  await writeFile(join(distDir, "llms.txt"), llmsIndex(), "utf8");
  const corpus = LLMS_ORDER.map((src) => sources.get(src))
    .filter((markdown): markdown is string => Boolean(markdown))
    .join("\n\n---\n\n");
  await writeFile(join(distDir, "llms-full.txt"), corpus, "utf8");
  const sitemapEntries = [
    "index.html",
    "apps.html",
    ...allPages.map((page) => page.out),
    "demo.html",
  ]
    .map((out) => `  <url><loc>${canonicalUrl(out)}</loc></url>`)
    .join("\n");
  await writeFile(
    join(distDir, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemapEntries}\n</urlset>\n`,
    "utf8",
  );
  await writeFile(
    join(distDir, "robots.txt"),
    `User-agent: *\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`,
    "utf8",
  );
  console.log("  docs/local-first/*.md → dist/llms{,-full}.txt");

  await buildDemo(assetVersion, versionedDemoCss);

  console.log(`\nBuilt landing + apps + ${allPages.length} docs pages + demo → ${distDir}`);
}

await build();
