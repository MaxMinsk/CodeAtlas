// This channel never writes into the public comment cache or GitHub drafts.
export function privateReview({row,data,request,changed}){
  const reader=crypto.randomUUID().replaceAll('-','')
  const pull=row.repo+'#'+row.number
  const head=data.pullHead||data.headSha
  const commit=data.pullHead?data.sha:null
  const target=commit?data.parent:data.baseSha
  let stopped=false,available=false,version,serial=0,comments=[],timer
  const post=(action,args={})=>request('local',{}, {action,reader,pull,...args})
  function display(questions){
    comments=questions.flatMap(q=>{
      const outdated=q.head!==head||(q.commit||null)!==commit||!!(q.baseSha&&target&&q.baseSha!==target)
      return q.messages.map((m,i)=>({
        id:m.id,path:q.path,line:q.line,endLine:q.endLine,originalLine:q.line,side:q.side,date:m.date,
        body:m.body,author:m.fromUser?'You · Private':'Agent · Private',
        inReplyToId:i?q.id:null,private:true,pending:q.pending&&i===q.messages.length-1,questionId:q.id,unread:!m.fromUser&&!m.read,
        answer:!m.fromUser,outdated,originalText:q.text,reviewedSha:q.commit||q.head
      }))
    })
    changed()
  }
  async function poll(){
    const stamp=serial
    try{
      const result=await post('pr-list',{preview:version})
      if(stopped||stamp!==serial)return
      available=true
      version=result.version
      if(result.questions&&(comments.length||result.questions.length))display(result.questions)
    }catch{if(stamp===serial)available=false}
    finally{if(!stopped)timer=setTimeout(poll,5000)}
  }
  async function update(action,args){
    const stamp=++serial
    const result=await post(action,args)
    if(!stopped&&stamp===serial){
      available=true
      version=null
      display(result.questions)
    }
  }
  const ready=poll()
  return {
    ready,
    get available(){return available},
    get comments(){return comments},
    ask(input){
      if(stopped)throw Error('Reopen this pull request before saving.')
      return update('pr-ask',{...input,head,sourceSha:commit,target:target||null})
    },
    read(comment){
      return update('pr-read',{id:comment.questionId,preview:comment.id})
    },
    close(){
      stopped=true
      clearTimeout(timer)
      void post('pr-leave').catch(()=>{})
    }
  }
}
