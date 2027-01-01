import { build } from 'esbuild';

import { root } from './catalog.mjs';

// Bundle from source so a documentation preview also works before the packages have been built.
async function loadPlayground() {
  const bundle = await build({
    absWorkingDir: root,
    stdin: {
      contents: `
        export { WtEngine, CommandType, toStructuredData } from './packages/core/src/index.ts';
        export { encodeSharePayload } from './apps/shared/playground/share.ts';
        export { SHARE_PAYLOAD_VERSION, SchemaFormat, ShareMode } from './apps/shared/playground/constants.ts';`,
      resolveDir: root,
    },
    alias: {
      '@welltaut/core/package.json': './packages/core/package.json',
      '@welltaut/core': './packages/core/src/index.ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
  });
  return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
}

// Use the playground's own share format and the inputs the engine compiled.
// Nothing in this module or the engine has to ship with the reading interface.
export async function preparePlayground(pages) {
  const {
    WtEngine,
    CommandType,
    toStructuredData,
    encodeSharePayload,
    SchemaFormat,
    ShareMode,
    SHARE_PAYLOAD_VERSION,
  } = await loadPlayground();
  const rows = [];
  for (const { slug, tokens } of pages) {
    for (const token of tokens) {
      if (token.type !== 'fence' || token.info !== 'json playground') continue;
      const schema = JSON.parse(token.content);
      const engine = new WtEngine();
      async function share() {
        const link = await encodeSharePayload({
          v: SHARE_PAYLOAD_VERSION,
          mode: ShareMode.Inputs,
          schemaFormat: SchemaFormat.WellTaut,
          schema,
          data: toStructuredData(engine, { includeComputed: false }),
        });
        if (!link.ok) throw new Error(link.message);
        return '/playground' + link.hash;
      }
      try {
        engine.compile(schema);
        token.meta = { play: await share() };
        if (slug !== 'core') continue;
        // The landing page is the same schema as the first example in the Core guide.
        for (let qty = 1; qty <= 12; qty++) {
          engine.dispatch({ type: CommandType.SetValue, path: 'qty', payload: qty });
          const { value } = engine.explain('total');
          if (typeof value !== 'string') throw new Error('Invoice total should be a decimal string');
          const [units, cents = ''] = value.split('.');
          rows.push({ total: units + '.' + cents.padEnd(2, '0'), href: await share() });
        }
      } catch (error) {
        throw new Error('Cannot open the ' + slug + ' example in the playground', { cause: error });
      } finally {
        engine.destroy();
      }
    }
  }
  if (rows.length !== 12) throw new Error('Expected one invoice schema in the Core guide');
  return rows;
}
