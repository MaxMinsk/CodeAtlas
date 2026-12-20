import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setImmediate} from 'node:timers/promises'
import {runInNewContext} from 'node:vm'
import {editorDesktop} from '../wwwroot/desktop.js'

// Desktop views have separate origins and share only the native preference.
function themeWindow(invoke){
  const root={dataset:{}},events={},feedback={}
  let Picker,picker,value
  runInNewContext(readFileSync(new URL('../wwwroot/theme.js',import.meta.url),'utf8'),{
    window:{__TAURI__:{core:{invoke}},addEventListener:(event,cb)=>{events[event]=cb}},
    document:{documentElement:root,querySelectorAll:()=>picker?[picker]:[]},
    localStorage:{getItem:()=>value,setItem:(_,next)=>{value=next}},
    customElements:{define:(_,type)=>{Picker=type}},
    HTMLElement:class {querySelectorAll(){return []} querySelector(){return feedback}}
  })
  picker=new Picker()
  picker.connectedCallback()
  return {root,feedback,focus:events.focus,choose:theme=>picker.onchange({target:{value:theme}})}
}

test('launcher and editor resync on focus after a transient native read failure',async()=>{
  let saved='graphite',fail=true
  const native=async(command,{theme})=>{
    assert.equal(command,'desktop_theme')
    if(fail)throw Error('unavailable')
    if(theme)saved=theme
    return saved
  }
  const editor=themeWindow(native)
  await setImmediate()
  assert.match(editor.feedback.textContent,/unavailable/)
  fail=false
  const launcher=themeWindow(native)
  launcher.choose('rider')
  await setImmediate()
  await editor.focus()
  assert.equal(editor.root.dataset.theme,'rider')
  assert.equal(editor.feedback.textContent,'')
  fail=true
  editor.choose('indigo')
  await setImmediate()
  fail=false
  await editor.focus()
  assert.equal(editor.root.dataset.theme,'indigo')
  assert.match(editor.feedback.textContent,/Could not save/)
  editor.choose('graphite')
  await setImmediate()
  await launcher.focus()
  assert.equal(launcher.root.dataset.theme,'graphite')
})

test('slow theme reads cannot undo a newer focus or local choice',async()=>{
  const reads=[]
  const view=themeWindow((_,{theme})=>theme||new Promise(resolve=>reads.push(resolve)))
  await setImmediate()
  const refresh=view.focus()
  await setImmediate()
  reads[1]('graphite')
  await refresh
  reads[0]('rider')
  await setImmediate()
  assert.equal(view.root.dataset.theme,'graphite')
  const stale=view.focus()
  await setImmediate()
  view.choose('indigo')
  reads[2]('rider')
  await stale
  assert.equal(view.root.dataset.theme,'indigo')
})

test('browser does not advertise desktop actions',()=>{
  assert.equal(editorDesktop(undefined),null)
})

test('project menu and return to launcher use different close policies',async()=>{
  const calls=[]
  const desktop=editorDesktop(async(...args)=>calls.push(args))
  await desktop.showProjects('projects')
  await desktop.showProjects('projects',true)
  await desktop.switchProject('id')
  await desktop.saveDefaultBranch('origin/develop')
  await desktop.exportDiagnostics({failures:[]})
  assert.deepEqual(calls,[
    ['show_projects',{action:'projects'}],
    ['show_projects',{action:'projects',closeEditor:true}],
    ['switch_project',{id:'id'}],
    ['save_default_branch',{branch:'origin/develop'}],
    ['export_diagnostics',{failures:[]}]
  ])
})

test('launcher failures are visible to the editor and allow a retry',async()=>{
  let attempts=0
  const desktop=editorDesktop(async()=>{
    if(!attempts++)throw Error('unavailable')
    return ['project']
  })
  await assert.rejects(desktop.listProjects(),/unavailable/)
  assert.deepEqual(await desktop.listProjects(),['project'])
})
