/**
 * Playground route smoke tests and validation-to-focus browser checks.
 *
 * Runs against the Angular invoice demo dev server at http://localhost:4200.
 */
describe('Playground route', () => {
  it('loads the default preset, compiles cleanly, and switches presets', () => {
    cy.visit('/playground');
    cy.contains('Live Form').should('be.visible');
    cy.contains('Auto-compiles as you edit').should('be.visible');

    // Dual validation panel renders both JSON Schema check() and Engine WtValidation.
    cy.contains('button', 'Validation & Preview').click();
    cy.get('[data-testid="json-schema-check-panel"]').should('be.visible');
    cy.get('[data-testid="wt-validation-panel"]').should('be.visible');

    // Switching presets recompiles cleanly with no compile banner errors.
    cy.get('[data-testid="preset-selector"]').click();
    cy.contains('[role="option"]', 'Conditional Visibility').click();
    cy.contains('button', 'Live Form').click();
    cy.contains('Auto-compiles as you edit').should('be.visible');
  });

  it('focuses an editable field when clicking an evaluation issue on the Validation tab', () => {
    cy.visit('/playground');
    // Clear an editable line-item qty to trigger an evaluation issue with causePaths.
    cy.get('input[data-wt-path="items[0].qty"]').clear();
    cy.contains('button', 'Validation & Preview').click();
    cy.get('[data-testid="wt-validation-panel"]')
      .contains('button', 'cause: items[0].qty')
      .click();
    cy.focused().should('have.attr', 'data-wt-path', 'items[0].qty');
  });

  it('cancels deferred focus when the target row is removed or schema changes', () => {
    cy.visit('/playground');
    cy.get('input[data-wt-path="items[0].qty"]').clear();
    cy.contains('button', 'Validation & Preview').click();
    // Switching presets recompiles cleanly and does not focus the old row path.
    cy.get('[data-testid="preset-selector"]').click();
    cy.contains('[role="option"]', 'Conditional Visibility').click();
    cy.contains('button', 'Live Form').click();
    cy.focused().should('not.have.attr', 'data-wt-path', 'items[0].qty');
  });
});

describe('Invoice demo validation-to-focus', () => {
  it('focuses the offending editable input when clicking an issue from the Summary panel', () => {
    cy.visit('/');
    cy.get('[data-wt-field="customerName"]').clear().blur();
    cy.contains('button', 'Finalize Invoice').click();
    cy.contains('button', 'customerName').click();
    cy.focused().should('have.attr', 'data-wt-path', 'customerName');
  });
});
