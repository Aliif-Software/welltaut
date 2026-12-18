import { bootstrapApplication } from '@angular/platform-browser';
import { provideRouter, withInMemoryScrolling } from '@angular/router';

import { AppComponent } from './app/app.component';

const loadInvoiceDemo = () =>
  import('./app/demo/invoice-demo.component').then((m) => m.InvoiceDemoComponent);
const loadDocsPanel = () => import('./app/docs-panel.component').then((m) => m.DocsPanelComponent);
const loadPlayground = () =>
  import('./app/playground/playground.component').then((m) => m.PlaygroundComponent);

const routes = [
  { path: '', loadComponent: loadInvoiceDemo },
  { path: 'playground', loadComponent: loadPlayground },
  { path: 'docs', loadComponent: loadDocsPanel },
  { path: 'docs/:page', loadComponent: loadDocsPanel },
  { path: '**', redirectTo: '' },
];

bootstrapApplication(AppComponent, {
  providers: [provideRouter(routes, withInMemoryScrolling({ scrollPositionRestoration: 'top' }))],
}).catch((err) => console.error(err));
