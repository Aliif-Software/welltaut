// Apply preferences before the stylesheet paints. Storage can be unavailable in a private window.
try {
  const theme = localStorage.getItem('welltaut-docs-theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch {
  // Use the OS preference.
}
