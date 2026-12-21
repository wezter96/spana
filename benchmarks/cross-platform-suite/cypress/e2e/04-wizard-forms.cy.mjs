const tid = (id) => `[data-testid="${id}"]`;

const step1 = (name, email) => {
  cy.get(tid("wiz-name")).type(name);
  cy.get(tid("wiz-email")).type(email);
  cy.get(tid("wiz-next-1")).click();
};

describe("04 Wizard & forms", () => {
  it("04.1 Wizard step 1 validates required fields", () => {
    cy.visit("/wizard");
    cy.get(tid("wiz-next-1")).click();
    cy.get(tid("wiz-err")).should("have.text", "Enter valid name and email");
  });

  it("04.2 Wizard step 1 accepts valid applicant and advances to step 2", () => {
    cy.visit("/wizard");
    step1("Klara Lind", "klara@sokhem.se");
    cy.get(tid("wizard-heading")).should("have.text", "Application Step 2 of 3");
  });

  it("04.3 Wizard step 2 tier selection and live note char counter", () => {
    cy.visit("/wizard");
    step1("Ada Lovelace", "ada@sokhem.se");
    cy.get(tid("wiz-income")).type("780000");
    cy.get(tid("wiz-tier")).select("priority");
    cy.get(tid("wiz-note")).type("Pre-approved loan ready");
    cy.get(tid("wiz-note-count")).should("have.text", "23 chars");
  });

  it("04.4 Wizard step 3 submit stays disabled until terms checked", () => {
    cy.visit("/wizard");
    step1("Ada Lovelace", "ada@sokhem.se");
    cy.get(tid("wiz-next-2")).click();
    cy.get(tid("wiz-submit")).should("be.disabled");
    cy.get(tid("wiz-terms")).click();
    cy.get(tid("wiz-submit")).should("be.enabled");
  });

  it("04.5 Full 3-step wizard submits inquiry and shows reference", () => {
    cy.visit("/wizard");
    step1("Ada Lovelace", "ada@sokhem.se");
    cy.get(tid("wiz-income")).type("850000");
    cy.get(tid("wiz-tier")).select("priority");
    cy.get(tid("wiz-next-2")).click();
    cy.get(tid("wiz-review")).should("contain.text", "priority");
    cy.get(tid("wiz-terms")).click();
    cy.get(tid("wiz-submit")).click();
    cy.get(tid("wizard-complete")).should("have.text", "Application Submitted");
    cy.get(tid("wizard-ref")).should("contain.text", "INQ-");
  });
});
