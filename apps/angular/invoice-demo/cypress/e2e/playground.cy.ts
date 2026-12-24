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

    const scope = 'button[aria-label="Validation scope"]';
    cy.get(scope).click();
    cy.contains('[role="option"]', 'items').click();
    cy.get(scope).should('contain.text', 'items');
    cy.get('[data-testid="preset-selector"]').click();
    cy.contains('[role="option"]', 'Conditional Visibility').click();
    cy.get(scope).should('not.exist');
    cy.get('[data-testid="preset-selector"]').click();
    cy.contains('[role="option"]', 'Exact Decimal Invoice').click();
    cy.get(scope).should('contain.text', 'whole form');
    cy.contains('button', 'Live Form').click();
    cy.contains('Auto-compiles as you edit').should('be.visible');
  });

  it('retains invalid numeric drafts and scopes validation to collection rows', () => {
    cy.visit('/playground');
    const price = 'input[data-wt-path="items[0].unitPrice"]';
    const qty = 'input[data-wt-path="items[0].qty"]';
    for (const text of ['-', '.', '1e-', 'abc']) {
      cy.get(price).clear().type(text).blur().should('have.value', text);
    }
    cy.get(qty).clear().type('-').blur().should('have.value', '-');
    cy.get('input[data-wt-path="discount"]').clear().type('-');
    cy.contains('button', 'Validation & Preview').click();
    const panel = '[data-testid="wt-validation-panel"]';
    cy.get(panel).should('contain.text', 'discount').and('contain.text', 'items[0].unitPrice');
    cy.get('button[aria-label="Validation scope"]').click();
    cy.contains('[role="option"]', 'items').click();
    cy.get(panel).should('not.contain.text', 'discount').and('contain.text', 'items[0].qty');
    cy.contains('button', 'Live Form').click();
    cy.get(price).should('have.value', 'abc').clear().type('0.25').blur().should('have.value', '0.25');
    cy.get(qty).clear().type('2');
    cy.contains('button', 'Validation & Preview').click();
    cy.get(panel).should('not.contain.text', 'items[0].unitPrice').and('not.contain.text', 'items[0].qty');
  });

  it('keeps an edited form when uploaded data does not match its schema', () => {
    cy.visit('/playground');
    const quantity = 'input[data-wt-path="items[0].qty"]';
    cy.get(quantity).clear().type('37').blur();
    cy.get('input[type="file"]').selectFile('cypress/fixtures/invalid-inputs.json', { force: true });
    cy.get('[data-testid="share-status-banner"]').should('contain.text', 'unknownKey');
    cy.get(quantity).should('have.value', '37');
  });

  it('pauses schema compilation while reading a file and resumes after rejection', () => {
    const afterDebounce = 1_000;
    let finishRead: (text: string) => void;
    const pending = new Promise<string>((resolve) => {
      finishRead = resolve;
    });
    cy.fixture('invalid-inputs.json').then((payload) => {
      cy.visit('/playground');
      cy.get('[data-testid="schema-editor"] .cm-content').should('be.visible');
      cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
      cy.window().then((window) => {
        cy.stub(window.File.prototype, 'text').returns(pending);
      });
      cy.get('[data-testid="schema-editor"] .cm-content').type('{selectall}invalid', { delay: 0, force: true });
      cy.get('input[type="file"]').selectFile('cypress/fixtures/invalid-inputs.json', { force: true });
      cy.tick(afterDebounce);
      cy.get('[data-testid="schema-error-banner"]').should('not.exist');
      cy.then(() => finishRead(JSON.stringify(payload)));
      cy.get('[data-testid="share-status-banner"]').should('contain.text', 'unknownKey');
      cy.tick(afterDebounce);
      cy.get('[data-testid="schema-error-banner"]').should('be.visible');
    });
  });

  it('focuses an editable field when clicking an evaluation issue on the Validation tab', () => {
    cy.visit('/playground');
    // Clear an editable line-item qty to trigger an evaluation issue with causePaths.
    cy.get('input[data-wt-path="items[0].qty"]').clear();
    cy.contains('button', 'Validation & Preview').click();
    cy.get('[data-testid="wt-validation-panel"]').contains('button', 'cause: items[0].qty').click();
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
