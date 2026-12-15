import { expect, test } from "bun:test";

function output(name: string): Promise<string> {
  return Bun.file(new URL(`../dist/${name}`, import.meta.url)).text();
}

test("old directory links resolve to the single indexed apps page", async () => {
  const [directory, redirects, legacy, sitemap] = await Promise.all([
    output("apps.html"), output("_redirects"), output("showcase.html"), output("sitemap.xml"),
  ]);
  expect(redirects.split("\n")).toContain("/showcase /apps 301");
  expect(redirects.split("\n")).toContain("/showcase.html /apps 301");
  expect(legacy).toContain('href="apps.html"');
  expect(directory).toContain('<link rel="canonical" href="https://simplysync.org/apps"');
  expect(sitemap).toContain("<loc>https://simplysync.org/apps</loc>");
  expect(sitemap).not.toContain("/showcase");
});

test("new ideas are discoverable in the same repository and ranked by thumbs-up votes", async () => {
  const directory = await output("apps.html");
  const links = Array.from(directory.matchAll(/href="(https:\/\/github\.com\/[^"]+\/issues[^"]*)"/g),
    ([, href]) => new URL(href!.replaceAll("&amp;", "&")));
  const submit = links.find(url => url.pathname.endsWith("/issues/new"))!;
  const board = links.find(url => url.pathname.endsWith("/issues"))!;
  expect(submit.pathname).toBe(board.pathname + "/new");
  const prefix = submit.searchParams.get("title")!.replace(/:\s*$/, "");
  expect(prefix).toBeTruthy();
  expect(submit.searchParams.get("body")).toBeTruthy();
  const query = board.searchParams.get("q");
  expect(query).toContain(`in:title "${prefix}"`);
  expect(query).toContain("sort:reactions-+1-desc");
});

test("homepage app tour keeps a path to the directory and the build guide", async () => {
  const home = await output("index.html");
  expect(home).toContain('class="landing-primary" href="#apps"');
  expect(home).toContain('id="apps"');
  expect(home).toContain('href="apps.html">All personal apps');
  expect(home).toContain('class="landing-secondary" href="guide.html"');
  expect(home.match(/name="featured-app"[^>]* checked/g)).toHaveLength(1);
  expect(home).toContain('href="https://simplyfinance.app/"');
});

test("landing, docs, demo and error pages ship the small favicon and matching mark", async () => {
  const mark = await output("simplysync-mark.svg");
  for (const page of ["index.html", "apps.html", "docs.html", "demo.html", "404.html"]) {
    const html = await output(page);
    const version = html.match(/rel="icon" href="simplysync-favicon-([a-f0-9]+)\.svg"/)?.[1];
    expect(version).toBeDefined();
    expect(await output(`simplysync-favicon-${version}.svg`)).toContain('viewBox="0 0 16 16"');
    expect(await output(`tokens-${version}.css`)).toContain(`simplysync-mark-${version}.svg`);
    expect(await output(`simplysync-mark-${version}.svg`)).toBe(mark);
  }
});
