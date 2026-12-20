import test from 'node:test'
import assert from 'node:assert/strict'
import {editorDesktop} from '../wwwroot/desktop.js'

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
