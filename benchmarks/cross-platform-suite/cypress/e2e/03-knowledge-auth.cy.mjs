const tid = (id) => `[data-testid="${id}"]`;

const login = (email, password) => {
  cy.get(tid("login-email")).type(email);
  cy.get(tid("login-password")).type(password);
  cy.get(tid("login-submit")).click();
};

describe("03 Knowledge & auth", () => {
  it("03.1 Knowledge bank filters articles and opens detail", () => {
    cy.visit("/knowledge");
    cy.get(tid("knowledge-heading")).should("have.text", "Kunskapsbank");
    cy.get(tid("article-search")).type("BRF");
    cy.get(tid("article-a4")).click();
    cy.get(tid("article-title")).should("have.text", "Analysera BRF-ekonomi");
    cy.get(tid("article-back")).click();
    cy.get(tid("knowledge-heading")).should("be.visible");
  });

  it("03.2 Unauthenticated dashboard redirects to login", () => {
    cy.visit("/dashboard");
    cy.get(tid("login-heading")).should("have.text", "Sign in");
    cy.url().should("contain", "/login?next=/dashboard");
  });

  it("03.3 Invalid login credentials display error alert", () => {
    cy.visit("/login");
    login("wrong@sokhem.se", "badpass");
    cy.get(tid("login-error")).should("have.text", "Invalid credentials");
  });

  it("03.4 Valid login navigates to dashboard", () => {
    cy.visit("/login");
    login("ada@sokhem.se", "secret123");
    cy.get(tid("dashboard-heading")).should("have.text", "Welcome, Ada");
    cy.get(tid("user-role")).should("contain.text", "buyer");
  });

  it("03.5 Logout clears session and returns to login", () => {
    cy.visit("/login");
    login("ada@sokhem.se", "secret123");
    cy.get(tid("dashboard-heading")).should("be.visible");
    cy.get(tid("logout-btn")).click();
    cy.get(tid("login-heading")).should("be.visible");
  });
});
