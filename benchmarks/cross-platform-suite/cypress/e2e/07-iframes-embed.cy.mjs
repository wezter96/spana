const tid = (id) => `[data-testid="${id}"]`;

// Cypress has no iframe API: read the frame's document directly. With default web security the
// cross-origin frame's contentDocument is null and 07.2 fails; chromeWebSecurity: false makes it readable.
const frameBody = (selector) =>
  cy.get(selector).its("0.contentDocument.body").should("not.be.empty").then(cy.wrap);

const calculate = (selector, loan, rate, expected) => {
  frameBody(selector).find(tid("calc-loan")).clear().type(loan);
  frameBody(selector).find(tid("calc-rate")).clear().type(rate);
  frameBody(selector).find(tid("calc-btn")).click();
  frameBody(selector).find(tid("calc-out")).should("have.text", expected);
};

describe("07 Iframes & embed", () => {
  it("07.1 Same-origin calculator iframe computes monthly cost", () => {
    cy.visit("/embed");
    calculate("#calc-local", "4000000", "4.5", "15000 kr/mo");
  });

  it("07.2 Cross-origin OOPIF calculator iframe computes monthly cost", () => {
    cy.visit("/embed");
    calculate("#calc-xorigin", "5000000", "3.0", "12500 kr/mo");
  });

  it("07.3 Preview preset bar toggles desktop and mobile", () => {
    cy.visit("/embed");
    cy.get(tid("preset-active")).should("have.text", "desktop");
    cy.get(tid("preset-mobile")).click();
    cy.get(tid("preset-active")).should("have.text", "mobile");
    cy.get(tid("preset-desktop")).click();
    cy.get(tid("preset-active")).should("have.text", "desktop");
  });

  it("07.4 Copy share link updates live status region", () => {
    cy.visit("/embed");
    cy.get(tid("copy-share")).click();
    cy.get(tid("share-status")).should("have.text", "Link copied");
  });

  it("07.5 Property rate table toggles ascending/descending sort", () => {
    cy.visit("/embed");
    cy.get('[data-testid="rate-tbody"] tr td:last-child').first().should("have.text", "3.1%");
    cy.get(tid("sort-rate")).click();
    cy.get('[data-testid="rate-tbody"] tr td:last-child').first().should("have.text", "3.8%");
  });
});
