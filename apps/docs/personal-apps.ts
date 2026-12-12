interface PersonalApp {
  name: string;
  icon: string;
  availability: string;
  description: string;
  link?: { label: string; href: string };
}

const apps: PersonalApp[] = [
  {
    name: "Simply Finance",
    icon: "finance",
    availability: "Free on iPhone, iPad and Android",
    description: "Record your spending and see what’s left in each budget, even when you’re offline.",
    link: { label: "Get Simply Finance", href: "https://simplyfinance.app/" },
  },
  {
    name: "Goalist",
    icon: "goalist",
    availability: "Free, installable web app (PWA)",
    description: "Choose one goal, break it into small actions, and see what to do today.",
    link: { label: "Open Goalist", href: "https://web.goalist.app/" },
  },
  {
    name: "Simply Notes",
    icon: "notes",
    availability: "Free public beta for iPhone and iPad",
    description: "Capture a thought offline and find it again with search. Turn on encrypted sync to carry your notes between devices.",
    link: { label: "Join the TestFlight beta", href: "https://testflight.apple.com/join/rRrgnB56" },
  },
  {
    name: "Simply Mail",
    icon: "mail",
    availability: "In development for iOS and macOS",
    description: "A unified inbox for Gmail, Outlook, and mailboxes you host with Agentic Inbox.",
  },
];

export function renderPersonalApps(): string {
  const entries = apps.map(({ name, icon, availability, description, link }) => `
      <article class="apps-entry">
        <img class="apps-icon" src="app-icons/${icon}.webp" width="64" height="64" alt="" />
        <header class="apps-name">
          <h2>${name}</h2>
          <p>${availability}</p>
        </header>
        <p class="apps-description">${description}</p>
        ${link ? `<a class="apps-link" href="${link.href}">${link.label} <span aria-hidden="true">↗</span></a>` : ""}
      </article>`).join("");

  return `<header class="apps-intro">
      <h1>Personal apps</h1>
      <div>
        <p>We’re building free apps for the things you do every day. We plan to publish the source for each one so you can make it your own.</p>
        <a href="#ideas">Help choose the next app <span aria-hidden="true">↓</span></a>
      </div>
    </header>
    <section class="apps-list" aria-label="App directory">${entries}
    </section>`;
}

// Only apps with a destination belong in the interactive homepage preview.
export function renderAppTour(): string {
  const items = apps.flatMap(({ name, icon, description, link }, index) => {
    if (!link) return [];
    return [`<div class="tour-option">
      <input type="radio" name="featured-app" id="pick-${icon}" ${index === 0 ? "checked" : ""} />
      <label for="pick-${icon}">
        <img src="app-icons/${icon}.webp" width="42" height="42" alt="" />
        ${name}<span aria-hidden="true">→</span>
      </label>
      <p>${description}</p>
      <div class="tour-art">
        <img src="app-icons/${icon}.webp" width="192" height="192" alt="" />
        <a class="apps-link" href="${link.href}">${link.label} ↗</a>
      </div>
    </div>`];
  });
  return `<section id="apps" class="app-tour" aria-labelledby="tour-title">
    <h2 id="tour-title">Apps built with SimplySync</h2>
    <div class="tour-options" role="radiogroup" aria-labelledby="tour-title">
      ${items.join("")}
      <a class="apps-link" href="apps.html">All personal apps →</a>
    </div>
  </section>`;
}
