// Only poll the local backend for slow GitHub requests. Each selection owns
// its own ID so a late response cannot update the next PR's progress.
export function readingChanges(host,{row,commit,icon,request,signal}){
  const github=row.number&&row.source==='github'&&!commit
  const progressId=github?crypto.randomUUID?.():undefined
  const start=performance.now()
  host.innerHTML='<div class="rv-reading"><div class="rv-read-card">'+
    '<div class="rv-read-top">'+icon(row.number?'git-fork':'git-commit-horizontal')+
    '<strong class="clip"></strong><time>0s</time></div>'+
    '<div class="rv-read-title" role="status">Reading changes…</div>'+
    '<div class="rv-read-subject"></div>'+
    '<div class="rv-read-meter" role="progressbar" aria-label="Loading changes"><i></i></div>'+
    '<div class="rv-read-stage"></div><div class="rv-read-counts" hidden></div>'+
    '</div></div><button data-rv="back">Back to list</button>'
  const card=host.querySelector('.rv-read-card')
  const find=selector=>card.querySelector(selector)
  const label=row.number?'PR #'+row.number+(commit?' · '+commit.slice(0,8):''):'Commit '+row.sha.slice(0,8)
  find('strong').textContent=label+(row.repo?' · '+row.repo:'')
  const subject=find('.rv-read-subject')
  subject.textContent=row.title||row.message?.split('\n')[0]||''
  subject.hidden=!subject.textContent
  const stage=find('.rv-read-stage'),meter=find('.rv-read-meter'),counts=find('.rv-read-counts')
  stage.textContent=commit?'Loading the selected commit…':github?'Reading pull request details from GitHub…':
    row.number?'Reading changes from Git…':'Comparing the commit with its parent…'
  const clock=find('time')
  const tick=setInterval(()=>{
    const seconds=Math.floor((performance.now()-start)/1000)
    clock.textContent=seconds<60?seconds+'s':Math.floor(seconds/60)+'m '+seconds%60+'s'
  },1000)
  let timer
  const controller=new AbortController()
  function stop(){
    clearInterval(tick)
    clearTimeout(timer)
    controller.abort()
    signal.removeEventListener('abort',stop)
  }
  signal.addEventListener('abort',stop,{once:true})
  function report(p){
    if(!p||p.stage==='details')return
    stage.textContent=p.stage==='verify'?'Checking the revision and review account…':'Loading files and inline comments…'
    const count=(n,total)=>total>0?n+' / '+total:n
    counts.hidden=false
    counts.textContent='Files  '+count(p.files,p.totalFiles)+'     ·     Comments  '+count(p.comments,p.totalComments)
    // Only measure file pages. Finishing the file list does not mean that
    // comments, permissions or the final head check have finished.
    if(p.stage==='pages'&&p.totalFiles>0&&p.files>0&&p.files<p.totalFiles){
      meter.setAttribute('aria-label','Files loaded')
      meter.setAttribute('aria-valuemax',p.totalFiles)
      meter.setAttribute('aria-valuenow',p.files)
      meter.firstChild.style.width=(100*p.files/p.totalFiles)+'%'
    }else{
      meter.setAttribute('aria-label','Loading changes')
      meter.removeAttribute('aria-valuenow')
      meter.removeAttribute('aria-valuemax')
      meter.firstChild.style.removeProperty('width')
    }
  }
  async function poll(){
    if(!card.isConnected||controller.signal.aborted)return
    try{
      const {progress}=await request('pull/progress',{progressId},null,controller.signal)
      if(controller.signal.aborted)return
      report(progress)
      timer=setTimeout(poll,750)
    }catch{/* Progress is optional. The main request owns error reporting. */}
  }
  if(progressId)timer=setTimeout(poll,450)
  return {progressId,stop}
}
