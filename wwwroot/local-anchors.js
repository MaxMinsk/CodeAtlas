export function anchorAt(model,side,line,endLine=line){
  const at=n=>model.byLine.get(side+':'+n)?.text??''
  const text=Array.from({length:endLine-line+1},(_,i)=>at(line+i)).join('\n')
  return {text,before:at(line-1),after:at(endLine+1)}
}

export function placeNote(note,file,model,view){
  const length=Math.max(0,(note.endLine||note.line)-note.line)
  const comment={...note,author:length?'You · local · '+(length+1)+' lines':'You · local'}
  if(note.view!==view)return {...comment,outdated:true}
  if(note.patch===file.stamp)return comment
  const matches=[],first=note.text.split('\n',1)[0]
  for(const row of model.rows){
    const line=note.side==='LEFT'?row.left:row.right
    if(!line||row.text!==first||!model.byLine.has(note.side+':'+(line+length)))continue
    const {text,before,after}=anchorAt(model,note.side,line,line+length)
    if(text===note.text&&(!note.before||before===note.before)&&(!note.after||after===note.after))matches.push(line)
    if(matches.length>1)break
  }
  return matches.length===1?{...comment,line:matches[0],endLine:matches[0]+length}:{...comment,outdated:true}
}

export function localDrafts(id,view,path){
  const key='atlas.local.draft.'+JSON.stringify([id,view,path])
  return {
    load(target){
      try{
        const item=JSON.parse(sessionStorage.getItem(key))
        if(item&&(!target||item.target.line===target.line&&item.target.side===target.side&&(item.target.commentId||0)===(target.commentId||0)))return item
      }catch{/* Storage may be unavailable in a private window. */}
    },
    save(target,body){
      try{
        if(body)sessionStorage.setItem(key,JSON.stringify({target,body}))
        else sessionStorage.removeItem(key)
        return true
      }catch{return false}
    }
  }
}
