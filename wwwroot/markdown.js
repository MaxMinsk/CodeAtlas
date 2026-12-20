import {MarkdownIt,hljs,DOMPurify} from './vendor/markdown.js'

const markdown=new MarkdownIt({html:false,linkify:true})
const escape=markdown.utils.escapeHtml
const invalidPath=/[\u0000-\u001f\u007f]/u
const mermaidFrame='/vendor/mermaid-frame.html'
let documentNumber=0

function decode(value){
  try{return decodeURIComponent(value)}
  catch{return null}
}

export function resolveMarkdownLink(href,sourcePath){
  href=href.trim()
  if(!href || invalidPath.test(href) || href.includes('\\'))return null
  if(/^https?:\/\//i.test(href)){
    try{
      const url=new URL(href)
      return url.username || url.password?null:{external:url.href}
    }catch{return null}
  }
  if(href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href))return null

  const delimiter=href.indexOf('#')
  const relative=delimiter<0?href:href.slice(0,delimiter)
  const fragment=delimiter<0?'':decode(href.slice(delimiter+1))
  if(relative.includes('?') || fragment===null || invalidPath.test(fragment))return null
  let path=sourcePath
  if(relative){
    const parts=relative.startsWith('/')?[]:sourcePath.split('/').slice(0,-1)
    for(const raw of relative.split('/')){
      const segment=decode(raw)
      if(segment===null || invalidPath.test(segment) || /[\\/]/.test(segment))return null
      if(!segment || segment==='.')continue
      if(segment==='..'){
        if(!parts.length)return null
        parts.pop()
      }else parts.push(segment)
    }
    path=parts.join('/')
  }
  if(!path || path.length>4096 || relative.endsWith('/'))return null
  const match=fragment.match(/^L([1-9]\d{0,8})(?:-L?[1-9]\d{0,8})?$/)
  return match?{path,line:Number(match[1])}:fragment?{path,anchor:fragment}:{path}
}

function fragmentFor({path,anchor,line}){
  const params=new URLSearchParams({file:path})
  if(anchor)params.set('anchor',anchor)
  if(line)params.set('line',line)
  return '#'+params
}

function headingSlug(title){
  return title.toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}_\s-]/gu,'').replace(/\s/gu,'-')
}

function inlineText(tokens){
  return tokens.map(token=>token.type==='softbreak' || token.type==='hardbreak'?' ':
    token.children?inlineText(token.children):token.content).join('')
}

markdown.core.ruler.after('inline','markdown_document',state=>{
  const {tokens,env}=state
  for(let index=0;index<tokens.length;index++){
    const token=tokens[index]
    if(token.type==='heading_open'){
      const base=headingSlug(inlineText(tokens[index+1].children))||'heading'
      let slug=base,suffix=1
      while(env.anchors.has(slug))slug=base+'-'+suffix++
      env.anchors.add(slug)
      token.attrSet('data-md-anchor',slug)
      token.attrSet('id',env.prefix+slug)
    }
    if(token.type!=='inline' || tokens[index-1]?.type!=='paragraph_open'
      || tokens[index-2]?.type!=='list_item_open')continue
    const text=token.children[0]
    const checked=text?.type==='text' && token.content.match(/^\[([ xX])\][ \t]+/)
    if(!checked)continue
    text.content=text.content.slice(checked[0].length)
    tokens[index-2].attrJoin('class','md-task')
    const box=new state.Token('markdown_checkbox','input',0)
    box.meta={checked:checked[1]!==' '}
    token.children.unshift(box)
  }
})
markdown.renderer.rules.markdown_checkbox=(tokens,index)=>
  '<input type="checkbox" disabled aria-label="Task completion"'+(tokens[index].meta.checked?' checked':'')+'> '

markdown.renderer.rules.heading_close=(tokens,index,opts,env)=>{
  const slug=tokens[index-2].attrGet('data-md-anchor')
  return ' <a class="md-heading-link" data-md-heading="'+escape(slug)+'" href="'+escape(fragmentFor({path:env.path,anchor:slug}))+
    '" data-md-destination="'+escape(env.path+'#'+slug)+'" aria-label="Link to heading">#</a></'+tokens[index].tag+'>\n'
}

markdown.renderer.rules.link_open=(tokens,index,opts,env)=>{
  const token=tokens[index]
  const href=token.attrGet('href')||''
  const target=resolveMarkdownLink(href,env.path)
  if(!target)return '<a class="md-invalid-link" aria-disabled="true">'
  const title=token.attrGet('title')
  // Keep a range such as #L4-L8 visible even though navigation starts at L4.
  const destination=target.external||target.path+(target.anchor?'#'+target.anchor:
    target.line?'#'+decode(href.slice(href.indexOf('#')+1)):'')
  const attributes=' data-md-destination="'+escape(destination)+'"'+(title?' data-md-caption="'+escape(title)+'"':'')
  if(target.external)return '<a href="'+escape(target.external)+'" target="_blank" rel="noopener noreferrer"'+attributes+'>'
  const id=env.links.push(target)-1
  return '<a href="'+escape(fragmentFor(target))+'" data-md-link="'+id+'"'+attributes+'>'
}

markdown.renderer.rules.image=(tokens,index,opts,env)=>{
  const token=tokens[index]
  const alt=inlineText(token.children)
  const label=escape(alt||'Image')
  const target=resolveMarkdownLink(token.attrGet('src')||'',env.path)
  if(target?.external){
    return '<a class="md-external-image" href="'+escape(target.external)+'" data-md-destination="'+escape(target.external)+'" target="_blank" rel="noopener noreferrer">'+label+' (external image)</a>'
  }
  if(!target?.path || target.anchor || target.line)return '<span class="md-image-unavailable">'+label+' (image unavailable)</span>'
  const src='/api/markdown-image?'+new URLSearchParams({sha:env.sha,path:target.path})
  const title=token.attrGet('title')
  return '<img src="'+escape(src)+'" alt="'+escape(alt)+'" loading="lazy" decoding="async"'+(title?' title="'+escape(title)+'"':'')+'>'
}

markdown.renderer.rules.fence=(tokens,index,opts,env)=>{
  const {content,info}=tokens[index]
  const language=info.trim().split(/\s+/)[0].toLowerCase()
  if(language==='mermaid' && content.length<=30000 && env.diagrams.length<24){
    const id=env.diagrams.push(content)-1
    return '<figure class="md-mermaid" data-md-mermaid="'+id+'"><p>Rendering diagram…</p></figure>\n'
  }
  let code=escape(content)
  if(content.length<=100000 && /^[a-z0-9_+#-]{1,36}$/.test(language) && hljs.getLanguage(language)){
    try{code=hljs.highlight(content,{language,ignoreIllegals:true}).value}catch{}
  }
  const title=/^[a-z0-9_+#-]{1,36}$/.test(language)?language:''
  const id=env.code.push(content)-1
  return '<div class="md-code"><div class="md-code-header"><span>'+title+'</span><button type="button" data-md-copy="'+id+'">Copy</button></div>'+
    '<pre><code>'+code+'</code></pre></div>\n'
}

markdown.renderer.rules.table_open=()=>'<div class="md-table"><table>\n'
markdown.renderer.rules.table_close=()=>'</table></div>\n'
for(const type of ['th','td']){
  markdown.renderer.rules[type+'_open']=(tokens,index)=>{
    const align=tokens[index].attrGet('style')?.match(/^text-align:(left|center|right)$/)?.[1]
    return '<'+type+(align?' class="md-align-'+align+'"':'')+'>'
  }
}

const allowedTags=['a','blockquote','br','button','code','del','div','em','figure','h1','h2','h3','h4','h5','h6',
  'hr','img','input','li','ol','p','pre','s','span','strong','table','tbody','td','th','thead','tr','ul']
const allowedAttrs=['alt','aria-disabled','aria-label','checked','class','data-md-anchor','data-md-copy',
  'data-md-heading','data-md-link','data-md-destination','data-md-caption','data-md-mermaid','decoding','disabled','href','id','loading','rel','src','start','target',
  'title','type']

function diagram(figure,text,signal){
  const frame=document.createElement('iframe')
  const id=crypto.randomUUID()
  frame.title='Mermaid diagram'
  frame.height='90'
  frame.loading='lazy'
  frame.referrerPolicy='no-referrer'
  frame.setAttribute('sandbox','allow-scripts')
  frame.src=mermaidFrame
  const label=figure.firstElementChild
  let timer
  const finish=()=>{
    clearTimeout(timer)
    window.removeEventListener('message',receive)
  }
  function unavailable(){
    finish()
    frame.remove()
    label.textContent='Could not render this Mermaid diagram.'
    const fallback=document.createElement('pre')
    fallback.textContent=text
    figure.append(fallback)
  }
  function receive(event){
    const reply=event.data
    if(event.source!==frame.contentWindow || event.origin!=='null'
      || reply?.type!=='codeatlas-mermaid-result' || reply.id!==id)return
    if(reply.error || !Number.isFinite(reply.height)){unavailable();return}
    clearTimeout(timer)
    const height=String(Math.max(72,Math.min(1800,Math.ceil(reply.height))))
    if(frame.height!==height)frame.height=height
    label.remove()
  }
  window.addEventListener('message',receive,{signal})
  frame.addEventListener('load',()=>{
    frame.contentWindow?.postMessage({type:'codeatlas-mermaid',diagram:text,id},'*')
    timer=setTimeout(unavailable,16000)
  },{signal,once:true})
  signal.addEventListener('abort',finish,{once:true})
  figure.append(frame)
}

export function mountMarkdown(element,{path,sha,text,anchor,openLink,toast}){
  const controller=new AbortController()
  const {signal}=controller
  const env={path,sha,prefix:'md-'+ ++documentNumber+'-',anchors:new Set(),links:[],code:[],diagrams:[]}
  const article=document.createElement('div')
  article.className='md-document'
  const markup=markdown.render(text,env)
  const safe=DOMPurify.sanitize(markup,{
    ALLOWED_TAGS:allowedTags,ALLOWED_ATTR:allowedAttrs,ALLOW_DATA_ATTR:false,ALLOW_ARIA_ATTR:false,
    ADD_URI_SAFE_ATTR:allowedAttrs.filter(name=>name!=='href' && name!=='src'),
    ALLOWED_URI_REGEXP:/^(?:https?:\/\/|#|\/api\/markdown-image\?)/i,RETURN_DOM_FRAGMENT:true
  })
  article.append(safe)
  element.replaceChildren(article)

  function toHeading(value){
    const id=String(value).replace(/^#/,'')
    const heading=article.querySelector('[data-md-anchor="'+CSS.escape(id)+'"]')
    if(heading)heading.scrollIntoView({block:'start'})
    return !!heading
  }
  if(anchor)requestAnimationFrame(()=>{if(!signal.aborted)toHeading(anchor)})

  article.addEventListener('click',async event=>{
    if(event.target.closest('.md-invalid-link')){
      toast?.('This link has an unsupported address or points outside the repository.')
      return
    }
    // Local links are snapshot routes. Letting the webview handle a Cmd/Ctrl
    // click as a new window would leave the file pane on the old document.
    const heading=event.target.closest('[data-md-heading]')
    if(heading){
      event.preventDefault()
      toHeading(heading.dataset.mdHeading)
      return
    }
    const link=event.target.closest('[data-md-link]')
    if(link){
      const target=env.links[Number(link.dataset.mdLink)]
      if(!target)return
      event.preventDefault()
      if(target.path===path && target.anchor){
        if(!toHeading(target.anchor))toast?.('Heading not found.')
      }else{
        try{await openLink?.(target)}
        catch(error){toast?.(target.path+' · '+(error?.message||'Could not open this link.'))}
      }
      return
    }
    const button=event.target.closest('[data-md-copy]')
    if(button){
      try{await navigator.clipboard.writeText(env.code[Number(button.dataset.mdCopy)]);toast?.('Code copied.')}
      catch{toast?.('Could not copy code.')}
    }
  },{signal})
  for(const figure of article.querySelectorAll('[data-md-mermaid]'))
    diagram(figure,env.diagrams[Number(figure.dataset.mdMermaid)],signal)
  return ()=>{
    controller.abort()
    article.remove()
  }
}
