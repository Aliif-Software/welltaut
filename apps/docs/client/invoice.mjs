export function enableInvoice() {
  const panel = document.querySelector('.invoice');
  if (!panel) return;
  const rows = JSON.parse(panel.dataset.rows);
  const input = panel.querySelector('input');
  const total = panel.querySelector('output');
  const note = panel.querySelector('[data-invoice-status]');
  const reset = panel.querySelector('[data-reset]');
  const play = panel.querySelector('[data-play]');
  const buttons = panel.querySelectorAll('[data-step]');
  const initial = Number(input.defaultValue);
  let qty = initial;
  function update(value) {
    if (!Number.isInteger(value) || !rows[value - 1]) {
      input.setAttribute('aria-invalid', 'true');
      note.textContent = 'Enter a whole number from 1 to ' + rows.length + '.';
      total.value = '—';
      reset.hidden = false;
      play.removeAttribute('href');
      return;
    }
    qty = value;
    const row = rows[qty - 1];
    input.removeAttribute('aria-invalid');
    input.value = String(qty);
    total.value = row.total;
    note.textContent = qty + ' × 12.49 = ' + row.total;
    reset.hidden = qty === initial;
    play.href = row.href;
    for (const button of buttons) button.disabled = !rows[qty + Number(button.dataset.step) - 1];
  }
  input.disabled = false;
  for (const button of buttons) {
    button.addEventListener('click', () => update(qty + Number(button.dataset.step)));
  }
  input.addEventListener('input', () => update(input.valueAsNumber));
  reset.addEventListener('click', () => {
    update(initial);
    input.focus();
  });
  update(input.valueAsNumber);
}
