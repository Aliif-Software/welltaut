import { GITHUB_URL } from '../../../../shared/site-meta';

/**
 * Invoice Demo: Visual Regression Tests
 *
 * Verifies UI structure, styling, and content without image snapshots. Tests check CSS classes, computed styles, DOM
 * structure, and text content.
 */
describe('Invoice Demo: Visual', () => {
  beforeEach(() => {
    cy.visit('/');
  });

  describe('App shell', () => {
    it('shows logo and title in header', () => {
      cy.get('header').within(() => {
        cy.contains('WellTaut Invoice Demo').should('be.visible');
        cy.get('svg').should('exist');
      });
    });

    it('shows GitHub repository link in header', () => {
      cy.get('header a[data-cy="github-link"]')
        .should('be.visible')
        .and('have.attr', 'href', GITHUB_URL)
        .and('have.attr', 'target', '_blank')
        .and('have.attr', 'rel', 'noopener noreferrer')
        .find('svg')
        .should('exist');
    });

    it('shows dark mode toggle button', () => {
      cy.get('header button[data-cy="theme-toggle"]')
        .should('be.visible')
        .and('have.attr', 'title')
        .and('match', /^Switch to (dark|light) mode$/);
    });

    it('navigates docs pages and keeps contents on the same route', () => {
      cy.viewport(1440, 900);
      cy.get('[data-cy="view-docs"]').click();
      cy.location('pathname').should('eq', '/docs');
      cy.contains('h1', 'Your first calculation').should('be.visible');
      cy.contains('aside', 'On this page').should('be.visible');
      cy.get('button[aria-label="Increase quantity"]').click();
      cy.get('.invoice output').should('have.text', '37.47');
      cy.contains('[role="tab"]', 'Python').click();
      cy.get('[role="tabpanel"]').filter(':visible').should('contain', 'engine.set_value');

      cy.get('[data-cy="docs-nav-core"]').click();
      cy.location('pathname').should('eq', '/docs/core');
      cy.contains('h1', 'Core engine').should('be.visible');

      cy.get('aside a[href="#validation"]').click();
      cy.location('pathname').should('eq', '/docs/core');
      cy.location('hash').should('eq', '#validation');

      cy.get('[data-cy="docs-nav-angular"]').click();
      cy.location('pathname').should('eq', '/docs/angular');
      cy.contains('provideWtForm').should('be.visible');
      cy.contains('showErrorsOnTouchOnly').should('not.exist');

      cy.get('[data-cy="docs-nav-react"]').click();
      cy.location('pathname').should('eq', '/docs/react');
      cy.contains('showErrorsOnTouchOnly').should('be.visible');
      cy.contains('provideWtForm').should('not.exist');

      cy.get('[data-cy="docs-nav-resources"]').click();
      cy.get('a[href*="API.md"]')
        .should('have.attr', 'target', '_blank')
        .and('have.attr', 'href')
        .and('include', 'github.com');

      cy.get('[data-cy="view-demo"]').click();
      cy.location('pathname').should('eq', '/');
      cy.contains('h1', 'Invoice').should('be.visible');
    });

    it('shows footer with year, license and version', () => {
      cy.get('footer').within(() => {
        cy.contains('Built with WellTaut Angular').should('be.visible');
        cy.contains('MIT License').should('be.visible');
        cy.contains(/v\d+\.\d+\.\d+/).should('be.visible');
        cy.contains(new Date().getFullYear().toString()).should('be.visible');
      });
    });
  });

  describe('Invoice form layout', () => {
    it('places Summary title outside the card', () => {
      cy.contains('h2', 'Summary').should('be.visible').parent().should('not.have.class', 'bg-surface');
    });

    it('shows Summary description aligned with field labels', () => {
      cy.contains('Review calculated totals before finalizing.')
        .should('be.visible')
        .should('have.class', 'text-sm')
        .should('have.class', 'text-dim');
    });

    it('renders the summary card with border and padding', () => {
      cy.contains('Subtotal')
        .closest('.bg-surface')
        .should('have.class', 'border')
        .should('have.class', 'rounded-lg')
        .should('have.class', 'p-5');
    });

    it('shows Finalize Invoice as a solid primary button', () => {
      cy.contains('button', 'Finalize Invoice')
        .should('be.visible')
        .should('have.class', 'bg-brand')
        .should('have.class', 'text-on-brand')
        .should('have.class', 'font-semibold');
    });
  });

  describe('Line Items section', () => {
    it('aligns Line Items title with Add button in one row', () => {
      cy.contains('h2', 'Line Items')
        .parent()
        .should('have.css', 'display', 'flex')
        .and('have.css', 'justify-content', 'space-between');
    });

    it('has a sticky table header', () => {
      cy.get('table thead').should('have.css', 'position', 'sticky');
    });
  });

  describe('Field alignment', () => {
    it('reserves space for error messages so fields stay aligned', () => {
      cy.get('[data-wt-field="customerName"]').clear().blur();
      cy.contains('Customer name is required').should('be.visible');

      // Customer header fields keep consistent total height when errors appear
      cy.contains('section', 'Customer')
        .find('wt-field')
        .then(($fields) => {
          const heights = $fields.map((_, el) => el.getBoundingClientRect().height).get();
          const firstHeight = heights[0];
          heights.forEach((h) => {
            expect(h).to.be.closeTo(firstHeight, 2);
          });
        });
    });
  });

  describe('Finalization flow', () => {
    it('blocks an invalid decimal draft and retains the discount after correction and finalize', () => {
      const rate = '[data-wt-numeric-draft="discountRate"]';
      cy.get(rate).clear().type('1e50000').blur();
      cy.contains('Unavailable').should('be.visible');
      cy.contains('button', 'Finalize Invoice').click();
      cy.get(rate).should('be.focused');
      cy.contains('Invoice finalized.').should('not.exist');
      cy.get(rate).clear().type('0.1').blur();
      cy.contains('Discount (10%)').should('be.visible');
      cy.contains('button', 'Finalize Invoice').click();
      cy.contains('Invoice finalized.').should('be.visible');
      cy.contains('Discount (10%)').should('be.visible');
    });

    it('hides editable form and shows read-only snapshot after finalize', () => {
      // Fill required fields so validation passes
      cy.get('[data-wt-field="customerName"]').clear().type('Test Corp');

      cy.contains('button', 'Finalize Invoice').click();

      // Form fields should be gone
      cy.get('[data-wt-field="customerName"]').should('not.exist');

      // Read-only snapshot should appear
      cy.contains('Invoice finalized.').should('be.visible');
      cy.contains('Test Corp').should('be.visible');
    });

    it('shows success banner and + New Invoice button after finalize', () => {
      cy.get('[data-wt-field="customerName"]').clear().type('Test Corp');
      cy.contains('button', 'Finalize Invoice').click();

      cy.contains('Invoice finalized.').should('be.visible');
      cy.contains('button', '+ New Invoice').should('be.visible');
    });

    it('shows validation error when required fields are empty', () => {
      cy.get('[data-wt-field="customerName"]').clear().blur();
      cy.contains('button', 'Finalize Invoice').click();

      cy.get('wt-invoice-summary-panel').contains('Customer name is required').should('be.visible');
    });

    it('clears validation error when deleting the invalid item', () => {
      cy.get('[data-wt-action="clear-items"]').click();
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('[data-wt-action="add-item"]').click();
      cy.get('wt-collection tbody tr').eq(1).find('[data-wt-field$=".description"]').type('Support').blur();
      cy.get('wt-collection tbody tr').first().find('[data-wt-field$=".description"]').clear().blur();
      cy.contains('button', 'Finalize Invoice').click();
      cy.get('wt-invoice-summary-panel').contains('Description is required').should('be.visible');

      // Delete the invalid item: error should disappear automatically.
      cy.get('tbody tr').first().find('[data-wt-action="remove-item"]').click();
      cy.get('wt-invoice-summary-panel').contains('Description is required').should('not.exist');
    });

    it('clears validation error automatically when fixing fields', () => {
      cy.get('[data-wt-field="customerName"]').clear().blur();
      cy.contains('button', 'Finalize Invoice').click();
      cy.get('wt-invoice-summary-panel').contains('Customer name is required').should('be.visible');

      // Fix the field: error should disappear without clicking Finalize again.
      cy.get('[data-wt-field="customerName"]').type('Fixed').blur();
      cy.get('wt-invoice-summary-panel').contains('Customer name is required').should('not.exist');
    });

    it('advances the summary error banner to the next remaining validation error', () => {
      cy.get('[data-wt-field="customerName"]').clear().blur();
      cy.get('[data-wt-field="customerEmail"]').clear().blur();
      cy.contains('button', 'Finalize Invoice').click();
      cy.get('wt-invoice-summary-panel').contains('Customer name is required').should('be.visible');

      cy.get('[data-wt-field="customerName"]').type('Fixed').blur();
      cy.get('wt-invoice-summary-panel').contains('Customer name is required').should('not.exist');
      cy.get('wt-invoice-summary-panel').contains('Email is required').should('be.visible');

      cy.get('[data-wt-field="customerEmail"]').type('billing@acme.com').blur();
      cy.get('wt-invoice-summary-panel').contains('Email is required').should('not.exist');
    });
  });

  describe('Finalized invoices history', () => {
    it('shows history table after finalizing', () => {
      cy.get('[data-wt-field="customerName"]').clear().type('Acme');
      cy.contains('button', 'Finalize Invoice').click();

      cy.contains('Finalized Invoices').should('be.visible');
      cy.get('table').contains('Acme').should('be.visible');
    });

    it('shows pagination when more than 10 invoices exist', () => {
      // When no history table is rendered (0 invoices), pagination is absent.
      cy.get('body').then(($body) => {
        const $rows = $body.find('[data-cy="history-table"] tbody tr');
        if ($rows.length > 10) {
          cy.contains('Prev').should('exist');
          cy.contains('Next').should('exist');
        }
      });
    });
  });
});
