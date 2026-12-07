import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, resolve, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const pageFiles={'/':'index.html','/mine':'mine.html','/brand':'brand.html','/verify':'verify.html','/recover':'recover.html'};
let checked=0;const errors=[];
async function walk(folder){for(const e of await readdir(folder,{withFileTypes:true})){const p=resolve(folder,e.name);if(e.isDirectory())await walk(p);else if(['.mjs','.js'].includes(extname(p))){const r=spawnSync(process.execPath,['--check',p],{encoding:'utf8'});if(r.status)errors.push(r.stderr);checked++;}else if(extname(p)==='.html'){const s=await readFile(p,'utf8');for(const match of s.matchAll(/(?:src|href)=["'](\/[^"'#?]*)/g)){const u=match[1];const f=u.startsWith('/lib/')?resolve(root,u.slice(1)):u==='/deployment.json'?resolve(root,'deployment.json'):resolve(root,'app',pageFiles[u]??u.slice(1));try{await stat(f);}catch{errors.push(`${relative(root,p)} references missing ${u}`);}}}}}
await walk(resolve(root,'app'));await walk(resolve(root,'lib'));
const release=JSON.parse(await readFile(resolve(root,'deployment.json'),'utf8'));
if(release.liveEnabled===true||release.status==='verified')errors.push('Preview must remain blocked until real deployment verification.');
if(errors.length){console.error(errors.join('\n'));process.exitCode=1;}else console.log(`Checked ${checked} scripts, local HTML asset links, and blocked release configuration.`);
