import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const here=dirname(fileURLToPath(import.meta.url)); assert.ok(process.env.R87_PACKAGE_ROOT);
const manifest={scenarios:[],packageRoot:process.env.R87_PACKAGE_ROOT};
for(const scenario of ['purchase','dispatch','inspection']) {
 const run=(script, env, log) => { const r=spawnSync(process.execPath,[join(here,script)],{env:{...process.env,...env},encoding:'utf8',maxBuffer:8*1024*1024});writeFileSync(join(here,log),r.stdout+'\n'+r.stderr);if(r.status!==0)throw new Error(log+': '+r.stdout.slice(-1500)+r.stderr.slice(-1000));const result=JSON.parse(r.stdout.trim().split('\n').at(-1));assert.equal(result.status,'passed');return result.receipt; };
 const setup=run('reuse-browser.mjs',{R87_SCENARIO:scenario},'package-ui-'+scenario+'.log'); console.log(scenario+' setup passed');
 const workflow=run('reuse-workflow-browser.mjs',{R87_SCENARIO:scenario==='dispatch'?'workorder':scenario,R87_TABLE_RECEIPT:setup},'package-workflow-'+scenario+'.log');
 manifest.scenarios.push({scenario,setup,workflow});writeFileSync(join(here,'package-ui-manifest.json'),JSON.stringify(manifest,null,2)+'\n');console.log(scenario+' workflow passed');
}
