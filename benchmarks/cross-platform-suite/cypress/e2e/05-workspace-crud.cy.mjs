const tid = (id) => `[data-testid="${id}"]`;

describe("05 Workspace CRUD", () => {
  it("05.1 Workspace creates task card and shows toast", () => {
    cy.visit("/workspace");
    cy.get(tid("new-card-input")).type("Call mortgage advisor");
    cy.get(tid("add-card-btn")).click();
    cy.get(tid("card-title-c4")).should("have.text", "Call mortgage advisor");
    cy.get(tid("toast")).should("contain.text", "Created: Call mortgage advisor");
  });

  it("05.2 Workspace toggles completion and filters pills", () => {
    cy.visit("/workspace");
    cy.get(tid("toggle-c1")).click();
    cy.get(tid("filter-done")).click();
    cy.get(tid("card-c1")).should("be.visible");
    // Filtered cards are removed from the DOM, so Cypress needs not.exist.
    cy.get(tid("card-c2")).should("not.exist");
    cy.get(tid("filter-active")).click();
    cy.get(tid("card-c2")).should("be.visible");
    cy.get(tid("card-c1")).should("not.exist");
  });

  it("05.3 Workspace inline edits card title", () => {
    cy.visit("/workspace");
    cy.get(tid("edit-c2")).click();
    cy.get(tid("edit-input-c2")).clear().type("Book private viewing on Vasastan");
    cy.get(tid("save-edit-c2")).click();
    cy.get(tid("card-title-c2")).should("have.text", "Book private viewing on Vasastan");
  });

  it("05.4 Workspace delete confirmation cancels then deletes", () => {
    cy.visit("/workspace");
    cy.get(tid("delete-c3")).click();
    cy.get(tid("confirm-delete-dialog")).should("be.visible");
    cy.get(tid("cancel-delete-btn")).click();
    cy.get(tid("card-c3")).should("be.visible");
    cy.get(tid("delete-c3")).click();
    cy.get(tid("confirm-delete-btn")).click();
    cy.get(tid("card-c3")).should("not.exist");
  });

  it("05.5 Workspace scrollable fixed modal checks deep item and saves", () => {
    cy.visit("/workspace");
    cy.get(tid("open-modal-btn")).click();
    cy.get(tid("fixed-modal")).should("be.visible");
    cy.get(tid("modal-deep-check")).click();
    cy.get(tid("modal-save-btn")).click();
    cy.get(tid("modal-saved-badge")).should("have.text", "Checklist saved");
  });
});
