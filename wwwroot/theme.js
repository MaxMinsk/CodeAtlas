// Shared by the launcher and editor. Apply the last local choice before paint.
// Desktop windows have different origins, so the native setting is authoritative.
;(()=>{
  const themes=['indigo','graphite','rider']
  const key='atlas.theme'
  const invoke=window.__TAURI__?.core?.invoke
  const root=document.documentElement
  let request=0,read=0,pending=Promise.resolve(),warning='',unsaved=false
  function apply(value){
    root.dataset.theme=themes.includes(value)?value:'indigo'
    document.querySelectorAll('atlas-themes').forEach(picker=>picker.sync())
  }
  function remember(value){
    try{localStorage.setItem(key,value);return true}catch{return false}
  }
  function choose(theme){
    const id=++request
    unsaved=false
    warning=''
    if(!remember(theme)&&!invoke)warning='Theme applies to this tab only.'
    apply(theme)
    if(!invoke)return
    pending=pending.then(()=>invoke('desktop_theme',{theme})).catch(()=>{
      if(id!==request)return
      unsaved=true
      warning='Could not save the desktop theme. The change applies to this window.'
      apply(theme)
    })
  }
  async function refresh(){
    const id=request,attempt=++read
    await pending
    if(id!==request||attempt!==read||unsaved)return
    try{
      const theme=await invoke('desktop_theme',{theme:null})
      if(id===request&&attempt===read&&themes.includes(theme)){
        warning=''
        remember(theme)
        apply(theme)
      }
    }catch{
      if(!id&&!request&&attempt===read){warning='Desktop theme unavailable. Using the local preference.';apply(root.dataset.theme)}
    }
  }
  try{apply(localStorage.getItem(key))}catch{apply('indigo')}
  if(invoke){
    void refresh()
    window.addEventListener('focus',refresh)
  }else window.addEventListener('storage',event=>{
    if(event.key===key||event.key===null)apply(event.newValue)
  })

  customElements.define('atlas-themes',class extends HTMLElement{
    connectedCallback(){
      this.innerHTML='<fieldset><legend>Color theme</legend><div class="theme-options">'+themes.map(theme=>
        '<label data-palette="'+theme+'"><input type="radio" name="atlas-theme" value="'+theme+'">'+
        '<span class="theme-sample" aria-hidden="true"><span></span></span>'+
        '<span class="theme-name">'+theme[0].toUpperCase()+theme.slice(1)+'</span></label>').join('')+
        '</div></fieldset><small role="status"></small>'
      this.onchange=e=>{if(themes.includes(e.target.value))choose(e.target.value)}
      this.sync()
    }
    sync(){
      for(const input of this.querySelectorAll('input'))input.checked=input.value===root.dataset.theme
      const feedback=this.querySelector('small')
      if(feedback)feedback.textContent=warning
    }
  })
})()
