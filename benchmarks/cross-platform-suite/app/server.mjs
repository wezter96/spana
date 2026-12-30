// Realistic multi-route benchmark application inspired by SökHem, Lingo, Collie, and Panorama.
// Serves a primary app server (port) + cross-origin iframe embed server (port + 1).
import http from "node:http";

const LISTINGS = Array.from({ length: 40 }, (_, i) => {
  const cities = ["Stockholm", "Göteborg", "Malmö", "Uppsala"];
  const areas = [
    ["Södermalm", "Vasastan", "Östermalm", "Kungsholmen"],
    ["Linnéstaden", "Majorna", "Haga", "Johanneberg"],
    ["Västra Hamnen", "Möllevången", "Slottsstaden", "Limhamn"],
    ["Luthagen", "Fålhagen", "Kungsängen", "Centrum"],
  ];
  const types = ["Lägenhet", "Villa", "Radhus"];
  const cityIdx = i % cities.length;
  const areaList = areas[cityIdx];
  const area = areaList[Math.floor(i / cities.length) % areaList.length];
  const rooms = (i % 5) + 1;
  const sqm = 32 + rooms * 21 + (i % 7) * 3;
  const price = 2_100_000 + rooms * 1_150_000 + (i % 6) * 275_000;
  return {
    id: `home-${i + 1}`,
    title: `${area} ${rooms} rok #${i + 1}`,
    city: cities[cityIdx],
    area,
    type: types[i % types.length],
    rooms,
    sqm,
    price,
    fee: 2400 + rooms * 650,
  };
});

const ARTICLES = [
  {
    id: "a1",
    slug: "bolan-guide",
    title: "Bolåneguide 2026",
    summary: "Räntor, amorteringskrav och kalkyl.",
  },
  {
    id: "a2",
    slug: "budgivning",
    title: "Så fungerar budgivning",
    summary: "Strategier och regler vid bostadsköp.",
  },
  {
    id: "a3",
    slug: "besiktning",
    title: "Checklista inför besiktning",
    summary: "Vad du alltid ska kontrollera på visning.",
  },
  {
    id: "a4",
    slug: "brf-ekonomi",
    title: "Analysera BRF-ekonomi",
    summary: "Skuldsättning per kvadratmeter och underhållsplan.",
  },
];

// Realistic ~220 KB app runtime filler so JS parse/compile costs reflect a real SPA bundle.
const BUNDLE_FILLER = Array.from(
  { length: 900 },
  (_, i) =>
    `function __m${i}(v){let h=${(i * 31) % 997};for(let k=0;k<v.length;k++)h=(h*33+v.charCodeAt(k))|0;return (h>>>0).toString(36)+"${"a".repeat(120)}";}`,
).join("\n");

function buildAppScript(embedOrigin) {
  return `${BUNDLE_FILLER}
(() => {
  const EMBED_ORIGIN = ${JSON.stringify(embedOrigin)};
  const LISTINGS = ${JSON.stringify(LISTINGS)};
  const ARTICLES = ${JSON.stringify(ARTICLES)};
  const DICT = {
    sv: {
      heroTitle: "Hitta ditt nästa hem",
      navHome: "Hem",
      navListings: "Bostäder",
      navKnowledge: "Kunskapsbank",
      navWorkspace: "Arbetsyta",
      navWizard: "Ansökan",
      navAsync: "Live",
      navEmbed: "Kalkylator",
      navSettings: "Inställningar",
      navLogin: "Logga in",
      navDashboard: "Översikt",
    },
    en: {
      heroTitle: "Find your next home",
      navHome: "Home",
      navListings: "Listings",
      navKnowledge: "Knowledge",
      navWorkspace: "Workspace",
      navWizard: "Apply",
      navAsync: "Live",
      navEmbed: "Calculator",
      navSettings: "Settings",
      navLogin: "Sign in",
      navDashboard: "Dashboard",
    },
  };

  let state = createInitialState();
  function createInitialState() {
    let savedLocale = "sv";
    let savedTheme = "light";
    let favs = [];
    let cards = [
      { id: "c1", title: "Verify mortgage pre-approval", status: "active" },
      { id: "c2", title: "Book viewing on Södermalm", status: "active" },
      { id: "c3", title: "Review BRF annual report", status: "done" },
    ];
    try {
      savedLocale = localStorage.getItem("sh_locale") || "sv";
      savedTheme = localStorage.getItem("sh_theme") || "light";
      favs = JSON.parse(localStorage.getItem("sh_favs") || "[]");
      const storedCards = localStorage.getItem("sh_cards");
      if (storedCards) cards = JSON.parse(storedCards);
    } catch {}
    return {
      locale: savedLocale,
      theme: savedTheme,
      favs,
      cards,
      cardFilter: "all",
      query: "",
      minRooms: 0,
      maxPrice: 12_000_000,
      type: "all",
      sort: "default",
      selectedListing: null,
      articleQuery: "",
      selectedArticle: null,
      wizardStep: 1,
      wizardData: { name: "", email: "", income: "", note: "", terms: false, tier: "standard" },
      wizardResult: null,
      wizardResetOnce: false,
      modalOpen: false,
      modalChecked: false,
      modalSaved: false,
      panelOpen: false,
      panelConfirmed: false,
      sseCount: 0,
      sseLast: "",
      billingPeriod: "monthly",
      settingsTab: "account",
      faqOpen: false,
      mobileMenuOpen: false,
      toast: "",
      prefs: { emailAlerts: true, smsAlerts: false },
      previewPreset: "desktop",
      shareStatus: "",
      tableAsc: true,
      editingCardId: null,
      deleteTargetId: null,
      stats: null,
      typeahead: "",
      selectedCity: "",
    };
  }

  let activeEventSource = null;
  function closeSse() {
    if (activeEventSource) {
      try { activeEventSource.close(); } catch {}
      activeEventSource = null;
    }
  }

  function isAuthed() {
    return document.cookie.includes("sh_sid=") || Boolean(localStorage.getItem("sh_user"));
  }

  function showToast(msg) {
    state.toast = msg;
    const el = document.querySelector('[data-testid="toast"]');
    if (el) {
      el.textContent = msg;
      el.style.display = msg ? "block" : "none";
    }
  }

  function navigate(path, replace = false) {
    closeSse();
    if (replace) history.replaceState(null, "", path);
    else history.pushState(null, "", path);
    render();
  }

  window.addEventListener("popstate", () => {
    closeSse();
    render();
  });

  // Opt-in hydrated soft-reset hook for Spana contextIsolation: "hydrated"
  window.__spanaReset = () => {
    closeSse();
    try { localStorage.clear(); sessionStorage.clear(); } catch {}
    state = createInitialState();
    document.documentElement.dataset.theme = "light";
    history.replaceState(null, "", "/");
    render();
  };

  function renderNav() {
    const t = DICT[state.locale] || DICT.sv;
    const authed = isAuthed();
    return \`
      <a href="#main-content" data-testid="skip-link" class="skip-link">Skip to content</a>
      <header class="topbar">
        <a href="/" data-testid="brand-logo" class="brand" data-nav="/">SökHem Bench</a>
        <nav aria-label="Primary" data-testid="primary-nav">
          <a href="/" data-testid="nav-home" data-nav="/">\${t.navHome}</a>
          <a href="/listings" data-testid="nav-listings" data-nav="/listings">\${t.navListings}</a>
          <a href="/knowledge" data-testid="nav-knowledge" data-nav="/knowledge">\${t.navKnowledge}</a>
          <a href="/workspace" data-testid="nav-workspace" data-nav="/workspace">\${t.navWorkspace}</a>
          <a href="/wizard" data-testid="nav-wizard" data-nav="/wizard">\${t.navWizard}</a>
          <a href="/async" data-testid="nav-async" data-nav="/async">\${t.navAsync}</a>
          <a href="/embed" data-testid="nav-embed" data-nav="/embed">\${t.navEmbed}</a>
          <a href="/settings" data-testid="nav-settings" data-nav="/settings">\${t.navSettings}</a>
          \${authed
            ? \`<a href="/dashboard" data-testid="nav-dashboard" data-nav="/dashboard">\${t.navDashboard}</a>\`
            : \`<a href="/login" data-testid="nav-login" data-nav="/login">\${t.navLogin}</a>\`}
        </nav>
        <div class="controls">
          <button type="button" data-testid="locale-toggle">\${state.locale.toUpperCase()}</button>
          <button type="button" data-testid="theme-toggle">\${state.theme}</button>
          <button type="button" data-testid="mobile-menu-btn" aria-expanded="\${state.mobileMenuOpen}">Menu</button>
        </div>
      </header>
      \${state.mobileMenuOpen ? \`
        <div data-testid="mobile-drawer" class="mobile-drawer">
          <a href="/listings" data-testid="drawer-listings" data-nav="/listings">\${t.navListings}</a>
          <a href="/settings" data-testid="drawer-settings" data-nav="/settings">\${t.navSettings}</a>
        </div>\` : ""}
      <div data-testid="toast" role="status" class="toast" style="display:\${state.toast ? "block" : "none"}">\${state.toast}</div>
    \`;
  }

  function renderHome() {
    const t = DICT[state.locale] || DICT.sv;
    return \`
      <section class="hero">
        <h1 data-testid="hero-title">\${t.heroTitle}</h1>
        <p data-testid="hero-sub">40 active homes across Sweden with live calculators, workspaces, and multi-step applications.</p>
        <div class="hero-actions">
          <a href="/listings" data-testid="hero-cta" data-nav="/listings" class="btn-primary">Browse listings</a>
          <a href="/wizard" data-testid="hero-wizard" data-nav="/wizard" class="btn-secondary">Start application</a>
        </div>
      </section>
      <section class="faq">
        <button type="button" data-testid="faq-toggle" aria-expanded="\${state.faqOpen}">How does bidding work?</button>
        \${state.faqOpen ? \`<div data-testid="faq-body">Bids are open and non-binding until contract signature.</div>\` : ""}
      </section>
      <section class="pricing">
        <button type="button" data-testid="billing-toggle">\${state.billingPeriod === "monthly" ? "Switch to Annual" : "Switch to Monthly"}</button>
        <div class="tiers">
          <div data-testid="tier-starter">Starter: \${state.billingPeriod === "monthly" ? "290 kr/mo" : "2900 kr/yr"}</div>
          <div data-testid="tier-pro">Pro: \${state.billingPeriod === "monthly" ? "590 kr/mo" : "5900 kr/yr"}</div>
          <div data-testid="tier-team">Team: \${state.billingPeriod === "monthly" ? "1290 kr/mo" : "12900 kr/yr"}</div>
        </div>
      </section>
    \`;
  }

  function filteredListings() {
    const q = state.query.trim().toLowerCase();
    let list = LISTINGS.filter((h) => {
      if (q && !h.title.toLowerCase().includes(q) && !h.city.toLowerCase().includes(q) && !h.area.toLowerCase().includes(q)) return false;
      if (state.minRooms > 0 && h.rooms < state.minRooms) return false;
      if (h.price > state.maxPrice) return false;
      if (state.type !== "all" && h.type !== state.type) return false;
      return true;
    });
    if (state.sort === "price-asc") list = [...list].sort((a, b) => a.price - b.price);
    else if (state.sort === "price-desc") list = [...list].sort((a, b) => b.price - a.price);
    else if (state.sort === "sqm-desc") list = [...list].sort((a, b) => b.sqm - a.sqm);
    return list;
  }

  function renderListings() {
    const list = filteredListings();
    return \`
      <section>
        <h1 data-testid="listings-heading">Bostäder</h1>
        <div class="filters">
          <input data-testid="search-input" aria-label="Search area or city" placeholder="Search area or city" value="\${state.query}" />
          <select data-testid="rooms-select" aria-label="Minimum rooms">
            <option value="0" \${state.minRooms===0?"selected":""}>Any rooms</option>
            <option value="2" \${state.minRooms===2?"selected":""}>2+ rooms</option>
            <option value="4" \${state.minRooms===4?"selected":""}>4+ rooms</option>
          </select>
          <select data-testid="type-select" aria-label="Property type">
            <option value="all" \${state.type==="all"?"selected":""}>All types</option>
            <option value="Lägenhet" \${state.type==="Lägenhet"?"selected":""}>Lägenhet</option>
            <option value="Villa" \${state.type==="Villa"?"selected":""}>Villa</option>
            <option value="Radhus" \${state.type==="Radhus"?"selected":""}>Radhus</option>
          </select>
          <input data-testid="max-price" aria-label="Maximum price" type="number" value="\${state.maxPrice}" />
          <select data-testid="sort-select" aria-label="Sort listings">
            <option value="default" \${state.sort==="default"?"selected":""}>Recommended</option>
            <option value="price-asc" \${state.sort==="price-asc"?"selected":""}>Price: Low to High</option>
            <option value="price-desc" \${state.sort==="price-desc"?"selected":""}>Price: High to Low</option>
            <option value="sqm-desc" \${state.sort==="sqm-desc"?"selected":""}>Area: Largest</option>
          </select>
        </div>
        <p data-testid="result-count">\${list.length} homes</p>
        \${list.length === 0 ? \`
          <div data-testid="empty-state">
            <p>No matching homes found.</p>
            <button type="button" data-testid="reset-filters">Reset filters</button>
          </div>
        \` : \`
          <ul data-testid="listing-list" class="listing-grid">
            \${list.slice(0, 12).map((h) => \`
              <li data-testid="listing-card-\${h.id}" class="card">
                <strong data-testid="listing-title">\${h.title}</strong>
                <span>\${h.city} · \${h.type} · \${h.sqm} m² · \${h.price.toLocaleString("en-US")} kr</span>
                <button type="button" data-testid="open-\${h.id}" data-open-home="\${h.id}">Details</button>
              </li>
            \`).join("")}
          </ul>
        \`}
        \${state.selectedListing ? (() => {
          const h = LISTINGS.find((x) => x.id === state.selectedListing);
          const isFav = state.favs.includes(h.id);
          return \`
            <aside data-testid="detail-drawer" class="drawer">
              <h2 data-testid="drawer-title">\${h.title}</h2>
              <p data-testid="drawer-meta">\${h.city} · \${h.rooms} rooms · \${h.sqm} m²</p>
              <button type="button" data-testid="fav-toggle">\${isFav ? "Saved" : "Save favorite"}</button>
              <button type="button" data-testid="close-drawer">Close</button>
            </aside>
          \`;
        })() : ""}
      </section>
    \`;
  }

  function renderKnowledge() {
    if (state.selectedArticle) {
      const a = ARTICLES.find((x) => x.id === state.selectedArticle);
      return \`
        <article>
          <button type="button" data-testid="article-back">Back to Knowledge Bank</button>
          <h1 data-testid="article-title">\${a.title}</h1>
          <p data-testid="article-body">\${a.summary}</p>
        </article>
      \`;
    }
    const q = state.articleQuery.trim().toLowerCase();
    const list = ARTICLES.filter((a) => !q || a.title.toLowerCase().includes(q) || a.summary.toLowerCase().includes(q));
    return \`
      <section>
        <h1 data-testid="knowledge-heading">Kunskapsbank</h1>
        <input data-testid="article-search" aria-label="Filter articles" placeholder="Filter articles" value="\${state.articleQuery}" />
        <ul data-testid="article-list">
          \${list.map((a) => \`
            <li>
              <button type="button" data-testid="article-\${a.id}" data-open-article="\${a.id}">\${a.title}</button>
              <span>\${a.summary}</span>
            </li>
          \`).join("")}
        </ul>
      </section>
    \`;
  }

  function renderLogin() {
    return \`
      <section>
        <h1 data-testid="login-heading">Sign in</h1>
        <form data-testid="login-form">
          <input data-testid="login-email" aria-label="Email" type="email" placeholder="Email" />
          <input data-testid="login-password" aria-label="Password" type="password" placeholder="Password" />
          <button type="submit" data-testid="login-submit">Sign in</button>
          <p data-testid="login-error" role="alert"></p>
        </form>
      </section>
    \`;
  }

  function renderDashboard() {
    let user = { name: "Ada", role: "buyer" };
    try { user = JSON.parse(localStorage.getItem("sh_user") || JSON.stringify(user)); } catch {}
    return \`
      <section>
        <h1 data-testid="dashboard-heading">Welcome, \${user.name}</h1>
        <span data-testid="user-role">Role: \${user.role}</span>
        <p data-testid="saved-count">Saved homes: \${state.favs.length}</p>
        <button type="button" data-testid="logout-btn">Sign out</button>
      </section>
    \`;
  }

  function renderWizard() {
    if (state.wizardResult) {
      return \`
        <section>
          <h1 data-testid="wizard-complete">Application Submitted</h1>
          <p data-testid="wizard-ref">Reference: \${state.wizardResult.id}</p>
          <p data-testid="wizard-summary">\${state.wizardResult.name} · \${state.wizardResult.tier}</p>
        </section>
      \`;
    }
    return \`
      <section>
        <h1 data-testid="wizard-heading">Application Step \${state.wizardStep} of 3</h1>
        \${state.wizardStep === 1 ? \`
          <div>
            <input data-testid="wiz-name" aria-label="Full name" placeholder="Full name" value="\${state.wizardData.name}" />
            <input data-testid="wiz-email" aria-label="Email" placeholder="Email" value="\${state.wizardData.email}" />
            <p data-testid="wiz-err" role="alert"></p>
            <button type="button" data-testid="wiz-next-1">Continue</button>
          </div>
        \` : state.wizardStep === 2 ? \`
          <div>
            <input data-testid="wiz-income" aria-label="Annual income" placeholder="Annual income" value="\${state.wizardData.income}" />
            <select data-testid="wiz-tier" aria-label="Application tier">
              <option value="standard" \${state.wizardData.tier==="standard"?"selected":""}>Standard</option>
              <option value="priority" \${state.wizardData.tier==="priority"?"selected":""}>Priority</option>
            </select>
            <textarea data-testid="wiz-note" aria-label="Additional notes" placeholder="Additional notes">\${state.wizardData.note}</textarea>
            <span data-testid="wiz-note-count">\${state.wizardData.note.length} chars</span>
            <button type="button" data-testid="wiz-next-2">Review</button>
          </div>
        \` : \`
          <div>
            <p data-testid="wiz-review">\${state.wizardData.name} (\${state.wizardData.email}) — \${state.wizardData.tier}</p>
            <label><input type="checkbox" data-testid="wiz-terms" \${state.wizardData.terms ? "checked" : ""} /> I accept terms</label>
            <button type="button" data-testid="wiz-submit" \${state.wizardData.terms ? "" : "disabled"}>Submit Application</button>
          </div>
        \`}
      </section>
    \`;
  }

  function renderWorkspace() {
    const visible = state.cards.filter((c) => state.cardFilter === "all" || c.status === state.cardFilter);
    return \`
      <section>
        <h1 data-testid="workspace-heading">Workspace</h1>
        <div class="inline-create">
          <input data-testid="new-card-input" aria-label="New task title" placeholder="New task title" />
          <button type="button" data-testid="add-card-btn">Add task</button>
          <button type="button" data-testid="open-modal-btn">Open checklist modal</button>
        </div>
        <div class="filter-pills">
          <button type="button" data-testid="filter-all">All</button>
          <button type="button" data-testid="filter-active">Active</button>
          <button type="button" data-testid="filter-done">Completed</button>
        </div>
        <ul data-testid="card-list">
          \${visible.map((c) => \`
            <li data-testid="card-\${c.id}">
              <input type="checkbox" data-testid="toggle-\${c.id}" aria-label="Task completed" data-toggle-card="\${c.id}" \${c.status==="done"?"checked":""} />
              \${state.editingCardId === c.id ? \`
                <input data-testid="edit-input-\${c.id}" aria-label="Edit task title" value="\${c.title}" />
                <button type="button" data-testid="save-edit-\${c.id}" data-save-card="\${c.id}">Save</button>
              \` : \`
                <span data-testid="card-title-\${c.id}">\${c.title}</span>
                <button type="button" data-testid="edit-\${c.id}" data-edit-card="\${c.id}">Edit</button>
                <button type="button" data-testid="delete-\${c.id}" data-del-card="\${c.id}">Delete</button>
              \`}
            </li>
          \`).join("")}
        </ul>
        \${state.deleteTargetId ? \`
          <div data-testid="confirm-delete-dialog" role="dialog" class="dialog">
            <p>Delete this task?</p>
            <button type="button" data-testid="confirm-delete-btn">Confirm Delete</button>
            <button type="button" data-testid="cancel-delete-btn">Cancel</button>
          </div>
        \` : ""}
        \${state.modalOpen ? \`
          <div data-testid="fixed-modal" role="dialog" class="fixed-modal">
            <div class="fixed-modal-body" data-testid="fixed-modal-body">
              <h2>Inspection Checklist</h2>
              <div style="height:520px;background:#f4f4f6;padding:12px;">Scroll down to confirm inspection items</div>
              <label style="display:block;padding:12px 0;">
                <input type="checkbox" data-testid="modal-deep-check" \${state.modalChecked ? "checked" : ""} />
                Verified plumbing &amp; roof report
              </label>
            </div>
            <div class="fixed-modal-footer">
              <button type="button" data-testid="modal-save-btn">Save checklist</button>
              <button type="button" data-testid="modal-close-btn">Close</button>
            </div>
          </div>
        \` : ""}
        \${state.modalSaved ? \`<p data-testid="modal-saved-badge">Checklist saved</p>\` : ""}
      </section>
    \`;
  }

  function renderAsync() {
    const cities = ["Stockholm", "Göteborg", "Malmö", "Uppsala", "Lund", "Linköping"];
    const matches = state.typeahead ? cities.filter((c) => c.toLowerCase().includes(state.typeahead.toLowerCase())) : [];
    return \`
      <section>
        <h1 data-testid="async-heading">Live Feed &amp; Async UI</h1>
        <div data-testid="stats-box">\${state.stats ? \`Active: \${state.stats.active} · Avg: \${state.stats.avgPrice} kr\` : "Loading stats..."}</div>
        <div class="typeahead">
          <input data-testid="city-typeahead" aria-label="City" placeholder="Type city" value="\${state.typeahead}" />
          \${matches.length ? \`<ul data-testid="city-suggestions">\${matches.map((c) => \`<li><button type="button" data-testid="pick-\${c}" data-pick-city="\${c}">\${c}</button></li>\`).join("")}</ul>\` : ""}
          <p data-testid="selected-city">\${state.selectedCity}</p>
        </div>
        <div data-testid="sse-box">SSE events: <span data-testid="sse-count">\${state.sseCount}</span> (<span data-testid="sse-last">\${state.sseLast}</span>)</div>
        <button type="button" data-testid="open-panel-btn">Open animated panel</button>
        <div data-testid="slide-panel" class="slide-panel \${state.panelOpen ? "open" : ""}">
          <button type="button" data-testid="panel-confirm-btn">Confirm action</button>
        </div>
        <p data-testid="panel-status">\${state.panelConfirmed ? "Panel confirmed" : ""}</p>
      </section>
    \`;
  }

  function renderEmbed() {
    const rows = [
      { id: "r1", name: "Södermalm 3 rok", rate: 3.4 },
      { id: "r2", name: "Linnéstaden 2 rok", rate: 3.1 },
      { id: "r3", name: "Västra Hamnen 4 rok", rate: 3.8 },
    ];
    const sorted = [...rows].sort((a, b) => state.tableAsc ? a.rate - b.rate : b.rate - a.rate);
    return \`
      <section>
        <h1 data-testid="embed-heading">Embedded Calculator &amp; Preview</h1>
        <div class="preset-bar">
          <button type="button" data-testid="preset-desktop">Desktop</button>
          <button type="button" data-testid="preset-mobile">Mobile</button>
          <span data-testid="preset-active">\${state.previewPreset}</span>
          <button type="button" data-testid="copy-share">Copy link</button>
          <span role="status" data-testid="share-status">\${state.shareStatus}</span>
        </div>
        <iframe data-testid="same-origin-frame" id="calc-local" src="/embed/calc" style="width:420px;height:140px;border:1px solid #ccc;"></iframe>
        <iframe data-testid="cross-origin-frame" id="calc-xorigin" src="\${EMBED_ORIGIN}/embed/calc" style="width:420px;height:140px;border:1px solid #ccc;"></iframe>
        <table>
          <thead><tr><th>Property</th><th><button type="button" data-testid="sort-rate">Rate</button></th></tr></thead>
          <tbody data-testid="rate-tbody">
            \${sorted.map((r) => \`<tr><td>\${r.name}</td><td data-testid="rate-\${r.id}">\${r.rate}%</td></tr>\`).join("")}
          </tbody>
        </table>
      </section>
    \`;
  }

  function renderSettings() {
    return \`
      <section>
        <h1 data-testid="settings-heading">Settings</h1>
        <div role="tablist">
          <button type="button" role="tab" data-testid="tab-account" aria-selected="\${state.settingsTab==="account"}">Account</button>
          <button type="button" role="tab" data-testid="tab-alerts" aria-selected="\${state.settingsTab==="alerts"}">Alerts</button>
          <button type="button" role="tab" data-testid="tab-billing" aria-selected="\${state.settingsTab==="billing"}">Billing</button>
        </div>
        \${state.settingsTab === "account" ? \`<div data-testid="panel-account">Account settings active</div>\` : ""}
        \${state.settingsTab === "alerts" ? \`
          <div data-testid="panel-alerts">
            <label><input type="checkbox" data-testid="pref-email" \${state.prefs.emailAlerts?"checked":""} /> Email alerts</label>
            <label><input type="checkbox" data-testid="pref-sms" \${state.prefs.smsAlerts?"checked":""} /> SMS alerts</label>
            <button type="button" data-testid="save-prefs">Save preferences</button>
          </div>
        \` : ""}
        \${state.settingsTab === "billing" ? \`<div data-testid="panel-billing">Billing settings active</div>\` : ""}
      </section>
    \`;
  }

  function render() {
    document.documentElement.dataset.theme = state.theme;
    let path = location.pathname;
    if (path === "/dashboard" && !isAuthed()) {
      history.replaceState(null, "", "/login?next=/dashboard");
      path = "/login";
    }
    let main = "";
    if (path === "/listings") main = renderListings();
    else if (path === "/knowledge") main = renderKnowledge();
    else if (path === "/login") main = renderLogin();
    else if (path === "/dashboard") main = renderDashboard();
    else if (path === "/wizard") main = renderWizard();
    else if (path === "/workspace") main = renderWorkspace();
    else if (path === "/async") main = renderAsync();
    else if (path === "/embed") main = renderEmbed();
    else if (path === "/settings") main = renderSettings();
    else main = renderHome();

    document.getElementById("app").innerHTML = \`\${renderNav()}<main id="main-content" tabindex="-1">\${main}</main>\`;
    wireHandlers(path);
  }

  function wireHandlers(path) {
    document.querySelectorAll("[data-nav]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        state.mobileMenuOpen = false;
        navigate(a.getAttribute("data-nav"));
      });
    });
    document.querySelector('[data-testid="locale-toggle"]')?.addEventListener("click", () => {
      state.locale = state.locale === "sv" ? "en" : "sv";
      try { localStorage.setItem("sh_locale", state.locale); } catch {}
      render();
    });
    document.querySelector('[data-testid="theme-toggle"]')?.addEventListener("click", () => {
      state.theme = state.theme === "light" ? "dark" : "light";
      try { localStorage.setItem("sh_theme", state.theme); } catch {}
      render();
    });
    document.querySelector('[data-testid="mobile-menu-btn"]')?.addEventListener("click", () => {
      state.mobileMenuOpen = !state.mobileMenuOpen;
      render();
    });

    if (path === "/" || path === "") {
      document.querySelector('[data-testid="faq-toggle"]')?.addEventListener("click", () => {
        state.faqOpen = !state.faqOpen;
        render();
      });
      document.querySelector('[data-testid="billing-toggle"]')?.addEventListener("click", () => {
        state.billingPeriod = state.billingPeriod === "monthly" ? "annual" : "monthly";
        render();
      });
    } else if (path === "/listings") {
      document.querySelector('[data-testid="search-input"]')?.addEventListener("input", (e) => {
        state.query = e.target.value;
        render();
        const inp = document.querySelector('[data-testid="search-input"]');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      });
      document.querySelector('[data-testid="rooms-select"]')?.addEventListener("change", (e) => {
        state.minRooms = Number(e.target.value);
        render();
      });
      document.querySelector('[data-testid="type-select"]')?.addEventListener("change", (e) => {
        state.type = e.target.value;
        render();
      });
      document.querySelector('[data-testid="max-price"]')?.addEventListener("input", (e) => {
        state.maxPrice = Number(e.target.value || 0);
        render();
      });
      document.querySelector('[data-testid="sort-select"]')?.addEventListener("change", (e) => {
        state.sort = e.target.value;
        render();
      });
      document.querySelector('[data-testid="reset-filters"]')?.addEventListener("click", () => {
        state.query = ""; state.minRooms = 0; state.maxPrice = 12_000_000; state.type = "all"; state.sort = "default";
        render();
      });
      document.querySelectorAll("[data-open-home]").forEach((btn) => {
        btn.addEventListener("click", () => { state.selectedListing = btn.getAttribute("data-open-home"); render(); });
      });
      document.querySelector('[data-testid="fav-toggle"]')?.addEventListener("click", () => {
        const id = state.selectedListing;
        if (state.favs.includes(id)) state.favs = state.favs.filter((x) => x !== id);
        else state.favs = [...state.favs, id];
        try { localStorage.setItem("sh_favs", JSON.stringify(state.favs)); } catch {}
        render();
      });
      document.querySelector('[data-testid="close-drawer"]')?.addEventListener("click", () => {
        state.selectedListing = null;
        render();
      });
    } else if (path === "/knowledge") {
      document.querySelector('[data-testid="article-search"]')?.addEventListener("input", (e) => {
        state.articleQuery = e.target.value;
        render();
      });
      document.querySelectorAll("[data-open-article]").forEach((btn) => {
        btn.addEventListener("click", () => { state.selectedArticle = btn.getAttribute("data-open-article"); render(); });
      });
      document.querySelector('[data-testid="article-back"]')?.addEventListener("click", () => {
        state.selectedArticle = null;
        render();
      });
    } else if (path === "/login") {
      document.querySelector('[data-testid="login-form"]')?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const email = document.querySelector('[data-testid="login-email"]').value;
        const password = document.querySelector('[data-testid="login-password"]').value;
        const r = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
        if (!r.ok) {
          document.querySelector('[data-testid="login-error"]').textContent = "Invalid credentials";
          return;
        }
        const user = await r.json();
        try { localStorage.setItem("sh_user", JSON.stringify(user)); } catch {}
        const next = new URLSearchParams(location.search).get("next") || "/dashboard";
        navigate(next);
      });
    } else if (path === "/dashboard") {
      document.querySelector('[data-testid="logout-btn"]')?.addEventListener("click", async () => {
        await fetch("/api/logout", { method: "POST" });
        try { localStorage.removeItem("sh_user"); } catch {}
        navigate("/login");
      });
    } else if (path === "/wizard") {
      const nameEl = document.querySelector('[data-testid="wiz-name"]');
      if (nameEl) {
        nameEl.addEventListener("input", (e) => {
          state.wizardData.name = e.target.value;
          if (!state.wizardResetOnce && e.target.value === "Remount Check") {
            state.wizardResetOnce = true;
            setTimeout(() => { nameEl.value = ""; state.wizardData.name = ""; }, 2);
          }
        });
      }
      document.querySelector('[data-testid="wiz-email"]')?.addEventListener("input", (e) => { state.wizardData.email = e.target.value; });
      document.querySelector('[data-testid="wiz-next-1"]')?.addEventListener("click", () => {
        if (!state.wizardData.name.trim() || !state.wizardData.email.includes("@")) {
          document.querySelector('[data-testid="wiz-err"]').textContent = "Enter valid name and email";
          return;
        }
        state.wizardStep = 2;
        render();
      });
      document.querySelector('[data-testid="wiz-income"]')?.addEventListener("input", (e) => { state.wizardData.income = e.target.value; });
      document.querySelector('[data-testid="wiz-tier"]')?.addEventListener("change", (e) => { state.wizardData.tier = e.target.value; });
      document.querySelector('[data-testid="wiz-note"]')?.addEventListener("input", (e) => {
        state.wizardData.note = e.target.value;
        const c = document.querySelector('[data-testid="wiz-note-count"]');
        if (c) c.textContent = e.target.value.length + " chars";
      });
      document.querySelector('[data-testid="wiz-next-2"]')?.addEventListener("click", () => { state.wizardStep = 3; render(); });
      document.querySelector('[data-testid="wiz-terms"]')?.addEventListener("change", (e) => { state.wizardData.terms = e.target.checked; render(); });
      document.querySelector('[data-testid="wiz-submit"]')?.addEventListener("click", async () => {
        const r = await fetch("/api/inquiries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(state.wizardData) });
        state.wizardResult = await r.json();
        render();
      });
    } else if (path === "/workspace") {
      const saveCards = () => { try { localStorage.setItem("sh_cards", JSON.stringify(state.cards)); } catch {} };
      document.querySelector('[data-testid="add-card-btn"]')?.addEventListener("click", () => {
        const inp = document.querySelector('[data-testid="new-card-input"]');
        const title = (inp?.value || "").trim();
        if (!title) return;
        state.cards = [...state.cards, { id: "c" + (state.cards.length + 1), title, status: "active" }];
        saveCards();
        state.toast = "Created: " + title;
        render();
      });
      document.querySelector('[data-testid="filter-all"]')?.addEventListener("click", () => { state.cardFilter = "all"; render(); });
      document.querySelector('[data-testid="filter-active"]')?.addEventListener("click", () => { state.cardFilter = "active"; render(); });
      document.querySelector('[data-testid="filter-done"]')?.addEventListener("click", () => { state.cardFilter = "done"; render(); });
      document.querySelectorAll("[data-toggle-card]").forEach((cb) => {
        cb.addEventListener("change", () => {
          const id = cb.getAttribute("data-toggle-card");
          state.cards = state.cards.map((c) => c.id === id ? { ...c, status: cb.checked ? "done" : "active" } : c);
          saveCards();
          render();
        });
      });
      document.querySelectorAll("[data-edit-card]").forEach((btn) => {
        btn.addEventListener("click", () => { state.editingCardId = btn.getAttribute("data-edit-card"); render(); });
      });
      document.querySelectorAll("[data-save-card]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = btn.getAttribute("data-save-card");
          const inp = document.querySelector('[data-testid="edit-input-' + id + '"]');
          state.cards = state.cards.map((c) => c.id === id ? { ...c, title: inp.value } : c);
          state.editingCardId = null;
          saveCards();
          render();
        });
      });
      document.querySelectorAll("[data-del-card]").forEach((btn) => {
        btn.addEventListener("click", () => { state.deleteTargetId = btn.getAttribute("data-del-card"); render(); });
      });
      document.querySelector('[data-testid="confirm-delete-btn"]')?.addEventListener("click", () => {
        state.cards = state.cards.filter((c) => c.id !== state.deleteTargetId);
        state.deleteTargetId = null;
        saveCards();
        render();
      });
      document.querySelector('[data-testid="cancel-delete-btn"]')?.addEventListener("click", () => { state.deleteTargetId = null; render(); });
      document.querySelector('[data-testid="open-modal-btn"]')?.addEventListener("click", () => { state.modalOpen = true; render(); });
      document.querySelector('[data-testid="modal-deep-check"]')?.addEventListener("change", (e) => { state.modalChecked = e.target.checked; });
      document.querySelector('[data-testid="modal-save-btn"]')?.addEventListener("click", () => { state.modalOpen = false; state.modalSaved = true; render(); });
      document.querySelector('[data-testid="modal-close-btn"]')?.addEventListener("click", () => { state.modalOpen = false; render(); });
    } else if (path === "/async") {
      if (!state.stats) {
        fetch("/api/stats").then((r) => r.json()).then((d) => { state.stats = d; const b = document.querySelector('[data-testid="stats-box"]'); if (b) b.textContent = \`Active: \${d.active} · Avg: \${d.avgPrice} kr\`; });
      }
      if (!activeEventSource) {
        activeEventSource = new EventSource("/api/events");
        activeEventSource.onmessage = (ev) => {
          state.sseCount += 1;
          state.sseLast = ev.data;
          const c = document.querySelector('[data-testid="sse-count"]');
          const l = document.querySelector('[data-testid="sse-last"]');
          if (c) c.textContent = String(state.sseCount);
          if (l) l.textContent = state.sseLast;
        };
      }
      document.querySelector('[data-testid="city-typeahead"]')?.addEventListener("input", (e) => {
        state.typeahead = e.target.value;
        render();
        const inp = document.querySelector('[data-testid="city-typeahead"]');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      });
      document.querySelectorAll("[data-pick-city]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.selectedCity = btn.getAttribute("data-pick-city");
          state.typeahead = "";
          render();
        });
      });
      document.querySelector('[data-testid="open-panel-btn"]')?.addEventListener("click", () => { state.panelOpen = true; render(); });
      document.querySelector('[data-testid="panel-confirm-btn"]')?.addEventListener("click", () => { state.panelConfirmed = true; render(); });
    } else if (path === "/embed") {
      document.querySelector('[data-testid="preset-desktop"]')?.addEventListener("click", () => { state.previewPreset = "desktop"; render(); });
      document.querySelector('[data-testid="preset-mobile"]')?.addEventListener("click", () => { state.previewPreset = "mobile"; render(); });
      document.querySelector('[data-testid="copy-share"]')?.addEventListener("click", () => { state.shareStatus = "Link copied"; render(); });
      document.querySelector('[data-testid="sort-rate"]')?.addEventListener("click", () => { state.tableAsc = !state.tableAsc; render(); });
    } else if (path === "/settings") {
      document.querySelector('[data-testid="tab-account"]')?.addEventListener("click", () => { state.settingsTab = "account"; render(); });
      document.querySelector('[data-testid="tab-alerts"]')?.addEventListener("click", () => { state.settingsTab = "alerts"; render(); });
      document.querySelector('[data-testid="tab-billing"]')?.addEventListener("click", () => { state.settingsTab = "billing"; render(); });
      document.querySelector('[data-testid="pref-email"]')?.addEventListener("change", (e) => { state.prefs.emailAlerts = e.target.checked; });
      document.querySelector('[data-testid="pref-sms"]')?.addEventListener("change", (e) => { state.prefs.smsAlerts = e.target.checked; });
      document.querySelector('[data-testid="save-prefs"]')?.addEventListener("click", async () => {
        await fetch("/api/preferences", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(state.prefs) });
        showToast("Preferences saved");
      });
    }
  }

  render();
})();`;
}

const CALC_HTML = `<!doctype html><html lang="en"><body style="font-family:system-ui;margin:8px;">
  <label>Loan (kr): <input data-testid="calc-loan" id="calc-loan" type="number" value="3000000" /></label>
  <label>Rate (%): <input data-testid="calc-rate" id="calc-rate" type="number" step="0.1" value="3.6" /></label>
  <button type="button" data-testid="calc-btn" id="calc-btn">Calculate</button>
  <output data-testid="calc-out" id="calc-out">9000 kr/mo</output>
  <script>
    document.getElementById("calc-btn").onclick = () => {
      const loan = Number(document.getElementById("calc-loan").value || 0);
      const rate = Number(document.getElementById("calc-rate").value || 0);
      const monthly = Math.round((loan * (rate / 100)) / 12);
      document.getElementById("calc-out").textContent = monthly + " kr/mo";
    };
  </script>
</body></html>`;

const INDEX_HTML = `<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SökHem Cross-Platform Benchmark</title><style>
  body{font-family:system-ui,sans-serif;margin:0;color:#111;background:#fff}
  [data-theme="dark"] body{color:#eee;background:#111}
  .skip-link{position:absolute;left:-9999px}.skip-link:focus{position:static;padding:4px 8px;background:#000;color:#fff}
  .topbar{display:flex;gap:12px;align-items:center;padding:10px 16px;border-bottom:1px solid #ddd}
  .topbar nav{display:flex;gap:10px;flex-wrap:wrap}
  main{padding:16px;max-width:960px}
  .fixed-modal{position:fixed;inset:80px auto auto 80px;width:460px;height:320px;background:#fff;border:2px solid #222;display:flex;flex-direction:column;z-index:100}
  .fixed-modal-body{overflow-y:auto;flex:1;padding:12px}
  .fixed-modal-footer{position:sticky;bottom:0;background:#eee;padding:10px;border-top:1px solid #ccc}
  .slide-panel{transform:translateX(120px);opacity:0;transition:transform 45ms ease,opacity 45ms ease;pointer-events:none}
  .slide-panel.open{transform:translateX(0);opacity:1;pointer-events:auto}
</style></head><body><div id="app"></div><script src="/app.js"></script></body></html>`;

export async function startCrossPlatformServer(primaryPort = 0) {
  let embedServer;
  const embedUrl = await new Promise((resolve) => {
    embedServer = http.createServer((req, res) => {
      if (req.url?.startsWith("/embed/calc")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(CALC_HTML);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    embedServer.listen(primaryPort ? primaryPort + 1 : 0, "127.0.0.1", () => {
      const a = embedServer.address();
      // Use localhost for cross-origin against 127.0.0.1 primary!
      resolve(`http://localhost:${a.port}`);
    });
  });

  const appJs = buildAppScript(embedUrl);
  let inquirySeq = 100;

  const primaryServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === "/app.js") {
      res.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "public, max-age=3600",
      });
      res.end(appJs);
      return;
    }
    if (url.pathname === "/embed/calc") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(CALC_HTML);
      return;
    }
    if (url.pathname === "/api/stats") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ active: 40, avgPrice: "4,950,000" }));
      }, 45);
      return;
    }
    if (url.pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      let n = 0;
      const send = () => res.write(`data: New listing alert #${++n}\n\n`);
      const t1 = setTimeout(send, 30);
      const iv = setInterval(send, 250);
      req.on("close", () => {
        clearTimeout(t1);
        clearInterval(iv);
      });
      return;
    }
    if (url.pathname === "/api/login" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (body.email === "ada@sokhem.se" && body.password === "secret123") {
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": "sh_sid=tok-1; Path=/",
          });
          res.end(JSON.stringify({ name: "Ada", role: "buyer", email: body.email }));
        } else {
          res.writeHead(401, { "content-type": "application/json" });
          res.end('{"error":"invalid"}');
        }
      });
      return;
    }
    if (url.pathname === "/api/logout" && req.method === "POST") {
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "sh_sid=; Path=/; Max-Age=0",
      });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === "/api/inquiries" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `INQ-${++inquirySeq}`, name: body.name, tier: body.tier }));
      });
      return;
    }
    if (url.pathname === "/api/preferences" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(INDEX_HTML);
  });

  const url = await new Promise((resolve) => {
    primaryServer.listen(primaryPort, "127.0.0.1", () => {
      const a = primaryServer.address();
      resolve(`http://127.0.0.1:${a.port}`);
    });
  });

  return {
    url,
    embedUrl,
    close: () =>
      Promise.all([
        new Promise((r) => primaryServer.close(() => r())),
        new Promise((r) => embedServer.close(() => r())),
      ]),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.BENCH_PORT || 4510);
  const srv = await startCrossPlatformServer(port);
  console.log(`BENCH_SERVER_READY ${srv.url} ${srv.embedUrl}`);
}
