import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(here, "..", "..");
export const docsDir = join(repoRoot, "docs", "local-first");
export const distDir = join(here, "dist");
export const todoWebDir = join(repoRoot, "apps", "todolist", "web");

export const SITE_TITLE = "SimplySync";
export const SITE_ORIGIN = "https://simplysync.org";
export const SITE_DESCRIPTION =
  "Documentation for SimplySync, the app-owned, end-to-end-encrypted local-first sync engine.";
export const OG_SITE_NAME = "SimplySync";
export const ORGANIZATION_URL = "https://github.com/simplysync";
export const SIMPLYSYNC_CLOUD_URL = "https://cloud.simplysync.org/";
export const REPO_URL = `${ORGANIZATION_URL}/simplysync`;
export const REPO_BLOB_BASE = `${REPO_URL}/blob/main`;
// The mark on the Simply family's blue icon gradient, drawn in CSS (.app-icon).
export const BRAND_MARK = `<span class="app-icon app-icon-sm" aria-hidden="true"></span>`;
export const APP_ICON_LINK = `<a class="app-icon-link" href="index.html" aria-label="SimplySync home"><span class="app-icon" aria-hidden="true"></span></a>`;

export const SEARCH_BUTTON = `<button class="search-trigger" type="button" aria-haspopup="dialog" onclick="window.ssOpenSearch()"><svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.75" cy="8.75" r="5.25"/><path d="m12.75 12.75 4 4"/></svg><span>Search</span><kbd>⌘K</kbd></button>`;

// Filled by SEARCH_SCRIPT from search.json, which the build writes from the
// rendered pages, so results always match the published text.
export const SEARCH_DIALOG = `<dialog class="search-dialog" aria-label="Search the docs">
    <div class="search-field">
      <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.75" cy="8.75" r="5.25"/><path d="m12.75 12.75 4 4"/></svg>
      <input type="search" placeholder="Search the docs" autocomplete="off" spellcheck="false" aria-label="Search the docs" aria-controls="search-results" />
      <button class="search-close" type="button" onclick="this.closest('dialog').close()">esc</button>
    </div>
    <div id="search-results" class="search-results" role="listbox" aria-label="Results"></div>
  </dialog>`;

// Every section of every page is one entry; a query matches an entry when each
// word appears in its title or text. Title matches rank first. Loaded on first
// open, so pages that never search never fetch the index.
export const SEARCH_SCRIPT = `<script>(function(){
  var dialog=document.querySelector('.search-dialog');if(!dialog)return;
  var input=dialog.querySelector('input'),list=dialog.querySelector('.search-results'),index=null,loading=null,hits=[],active=0;
  function load(){if(index)return Promise.resolve(index);if(!loading)loading=fetch('search.json').then(function(r){if(!r.ok)throw new Error(String(r.status));return r.json()}).then(function(data){index=data.map(function(e){return{p:e.p,t:e.t,u:e.u,x:e.x,lt:e.t.toLowerCase(),lx:e.x.toLowerCase()}});return index}).catch(function(){loading=null;list.innerHTML='<p class="search-empty">Search could not load. Check your connection and try again.</p>';return null});return loading}
  function esc(s){return s.replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
  function mark(text,re){var out='',last=0;text.replace(re,function(m,i){out+=esc(text.slice(last,i))+'<mark>'+esc(m)+'</mark>';last=i+m.length;return m});return out+esc(text.slice(last))}
  function snippet(e,terms){var at=-1;terms.forEach(function(t){var i=e.lx.indexOf(t);if(i>=0&&(at<0||i<at))at=i});if(at<0)at=0;var start=Math.max(0,at-50);var s=e.x.slice(start,start+170);return(start>0?'…':'')+s+(start+170<e.x.length?'…':'')}
  function select(i){var items=list.querySelectorAll('.search-hit');if(!items.length)return;active=(i+items.length)%items.length;items.forEach(function(el,n){var on=n===active;el.classList.toggle('active',on);el.setAttribute('aria-selected',String(on))});items[active].scrollIntoView({block:'nearest'})}
  function run(){var q=input.value.trim().toLowerCase();if(!index)return;if(!q){list.innerHTML='';hits=[];return}
    var terms=q.split(/\\s+/).filter(Boolean);var re=new RegExp(terms.map(function(t){return t.replace(/[.*+?^$()|[\\]\\\\{}]/g,'\\\\$&')}).join('|'),'gi');
    hits=index.filter(function(e){return terms.every(function(t){return e.lt.indexOf(t)>=0||e.lx.indexOf(t)>=0})}).map(function(e,n){return{e:e,n:n,s:terms.every(function(t){return e.lt.indexOf(t)>=0})?0:1}}).sort(function(a,b){return a.s-b.s||a.n-b.n}).slice(0,30).map(function(h){return h.e});
    if(!hits.length){list.innerHTML='<p class="search-empty">No results for “'+esc(input.value.trim())+'”</p>';return}
    var html='',page='';hits.forEach(function(e){if(e.p!==page){page=e.p;html+='<p class="search-group">'+esc(page)+'</p>'}html+='<a class="search-hit" role="option" href="'+e.u+'"><span class="search-hit-title">'+mark(e.t,re)+'</span><span class="search-hit-text">'+mark(snippet(e,terms),re)+'</span></a>'});
    list.innerHTML=html;select(0)}
  window.ssOpenSearch=function(){if(window.ssToggleNav)window.ssToggleNav(false);if(!dialog.open)dialog.showModal();input.focus();input.select();load().then(run)};
  input.addEventListener('input',function(){load().then(run)});
  dialog.addEventListener('keydown',function(ev){if(ev.key==='ArrowDown'){ev.preventDefault();select(active+1)}else if(ev.key==='ArrowUp'){ev.preventDefault();select(active-1)}else if(ev.key==='Enter'&&hits[active]){ev.preventDefault();dialog.close();location.href=hits[active].u}});
  dialog.addEventListener('click',function(ev){if(ev.target===dialog||(ev.target.closest&&ev.target.closest('.search-hit')))dialog.close()});
  document.addEventListener('keydown',function(ev){var typing=/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement&&document.activeElement.tagName||'');if((ev.key==='k'||ev.key==='K')&&(ev.metaKey||ev.ctrlKey)){ev.preventDefault();window.ssOpenSearch()}else if(ev.key==='/'&&!typing&&!dialog.open){ev.preventDefault();window.ssOpenSearch()}});
})();</script>`;

// Sets data-theme before first paint to avoid a flash: stored choice wins,
// otherwise follow the OS preference.
export const THEME_SCRIPT = `<script>(function(){try{var t=localStorage.getItem("ss-theme");if(t!=="light"&&t!=="dark"){t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}document.documentElement.setAttribute("data-theme",t);}catch(e){}})();</script>`;

// Toggle: flip data-theme on <html> and persist. Inline so it works on the
// static pages with no bundle.
export const THEME_TOGGLE = `<button class="theme-toggle" type="button" aria-label="Switch colour theme" onclick="window.ssToggleTheme(this)"><svg class="t-sun" aria-hidden="true" viewBox="0 0 20 20"><circle cx="10" cy="10" r="3.25"/><path d="M10 1.75v2M10 16.25v2M1.75 10h2M16.25 10h2M4.17 4.17l1.42 1.42M14.41 14.41l1.42 1.42M15.83 4.17l-1.42 1.42M5.59 14.41l-1.42 1.42"/></svg><svg class="t-moon" aria-hidden="true" viewBox="0 0 20 20"><path d="M16.45 12.64A7 7 0 0 1 7.36 3.55a7 7 0 1 0 9.09 9.09Z"/></svg></button>`;

export const MENU_TOGGLE = `<button class="menu-toggle" type="button" aria-label="Open documentation navigation" aria-controls="docs-sidebar" aria-expanded="false" onclick="window.ssToggleNav()"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M3 5.5h14M3 10h14M3 14.5h14"/></svg></button>`;

// Progressive enhancement only: the pages remain fully navigable without it.
// The script manages the mobile drawer, theme label, and a light scrollspy for
// the on-this-page rail while keeping the static build dependency-free.
export const SITE_SCRIPT = `<script>(function(){
  var root=document.documentElement,body=document.body,menu=document.querySelector('.menu-toggle');
  window.ssToggleTheme=function(button){var next=root.getAttribute('data-theme')==='dark'?'light':'dark';root.setAttribute('data-theme',next);button.setAttribute('aria-label','Switch to '+(next==='dark'?'light':'dark')+' theme');try{localStorage.setItem('ss-theme',next)}catch(e){}};
  window.ssToggleNav=function(force){var open=typeof force==='boolean'?force:!body.classList.contains('nav-open');body.classList.toggle('nav-open',open);root.classList.toggle('nav-open',open);if(menu){menu.setAttribute('aria-expanded',String(open));menu.setAttribute('aria-label',open?'Close documentation navigation':'Open documentation navigation');}};
  var themeButton=document.querySelector('.theme-toggle');if(themeButton){themeButton.setAttribute('aria-label','Switch to '+(root.getAttribute('data-theme')==='dark'?'light':'dark')+' theme');}
  document.addEventListener('keydown',function(event){if(event.key==='Escape')window.ssToggleNav(false)});
  document.addEventListener('click',function(event){var target=event.target;if(target&&target.closest&&target.closest('.nav-sub-link'))window.ssToggleNav(false)});
  var subs=Array.prototype.slice.call(document.querySelectorAll('.nav-sub-link'));
  if('IntersectionObserver' in window&&subs.length){var setCurrent=function(id){subs.forEach(function(link){var on=link.getAttribute('data-nav-section')===id;link.classList.toggle('current',on);if(on)link.setAttribute('aria-current','location');else link.removeAttribute('aria-current')})};var observer=new IntersectionObserver(function(entries){entries.forEach(function(entry){if(entry.isIntersecting)setCurrent(entry.target.id)})},{rootMargin:'-18% 0px -68% 0px'});subs.forEach(function(link){var heading=document.getElementById(link.getAttribute('data-nav-section'));if(heading)observer.observe(heading)});setCurrent(subs[0].getAttribute('data-nav-section'));}
})();</script>`;

export interface LangTab {
  readonly label: string; // tab label (React / Swift / Kotlin)
  readonly out: string; // page the tab links to
}

export interface Page {
  readonly src: string; // file in docsDir
  readonly out: string; // file in dist
  readonly nav: string; // sidebar label
  // A language switcher rendered above the prose (Client API variants share one).
  readonly langTabs?: readonly LangTab[];
  // Which sidebar entry to highlight; defaults to `out`. Variant pages point at
  // their primary so the single sidebar entry stays active across the tabs.
  readonly navActive?: string;
}

// The Client API page ships in three language variants. Only the React one sits
// in the numbered sidebar; all three render this switcher and link to each other.
export const CLIENT_API_TABS: readonly LangTab[] = [
  { label: "React", out: "guide.html" },
  { label: "Swift", out: "guide-swift.html" },
  { label: "Kotlin", out: "guide-kotlin.html" },
];

// The API reference ships in the same three languages, in the same tab order.
export const REFERENCE_TABS: readonly LangTab[] = [
  { label: "React", out: "reference.html" },
  { label: "Swift", out: "reference-swift.html" },
  { label: "Kotlin", out: "reference-kotlin.html" },
];

export const pages: readonly Page[] = [
  { src: "README.md", out: "docs.html", nav: "What & why" },
  { src: "guide.md", out: "guide.html", nav: "Client API", langTabs: CLIENT_API_TABS },
  { src: "schema.md", out: "schema.html", nav: "Schema evolution" },
  { src: "architecture.md", out: "architecture.html", nav: "How it works" },
  { src: "sync.md", out: "sync.html", nav: "Sync & relay" },
  { src: "native.md", out: "native.html", nav: "Native clients" },
  { src: "icloud.md", out: "icloud.html", nav: "iCloud sync" },
  { src: "self-hosting.md", out: "self-hosting.html", nav: "Self-hosting" },
  { src: "reference.md", out: "reference.html", nav: "API reference", langTabs: REFERENCE_TABS },
  { src: "pitfalls.md", out: "pitfalls.html", nav: "Common pitfalls" },
  { src: "agents.md", out: "agents.html", nav: "For agents" },
];

// Language variants of the Client API and API reference: built and cross-linked
// via the switcher, but not given their own sidebar slot — they highlight the
// React page's entry.
export const variantPages: readonly Page[] = [
  { src: "guide.swift.md", out: "guide-swift.html", nav: "Client API", langTabs: CLIENT_API_TABS, navActive: "guide.html" },
  { src: "guide.kotlin.md", out: "guide-kotlin.html", nav: "Client API", langTabs: CLIENT_API_TABS, navActive: "guide.html" },
  { src: "reference.swift.md", out: "reference-swift.html", nav: "API reference", langTabs: REFERENCE_TABS, navActive: "reference.html" },
  { src: "reference.kotlin.md", out: "reference-kotlin.html", nav: "API reference", langTabs: REFERENCE_TABS, navActive: "reference.html" },
];

// Every page that gets rendered (sidebar pages + the hidden language variants).
export const allPages: readonly Page[] = [...pages, ...variantPages];

// Sidebar groups, by each page's built filename.
export const NAV_GROUPS: readonly { label: string; pages: readonly string[] }[] = [
  { label: "Start", pages: ["docs.html", "guide.html", "schema.html", "architecture.html"] },
  { label: "Operate", pages: ["sync.html", "native.html", "icloud.html", "self-hosting.html"] },
  {
    label: "Reference",
    pages: ["reference.html", "pitfalls.html", "agents.html"],
  },
];

// Map a source markdown basename to its built page (for inter-doc links).
export const pageByMarkdown = new Map(
  allPages.map((page) => [page.src.toLowerCase(), page.out]),
);
