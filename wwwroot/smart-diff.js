import {methodEdits} from './diff-pairing.js'

// Keep patch rows immutable. The semantic layer only decorates them and fills
// verified gaps, so review comments always target the original GitHub patch.
const el = (tag, cls, text) => {
  const node = document.createElement(tag)
  node.className = cls
  if (text != null) node.textContent = text
  return node
}
function action(label, title, click, cls = '') {
  const b = el('button', 'sd-action ' + cls, label)
  b.type = 'button'
  b.title = title
  b.setAttribute('aria-label', title)
  b.onclick = click
  return b
}

const names = {added:'Added', removed:'Removed', modified:'Modified', format:'Formatting', comments:'Comments', unchanged:'Unchanged'}
function description(m) {
  return m.moved ? (m.kind === 'unchanged' ? 'Moved' : 'Moved · ' + names[m.kind]) : names[m.kind]
}
function marker(m) {
  return m.moved ? '↕' : ({added:'+', removed:'−', modified:'~', format:'≈', comments:'//'})[m.kind]
}

export function changeGroups(rows) {
  const groups = []
  let current
  for (const row of rows) {
    if (row.kind === 'meta') continue
    if (row.kind !== 'add' && row.kind !== 'remove') { current = null; continue }
    if (!current) {
      current = {rows:[], oldCount:0, newCount:0, index:groups.length}
      groups.push(current)
    }
    if (row.kind === 'add') { current.newStart ??= row.right; current.newCount++ }
    else { current.oldStart ??= row.left; current.oldCount++ }
    current.rows.push(row)
  }
  return groups
}

// Verify coordinates again at the UI boundary (e.g. cached PR after a base update).
function matches(data, groups, rows) {
  if (data.blocks.length !== groups.length) return false
  for (const g of groups) {
    const b = data.blocks[g.index]
    if (g.oldCount !== b.oldCount || g.newCount !== b.newCount ||
        g.oldCount && g.oldStart !== b.oldStart || g.newCount && g.newStart !== b.newStart) return false
  }
  let removed = 0
  for (const row of rows) {
    if (!row.right && row.kind!=='remove') continue
    const text = row.right ? data.after[row.right-1] : data.removed[removed++]
    if (text!==row.text && !((row.right ?? row.left)===1 && text===row.text.replace(/^\uFEFF/,''))) return false
  }
  return removed===data.removed.length
}

function contextGaps(hunks, data) {
  const gaps = []
  let a=1, b=1
  function until(old, next, anchor) {
    if (next-b > 0 && old-a === next-b)
      gaps.push({old:a, start:b, end:next-1, top:0, bottom:0, anchor})
  }
  for (const hunk of hunks) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk.text)
    const left = Number(match[2] ?? 1), right = Number(match[4] ?? 1)
    const old = +match[1]+(left ? 0 : 1), next = +match[3]+(right ? 0 : 1)
    until(old, next, hunk.node)
    if (data) {
      hunk.range={old,next,left,right}
      if (gaps.at(-1)?.anchor===hunk.node) hunk.beforeGap=gaps.at(-1)
    }
    a = old+left
    b = next+right
  }
  if (data) until(data.oldLength+1, data.after.length+1, null)
  return gaps
}

export function smartDiff({panel, scroller, lines, rows, hunks, comparison, select, revealRow,
  buildContext, contextChanged, previewCode, isSplit, syncTabStop, restoreFull, showAllHunks, refreshHunks, sourceReady, contextSelection}) {
  const groups = changeGroups(rows)
  if (!groups.length) return
  const tools = el('div','sd-tools')
  const count = el('span','sd-count')
  const previous = action('↑','Previous change (Shift+F7)',()=>step(-1),'sd-step')
  const next = action('↓','Next change (F7)',()=>step(1),'sd-step')
  const state = el('span','sd-status','Reading context…')
  const toggle = el('button','rd-view sd-full','Changes only')
  toggle.type='button'
  toggle.disabled=true
  toggle.title='Reading full file…'
  toggle.setAttribute('aria-controls',panel.querySelector('.rd-scroll').id)
  if(!comparison.local)panel.querySelector('.rd-view-controls .rd-view:not(.rd-nav-retry)').before(toggle)
  const methods = el('select','sd-methods')
  methods.setAttribute('aria-label','Changed members')
  methods.hidden = true
  methods.onchange = () => { if (methods.value) visitMember(members[Number(methods.value)]) }
  state.setAttribute('role','status')
  tools.append(previous,count,next,methods,state)
  if(!comparison.local)panel.querySelector('.rd-scroll').before(tools)
  let data, gaps=[], members=[], visible=groups, current=-1
  // Patch coordinates already tell us which local hunks will have a context
  // bar above them. Reserve those rows while the full source is in flight.
  const pendingGaps=comparison.local?contextGaps(hunks):[]
  for(const gap of pendingGaps){
    gap.node=el('div','sd-gap-bar')
    gap.node.append(el('span','sd-action','Reading context…'))
    gap.anchor.before(gap.node)
  }
  let full=false, chunks
  comparison.signal?.addEventListener('abort',()=>chunks?.disconnect(),{once:true})
  const filters = new Set(), exceptions = new Set()
  const lookup = new Map()
  const cards = [], cardByRow = new Map()
  for (const group of groups) for (const row of group.rows) lookup.set(row,group)
  const container = row => row.node.closest('.rd-pair') || row.node
  const center = node => {
    if (!node?.isConnected) return
    scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight * .33
  }
  function counter() {
    const n = visible.findIndex(g=>g.index===current)
    count.textContent = n<0 ? visible.length+(visible.length===1?' change':' changes') : (n+1)+' / '+visible.length
    previous.disabled = next.disabled = !visible.length
  }
  function focus(row, side) {
    revealRow(row)
    select(row,side)
    center(side==='LEFT' && isSplit() && row.oldNode ? row.oldNode : row.node)
  }
  function step(direction) {
    const options = direction>0 ? visible : [...visible].reverse()
    const group = (current<0 ? null : options.find(g=>direction*(g.index-current)>0)) || options[0]
    if (group) focus(group.rows.find(r=>r.right) || group.rows[0])
  }
  function jump(row) {
    current = lookup.get(row)?.index ?? -1
    counter()
  }
  function reveal(row) {
    const group = lookup.get(row)
    const card = cardByRow.get(row)
    if (group?.hidden) exceptions.add(group)
    if (card?.compact) card.original=true
    if (group?.hidden || card?.compact) applyFilters()
  }
  function applyFilters() {
    visible = []
    for (const group of groups) {
      const hidden = !full && filters.has(group.kind) && !exceptions.has(group) &&
        !group.rows.some(r=>r.leftNotes.childElementCount || r.rightNotes.childElementCount)
      group.hidden = hidden
      if (!hidden) visible.push(group)
      // In split mode the pair owns visibility. Clear unified-mode flags
      // on the reused cells so revealing a pair also reveals its contents.
      if (isSplit()) for (const row of group.rows) row.node.hidden=false
      const units = new Set(group.rows.map(container))
      for (const unit of units) unit.hidden = hidden
      if (group.scope) group.scope.hidden = hidden
      group.notice?.remove()
      group.notice=null
      if (hidden) {
        group.notice = action('Show '+group.rows.length+' lines · '+names[group.kind].toLowerCase(),
          'Reveal this change',()=>reveal(group.rows[0]),'sd-hidden')
        container(group.rows[0]).before(group.notice)
      }
    }
    layoutMoves()
    counter()
    syncTabStop()
  }
  function filter(kind,label) {
    const n = groups.filter(g=>g.kind===kind).length
    const b = action(label+' · '+n,label,()=>{
      if (!filters.delete(kind)) filters.add(kind)
      for (const g of exceptions) if (g.kind===kind) exceptions.delete(g)
      b.setAttribute('aria-pressed',String(filters.has(kind)))
      applyFilters()
    },'sd-filter')
    b.setAttribute('aria-pressed','false')
    b.disabled = !n
    b.title = label+' only · changes with reviews or drafts stay visible'
    tools.insertBefore(b,state)
  }

  function setFull(value) {
    full=value
    panel.classList.toggle('sd-entire',full)
    toggle.textContent=full?'Full file':'Changes only'
    toggle.title=full?'Full file · Show only the changes':'Changes only · Show the entire file inline with changes highlighted'
    toggle.setAttribute('aria-label',toggle.title)
    toggle.setAttribute('aria-expanded',String(full))
    showAllHunks(full)
  }
  toggle.onclick=()=>{
    // Pin the nearest change, including when clicking a sticky file header
    // several screens down. Never scroll into the neighbouring file.
    const edge=Math.max(scroller.getBoundingClientRect().top,panel.querySelector('.rd-header').getBoundingClientRect().bottom)
    const bounds=group=>{
      const first=group.rows[0], card=cardByRow.get(first)
      return (group.notice || (card?.compact ? card.node : container(first))).getBoundingClientRect()
    }
    let anchor, top
    for (const group of groups) {
      const rect=bounds(group)
      if (!rect.height) continue
      if (!anchor || Math.abs(rect.top-edge)<Math.abs(top-edge)) { anchor=group; top=rect.top }
      if (rect.top>=edge) break
    }
    layoutGaps(!full)
    const rect=anchor && bounds(anchor)
    if (rect?.height) {
      const start=panel.getBoundingClientRect().top-scroller.getBoundingClientRect().top
      const target=Math.min(Math.max(edge+40,top),edge+scroller.clientHeight*.6)
      scroller.scrollTop+=Math.max(Math.min(0,start),rect.top-target)
    }
  }

  function layoutGaps(entire) {
    setFull(entire)
    chunks?.disconnect()
    for (const gap of gaps) fillGap(gap)
    refreshHunks()
    applyFilters()
  }

  // Context imported from the comparison has no patch row. Resolve the two
  // sides using the verified gap offsets, including lazy chunks in big files.
  function contextLine(line,side) {
    const left=side==='LEFT'
    const gap=gaps.find(g=>{
      const first=left?g.old:g.start
      return line>=first && line<=first+g.end-g.start
    })
    if (!gap) return
    const right=left ? gap.start+line-gap.old : line
    const selector='.sd-extra[data-right="'+right+'"]'
    if (!full && (!gap.node.querySelector(selector) || gap.node.hidden)) layoutGaps(true)
    const start=gap.start+Math.floor((right-gap.start)/96)*96
    const chunk=gap.node.querySelector('.sd-chunk[data-start="'+start+'"]')
    if (chunk) mountChunk(chunk)
    return gap.node.querySelector(selector)
  }

  function mountChunk(target) {
    chunks.unobserve(target)
    const part=document.createDocumentFragment()
    for (let n=+target.dataset.start;n<=+target.dataset.end;n++)
      part.append(buildContext(n+Number(target.dataset.offset),n,data.after[n-1]))
    target.replaceWith(part)
    contextChanged(+target.dataset.start,+target.dataset.end)
  }

  // Keep a large generated file scrollable without building both columns of
  // every unchanged row up front. Mount each chunk only as it approaches.
  function fullGap(gap,line,fragment) {
    if (data.after.length<=1500) {
      for (let n=gap.start;n<=gap.end;n++) fragment.append(line(n))
      return
    }
    chunks??=new IntersectionObserver(entries=>{
      for (const {target,isIntersecting} of entries) {
        if (!isIntersecting || !target.isConnected || !full) continue
        mountChunk(target)
      }
    },{root:scroller,rootMargin:'1200px 0px'})
    const active=contextSelection()
    for (let start=gap.start;start<=gap.end;start+=96) {
      const end=Math.min(start+95,gap.end)
      if (active>=start && active<=end) {
        for (let n=start;n<=end;n++) fragment.append(line(n))
        continue
      }
      const chunk=el('div','sd-chunk')
      Object.assign(chunk.dataset,{start,end,offset:gap.old-gap.start})
      chunk.style.height='calc('+ (end-start+1) +' * max(22px, 1lh))'
      fragment.append(chunk)
      chunks.observe(chunk)
    }
  }
  function fillGap(gap) {
    const node = gap.node
    const size = gap.end-gap.start+1
    const rest = size-gap.top-gap.bottom
    const bar = el('div','sd-gap-bar')
    const expand = (key,n) => {
      const next = gap.anchor?.nextElementSibling?.querySelector('.rd-row') || gap.anchor
      const top = next?.getBoundingClientRect().top
      gap[key] += Math.min(n,rest)
      fillGap(gap)
      refreshHunks()
      if (key==='bottom' && next) scroller.scrollTop += next.getBoundingClientRect().top-top
    }
    const fragment = document.createDocumentFragment()
    function line(n) {
      return buildContext(gap.old+n-gap.start,n,data.after[n-1])
    }
    if (full) {
      fullGap(gap,line,fragment)
      node.replaceChildren(fragment)
      contextChanged(gap.start,gap.end)
      return
    }
    for (let i=0;i<gap.top;i++) fragment.append(line(gap.start+i))
    if (rest) {
      if (gap.start>1 && (rest>20||comparison.local)) bar.append(action('↓ '+Math.min(20,rest),'Show next '+Math.min(20,rest)+' lines',()=>expand('top',20)))
      bar.append(action(rest+' unchanged '+(rest===1?'line':'lines'),'Expand unchanged context',()=>expand('top',Math.min(1000,rest))))
      if (gap.anchor && (rest>20||comparison.local)) bar.append(action('↑ '+Math.min(20,rest),'Show previous '+Math.min(20,rest)+' lines',()=>expand('bottom',20)))
    }
    const collapse=()=>{
      gap.top=gap.bottom=0
      fillGap(gap)
      refreshHunks()
      const bar=node.querySelector('.sd-gap-bar')
      bar.querySelector('button').focus({preventScroll:true})
      center(bar)
    }
    if (rest) {
      if (rest<size) bar.append(action('Collapse','Collapse context',collapse))
      fragment.append(bar)
    }
    for (let i=gap.bottom-1;i>=0;i--) fragment.append(line(gap.end-i))
    if (!rest) {
      const fold=action('−','Collapse context',event=>{event.stopPropagation();collapse()},'sd-fold-context')
      fragment.querySelector('.rd-gutter').append(fold)
    }
    node.replaceChildren(fragment)
    contextChanged(gap.start,gap.end)
  }
  function expandMember(member) {
    if (full) return
    // Avoid mounting thousands of rows from generated methods in one frame.
    // The remaining gaps can still be expanded in chunks.
    let remaining=1000
    for (const gap of gaps) {
      if (!remaining) break
      const size=gap.end-gap.start+1
      const shown=gap.top+gap.bottom
      if (shown===size) continue
      for (const [start,end,first] of [[member.newStart,member.newEnd,gap.start],[member.oldStart,member.oldEnd,gap.old]]) {
        if (!start || start>first+size-1 || end<first) continue
        if (start<=first) gap.top=Math.max(gap.top,Math.min(size-gap.bottom,end-first+1,gap.top+remaining))
        else if (end>=first+size-1) gap.bottom=Math.max(gap.bottom,Math.min(size-gap.top,first+size-start,gap.bottom+remaining))
        else continue
        const count=gap.top+gap.bottom-shown
        remaining-=count
        if (count) fillGap(gap)
        break
      }
    }
  }
  const changed = [rows.filter(row=>row.kind==='add'),rows.filter(row=>row.kind==='remove')]
  function target(m,old) {
    const first=old?m.oldStart:m.newStart, last=old?m.oldEnd:m.newEnd
    if (!first) return
    const side=old?'left':'right', list=changed[old?1:0]
    let lo=0, hi=list.length
    while (lo<hi) {
      const mid=(lo+hi)>>1
      if (list[mid][side]<first) lo=mid+1
      else hi=mid
    }
    return list[lo]?.[side]<=last ? list[lo] : undefined
  }
  function visitMember(m,old=false) {
    const row=target(m,old)||target(m,!old)
    if (!row) return
    methods.value=''
    expandMember(m)
    refreshHunks()
    focus(row)
  }

  function setupMoves() {
    if (!data.moves?.length) return
    const budget={cells:2000000}
    const byStart=new Map()
    for (const m of members) {
      if (!m.standaloneMethod) continue
      if (m.oldStart) byStart.set(-m.oldStart,m)
      if (m.newStart) byStart.set(m.newStart,m)
    }
    const left=new Map(),right=new Map()
    for (const row of rows) {
      if (row.left) left.set(row.left,row)
      if (row.right) right.set(row.right,row)
    }
    for (const move of data.moves) {
      const {before,after}=move
      const remote=before.path!==after.path
      const m=before.path===data.path?byStart.get(-before.start):byStart.get(after.start)
      if (!m || (remote && !comparison.hasFile(before.path===data.path?after.path:before.path))) continue
      const edits=methodEdits(move,budget)
      if (!edits || edits.length>300) continue
      const pure=!edits.length
      if (remote) { m.moved=true; m.kind=pure?'unchanged':'modified' }
      for (const old of [true,false]) {
        const side=old?before:after, other=old?after:before
        if (side.path!==data.path) continue
        const own=old?left:right
        const hits=side.lines.map((_,i)=>own.get(side.start+i)).filter(r=>r?.kind===(old?'remove':'add'))
        if (!hits.length) continue
        const group=lookup.get(hits[0])
        const complete=hits.length===side.lines.length && hits.every(row=>lookup.get(row)===group)
        // Partial Git hunks can share closing braces with other declarations.
        // Only a completely covered method can replace its original rows.
        if (pure && !complete) continue
        const node=el('section','sd-move')
        const header=el('div','sd-scope sd-move-head')
        node.append(header)
        const card={node,group,hits,complete,member:m,original:hits.some(r=>r.node.classList.contains('rd-selected'))}
        const go=(location,isOld,line=location.start)=>{
          const side=isOld?'LEFT':'RIGHT'
          if (location.path!==data.path) return comparison.jump(location.path,line,side)
          const row=(isOld?left:right).get(line) || target(m,isOld)
          if (row) focus(row,side)
        }
        const path=remote?other.path.split('/').pop()+':':''
        const label=(old?'To ':'From ')+path+'L'+other.start+' ↗'
        const jumpTitle=(old?'Jump to destination':'Jump to original')+' · '+other.path+':'+other.start
        header.append(el('span','sd-marker sd-moved','↕ '+description(m)),
          action(m.name,'Show original · '+m.name,()=>go(side,old),'sd-name'),
          action(label,jumpTitle,()=>go(other,!old),'sd-destination'))
        const toggle=action('','',()=>{
          card.original=card.compact
          applyFilters()
          toggle.focus({preventScroll:true})
        },'sd-toggle')
        card.toggle=toggle
        header.append(toggle)
        // For a local move show the edit once, at the destination.
        if (!pure && (remote || !old)) {
          const preview=card.preview=el('div','sd-preview')
          for (const edit of edits) {
            if (edit.kind==='gap') {
              preview.append(el('div','sd-skip','⋯ '+edit.count+' unchanged lines'))
              continue
            }
            const isOld=edit.kind==='remove' || edit.kind==='context' && old
            const location=isOld?before:after, line=isOld?edit.left:edit.right
            const item=el('div','sd-preview-line rd-'+edit.kind)
            const jump=()=>go(location,isOld,line)
            const number=(site,n,previous)=>n==null?el('span','sd-number'):
              action(String(n),'Open '+site.path+':'+n,()=>go(site,previous,n),'sd-number')
            const prefix=el('span','sd-prefix',edit.kind==='remove'?'−':edit.kind==='add'?'+':'')
            const code=previewCode(edit,location.path===data.path?(isOld?left:right).get(line):null,prefix,isOld)
            code.addEventListener('click',e=>{
              if (!e.target.closest('.rd-symbol') && window.getSelection()?.isCollapsed!==false) jump()
            })
            item.append(number(before,edit.left,true),number(after,edit.right,false),prefix,code)
            preview.append(item)
          }
          node.append(preview)
        }
        cards.push(card)
        for (const row of hits) cardByRow.set(row,card)
      }
    }
  }

  function layoutMoves() {
    if (!cards.length) return
    // Never remove a neighbouring change in the other column of a split pair.
    const shared=new Set()
    if (isSplit()) for (const card of cards) for (const row of card.hits) {
      if (container(row).querySelectorAll('.rd-row').length>1) shared.add(card)
    }
    for (const card of cards) {
      const {node,group,hits,preview,toggle}=card
      const notes=hits.some(r=>r.leftNotes.childElementCount || r.rightNotes.childElementCount)
      const foldable=card.complete && !shared.has(card) && !notes
      node.hidden=group.hidden
      if (!node.hidden) container(hits[0]).before(node)
      card.compact=!full && !node.hidden && !card.original && (foldable || !!preview)
      toggle.hidden=full || (!foldable && !preview)
      if (preview) preview.hidden=!card.compact
      if (card.compact && foldable) for (const row of hits) container(row).hidden=true
      toggle.textContent=card.compact ? (foldable?'Show original':'Hide comparison') :
        (preview?'Compare changes':'Fold move')
      toggle.title=toggle.textContent
      toggle.setAttribute('aria-label',toggle.title)
      toggle.setAttribute('aria-expanded',String(preview?card.compact:!card.compact))
    }
  }
  function tree() {
    if (!members.length) return
    const tree=el('details','sd-tree')
    tree.open=true
    tree.append(el('summary','',members.length+' changed '+(members.length===1?'member':'members')))
    for (const m of members) {
      const entry=action('',m.name+' · '+description(m),()=>visitMember(m),'sd-entry')
      entry.append(el('span','sd-marker sd-'+(m.moved?'moved':m.kind),marker(m)),el('span','clip',m.name))
      tree.append(entry)
    }
    return tree
  }

  function decorate() {
    if (!data) {
      for(const gap of pendingGaps)gap.anchor.before(gap.node)
      return
    }
    chunks?.disconnect()
    const anchor = !full && scroller.scrollTop > 0 && panel.getBoundingClientRect().top<=scroller.getBoundingClientRect().top &&
      groups.find(g=>container(g.rows[0]).getBoundingClientRect().bottom>scroller.getBoundingClientRect().top)
    const top = anchor && container(anchor.rows[0]).getBoundingClientRect().top
    for (const gap of gaps) {
      gap.node=el('div','sd-gap')
      lines.insertBefore(gap.node,gap.anchor || lines.querySelector(':scope > .rd-outside'))
      fillGap(gap)
    }
    for (const group of groups) {
      if (!group.scope) continue
      container(group.scopeRow || group.rows[0]).before(group.scope)
    }
    refreshHunks()
    applyFilters()
    if (anchor) {
      const first=anchor.rows[0], card=cardByRow.get(first)
      scroller.scrollTop+=(card?.compact?card.node:container(first)).getBoundingClientRect().top-top
    }
  }

  function setupMembers(analysis) {
    members=analysis.members.filter(m=>(m.moved || m.kind!=='unchanged') && (target(m,false)||target(m,true)))
    setupMoves()
    if (members.length) {
      methods.append(new Option('Members · '+members.length,''))
      for (const [i,m] of members.entries()) methods.append(new Option(m.name+' · '+description(m),i))
      methods.hidden=false
      comparison.onTree(tree)
    }
    const scopes=new Map()
    for (const m of members) {
      for (const old of [false,true]) {
        const hit=target(m,old)
        if (!hit || cardByRow.has(hit)) continue
        const group=lookup.get(hit)
        if (!scopes.has(group)) scopes.set(group,new Map())
        scopes.get(group).set(m,old)
      }
    }
    let hunk
    for (const row of rows) {
      if (row.kind==='hunk') hunk=row
      const group=lookup.get(row)
      if (!group || row!==group.rows[0]) continue
      group.kind=analysis.blockKinds[group.index]
      const items=scopes.get(group)
      const firstMove=cardByRow.get(row)
      if (firstMove && hunk) {
        hunk.node.textContent=hunk.text.split('@@',2).join('@@')+'@@ '+firstMove.member.name
        hunk=null
      }
      if (!items) {
        if (hunk) {
          const n=group.newStart ?? data.blocks[group.index].newStart
          const scope=analysis.members.find(m=>m.newStart && m.newStart<=n && n<=m.newEnd) ||
            analysis.types?.findLast(t=>t.start<=n && n<=t.end)
          if (scope) hunk.node.textContent=hunk.text.split('@@',2).join('@@')+'@@ '+scope.name
        }
      } else {
        const scope=group.scope=el('div','sd-scope')
        const [member,old]=items.entries().next().value
        group.scopeRow=target(member,old)
        const title=items.size>1 ? member.name+'  +'+(items.size-1) : member.name
        const label=el('span','sd-marker sd-'+(member.moved?'moved':member.kind),description(member))
        scope.append(label,action(title,'Show full member · '+member.name,()=>visitMember(member,old),'sd-name'))
        if (member.moved && target(member,!old)) {
          const line=old?member.newStart:member.oldStart
          scope.append(action((old?'To ':'From ')+'L'+line+' ↗','Jump to '+(old?'destination':'original'),()=>visitMember(member,!old)))
        }
        if (hunk) hunk.node.textContent=hunk.text.split('@@',2).join('@@')+'@@ '+member.name
      }
      hunk=null
    }
    filter('format','Hide formatting')
    filter('comments','Hide comments')
  }

  async function load() {
    if (!comparison.current()) return
    try {
      const result=await comparison.load()
      if (!comparison.current()) return
      if (result.path!==comparison.path || (!comparison.local && result.afterSha!==comparison.sha) || !matches(result,groups,rows))
        throw Error('The patch changed. Refresh the review.')
      if(comparison.local)tools.remove()
      for(const gap of pendingGaps.splice(0))gap.node.remove()
      data=result
      gaps=contextGaps(hunks,data)
      if (data.analysis?.parsed) {
        setupMembers(data.analysis)
        state.textContent='C# · '+(data.cache==='hit'?'Cached':'Analyzed')
        state.title='Roslyn syntax comparison · disk cache '+data.cache
      } else {
        state.textContent=data.analysis?'Text diff · syntax errors':'Text diff'
        state.title=data.analysis?'Could not parse both C# versions. No changes have been filtered.':'Context available'
      }
      lines.style.setProperty('--rd-digits',String(Math.max(data.oldLength,data.after.length)).length+'ch')
      toggle.hidden=!gaps.length && !cards.length
      toggle.disabled=false
      setFull(restoreFull && !toggle.hidden)
      decorate()
      sourceReady()
    } catch (error) {
      if (!comparison.current()) return
      for(const gap of pendingGaps.splice(0))gap.node.remove()
      if(comparison.local)panel.querySelector('.rd-scroll').before(tools)
      state.textContent='Text diff · context unavailable'
      state.title=error.message || 'Unable to read this revision'
      toggle.title=state.title
      const retry=action('Retry','Retry source comparison',()=>{
        retry.remove()
        state.textContent='Reading context…'
        loading=load()
      })
      tools.append(retry)
    }
  }
  counter()
  // Most quick hops in the file list never require a second source read.
  let loading
  const ready=()=>loading??=load()
  const restoring=restoreFull ? ready() : null
  if (!restoring) setTimeout(ready,120)
  // Reconstruct the previous side only on demand. Patch rows supply removed
  // text, while unchanged gaps share strings with the verified current side.
  let previousLines
  function source(side) {
    if (!data) return
    if (side==='RIGHT') return data.after
    if (previousLines) return previousLines
    previousLines=[]
    for (const row of rows) if (row.left) previousLines[row.left-1]=row.text
    for (const gap of gaps) for (let n=gap.start;n<=gap.end;n++) previousLines[gap.old+n-gap.start-1]=data.after[n-1]
    return previousLines
  }
  return {decorate, jump, reveal, applyFilters, step, restoring, ready, contextLine, source, full:()=>full || (!data && restoreFull)}
}
