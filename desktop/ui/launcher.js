import {lastChange,orderedProjects,trackCheckouts} from './checkout-activity.js'

const $ = selector => document.querySelector(selector)
const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const icon = name => `<svg aria-hidden="true"><use href="./icons.svg#${name}"></use></svg>`
const invoke = (command,args={}) => window.__TAURI__.core.invoke(command,args)
const failure = error => typeof error==='string' ? error : error?.message || 'The operation could not be completed.'
const dialog = $('#dialog')
const projectMessage = $('#project-message')
const backendMessage = $('#backend-message')
const updateMessage = $('#update-message')
const projectList = $('#project-list')
const filter = $('#project-filter')
const uiFailures={errors:0,rejected:0}
window.addEventListener('error',()=>uiFailures.errors++)
window.addEventListener('unhandledrejection',()=>uiFailures.rejected++)

$('#save-report').addEventListener('click',async event=>{
  const button=event.currentTarget, feedback=$('#report-message')
  button.disabled=true
  message(feedback,'Preparing diagnostics…')
  try{
    const saved=await invoke('export_diagnostics',uiFailures)
    message(feedback,saved?'Saved locally. Review the ZIP before sharing.':'')
  }catch(error){message(feedback,failure(error),'error')}
  finally{button.disabled=false}
})

let state = null
let working = false
let updating = false
let visibleProjects = []
const checkouts=trackCheckouts({invoke,projects:()=>state?.git?state.projects:[],list:projectList,render:renderProjects})

function message(element,text='',kind=''){
  element.textContent=text
  element.hidden=!text
  if(kind)element.dataset.kind=kind
  else delete element.dataset.kind
}

function defaults(project){
  return {
    path:project.path,name:project.name,branch:'HEAD',unity:!!project.unity,
    unityRefs:project.unityRefs??null,github:project.github??null,gitAuth:false,offline:false,
    watch:60,watchPrs:0,autoFetch:0,noCache:false,textOnly:false,maxKiB:1024,
    includes:[],excludes:[],defines:[]
  }
}

function projectRow(project,index){
  const {checkout}=project
  const branch=project.branch||'HEAD'
  const shared=checkout&&(branch==='HEAD'||branch===checkout.branch)
  const code=shared?checkout.branch:branch
  const codeTitle=branch==='HEAD'?'Follow checkout (HEAD)':'Pinned to '+branch
  const files=checkout&&checkout.count+' '+(checkout.count===1?'file':'files')
  const disabled=working||!state.git?'disabled':''
  return `<li class="project" data-project="${index}">
    <button class="project-open" type="button" ${disabled} aria-label="Open ${escape(project.name)} · Code · ${escape(code)}${shared?' · HEAD':''}">
      <span class="project-icon">${icon(project.unity?'box':'folder')}</span>
      <span class="project-data">
        <span class="project-title"><strong>${escape(project.name)}</strong><span title="Last local change">${lastChange(checkout?.changed)}</span></span>
        <span class="project-path" title="${escape(project.path)}">${escape(project.path)}</span>
      </span>
      <span class="project-branch" title="${escape(codeTitle)}">${icon('git-branch')}<strong>Code</strong><span>${escape(code)}</span>${shared?'<small>HEAD</small>':''}</span>
    </button>
    ${checkout?`<button class="project-changes" type="button" data-local ${disabled} title="Review local changes" aria-label="Open ${escape(project.name)} · Changes · ${escape(checkout.branch)} · ${files}">
      <strong>Changes</strong>${shared?'':'<span>'+escape(checkout.branch)+'</span>'}${files}
    </button>`:''}
    <div class="project-actions">
      <button class="icon-button" type="button" data-edit title="Edit project settings" aria-label="Edit ${escape(project.name)}" ${working?'disabled':''}>${icon('settings')}</button>
      ${project.linked?'<span class="linked-worktree" title="Linked worktree">'+icon('git-fork')+'</span>':`<button class="icon-button" type="button" data-forget title="Remove from recent projects" aria-label="Remove ${escape(project.name)} from recent projects" ${working?'disabled':''}>${icon('x')}</button>`}
    </div>
  </li>`
}

function renderProjects(){
  const records=orderedProjects(state?.projects??[],checkouts.activity)
  const query=filter.value.trim().toLocaleLowerCase()
  visibleProjects=records.filter(project=>[project.name,project.path,project.branch,project.github,project.checkout?.branch]
    .some(value=>value?.toLocaleLowerCase().includes(query)))
  $('#recent').hidden=!records.length
  $('#empty').hidden=!state || !!records.length
  $('#open-folder').disabled=working || !state?.git
  $('#clone').disabled=working || !state?.git
  projectList.innerHTML=visibleProjects.map(projectRow).join('') || (records.length?'<li class="no-matches">No projects match your search.</li>':'')
}

function tools(){
  $('#sidebar-version').textContent=state?.version?'Version '+state.version:''
  $('#update-version').textContent=state?.version?'Installed version '+state.version:'CodeAtlas Desktop'
  $('#git-version').textContent=state?.git??'Not found'
  $('#gh-version').textContent=state?.gh??'Not found'
  $('#git-version').classList.toggle('tool-missing',!state?.git)
  message(projectMessage,state.git?'':'Git is required to open or clone repositories. Install Git, then reopen CodeAtlas.',state.git?'':'warning')
  renderProjects()
}

function remember(project,opened){
  checkouts.schedule()
  const index=state.projects.findIndex(entry=>entry.path===project.path)
  if(opened || index<0)state.projects=[project,...state.projects.filter(entry=>entry.path!==project.path)]
  else state.projects[index]=project
  renderProjects()
}

async function projectTask(task,progress=''){
  if(working)return
  working=true
  $('#projects').setAttribute('aria-busy','true')
  renderProjects()
  message(projectMessage,progress)
  try{await task()}
  catch(error){message(projectMessage,failure(error),'error')}
  finally{
    working=false
    $('#projects').removeAttribute('aria-busy')
    renderProjects()
    if(projectMessage.textContent===progress)message(projectMessage)
  }
}

function modal(title,body){
  dialog.innerHTML=`<header class="dialog-heading"><h2 id="dialog-title">${escape(title)}</h2>
    <button type="button" data-close class="icon-button" aria-label="Close">${icon('x')}</button></header>${body}`
  if(!dialog.open)dialog.showModal()
  dialog.scrollTop=0
  return dialog.querySelector('form')
}

function modalBusy(form,busy){
  form.querySelector('fieldset').disabled=busy
  dialog.querySelector('[data-close]').disabled=busy
  for(const button of form.querySelectorAll('button[type=submit]'))button.disabled=busy
  dialog.toggleAttribute('data-busy',busy)
}

const checked = value => value?'checked':''
const lines = value => value.split(/\r?\n/).map(item=>item.trim()).filter(Boolean)

function editor(meta,saved=null){
  const project={...defaults(meta),...saved,path:meta.path,name:meta.name,github:meta.github??null}
  project.unityRefs??=meta.unityRefs
  const branches=[...new Set([project.branch,...(meta.branches??[]),'HEAD'])]
  const analysis=project.textOnly?'text':project.unity?'unity':'csharp'
  const mode=(value,label,help)=>`<label class="toggle">
    <input type="radio" name="analysis" value="${value}" ${checked(analysis===value)} aria-labelledby="mode-${value}" aria-describedby="help-${value}">
    <span><strong id="mode-${value}">${label}</strong><small id="help-${value}">${help}</small></span>
  </label>`
  const seconds=(name,label,value,help)=>`<label class="field"><span>${label}</span><input type="number" name="${name}" value="${escape(value)}" min="0" max="86400" step="1" required><small>${help}</small></label>`
  const toggle=(name,label,help)=>`<label class="toggle"><input type="checkbox" name="${name}" ${checked(project[name])}><span><strong>${label}</strong><small>${help}</small></span></label>`
  const list=(name,label)=>`<label class="field"><span>${label}</span><textarea name="${name}" rows="2" spellcheck="false">${escape((project[name]??[]).join('\n'))}</textarea></label>`
  const form=modal(saved?'Edit project':'Set up project',`<form class="project-form">
    <fieldset class="form-fields">
      <div class="repository-summary">
        <span class="project-icon">${icon(project.unity?'box':'folder')}</span>
        <div><strong>${escape(project.name)}</strong><span class="mono-path">${escape(project.path)}</span>
        ${project.github?`<span class="repository-origin">${icon('git-fork')} ${escape(project.github)}</span>`:''}</div>
      </div>
      <div class="form-grid">
        <label class="field"><span>Open Code on</span><select name="branch" required>${branches.map(branch=>`<option value="${escape(branch)}" ${branch===project.branch?'selected':''}>${branch==='HEAD'?'Follow checkout (HEAD)':escape(branch)}</option>`).join('')}</select></label>
        ${seconds('watch','Refresh index (seconds)',project.watch,'0 disables local ref polling.')}
      </div>
      <div class="form-section">
        <h3 id="analysis-title">Analysis mode</h3>
        <div class="analysis-modes" role="radiogroup" aria-labelledby="analysis-title">
          ${mode('csharp','C#','Resolve C# symbols and references.')}
          ${mode('unity','Unity','Use Unity assembly definitions for C# analysis.')}
          ${mode('text','Text only','Search file names and text. Symbol navigation is off.')}
        </div>
        <div class="path-field" data-unity-refs hidden>
          <label class="field"><span>Unity references folder</span><input name="unityRefs" readonly value="${escape(project.unityRefs??'')}" placeholder="Automatic detection"></label>
          <button type="button" class="secondary" data-pick-refs>Choose folder</button>
          <button type="button" class="icon-button" data-clear-refs title="Clear references folder" aria-label="Clear references folder">${icon('x')}</button>
        </div>
        <p class="field-note" data-refs-note hidden></p>
      </div>
      <details class="advanced">
        <summary>Git and indexing options</summary>
        <div class="advanced-fields">
          <div class="toggle-grid">
            ${toggle('offline','Offline mode','Disable GitHub requests and automatic fetching.')}
            ${toggle('gitAuth','Git HTTPS account','Use saved GitHub credentials for pull requests.')}
            ${toggle('noCache','Disable disk cache','Build the index from Git when opening.')}
          </div>
          <div class="form-grid advanced-numbers">
            ${seconds('watchPrs','Poll GitHub PRs (seconds)',project.watchPrs,'Use 0 or an interval of at least 30 seconds.')}
            ${seconds('autoFetch','Fetch origin (seconds)',project.autoFetch,'0 disables automatic fetching.')}
            <label class="field"><span>Max file size (KiB)</span><input type="number" name="maxKiB" value="${escape(project.maxKiB)}" min="1" max="65536" step="1" required></label>
          </div>
          <p class="field-note">Use one repository-relative filter or preprocessor symbol per line.</p>
          <div class="form-grid advanced-lists">${list('includes','Include paths')}${list('excludes','Exclude paths')}${list('defines','C# defines')}</div>
        </div>
      </details>
    </fieldset>
    <p class="message form-message" role="status" hidden></p>
    <footer class="dialog-footer">
      <button type="submit" class="secondary" value="save">${saved?'Save settings':'Add to recent'}</button>
      <button type="submit" class="primary" value="open" ${state.git?'':'disabled'}>Open project${icon('arrow-right')}</button>
    </footer>
  </form>`)
  const fields=form.elements
  const feedback=form.querySelector('.form-message')
  function sync(){
    const unity=fields.analysis.value==='unity'
    form.querySelector('[data-unity-refs]').hidden=!unity
    const note=form.querySelector('[data-refs-note]')
    note.hidden=!unity
    note.textContent=fields.unityRefs.value
      ?'Select the project root containing Assets and Library/Bee, a reference pack or the installed Editor version folder.'
      :'No Library required. CodeAtlas uses Git settings, matching Editor modules and cached package DLLs when Bee is unavailable. See Backend statistics for missing dependencies.'
    fields.gitAuth.disabled=fields.offline.checked||!project.github
    fields.watchPrs.disabled=fields.offline.checked||fields.noCache.checked||!project.github
    fields.autoFetch.disabled=fields.offline.checked||!project.github
  }
  form.querySelector('.analysis-modes').addEventListener('change',sync)
  fields.offline.addEventListener('change',sync)
  fields.noCache.addEventListener('change',sync)
  sync()
  form.querySelector('[data-clear-refs]').addEventListener('click',()=>{fields.unityRefs.value='';sync()})
  form.querySelector('[data-pick-refs]').addEventListener('click',async()=>{
    modalBusy(form,true)
    message(feedback)
    try{
      const path=await invoke('pick_folder')
      if(path)fields.unityRefs.value=path
    }catch(error){message(feedback,failure(error),'error')}
    finally{modalBusy(form,false);form.querySelector('[value=open]').disabled=!state.git;sync()}
  })
  form.addEventListener('submit',async event=>{
    event.preventDefault()
    const open=event.submitter?.value==='open'
    if(!form.reportValidity() || open&&!state.git)return
    const value=name=>Number(fields[name].value)
    const unity=fields.analysis.value==='unity'
    const updated={
      path:project.path,name:project.name,branch:fields.branch.value,github:project.github,unity,
      unityRefs:unity?fields.unityRefs.value||null:null,
      textOnly:fields.analysis.value==='text',noCache:fields.noCache.checked,offline:fields.offline.checked,
      gitAuth:!fields.gitAuth.disabled&&fields.gitAuth.checked,watch:value('watch'),
      watchPrs:fields.watchPrs.disabled?0:value('watchPrs'),autoFetch:fields.autoFetch.disabled?0:value('autoFetch'),
      maxKiB:value('maxKiB'),includes:lines(fields.includes.value),excludes:lines(fields.excludes.value),defines:lines(fields.defines.value)
    }
    if(updated.watchPrs>0 && updated.watchPrs<30){
      message(feedback,'Set pull request polling to 0 or at least 30 seconds.','error')
      form.querySelector('details').open=true
      fields.watchPrs.focus()
      return
    }
    modalBusy(form,true)
    message(feedback,open?'Opening '+project.name+'…':'Saving project settings…')
    try{
      if(open)message(backendMessage)
      await invoke(open?'open_project':'save_project',{project:updated})
      remember(updated,open)
      message(projectMessage,open?'':'Project settings saved.')
      dialog.close()
    }catch(error){message(feedback,failure(error),'error')}
    finally{modalBusy(form,false);form.querySelector('[value=open]').disabled=!state.git;sync()}
  })
  fields.branch.focus()
}

function cloneDialog(){
  const form=modal('Clone from GitHub',`<form>
    <fieldset class="form-fields clone-fields">
      <label class="field"><span>GitHub repository</span><input name="repository" type="text" placeholder="owner/repository" autocomplete="off" spellcheck="false" required><small>Paste a GitHub HTTPS URL or enter owner/repository.</small></label>
      <div class="path-field">
        <label class="field"><span>Parent folder</span><input name="parent" readonly placeholder="No folder selected"></label>
        <button class="secondary" type="button" data-pick-parent>Choose folder</button>
      </div>
    </fieldset>
    <p class="message form-message" role="status" hidden></p>
    <footer class="dialog-footer">
      <button type="submit" class="primary">${icon('git-fork')}Clone repository</button>
    </footer>
  </form>`)
  const fields=form.elements
  const feedback=form.querySelector('.form-message')
  form.querySelector('[data-pick-parent]').addEventListener('click',async()=>{
    modalBusy(form,true)
    message(feedback)
    try{
      const path=await invoke('pick_folder')
      if(path)fields.parent.value=path
    }catch(error){message(feedback,failure(error),'error')}
    finally{modalBusy(form,false)}
  })
  form.addEventListener('submit',async event=>{
    event.preventDefault()
    const repository=fields.repository.value.trim().replace(/^https:\/\/github\.com\//i,'').replace(/\/$/,'').replace(/\.git$/i,'')
    const parent=fields.parent.value
    if(!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repository) || /\/\.{1,2}$/.test(repository)){
      message(feedback,'Enter a GitHub repository as owner/repository.','error')
      fields.repository.focus()
      return
    }
    if(!parent){
      message(feedback,'Choose a parent folder for the clone.','error')
      form.querySelector('[data-pick-parent]').focus()
      return
    }
    modalBusy(form,true)
    message(feedback,'Cloning '+repository+'…')
    try{
      const path=await invoke('clone_repo',{repository,parent})
      const meta=await invoke('inspect',{path})
      modalBusy(form,false)
      editor(meta,state.projects.find(project=>project.path===meta.path))
    }catch(error){
      message(feedback,failure(error),'error')
      modalBusy(form,false)
    }
  })
  fields.repository.focus()
}

function forgetDialog(project){
  const form=modal('Remove recent project?',`<form>
    <fieldset class="form-fields"><p><strong>${escape(project.name)}</strong> will be removed from your recent projects. Its repository files stay on disk.</p></fieldset>
    <p class="message form-message" role="status" hidden></p>
    <footer class="dialog-footer">
      <button class="secondary" type="button" data-cancel>Cancel</button>
      <button class="danger" type="submit">Remove from recent</button>
    </footer>
  </form>`)
  form.querySelector('[data-cancel]').addEventListener('click',()=>{if(!dialog.hasAttribute('data-busy'))dialog.close()})
  form.addEventListener('submit',async event=>{
    event.preventDefault()
    modalBusy(form,true)
    try{
      await invoke('forget_project',{path:project.path})
      state.projects=state.projects.filter(entry=>entry.path!==project.path)
      dialog.close()
      renderProjects()
    }catch(error){message(form.querySelector('.form-message'),failure(error),'error')}
    finally{modalBusy(form,false)}
  })
  form.querySelector('[data-cancel]').focus()
}

dialog.addEventListener('click',event=>{
  if(event.target.closest('[data-close]')&&!dialog.hasAttribute('data-busy'))dialog.close()
})
dialog.addEventListener('cancel',event=>{if(dialog.hasAttribute('data-busy'))event.preventDefault()})
for(const button of document.querySelectorAll('[data-view]')){
  button.addEventListener('click',()=>{
    for(const view of document.querySelectorAll('[data-view]')){
      const selected=view===button
      if(selected)view.setAttribute('aria-current','page')
      else view.removeAttribute('aria-current')
      document.getElementById(view.dataset.view).hidden=!selected
    }
    $('main').scrollTop=0
  })
}
filter.addEventListener('input',renderProjects)
$('#clone').addEventListener('click',cloneDialog)
$('#open-folder').addEventListener('click',()=>projectTask(async()=>{
  const path=await invoke('pick_folder')
  if(!path)return
  const meta=await invoke('inspect',{path})
  editor(meta,state.projects.find(project=>project.path===meta.path))
},'Reading repository…'))
projectList.addEventListener('click',event=>{
  const row=event.target.closest('[data-project]')
  const button=event.target.closest('button')
  if(!row || !button || working)return
  const project=visibleProjects[Number(row.dataset.project)]
  if(button.hasAttribute('data-forget'))return forgetDialog(project)
  if(button.hasAttribute('data-edit'))return projectTask(async()=>{
    const meta=state.git?await invoke('inspect',{path:project.path}):project
    editor(meta,project)
  },'Reading repository…')
  return projectTask(async()=>{
    message(backendMessage)
    const saved={...defaults(project),...project}
    delete saved.checkout
    delete saved.linked
    await invoke('open_project',{project:saved,local:button.hasAttribute('data-local')})
    remember(saved,true)
  },'Opening '+project.name+'…')
})

const install=$('#install-update'),banner=$('#update-banner'),automatic=$('#auto-update')
const accountPicker=$('#update-account'),refreshAccounts=$('#refresh-accounts'),accountMessage=$('#account-message')
let updateAccounts=[],loadingAccounts=false,savingAccount=false,savedIndex=-1
function syncUpdateControls(){
  accountPicker.disabled=updating||savingAccount||loadingAccounts||savedIndex<0
  refreshAccounts.disabled=loadingAccounts||savingAccount
  install.disabled=$('#check-update').disabled=updating||savingAccount
}
function accountNotice(){
  const current=accountPicker.selectedOptions[0]
  if(current?.disabled)message(accountMessage,'This saved account is unavailable. Sign in again and refresh, or select another account.','warning')
  else message(accountMessage)
}
async function loadUpdateAccounts(){
  if(loadingAccounts||savingAccount)return
  loadingAccounts=true
  syncUpdateControls()
  message(accountMessage,'Checking saved accounts…')
  try{
    const {accounts,selected,invalid}=await invoke('update_accounts')
    const label=account=>'@'+account.login+' · '+(account.mode==='gh'?'GitHub CLI':'Git HTTPS')
    const choices=[new Option('Automatic'),...accounts.map(account=>new Option(label(account)))]
    const profiles=[null,...accounts]
    let index=selected?profiles.findIndex(account=>account?.mode===selected.mode&&account.login.toLowerCase()===selected.login.toLowerCase()):0
    if(invalid||index<0){
      const missing=new Option(invalid?'Unreadable preference':label(selected)+' (unavailable)')
      missing.disabled=true
      index=choices.push(missing)-1
    }
    accountPicker.replaceChildren(...choices)
    updateAccounts=profiles
    savedIndex=accountPicker.selectedIndex=index
    accountNotice()
  }catch(error){
    if(savedIndex<0)accountPicker.replaceChildren(new Option('Accounts unavailable'))
    message(accountMessage,failure(error),'error')
  }finally{loadingAccounts=false;syncUpdateControls()}
}
$('[data-view="settings"]').addEventListener('click',loadUpdateAccounts)
async function agentSkill(install=false){
  const button=$('#agent-install'),check=$('#agent-check'),info=$('#agent-message')
  if(check.disabled)return
  button.disabled=check.disabled=true
  message(info,install?'Installing…':'')
  try{
    const result=await invoke('agent_skill',{install})
    $('#agent-cli').textContent=result.cli?'Ready':'Check failed'
    $('#agent-location').textContent=result.location
    $('#agent-status').textContent={missing:'Not installed',current:'Up to date',different:'Different version'}[result.status]
    button.textContent={missing:'Install skill',current:'Installed',different:'Update skill'}[result.status]
    button.disabled=!result.cli||result.status==='current'
    message(info,[(install?'Start a new Codex session to use $codeatlas.':''),
      result.backup?'Previous files saved in '+result.backup:'',result.override?'A custom CLI path is configured.':''].filter(Boolean).join(' '))
  }catch(error){
    $('#agent-status').textContent='Unavailable'
    $('#agent-cli').textContent='Check failed'
    message(info,String(error),'warning')
  }finally{check.disabled=false}
}
$('[data-view="settings"]').addEventListener('click',()=>agentSkill())
$('#agent-check').onclick=()=>agentSkill()
$('#agent-install').onclick=()=>agentSkill(true)
refreshAccounts.addEventListener('click',loadUpdateAccounts)
accountPicker.addEventListener('change',async()=>{
  if(accountPicker.disabled||accountPicker.selectedIndex===savedIndex)return
  savingAccount=true
  syncUpdateControls()
  message(accountMessage,'Saving update account…')
  try{
    await invoke('set_update_account',{account:updateAccounts[accountPicker.selectedIndex]})
    savedIndex=accountPicker.selectedIndex
    accountNotice()
  }catch(error){
    accountPicker.selectedIndex=savedIndex
    message(accountMessage,failure(error),'error')
    return
  }finally{savingAccount=false;syncUpdateControls()}
  await checkUpdate()
})
automatic.checked=localStorage.getItem('autoUpdate')!=='off'
automatic.addEventListener('change',()=>localStorage.setItem('autoUpdate',automatic.checked?'on':'off'))
banner.addEventListener('click',()=>$('[data-view="settings"]').click())
async function checkUpdate(){
  if(updating||savingAccount)return
  updating=true
  syncUpdateControls()
  install.hidden=banner.hidden=true
  delete install.dataset.version
  message(updateMessage,'Checking for updates…')
  try{
    const latest=await invoke('check_update')
    if(!latest.available)return message(updateMessage,'You have the latest available version.')
    banner.textContent='CodeAtlas '+latest.version+' is available · View update'
    banner.hidden=false
    install.dataset.version=latest.version
    install.hidden=!latest.signed
    install.textContent='Update to '+latest.version+' and restart'
    message(updateMessage,latest.signed?'Close project windows first. CodeAtlas will verify the signed package before installation.':'A new release is available without a signed update for this platform. See Releases and downloads.')
  }
  catch(error){message(updateMessage,failure(error),'error')}
  finally{updating=false;syncUpdateControls()}
}
$('#check-update').addEventListener('click',()=>checkUpdate())
install.addEventListener('click',async()=>{
  if(updating||savingAccount||!install.dataset.version)return
  updating=true
  syncUpdateControls()
  message(updateMessage,'Downloading and verifying the update…')
  try{await invoke('install_update',{version:install.dataset.version})}
  catch(error){message(updateMessage,failure(error),'error')}
  finally{updating=false;syncUpdateControls()}
})
$('#releases').addEventListener('click',async()=>{
  try{await invoke('open_releases')}
  catch(error){message(updateMessage,failure(error),'error')}
})

async function start(){
  window.__TAURI__?.event?.listen?.('backend-error',event=>{
    if(typeof event.payload==='string' && event.payload.trim())message(backendMessage,event.payload,'error')
  })?.catch(()=>{})
  window.__TAURI__?.event?.listen?.('recent-projects-changed',event=>{
    if(!state || !Array.isArray(event.payload))return
    state.projects=event.payload
    checkouts.schedule()
    renderProjects()
  })?.catch(()=>{})
  window.__TAURI__?.event?.listen?.('project-launcher-action',event=>{
    const action=event.payload
    if(!['folder','clone','projects'].includes(action))return
    $('[data-view="projects"]').click()
    if(working || dialog.open)return
    if(action==='folder')$('#open-folder').click()
    else if(action==='clone')$('#clone').click()
    else (state?.projects.length?filter:$('#open-folder')).focus()
  })?.catch(()=>{})
  try{
    state=await invoke('environment')
    state.projects??=[]
    tools()
    checkouts.schedule()
    if(automatic.checked)void checkUpdate()
  }catch(error){
    message(projectMessage,failure(error),'error')
    $('#git-version').textContent='Unavailable'
    $('#gh-version').textContent='Unavailable'
  }
}
void start()
