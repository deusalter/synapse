// Prepare a Windows release locally. Never publish or install from this script.
// Only the final Tauri bundling process needs the private key.
import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Use x64 Windows to build this release.');
process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const cli = resolve('node_modules/@tauri-apps/cli/tauri.js');
const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json','utf8'));
const {version} = config;
function tauri(args, env) {
  const run = spawnSync(process.execPath, [cli, ...args], {stdio:'inherit', env});
  if (run.status !== 0) throw Error('Tauri ' + args[0] + ' failed.');
}
const buildEnv = {...process.env};
delete buildEnv.TAURI_SIGNING_PRIVATE_KEY;
delete buildEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
if (!process.argv.includes('--bundle-only')) tauri(['build','--ci','--no-bundle'],buildEnv);

function localSigningKey() {
  // Windows user-scoped DPAPI. The decrypted key is never written to disk.
  const read = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command', [
    "$ErrorActionPreference = 'Stop'",
    "$path = Join-Path $HOME '.tauri\\synapse-updater.key.dpapi'",
    "$secret = ConvertTo-SecureString (Get-Content -LiteralPath $path -Raw)",
    "[Console]::Write(([System.Management.Automation.PSCredential]::new('local',$secret)).GetNetworkCredential().Password)",
  ].join('\n')], {windowsHide:true,encoding:'utf8'});
  if (read.status !== 0 || !read.stdout.trim()) throw Error('No local updater key. Set TAURI_SIGNING_PRIVATE_KEY for this build.');
  return read.stdout.trim();
}
tauri(['bundle','--ci','--bundles','nsis','--config',JSON.stringify({bundle:{createUpdaterArtifacts:true}})], {
  ...process.env, TAURI_SIGNING_PRIVATE_KEY:process.env.TAURI_SIGNING_PRIVATE_KEY || localSigningKey(),
});

const dir = resolve('src-tauri/target/release/bundle/nsis');
const name = 'SYNAPSE_' + version + '_x64-setup.exe';
const installer = readFileSync(resolve(dir,name));
const signature = readFileSync(resolve(dir,name+'.sig'),'utf8').trim();
// Validate the generated minisign signature against the exact key in this client.
// This catches inadvertently using another project's private key before publication.
function payload(encoded) {
  const line = Buffer.from(encoded,'base64').toString('utf8').split(/\r?\n/)[1];
  return Buffer.from(line,'base64');
}
const pub = payload(config.plugins.updater.pubkey);
const sig = payload(signature);
const key = createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),pub.subarray(10)]),format:'der',type:'spki'});
const message = sig.toString('ascii',0,2)==='ED' ? createHash('blake2b512').update(installer).digest() : installer;
if (!pub.subarray(2,10).equals(sig.subarray(2,10)) || !verify(null,message,key,sig.subarray(10))) {
  throw Error('Installer signature does not match the public key in the app.');
}
const manifest = {
  version, pub_date:new Date().toISOString(),
  platforms:{'windows-x86_64':{signature,url:'https://github.com/deusalter/synapse/releases/download/v'+version+'/'+name}},
};
writeFileSync(resolve(dir,'latest.json'),JSON.stringify(manifest,null,2)+'\n');
console.log('Verified the updater signature for v'+version+'. Release files are in '+dir);
