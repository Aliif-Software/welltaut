// Apply preferences before the stylesheet paints. Storage can be unavailable in a private window.
try {
  const theme = localStorage.getItem('theme') || localStorage.getItem('welltaut-docs-theme');
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = theme ? theme === 'dark' : systemDark;
  document.documentElement.classList.toggle('dark', dark);
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch {
  // Use the OS preference.
}
