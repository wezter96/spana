const tid = (id) => `[data-testid="${id}"]`;

describe("06 Async & realtime", () => {
  it("06.1 Async delayed stats load into stats box", () => {
    cy.visit("/async");
    cy.get(tid("stats-box")).should("contain.text", "Active: 40");
    cy.get(tid("stats-box")).should("contain.text", "4,950,000 kr");
  });

  it("06.2 City typeahead filters suggestions and picks item", () => {
    cy.visit("/async");
    cy.get(tid("city-typeahead")).type("gö");
    cy.get(tid("city-suggestions")).should("be.visible");
    cy.get(tid("pick-Göteborg")).click();
    cy.get(tid("selected-city")).should("have.text", "Göteborg");
  });

  it("06.3 Live SSE stream delivers listing alert", () => {
    cy.visit("/async");
    cy.get(tid("sse-last")).should("contain.text", "New listing alert #");
  });

  it("06.4 Animated slide panel opens and confirms action", () => {
    cy.visit("/async");
    cy.get(tid("open-panel-btn")).click();
    cy.get(tid("panel-confirm-btn")).click();
    cy.get(tid("panel-status")).should("have.text", "Panel confirmed");
  });

  it("06.5 Multi-route navigation via header links", () => {
    cy.visit("/");
    cy.get(tid("nav-listings")).click();
    cy.get(tid("listings-heading")).should("have.text", "Bostäder");
    cy.get(tid("nav-knowledge")).click();
    cy.get(tid("knowledge-heading")).should("have.text", "Kunskapsbank");
    cy.get(tid("nav-settings")).click();
    cy.get(tid("settings-heading")).should("have.text", "Settings");
  });
});
