describe('WellTaut site production flows with the Blood core', () => {
  it('renders the landing page quote graph at /', () => {
    cy.visit('/');
    cy.contains('h1', 'Exact rules for complex forms and pricing.').should('be.visible');
  });
  it('calculates, edits and restores keyed rows', () => {
    cy.visit('/demo');
    cy.contains('Line Items (10)').should('exist');
    cy.contains('$39,020.40').should('exist');
    cy.contains('button', '+ Add').click();
    cy.contains('Line Items (11)').should('exist');
    cy.contains('$39,128.40').should('exist');
    cy.contains('button', 'Clear all').click();
    cy.contains('Line Items (0)').should('exist');
    cy.contains('button', 'Undo').click();
    cy.contains('Line Items (11)').should('exist');
    cy.contains('$39,128.40').should('exist');
    cy.contains('button', 'Redo').click();
    cy.contains('Line Items (0)').should('exist');
  });
  it('preserves decimal cents above the safe integer limit through finalization', () => {
    cy.visit('/demo');
    cy.contains('button', 'Clear all').click();
    cy.contains('button', '+ Add').click();
    cy.get('input[data-wt-input-path$=".unitPrice"]').clear().type('9007199254740993.005').blur();
    cy.contains('$9,007,199,254,740,993.01').should('exist');
    cy.contains('button', 'Finalize Invoice').click();
    cy.contains('Invoice finalized.').should('exist');
    cy.contains('$9,007,199,254,740,993.01').should('exist');
  });
  it('blocks an invalid draft and focuses the editor', () => {
    cy.visit('/demo');
    const input = 'tbody tr:first-child input[data-wt-input-path$=".quantity"]';
    cy.get(input).clear().type('1e');
    cy.contains('$39,020.40').should('not.exist');
    cy.get(input).closest('form').submit();
    cy.get(input).should('be.focused');
    cy.get(input).clear().type('41');
    cy.contains('button', 'Finalize Invoice').click();
    cy.contains('Invoice finalized.').should('exist');
  });
  it('loads the playground and checks its compiled schema', () => {
    cy.visit('/playground');
    cy.contains('Live Form').should('be.visible');
    cy.contains('button', 'Validation & Preview').click();
    cy.get('[data-testid="json-schema-check-panel"]').should('exist');
    cy.get('[data-testid="wt-validation-panel"]').should('exist');
  });
});
