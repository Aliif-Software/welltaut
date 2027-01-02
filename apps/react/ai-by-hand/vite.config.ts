import {fileURLToPath} from 'node:url'
import {defineConfig} from 'vite'

const workspace=(path:string)=>fileURLToPath(new URL('../../../packages/'+path,import.meta.url))
export default defineConfig({
 resolve:{alias:[
 {find:'@welltaut/core/adapter',replacement:workspace('core/src/adapter.ts')},
 {find:'@welltaut/core/package.json',replacement:workspace('core/package.json')},
 {find:/^(?:welltaut|@welltaut\/core)$/,replacement:workspace('core/src/index.ts')},
 {find:/^@welltaut\/react$/,replacement:workspace('react/src/index.ts')},
 ]},
 build:{rolldownOptions:{output:{codeSplitting:{groups:[{name:'welltaut',test:/packages\/core\//}]}}}},
})
