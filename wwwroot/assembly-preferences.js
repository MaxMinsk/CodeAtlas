import {readRepositorySetting} from './repository-settings.js'

const keyFor=repo=>'atlas.assemblies.'+repo
const defaults=['Common.','Zenject','UniTask']
const session=new Map()

function normalize(prefixes){
  const values=prefixes.filter(p=>typeof p==='string').map(p=>p.trim()).filter(Boolean)
  return [...new Set(values)]
}

export function storedPrefixes(saved){
  if(Array.isArray(saved?.prefixes))return normalize(saved.prefixes)
  // An older custom prefix replaced Common. Keep that choice on upgrade.
  const previous=typeof saved?.prefix==='string'&&saved.prefix.trim()
  return normalize([previous||defaults[0],...defaults.slice(1)])
}

// Scope the filter to the repository, never a particular PR or commit.
export function assemblyPreferences(stats){
  const key=keyFor(stats.repositoryKey||stats.name)
  let value=session.get(key)
  if(!value){
    let saved
    try{saved=JSON.parse(readRepositorySetting(stats,keyFor,window.localStorage))}catch{}
    value={
      prefixes:storedPrefixes(saved),
      ignore:saved?.ignore!==false
    }
    session.set(key,value)
  }
  function save(){
    try{window.localStorage.setItem(key,JSON.stringify(value));return true}catch{return false}
  }
  return {
    get prefixes(){return value.prefixes},
    get ignore(){return value.ignore},
    setPrefixes(prefixes){value.prefixes=normalize(prefixes);return save()},
    setIgnore(ignore){value.ignore=ignore;return save()}
  }
}

export function assemblySettings(panel,stats){
  const preferences=assemblyPreferences(stats)
  panel.innerHTML=`<div class="settingsAccount assemblyPrefixes">
    <div><strong>Hidden assembly prefixes</strong><button type="button" data-reset>Reset defaults</button></div>
    <p id="prefixNote" class="settingsNote">The map hides names starting with any of these prefixes. Matching is case-sensitive. Search can still reveal individual assemblies.</p>
    <ul aria-label="Assembly prefixes"></ul>
    <button type="button" data-add>＋ Add prefix</button>
    <p class="settingsError" role="alert" hidden>Changes apply to this tab only.</p>
  </div>`
  const list=panel.querySelector('ul'),add=panel.querySelector('[data-add]')
  function save(){
    const values=[...list.querySelectorAll('input')].map(field=>field.value)
    panel.querySelector('[role=alert]').hidden=preferences.setPrefixes(values)
  }
  function append(prefix){
    const row=document.createElement('li')
    row.innerHTML='<input type="text" aria-label="Assembly prefix" maxlength="160" spellcheck="false" autocomplete="off" placeholder="e.g. Studio.Shared.">'+
      '<button type="button" title="Remove prefix" aria-label="Remove prefix">×</button>'
    const field=row.querySelector('input')
    field.value=prefix
    field.oninput=save
    field.onblur=()=>{field.value=field.value.trim()}
    field.onkeydown=event=>{
      if(event.key==='Enter'&&!event.isComposing){event.preventDefault();add.click()}
    }
    row.querySelector('button').onclick=()=>{
      const next=row.nextElementSibling||row.previousElementSibling
      row.remove()
      save()
      const target=next?.querySelector('input')||add
      target.focus()
    }
    list.append(row)
    return field
  }
  preferences.prefixes.forEach(append)
  add.onclick=()=>{
    const empty=[...list.querySelectorAll('input')].find(field=>!field.value.trim())
    const field=empty||append('')
    field.focus()
  }
  panel.querySelector('[data-reset]').onclick=()=>{
    list.replaceChildren()
    defaults.forEach(append)
    save()
  }
}
