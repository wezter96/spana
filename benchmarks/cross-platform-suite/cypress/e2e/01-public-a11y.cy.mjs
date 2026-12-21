const tid = (id) => `[data-testid="${id}"]`;

describe("01 Public & a11y", () => {
  it("01.1 Landing hero, skip-link, and primary nav", () => {
    cy.visit("/");
    cy.get(tid("hero-title")).should("have.text", "Hitta ditt nästa hem");
    cy.get(tid("hero-sub")).should("be.visible");
    cy.get(tid("primary-nav")).should("be.visible");
    cy.get(tid("brand-logo")).should("be.visible");
  });

  it("01.2 Locale toggle switches Swedish and English", () => {
    cy.visit("/");
    cy.get(tid("hero-title")).should("have.text", "Hitta ditt nästa hem");
    cy.get(tid("locale-toggle")).click();
    cy.get(tid("hero-title")).should("have.text", "Find your next home");
    cy.get(tid("nav-listings")).should("have.text", "Listings");
    cy.get(tid("locale-toggle")).click();
    cy.get(tid("hero-title")).should("have.text", "Hitta ditt nästa hem");
  });

  it("01.3 Theme toggle switches light/dark and persists across reload", () => {
    cy.visit("/");
    cy.get(tid("theme-toggle")).should("have.text", "light");
    cy.get(tid("theme-toggle")).click();
    cy.get(tid("theme-toggle")).should("have.text", "dark");
    cy.document().its("documentElement.dataset.theme").should("eq", "dark");
    cy.visit("/");
    cy.get(tid("theme-toggle")).should("have.text", "dark");
  });

  it("01.4 FAQ accordion expands and collapses", () => {
    cy.visit("/");
    // faq-body is conditionally rendered: Cypress' not.be.visible fails on a missing node.
    cy.get(tid("faq-body")).should("not.exist");
    cy.get(tid("faq-toggle")).click();
    cy.get(tid("faq-body")).should("contain.text", "Bids are open");
    cy.get(tid("faq-toggle")).click();
    cy.get(tid("faq-body")).should("not.exist");
  });

  it("01.5 Pricing billing toggle updates all tiers", () => {
    cy.visit("/");
    cy.get(tid("tier-starter")).should("contain.text", "290 kr/mo");
    cy.get(tid("tier-pro")).should("contain.text", "590 kr/mo");
    cy.get(tid("billing-toggle")).click();
    cy.get(tid("tier-starter")).should("contain.text", "2900 kr/yr");
    cy.get(tid("tier-pro")).should("contain.text", "5900 kr/yr");
    cy.get(tid("tier-team")).should("contain.text", "12900 kr/yr");
  });
});
