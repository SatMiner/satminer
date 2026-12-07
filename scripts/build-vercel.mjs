import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { loadPracticeGatewayConfig } from '../server/practice-gateway.mjs';

const practiceMode = loadPracticeGatewayConfig() ? 'server' : 'local';

const root = new URL('../', import.meta.url);
const output = new URL('.vercel-static/', root);
const source = new URL('app/', root);
const mine = await readFile(new URL('mine.html', source), 'utf8');
if (!/<body\b/.test(mine)) throw new Error('The console page requires a body element.');

await rm(output, { recursive: true, force: true });
await mkdir(output);
await cp(source, output, { recursive: true });
await cp(new URL('lib/', root), new URL('lib/', output), { recursive: true });
await cp(new URL('deployment.json', root), new URL('deployment.json', output));
await writeFile(new URL('mine.html', output), mine.replace(/<body\b/, `<body data-practice-mode="${practiceMode}" data-practice-activity="off"`));
