import {readRepositorySetting} from './repository-settings.js'

const keyFor=repo=>'atlas.assemblies.'+repo
const defaults={prefix:'Common.',ignore:true}
const session=new Map()

// Scope the filter to the repository, never a particular PR or commit.
export function assemblyPreferences(stats){
  const key=keyFor(stats.repositoryKey||stats.name)
  let value=session.get(key)
  if(!value){
    let saved
    try{saved=JSON.parse(readRepositorySetting(stats,keyFor,window.localStorage))}catch{}
    value={
      prefix:typeof saved?.prefix==='string'&&saved.prefix.trim()||defaults.prefix,
      ignore:saved?.ignore!==false
    }
    session.set(key,value)
  }
  function save(){
    try{window.localStorage.setItem(key,JSON.stringify(value));return true}catch{return false}
  }
  return {
    get prefix(){return value.prefix},
    get ignore(){return value.ignore},
    setPrefix(text){value.prefix=text.trim()||defaults.prefix;return save()},
    setIgnore(ignore){value.ignore=ignore;return save()}
  }
}

export function assemblySettings(panel,stats){
  const preferences=assemblyPreferences(stats)
  panel.innerHTML=`<div class="settingsAccount">
    <label for="commonPrefix">Common assembly prefix</label>
    <div><input id="commonPrefix" type="text" maxlength="160" spellcheck="false" autocomplete="off" placeholder="Common." aria-describedby="prefixNote">
    <button type="button">Reset</button></div>
    <p id="prefixNote" class="settingsNote">Ignore Common hides assemblies whose names start with this exact prefix. Search can still reveal one at a time. This only affects the map.</p>
    <p class="settingsError" role="alert" hidden>Changes apply to this tab only.</p>
  </div>`
  const field=panel.querySelector('input')
  field.value=preferences.prefix
  const save=()=>{panel.querySelector('[role=alert]').hidden=preferences.setPrefix(field.value)}
  field.oninput=save
  field.onblur=()=>{field.value=preferences.prefix}
  panel.querySelector('button').onclick=()=>{
    field.value=''
    save()
    field.value=preferences.prefix
  }
}
