const tid = (id) => `[data-testid="${id}"]`;

describe("08 Settings & responsive", () => {
  it("08.1 Settings tablist switches panels", () => {
    cy.visit("/settings");
    cy.get(tid("panel-account")).should("be.visible");
    cy.get(tid("tab-alerts")).click();
    cy.get(tid("panel-alerts")).should("be.visible");
    cy.get(tid("tab-billing")).click();
    cy.get(tid("panel-billing")).should("be.visible");
  });

  it("08.2 Settings alerts preferences toggle and save", () => {
    cy.visit("/settings");
    cy.get(tid("tab-alerts")).click();
    cy.get(tid("pref-sms")).click();
    cy.get(tid("save-prefs")).click();
    cy.get(tid("toast")).should("have.text", "Preferences saved");
  });

  it("08.3 Mobile menu drawer opens and navigates to listings", () => {
    cy.visit("/");
    cy.get(tid("mobile-menu-btn")).click();
    cy.get(tid("mobile-drawer")).should("be.visible");
    cy.get(tid("drawer-listings")).click();
    cy.get(tid("listings-heading")).should("have.text", "Bostäder");
  });

  it("08.4 Cross-flow isolation preserves clean defaults", () => {
    cy.visit("/");
    cy.get(tid("locale-toggle")).should("have.text", "SV");
    cy.get(tid("theme-toggle")).should("have.text", "light");
    cy.get(tid("nav-workspace")).click();
    cy.get(tid("card-c1")).should("be.visible");
    cy.get(tid("card-c4")).should("not.exist");
  });

  it("08.5 Deep link route transitions across workspace and home", () => {
    cy.visit("/settings");
    cy.get(tid("settings-heading")).should("have.text", "Settings");
    cy.get(tid("nav-workspace")).click();
    cy.get(tid("workspace-heading")).should("have.text", "Workspace");
    cy.get(tid("brand-logo")).click();
    cy.get(tid("hero-title")).should("have.text", "Hitta ditt nästa hem");
  });
});
