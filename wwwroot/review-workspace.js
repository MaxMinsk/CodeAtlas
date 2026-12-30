import {defaultMasks} from './review-tools.js'

export function reviewWorkspace(request,getStatus){
  const key=()=> 'atlas.reviewMasks.'+getStatus().stats.repositoryKey
  const post=body=>request('local',{},body)
  function fallback(){
    try{
      const masks=JSON.parse(localStorage.getItem(key()))
      if(Array.isArray(masks)&&masks.every(m=>typeof m==='string'))return masks
    }catch{/* The defaults work without storage. */}
    return defaultMasks
  }
  let last,pending=Promise.resolve()
  // A quick second toggle or reopen must see writes in the order made.
  function enqueue(body){
    pending=pending.then(()=>post(body)).then(()=>true,()=>false)
    return pending
  }
  return {
    async load(scope,viewedScope){
      try{
        await pending
        const data=await post({action:'review-load',scope,viewedScope})
        return {masks:data.masks??defaultMasks,point:data.point,viewed:data.viewed}
      }catch{return {masks:fallback()}}
    },
    viewed(scope,path,version){
      return enqueue({action:'review-viewed',scope,path,version})
    },
    save(scope,point){
      const body={action:'review-save',scope,point}
      const value=JSON.stringify(body)
      if(value===last)return
      last=value
      void enqueue(body).then(ok=>{if(!ok&&last===value)last=null})
    },
    async settings(panel){
      panel.innerHTML='<form class="rv-mask-form"><label for="reviewMasks">Auto-collapse in pull requests</label>'+
        '<p>One mask per line. Use * for any text, e.g. *.meta or Assets/Generated/*.cs. Leave empty to show everything.</p>'+
        '<textarea id="reviewMasks" spellcheck="false" rows="8" disabled></textarea>'+
        '<div><button type="button">Restore defaults</button><button type="submit" disabled>Save</button></div>'+
        '<p role="status"></p></form>'
      const form=panel.querySelector('form'),input=form.querySelector('textarea')
      const status=form.querySelector('[role=status]'),save=form.querySelector('[type=submit]')
      const data=await this.load()
      if(!form.isConnected)return
      input.value=data.masks.join('\n')
      input.disabled=save.disabled=false
      form.querySelector('[type=button]').onclick=()=>{
        input.value=defaultMasks.join('\n')
        status.textContent='Save to apply the defaults.'
      }
      input.oninput=()=>{status.textContent=''}
      form.onsubmit=async event=>{
        event.preventDefault()
        const masks=[...new Set(input.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))]
        if(masks.length>64||masks.some(s=>s.length>128)){
          status.textContent='Use up to 64 masks of at most 128 characters each.'
          return
        }
        save.disabled=true
        try{
          await post({action:'review-masks',masks})
          status.textContent='Saved for this project. Applies when you open a review.'
        }catch(error){
          status.textContent='Unable to save masks.'
          if(error.status===403)try{
            localStorage.setItem(key(),JSON.stringify(masks))
            status.textContent='Saved for this browser address.'
          }catch{/* Keep the error visible. */}
        }finally{save.disabled=false}
      }
    }
  }
}
