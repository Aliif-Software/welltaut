// Keep the scenario portable between Node and workerd. The worker test does
// not enable Node compatibility or allow runtime JavaScript compilation.
export async function checkEdge(app) {
  const request = (body) =>
    app.fetch(
      new Request('https://example.test/evaluate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }),
    );
  const invoice = JSON.stringify({
    items: [
      { description: 'Review', quantity: 10, unitPrice: '150' },
      { description: 'Shipping', quantity: 5, unitPrice: '100' },
    ],
    inputs: { discountRate: '0.1' },
    clock: Date.UTC(2026, 2, 15, 12),
    idPrefix: 'invoice',
  });
  for (const reply of await Promise.all([request(invoice), request(invoice)])) {
    if (reply.status !== 200) throw new Error('Invoice failed with HTTP ' + reply.status + ' ' + (await reply.text()));
    const { values, changeSet } = await reply.json();
    if (values.total !== '1944') throw new Error('Unexpected invoice total ' + values.total);
    if (changeSet.transactionId !== 'invoice-1') throw new Error('Shared state between independent requests');
  }
  if ((await request('{')).status !== 400) throw new Error('Invalid JSON should return 400');
}
