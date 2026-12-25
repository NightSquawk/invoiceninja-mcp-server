import { readdir, readFile, writeFile } from 'node:fs/promises';
const root=new URL('../src/catalog/',import.meta.url);const catalog={index:JSON.parse(await readFile(new URL('index.json',root),'utf8')),endpoints:{}};
for(const file of await readdir(new URL('endpoints/',root)))if(file.endsWith('.json'))catalog.endpoints[file.slice(0,-5)]=JSON.parse(await readFile(new URL('endpoints/'+file,root),'utf8'));
if(Object.keys(catalog.endpoints).length!==catalog.index.endpointCount)throw Error('Incomplete Invoice Ninja catalog');
await writeFile(new URL('catalog.generated.json',import.meta.url),JSON.stringify(catalog));console.log(`Bundled ${catalog.index.endpointCount} Invoice Ninja endpoints`);
