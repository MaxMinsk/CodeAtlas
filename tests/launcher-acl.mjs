// Run after cargo test/build. Check Tauri's generated manifest, including
// what the bundled launcher actually calls instead of a mock invoke handler.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const text=path=>readFileSync(new URL('../desktop/'+path,import.meta.url),'utf8')
const acl=JSON.parse(text('gen/schemas/acl-manifests.json'))['__app-acl__'].permissions
const config=JSON.parse(text('tauri.conf.json'))
const launcher=config.app.security.capabilities.find(c=>c.identifier==='launcher')
assert.deepEqual(launcher.windows,['main'])
const allowed=new Set(launcher.permissions.flatMap(id=>acl[id]?.commands.allow??[]))
const commands=['ui/launcher.js','ui/checkout-activity.js'].flatMap(file=>
  Array.from(text(file).matchAll(/invoke\('([a-z_]+)'/g),m=>m[1]))
const registered=text('src/main.rs').split('tauri::generate_handler![')[1].split(']')[0]
for(const name of new Set([...commands,'open_project','save_project','update_accounts','set_update_account','desktop_theme'])){
  assert(allowed.has(name),'Missing launcher permission for '+name)
  assert(new RegExp('\\b'+name+'\\b').test(registered),'Missing command '+name)
  if(name.includes('update'))assert(!acl['editor-projects'].commands.allow.includes(name))
}
console.log('PASS: generated Tauri permissions cover launcher IPC and isolate update accounts')
