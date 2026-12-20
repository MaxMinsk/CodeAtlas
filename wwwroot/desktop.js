// Only the editor's native operations belong here. Browser sessions have
// no launcher, and must use the HTTP diagnostics endpoint instead.
/** @param {((command:string, args?:object)=>Promise<any>) | undefined} invoke */
export function editorDesktop(invoke){
  if(!invoke)return null
  return {
    listProjects:()=>invoke('project_switcher'),
    switchProject:id=>invoke('switch_project',{id}),
    showProjects:(action,closeEditor=false)=>invoke('show_projects',closeEditor?{action,closeEditor}:{action}),
    saveDefaultBranch:branch=>invoke('save_default_branch',{branch}),
    exportDiagnostics:failures=>invoke('export_diagnostics',failures)
  }
}

export const desktop=editorDesktop(globalThis.__TAURI__?.core?.invoke)
