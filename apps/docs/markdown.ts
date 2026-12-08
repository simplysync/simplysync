import { readFile, readdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { marked } from "marked";
import { createHighlighter, type Highlighter } from "shiki";
import {
  SITE_TITLE,
  SITE_ORIGIN,
  REPO_BLOB_BASE,
  pageByMarkdown,
} from "./site";

// Renders the shared markdown in docs/local-first/ into a small, dependency-light
// static site (dist/). The markdown files stay the single source of truth — this
// builder only themes them and rewires links for the web.

// Code blocks are dark in BOTH site themes (see --code-bg in tokens.css), so a
// single dark grammar theme is all this needs — no dual-theme CSS, no runtime
// switch. Highlighting happens here at build time: the browser gets plain
// styled spans and downloads no highlighter.
export const CODE_THEME = "github-dark";

// Languages the docs actually fence. An unlisted language renders unhighlighted
// rather than throwing, so adding a fence never breaks the build.
export const CODE_LANGS = [
  "ts",
  "tsx",
  "js",
  "swift",
  "kotlin",
  "go",
  "sh",
  "bash",
  "json",
  "jsonc",
  "sql",
  "html",
  "css",
] as const;

export const LANG_ALIASES: Record<string, string> = {
  typescript: "ts",
  javascript: "js",
  shell: "sh",
  console: "sh",
  text: "",
  txt: "",
};

export let highlighter: Highlighter | null = null;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Diagrams are SVG files beside the markdown (docs/local-first/images/), so
// GitHub renders them as ordinary images. The site INLINES them instead of
// linking: an <img> can't see the page's CSS, so it would follow the OS colour
// scheme rather than the site's own light/dark toggle. Inlining also drops the
// file's standalone <style> (the GitHub colours) and lets tokens.css colour the
// same classes. Keyed by file name, loaded once per build.
export const diagrams = new Map<string, { svg: string; desc: string }>();

export async function loadDiagrams(dir: string): Promise<void> {
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".svg"));
  } catch {
    return; // no images directory yet
  }
  for (const name of names) {
    const raw = await readFile(join(dir, name), "utf8");
    const desc = /<desc>([\s\S]*?)<\/desc>/.exec(raw)?.[1]?.trim() ?? "";
    const svg = raw
      .replace(/<\?xml[\s\S]*?\?>\s*/, "")
      .replace(/<style>[\s\S]*?<\/style>\s*/, "")
      // Size from CSS, not the file's intrinsic width, so it fits the column.
      .replace(/(<svg\b[^>]*?)\s+width="[^"]*"/, "$1")
      .replace(/(<svg\b[^>]*?)\s+height="[^"]*"/, "$1")
      .trim();
    diagrams.set(name, { svg, desc });
  }
}

// marked renders `![alt](./images/x.svg "caption")` as an <img> in its own
// paragraph. Swap that for a figure holding the inline SVG; the markdown alt
// becomes the accessible name and the optional title becomes the caption.
export function inlineDiagrams(html: string, page: string): string {
  return html.replace(
    /<p><img src="(?:\.\/)?images\/([a-z0-9-]+\.svg)" alt="([^"]*)"(?: title="([^"]*)")?\s*\/?><\/p>/g,
    (_match, name: string, alt: string, title?: string) => {
      const diagram = diagrams.get(name);
      if (!diagram) throw new Error(`${page} references missing diagram images/${name}`);
      const svg = diagram.svg.replace(
        /aria-label="[^"]*"/,
        `aria-label="${alt}"`,
      );
      const caption = title ? `\n  <figcaption>${title}</figcaption>` : "";
      return `<figure class="diagram">\n  ${svg}${caption}\n</figure>`;
    },
  );
}

// For llms-full.txt: an agent reading the raw markdown would get only the alt
// text where an ASCII diagram used to carry the whole structure. Substitute the
// SVG's <desc> — the prose version of the same picture.
export function describeDiagrams(markdown: string): string {
  return markdown.replace(
    /!\[([^\]]*)\]\((?:\.\/)?images\/([a-z0-9-]+\.svg)(?: "[^"]*")?\)/g,
    (match, alt: string, name: string) => {
      const desc = diagrams.get(name)?.desc;
      return desc ? `[Diagram: ${alt}] ${desc}` : match;
    },
  );
}

export interface TocEntry {
  readonly level: number;
  readonly id: string;
  readonly text: string;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, "") // drop inline tags
    .replace(/&[a-z]+;/g, "") // drop entities
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&");
}

/** Adds stable ids to h2/h3 headings and collects a table of contents. */
export function addHeadingAnchors(html: string): { html: string; toc: TocEntry[] } {
  const toc: TocEntry[] = [];
  const used = new Set<string>();

  const withIds = html.replace(
    /<h([23])>([\s\S]*?)<\/h\1>/g,
    (_match, levelRaw: string, inner: string) => {
      const level = Number(levelRaw);
      const text = stripTags(inner).trim();
      let id = slugify(text) || "section";
      let suffix = 1;
      while (used.has(id)) id = `${slugify(text)}-${++suffix}`;
      used.add(id);
      toc.push({ level, id, text });
      return `<h${level} id="${id}"><a class="anchor" href="#${id}" aria-label="Link to this section">#</a>${inner}</h${level}>`;
    },
  );

  return { html: withIds, toc };
}

// One search entry per page section: p = page, t = section heading, u = link,
// x = the section's plain text. Written to dist/search.json for SEARCH_SCRIPT.
export interface SearchEntry {
  readonly p: string;
  readonly t: string;
  readonly u: string;
  readonly x: string;
}

export function plainText(html: string): string {
  return stripTags(html)
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function searchEntries(page: string, out: string, html: string): SearchEntry[] {
  const entries: SearchEntry[] = [];
  let heading = page;
  let url = out;
  let text = "";
  const flush = () => {
    const x = plainText(text);
    if (x || heading !== page) entries.push({ p: page, t: heading, u: url, x });
  };
  for (const part of html.split(/(<h[123][^>]*>[\s\S]*?<\/h[123]>)/)) {
    const match = part.match(/^<h([123])(?: id="([^"]+)")?>([\s\S]*?)<\/h\1>$/);
    if (!match) {
      text += part;
      continue;
    }
    flush();
    // Drop the "#" of the heading's anchor link.
    heading = plainText(match[3].replace(/<a class="anchor"[^>]*>#<\/a>/, ""));
    url = match[2] ? `${out}#${match[2]}` : out;
    text = "";
  }
  flush();
  return entries;
}

export function rewriteHref(href: string): string {
  if (/^(https?:|mailto:|#)/.test(href)) return href;

  const [path, hash = ""] = href.split("#");
  const anchor = hash ? `#${hash}` : "";
  const cleaned = path.replace(/^\.\//, "");

  // Inter-doc links → built html pages.
  const mapped = pageByMarkdown.get(cleaned.toLowerCase());
  if (mapped) return `${mapped}${anchor}`;

  // Other repo-relative links → GitHub blob (resolved against docs/local-first).
  if (path.includes("..") || path.endsWith(".md")) {
    const resolved = posix.normalize(posix.join("docs/local-first", path));
    return `${REPO_BLOB_BASE}/${resolved}${anchor}`;
  }

  return href;
}

export function rewriteLinks(html: string): string {
  return html.replace(
    /href="([^"]+)"/g,
    (_match, href: string) => `href="${rewriteHref(href)}"`,
  );
}

export function firstHeading(markdown: string): string {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : SITE_TITLE;
}

export function canonicalUrl(out: string): string {
  const cleanPath = out === "index.html" ? "" : out.replace(/\.html$/, "");
  return `${SITE_ORIGIN}/${cleanPath}`;
}

/** Configure `marked` and build-time syntax highlighting. Call once before parsing. */
export async function initMarkdown(): Promise<void> {
  marked.setOptions({ gfm: true });

  // Highlight at build time. walkTokens stays synchronous because codeToHtml on
  // an already-created highlighter is sync; the renderer then just emits what it
  // produced, falling back to an escaped plain block for an unknown language.
  highlighter = await createHighlighter({
    themes: [CODE_THEME],
    langs: [...CODE_LANGS],
  });
  const loaded = new Set<string>(highlighter.getLoadedLanguages());
  marked.use({
    walkTokens(token) {
      if (token.type !== "code") return;
      const raw = (token.lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      const lang = LANG_ALIASES[raw] ?? raw;
      if (!lang || !loaded.has(lang) || !highlighter) return;
      (token as { highlighted?: string }).highlighted = highlighter.codeToHtml(
        token.text,
        { lang, theme: CODE_THEME },
      );
    },
    renderer: {
      code(token) {
        const highlighted = (token as { highlighted?: string }).highlighted;
        if (highlighted) return highlighted;
        return `<pre class="shiki plain"><code>${escapeHtml(token.text)}</code></pre>`;
      },
    },
  });
}
