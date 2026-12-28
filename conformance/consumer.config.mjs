import {fileURLToPath} from 'node:url';
import {basename} from 'node:path';

// The suite directories and environments match each workspace package.
// Resolve core and adapter through the built Blood distribution.
const entry=name=>fileURLToPath(new URL('../build/blood/core/'+name,import.meta.url));
const source=name=>fileURLToPath(new URL('../packages/'+name+'/src/index.ts',import.meta.url));
export default {
  test:{dir:'tests',environment:basename(process.cwd())==='invoice-demo'?'jsdom':'node'},
  resolve:{alias:[
    {find:'@welltaut/core/adapter',replacement:entry('dist/adapter.mjs')},
    {find:'@welltaut/core/package.json',replacement:entry('package.json')},
    {find:/^@welltaut\/core$/,replacement:entry('dist/index.mjs')},
    {find:/^@welltaut\/json-schema$/,replacement:source('json-schema')},
    {find:/^@welltaut\/react$/,replacement:source('react')},
  ]}
};
