const tid = (id) => `[data-testid="${id}"]`;

describe("02 Listings & search", () => {
  it("02.1 Listings page renders 40 homes and filters by area", () => {
    cy.visit("/listings");
    cy.get(tid("result-count")).should("have.text", "40 homes");
    cy.get(tid("search-input")).type("Södermalm");
    cy.get(tid("result-count")).should("have.text", "3 homes");
  });

  it("02.2 Multi-filter by rooms and property type", () => {
    cy.visit("/listings");
    cy.get(tid("rooms-select")).select("4");
    cy.get(tid("type-select")).select("Villa");
    cy.get(tid("result-count")).should("have.text", "5 homes");
  });

  it("02.3 Empty search state and reset filters", () => {
    cy.visit("/listings");
    cy.get(tid("search-input")).type("NonexistentPlaceXYZ");
    cy.get(tid("empty-state")).should("be.visible");
    cy.get(tid("reset-filters")).click();
    cy.get(tid("result-count")).should("have.text", "40 homes");
  });

  it("02.4 Sort selector reorders listings by price", () => {
    cy.visit("/listings");
    cy.get(tid("sort-select")).select("price-asc");
    cy.get(tid("listing-title"))
      .first()
      .invoke("text")
      .then((ascFirst) => {
        cy.get(tid("sort-select")).select("price-desc");
        cy.get(tid("listing-title"))
          .first()
          .invoke("text")
          .then((descFirst) => {
            expect(ascFirst).to.have.length.greaterThan(0);
            expect(descFirst).to.have.length.greaterThan(0);
            expect(ascFirst).not.to.eq(descFirst);
          });
      });
  });

  it("02.5 Listing detail drawer and favorite toggle", () => {
    cy.visit("/listings");
    cy.get(tid("open-home-1")).click();
    cy.get(tid("detail-drawer")).should("be.visible");
    cy.get(tid("drawer-title")).should("contain.text", "Södermalm");
    cy.get(tid("fav-toggle")).click();
    cy.get(tid("fav-toggle")).should("have.text", "Saved");
    cy.get(tid("close-drawer")).click();
    cy.get(tid("detail-drawer")).should("not.exist");
  });
});
