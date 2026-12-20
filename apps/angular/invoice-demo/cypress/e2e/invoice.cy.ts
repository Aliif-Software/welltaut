/**
 * Invoice Demo: E2E Tests
 *
 * Runs against a live dev server at http://localhost:4200. Selectors use semantic [data-wt-field] and [data-wt-action]
 * attributes on published library controls alongside demo-shell [data-cy] controls.
 */
function clearInitialItems(): void {
  cy.get('[data-wt-action="clear-items"]').click();
  cy.contains('No items added yet').should('be.visible');
}

describe('Invoice Demo', () => {
  beforeEach(() => {
    cy.visit('/');
  });

  it('should load the invoice page with sample line items', () => {
    cy.contains('h1', 'Invoice').should('be.visible');
    cy.contains('Complete the form').should('be.visible');
    cy.get('wt-collection tbody tr').should('have.length', 5);
  });

  describe('Line item calculations', () => {
    beforeEach(() => {
      clearInitialItems();
    });

    it('adds an item and shows it in the table', () => {
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".description"]').should('exist');
    });

    it('calculates line total from quantity * unit price', () => {
      cy.get('[data-wt-action="add-item"]').click();

      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".quantity"]').clear().type('2');
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".unitPrice"]').clear().type('100').blur();

      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".lineTotal"]').should('contain', '200');
    });

    it('preserves cents beyond the safe integer range in the summary', () => {
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('[data-wt-field$=".description"]').clear().type('Consulting');
      cy.get('[data-wt-field$=".quantity"]').clear().type('1');
      cy.get('[data-wt-field$=".unitPrice"]').clear().type('9007199254740993.005').blur();
      cy.get('[data-wt-field$=".unitPrice"]').should('have.value', '9007199254740993.005');
      cy.contains('Subtotal').siblings().should('contain', '9,007,199,254,740,993.01');
    });

    it('updates the order summary subtotal', () => {
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".description"]').clear().type('Consulting');
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".quantity"]').clear().type('2');
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".unitPrice"]').clear().type('100').blur();

      cy.contains('Subtotal').siblings().should('contain', '200');
    });

    it('calculates tax at 8% of taxable amount', () => {
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".description"]').clear().type('Consulting');
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".quantity"]').clear().type('1');
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".unitPrice"]').clear().type('100').blur();

      cy.contains('span.text-dim', /^Tax(?: \(.*\))?$/)
        .siblings()
        .should('contain', '8.00');
    });

    it('hides the discount section when subtotal is <= 1000 and shows it when subtotal exceeds 1000', () => {
      cy.contains('Discount (').should('not.exist');

      cy.get('[data-wt-action="add-item"]').click();
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".quantity"]').clear().type('1');
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".unitPrice"]').clear().type('500').blur();
      cy.contains('Discount (').should('not.exist');

      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".unitPrice"]').clear().type('1100').blur();
      cy.contains('Discount (').should('be.visible');
      cy.contains('-0.00').should('not.exist');

      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".unitPrice"]').clear().type('800').blur();
      cy.contains('Discount (').should('not.exist');
    });

    it('removes an item and updates totals', () => {
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".quantity"]').clear().type('2');
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".unitPrice"]').clear().type('50').blur();

      cy.get('tbody tr').first().find('[data-wt-action="remove-item"]').click();

      cy.contains('No items added yet').should('be.visible');
    });
  });

  describe('Validation', () => {
    it('shows required error when customer name is cleared and blurred', () => {
      cy.get('[data-wt-field="customerName"]').clear().blur();
      cy.contains('Customer name is required').should('be.visible');
    });

    it('shows email error for invalid email', () => {
      cy.get('[data-wt-field="customerEmail"]').clear().type('notanemail').blur();
      cy.contains('Invalid email address').should('be.visible');
    });

    it('enforces strict value > 0 validation on line item quantity', () => {
      clearInitialItems();
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".quantity"]').clear().type('0').blur();
      cy.contains('Quantity must be greater than 0').should('be.visible');

      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".quantity"]').clear().type('2').blur();
      cy.contains('Quantity must be greater than 0').should('not.exist');
    });
  });

  describe('History and sparse-index row identity', () => {
    it('restores removed row on undo and reapplies sparse removal on redo', () => {
      clearInitialItems();
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('[data-wt-action="add-item"]').click();

      cy.get('wt-collection tbody tr').eq(0).find('[data-wt-field$=".description"]').clear().type('Design').blur();
      cy.get('wt-collection tbody tr').eq(0).find('[data-wt-field$=".quantity"]').clear().type('3').blur();
      cy.get('wt-collection tbody tr').eq(1).find('[data-wt-field$=".description"]').clear().type('Engineering').blur();
      cy.get('wt-collection tbody tr').eq(1).find('[data-wt-field$=".quantity"]').clear().type('7').blur();

      cy.get('wt-collection tbody tr')
        .eq(0)
        .find('[data-wt-field$=".description"]')
        .invoke('attr', 'data-wt-field')
        .then((firstDescField) => {
          cy.get('wt-collection tbody tr')
            .eq(1)
            .find('[data-wt-field$=".description"]')
            .invoke('attr', 'data-wt-field')
            .then((secondDescField) => {
              // Remove first row while second row stays intact at its exact sparse index
              cy.get('wt-collection tbody tr').first().find('[data-wt-action="remove-item"]').click();
              cy.get('wt-collection tbody tr').should('have.length', 1);
              cy.get(`[data-wt-field="${firstDescField}"]`).should('not.exist');
              cy.get(`[data-wt-field="${secondDescField}"]`).should('have.value', 'Engineering');

              // Undo restores both rows and their exact field values
              cy.get('[data-cy="undo-btn"]').should('not.be.disabled').click();
              cy.get('wt-collection tbody tr').should('have.length', 2);
              cy.get(`[data-wt-field="${firstDescField}"]`).should('have.value', 'Design');
              cy.get(`[data-wt-field="${secondDescField}"]`).should('have.value', 'Engineering');

              // Redo leaves only the surviving sparse row with its intact values
              cy.get('[data-cy="redo-btn"]').should('not.be.disabled').click();
              cy.get('wt-collection tbody tr').should('have.length', 1);
              cy.get(`[data-wt-field="${firstDescField}"]`).should('not.exist');
              cy.get(`[data-wt-field="${secondDescField}"]`).should('have.value', 'Engineering');
            });
        });
    });
  });
});
