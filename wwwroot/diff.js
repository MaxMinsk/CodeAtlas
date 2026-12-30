import {avatar} from './avatars.js'
import {bindTypeHints} from './hover.js'
import {shortcut} from './editor-keys.js'
import {diffFind} from './diff-find.js'
import {smartDiff} from './smart-diff.js'
import {preparePairs, splitPairs} from './diff-pairing.js'
import {renderCommentBody} from './comment-markdown.js'
import {diffText} from './review-tools.js'
import {addCopy,addLineActions,placeMenu,reviewMenu,selectedCode} from './line-menu.js'
import {patchModel} from './diff-model.js'

const countLabel = count => count ? ' · ' + count + (count === 1 ? ' comment' : ' comments') : ''
const keywords = new Set((
  'abstract as async await base bool break byte case catch char checked class const continue decimal ' +
  'default delegate do double else enum event explicit extern false finally fixed float for foreach ' +
  'get global goto if implicit in init int interface internal is lock long namespace new null object ' +
  'operator out override params partial private protected public readonly record ref required return ' +
  'sbyte sealed set short sizeof stackalloc static string struct switch this throw true try typeof ' +
  'uint ulong unchecked unsafe ushort using var virtual void volatile when where while with yield'
).split(' '))
const csToken = /\/\/.*|\/\*.*?(?:\*\/|$)|^\s*#.*|\$?@"(?:""|[^"])*(?:"|$)|@\$"(?:""|[^"])*(?:"|$)|\$?"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|\b(?:0[xX][0-9A-Fa-f_]+|0[bB][01_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)[uUlLfFdDmM]*\b|@?\b[A-Za-z_]\w*/g

function element(tag, className, value) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (value != null) node.textContent = value
  return node
}

function button(label, className) {
  const node = element('button', className, label)
  node.type = 'button'
  return node
}

function highlight(node, text) {
  let end = 0
  for (const match of text.matchAll(csToken)) {
    const token = match[0]
    let kind
    if (token[0] === '/' || token.trimStart()[0] === '#') kind = 'comment'
    else if (/^["@'$]/.test(token) && /["']/.test(token)) kind = 'string'
    else if (/^\d/.test(token)) kind = 'number'
    else if (keywords.has(token)) kind = 'keyword'
    else if (/^[A-Z]/.test(token)) kind = 'type'
    if (!kind) continue
    if (match.index > end) node.append(text.slice(end, match.index))
    node.append(element('span', 'rd-syntax-' + kind, token))
    end = match.index + token.length
  }
  if (end < text.length) node.append(text.slice(end))
}

// Add emphasis inside syntax spans so Roslyn's interactive symbol nodes and
// source offsets survive when the same edits straddle multiple tokens.
function applyInline(code, ranges) {
  if (!ranges?.length) return
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode(), offset = 0, index = 0
  while (node && index < ranges.length) {
    const next = walker.nextNode()
    const end = offset + node.length
    let cursor = offset
    while (index < ranges.length && ranges[index][0] < end) {
      const [from, to] = ranges[index]
      if (from > cursor) node.before(node.data.slice(cursor - offset, from - offset))
      const text = node.data.slice(Math.max(0, from - offset), to - offset)
      if (text) node.before(element('span', 'rd-inline', text))
      cursor = Math.min(end, to)
      if (to > end) break
      index++
    }
    if (cursor > offset) node.data = node.data.slice(cursor - offset)
    offset = end
    node = next
  }
}

function normalizeSide(side) {
  return ['left', 'old', 'original'].includes(String(side).toLowerCase()) ? 'LEFT' : 'RIGHT'
}

function githubLink(value) {
  try {
    const url = new URL(value)
    if (url.origin === 'https://github.com' && !url.username && !url.password) return url.href
  } catch {
    // A missing or invalid URL simply omits the link.
  }
}

function displayComment(comment, locations, outdated) {
  const card = element('article', 'rd-comment')
  const heading = element('div', 'rd-comment-heading')
  const author = element('strong', '', comment.author || 'GitHub user')
  author.insertAdjacentHTML('afterbegin', avatar(comment.author, comment.avatarId))
  heading.append(author)
  if(outdated)heading.append(element('span','rd-outdated','Outdated'))
  const date = new Date(comment.date || '')
  if (!Number.isNaN(date.valueOf())) {
    const time = element('time', '', date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }))
    time.dateTime = date.toISOString()
    time.title = date.toLocaleString()
    heading.append(time)
  }
  const url = githubLink(comment.url)
  if (url) {
    const link = element('a', 'rd-comment-link', 'View on GitHub ↗')
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    heading.append(link)
  }
  card.append(heading, renderCommentBody(comment.body, locations))
  return card
}

const semanticStyles = new Set(['kw', 'type', 'method', 'field', 'prop', 'num', 'str', 'comment', 'param'])

function navigationAction(event) {
  if (event.type === 'contextmenu') return 'menu'
  if (event.type === 'click') {
    if (event.ctrlKey || event.metaKey) return 'definition'
    return event.altKey ? 'usages' : 'menu'
  }
  if (event.key === 'F12') return event.shiftKey ? 'usages' : 'definition'
  if (event.key === 'F7' && event.altKey) return 'usages'
  if (event.key.toLowerCase() === 'b' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
    return 'definition'
  }
  if (event.key === 'Enter' || event.key === ' ') return 'menu'
}

function attachNavigation(navigation, rows, scroller, status, retry, isCurrent, select, getSelected, registerContext, extraActions) {
  const entries = []
  const byToken = new WeakMap()
  const byRow = new WeakMap()
  let current, loading = false

  function setCurrent(entry) {
    if (current) current.element.tabIndex = -1
    current = entry
    if (entry) entry.element.tabIndex = 0
  }
  const visible = entry => entry.element.isConnected && !entry.element.closest('[hidden]')
  function syncTabStop() {
    if (!current || !visible(current)) setCurrent(entries.find(visible))
  }

  function entryAt(target) {
    return byToken.get(target.closest('.rd-symbol'))
  }

  function setStatus(text, title = text) {
    status.textContent = text
    status.title = title
  }

  function enhance(row, source, pieces) {
    const first = row.right === 1
    if (source !== row.text && (!first || source.replace(/^\uFEFF/, '') !== row.text.replace(/^\uFEFF/, ''))) return
    const offset = row.text.length - source.length
    const content = document.createDocumentFragment()
    const symbols = []
    let end = 0
    for (const piece of pieces) {
      if (!piece || !Number.isInteger(piece.start) || !Number.isInteger(piece.length) || piece.length < 1) continue
      const start = piece.start + offset
      const next = start + piece.length
      if (start < end || next > row.text.length) continue
      content.append(row.text.slice(end, start))
      const span = element('span', semanticStyles.has(piece.style) ? piece.style : '', row.text.slice(start, next))
      if (piece.hint) span.dataset.typeHint = piece.hint
      if (Number.isInteger(piece.id) && piece.id >= 0) {
        span.classList.add('rd-symbol')
        span.setAttribute('role', 'button')
        span.setAttribute('aria-haspopup', 'menu')
        span.setAttribute('aria-keyshortcuts', 'F12 Control+B Shift+F12 Alt+F7')
        span.tabIndex = -1
        if (piece.hint) span.dataset.hintId = piece.id
        else span.title = shortcut('Symbol actions · Ctrl+Click for declaration · Alt+Click for usages')
        const entry = { row:row.origin || row, id: piece.id, line: row.right, column: piece.start + 1, element: span }
        if (!row.extra) entries.push(entry)
        byToken.set(span, entry)
        symbols.push(entry)
      }
      content.append(span)
      end = next
    }
    if (!end) return
    content.append(row.text.slice(end))
    row.code.replaceChildren(content)
    applyInline(row.code, row.inline)
    if (symbols.length) byRow.set(row, symbols)
  }

  async function load() {
    if (loading || !isCurrent()) return
    loading = true
    retry.hidden = true
    setStatus('Preparing symbols…')
    try {
      const data = await navigation.load(text => {
        if (loading && isCurrent()) setStatus(String(text))
      })
      if (!isCurrent()) return
      function enhanceLine(row) {
        if (row.right == null) return
        const text = data.lines?.[row.right - 1]
        const pieces = data.tokens?.[row.right - 1]
        if (typeof text === 'string' && Array.isArray(pieces)) {
          bindTypeHints(row.code,data)
          enhance(row, text, pieces)
        }
      }
      rows.forEach(enhanceLine)
      registerContext(enhanceLine)
      if (entries.length) {
        const chosen = getSelected()
        setCurrent(byRow.get(chosen?.side === 'RIGHT' ? chosen.row : undefined)?.[0] || entries[0])
        syncTabStop()
        setStatus('Symbols ready', 'Click a symbol for actions. F12 goes to its declaration. Shift+F12 finds usages.')
      } else setStatus('No symbols in diff')
    } catch (error) {
      if (!isCurrent()) return
      setStatus('Navigation unavailable', error?.message || 'Could not load code navigation.')
      retry.hidden = false
      navigation.onUnavailable?.(load)
    } finally {
      loading = false
    }
  }

  function activate(event, entry, action) {
    if (!entry || !action || event.defaultPrevented) return
    if (event.type !== 'contextmenu' && window.getSelection()?.isCollapsed === false) return
    event.preventDefault()
    event.stopPropagation()
    setCurrent(entry)
    const { row, id, line, column, element } = entry
    select(row)
    navigation.activate({ id, action, line, column, element, extraActions:menu=>extraActions(menu,row) })
  }
  for (const type of ['click', 'contextmenu']) {
    scroller.addEventListener(type, event => activate(event, entryAt(event.target), navigationAction(event)))
  }
  scroller.addEventListener('focusin', event => {
    const entry = entryAt(event.target)
    if (entry) setCurrent(entry)
  })
  scroller.addEventListener('keydown', event => {
    if (event.isComposing || event.defaultPrevented) return
    const entry = entryAt(event.target)
    if (entry && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      const step = event.key === 'ArrowLeft' ? -1 : 1
      const sequence = scroller.querySelector('.sd-extra,.sd-preview')
        ? Array.from(scroller.querySelectorAll('.rd-symbol'),symbol=>byToken.get(symbol)).filter(Boolean)
        : entries
      for (let i = sequence.indexOf(entry) + step; sequence[i]; i += step) {
        if (!visible(sequence[i])) continue
        event.preventDefault()
        event.stopPropagation()
        sequence[i].element.focus()
        break
      }
      return
    }
    if (entry) activate(event, entry, navigationAction(event))
    else if (event.target === scroller) {
      const action = navigationAction(event)
      const chosen = getSelected()
      const fallback = !chosen || chosen.row.hunk?.body.hidden ? current : chosen.side === 'RIGHT'
        ? (current?.row === chosen.row ? current : byRow.get(chosen.row)?.[0]) : undefined
      if (action !== 'menu') activate(event, fallback, action)
    }
  })
  retry.addEventListener('click', load)
  load()
  return syncTabStop
}

let nextHintId = 0

export function renderDiff(root, { file, comments = [], canComment = false, onComment, onReply, reviewer, questions, draftStore, onDraftChange, focusDraft, onOpen, onHistory, focusLine, focusSide, onSelect, onMissingLine, onSplit, autoReveal, demo = false, navigation, locations, githubLink, comparison, commentHint, viewMode, folds, viewport, sides = {left:'Previous', right:'Current'} }) {
  root.classList.add('rd-host')
  delete root.dataset.dirty
  const panel = element('div', 'rd-diff')
  root.replaceChildren(panel)
  const {rows,hunks,byLine,maxLine,firstNewLine,adds,removes} = patchModel(file)
  preparePairs(rows)
  const toolbar = element('div', 'rd-header')
  const fileName = element('div', 'rd-file-path', file?.previousPath && file.previousPath !== file.path
    ? file.previousPath + ' → ' + file.path : file?.path || 'File diff')
  fileName.title = fileName.textContent
  fileName.tabIndex=0
  const cut=fileName.title.lastIndexOf('/')+1
  fileName.replaceChildren(element('span','rd-directory',fileName.title.slice(0,cut)),
    element('span','rd-basename',fileName.title.slice(cut)))
  toolbar.append(fileName)
  if (file) {
    const stats = element('div', 'rd-stats')
    stats.setAttribute('aria-label', adds + ' additions, ' + removes + ' deletions')
    stats.append(element('span', 'rd-stat-add', '+' + adds), element('span', 'rd-stat-remove', '−' + removes))
    toolbar.append(stats)
  }
  const scroller = element('div', 'rd-scroll')
  const vertical=viewport||scroller
  scroller.tabIndex = 0
  scroller.setAttribute('role', 'region')
  scroller.setAttribute('aria-label', 'Unified diff')
  const lines = element('div', 'rd-lines')
  scroller.append(lines)
  panel.append(toolbar)

  const hasLines = rows.some(row => row.left > 0 || row.right > 0)
  const isDeleted = ['delete', 'deleted', 'remove', 'removed', 'd'].includes(String(file?.status).toLowerCase())
  const singleVersion = isDeleted || file?.status === 'added'
  const open = typeof onOpen === 'function' && file && !isDeleted ? button('Open in code', 'rd-open') : null
  const local = reviewer?.local === true
  const publicComposer = canComment && typeof onComment === 'function' && !commentHint
  const commentable = publicComposer || !!questions
  const addHeaderComment = commentable && hasLines ? button('Comment', 'rd-view rd-comment-action') : null
  const mode = element('div', 'rd-view-controls')
  const wrap = button('Wrap', 'rd-view')
  const split = button('Split', 'rd-view rd-split-button')
  wrap.title = 'Wrap long lines'
  split.title = 'Compare versions side by side · '+sides.left+' on the left, '+sides.right+' on the right'
  if(onSplit)split.title+=' · A panel may temporarily collapse to make room'
  wrap.setAttribute('aria-pressed', 'false')
  split.setAttribute('aria-pressed', 'false')
  if (hasLines) mode.append(wrap, split)
  const search=button('', 'rd-view rd-find-toggle')
  search.title=shortcut('Find in this file (Ctrl+F)')
  search.setAttribute('aria-label',search.title)
  search.setAttribute('aria-expanded','false')
  search.innerHTML='<svg aria-hidden="true"><use href="/icons.svg#search"/></svg>'
  if (hasLines) mode.append(search)
  if (onHistory) {
    const history = button('History', 'rd-view rd-history')
    history.title = 'View file history and compare versions'
    history.addEventListener('click', onHistory)
    mode.append(history)
  }
  const navStatus = navigation && element('span', 'rd-nav-status')
  const retry = navigation && button('Retry', 'rd-view rd-nav-retry')
  if (navigation) {
    navStatus.setAttribute('role', 'status')
    navStatus.tabIndex=0
    retry.hidden = true
    retry.title = 'Retry loading code navigation'
    mode.prepend(navStatus, retry)
  }
  if (addHeaderComment) {
    addHeaderComment.title = 'Comment on the selected line'
    mode.append(addHeaderComment)
  }
  let closeHint, hintPanel
  if (commentHint) {
    const toggle = button('Comments off', 'rd-view rd-comment-action')
    hintPanel = element('div', 'rd-comment-hint')
    hintPanel.id = 'rd-comment-hint-' + ++nextHintId
    hintPanel.tabIndex = -1
    hintPanel.setAttribute('role', 'region')
    hintPanel.setAttribute('aria-label', 'Why comments are off')
    toggle.setAttribute('aria-controls', hintPanel.id)
    toggle.setAttribute('aria-expanded', 'false')
    hintPanel.hidden = true
    const dismiss = button('Dismiss', 'rd-view')
    hintPanel.append(element('span', '', commentHint), dismiss)
    closeHint = () => {
      hintPanel.hidden = true
      toggle.setAttribute('aria-expanded', 'false')
      toggle.focus({ preventScroll: true })
    }
    dismiss.addEventListener('click', closeHint)
    toggle.addEventListener('click', () => {
      if (!hintPanel.hidden) closeHint()
      else {
        hintPanel.hidden = false
        toggle.setAttribute('aria-expanded', 'true')
        hintPanel.focus({ preventScroll: true })
      }
    })
    mode.append(toggle)
    panel.append(hintPanel)
  }
  const layout = viewMode?.state ?? {split:false, wrap:false, splitWrap:true}
  let isSplit = layout.split
  let selected, composer, outsideComments, replyFallback, finder, positionId=0
  let openLine = firstNewLine || 1
  if (open) {
    open.addEventListener('click', () => onOpen(openLine))
    mode.append(open)
  }
  if (mode.childElementCount) toolbar.append(mode)
  panel.append(scroller)

  let syncTabStop, smart, enhanceContext
  const toggleFile = button('', 'rd-file-toggle')
  const showFile = button('Show file changes', 'rd-reveal-file')
  function setFileFolded(folded) {
    if (folded && composer) return revealComposer(composer)
    // Keep the scroll container sized while folded so a round trip through
    // the file list preserves the exact horizontal and vertical position.
    scroller.inert = folded
    showFile.hidden = !folded
    toggleFile.setAttribute('aria-expanded', String(!folded))
    toggleFile.title = folded ? 'Expand file diff' : 'Collapse file diff'
    toggleFile.setAttribute('aria-label', toggleFile.title)
  }
  if (hasLines) {
    scroller.id = 'rd-diff-' + ++nextHintId
    toggleFile.setAttribute('aria-controls', scroller.id)
    toggleFile.addEventListener('click', () => setFileFolded(!scroller.inert))
    toolbar.prepend(toggleFile)
    showFile.addEventListener('click', () => {
      setFileFolded(false)
      scroller.focus({ preventScroll: true })
    })
    panel.append(showFile)
    setFileFolded(folds?.file === true)
  }
  function setHunkFolded(hunk, folded) {
    const parts=hunk.joined || [hunk]
    if (folded && composer && parts.some(part=>part.body.contains(composer.node))) return revealComposer(composer)
    for (const part of parts) {
      part.body.hidden = folded
      if (folded) foldedHunks.add(part.index)
      else foldedHunks.delete(part.index)
      if (part!==parts[0]) part.beforeGap.node.hidden=folded
      part.node.setAttribute('aria-expanded', String(!folded))
      part.node.title = (folded ? 'Expand' : 'Collapse') + ' change ' + (part.index + 1)
    }
    syncTabStop?.()
  }
  // Keep Git's original rows and comment coordinates. Once the whole gap
  // is visible, one header controls the contiguous range on both sides.
  function refreshHunks() {
    if (hunks.length<2 || !hunks[0].range) return
    let parts
    for (const hunk of hunks) {
      const gap=hunk.beforeGap
      const join=!!(parts && gap && gap.top+gap.bottom===gap.end-gap.start+1 &&
        parts[0].body.hidden===hunk.body.hidden)
      if (!join) parts=[]
      hunk.joined=parts
      parts.push(hunk)
      hunk.caption??=hunk.node.textContent
      hunk.node.hidden=join
      hunk.body.classList.toggle('rd-joined',join)
      if (gap) gap.node.hidden=join && hunk.body.hidden
    }
    for (const first of hunks) {
      if (first.node.hidden) continue
      const parts=first.joined, a=first.range, b=parts.at(-1).range
      first.node.textContent=parts.length===1 ? first.caption :
        '@@ -'+a.old+','+(b.old+b.left-a.old)+' +'+a.next+','+(b.next+b.right-a.next)+' @@'
      first.node.setAttribute('aria-controls',parts.map(h=>h.body.id).join(' '))
      const n=parts.reduce((sum,h)=>sum+(h.comments||0),0)
      first.node.dataset.foldLabel=' · Folded'+countLabel(n)
    }
  }
  function showAllHunks(full) {
    for (const hunk of hunks) {
      if (!hunk.body || !foldedHunks.has(hunk.index)) continue
      // Keep an inline draft accessible when leaving full-file mode.
      if (!full && composer && hunk.body.contains(composer.node)) setHunkFolded(hunk,false)
      else hunk.body.hidden = !full
    }
  }
  function revealRow(row) {
    smart?.reveal(row)
    if (scroller.inert) setFileFolded(false)
    if (row?.hunk?.body.hidden) setHunkFolded(row.hunk, false)
  }

  function displayRow(row, side) {
    return isSplit && side === 'LEFT' && row.oldNode ? row.oldNode : row.node
  }

  function select(row, side = row.right == null ? 'LEFT' : 'RIGHT') {
    positionId++
    if (selected) displayRow(selected.row, selected.side).classList.remove('rd-selected')
    selected = { row, side }
    if (addHeaderComment) {
      addHeaderComment.disabled = !!row.extra
      addHeaderComment.title = row.extra ? 'Outside the original patch' :
        side === 'LEFT' ? 'Comment on old line ' + row.left : 'Comment on new line ' + row.right
    }
    displayRow(row, side).classList.add('rd-selected')
    smart?.jump(row)
    onSelect?.(side === 'LEFT' ? row.left : row.right, side, !!row.extra)
    openLine = side === 'LEFT' && row.kind !== 'context' ? null : row.right
    updateOpen(side === 'LEFT' && row.kind === 'context')
  }

  function updateOpen(mapped = false) {
    if (!open) return
    // Only context rows have a verified line on both sides. A visual pair
    // of removed/added rows does not establish that correspondence.
    open.disabled = openLine == null
    open.textContent = mapped && !open.disabled ? 'Open current · L'+openLine : 'Open in code'
    open.title = open.disabled ? 'This line was removed and has no current version' :
      mapped ? 'Open the unchanged line in the current version' : ''
  }

  function closeComposer(returnFocus = false) {
    if (!composer) return
    const { node, trigger, target } = composer
    composer = undefined
    delete root.dataset.dirty
    node.remove()
    replyFallback?.remove()
    replyFallback = undefined
    if (returnFocus) (replyThreads.get(target.commentId)?.trigger ||
      (trigger?.isConnected ? trigger : addHeaderComment || scroller)).focus({ preventScroll: true })
  }

  function revealComposer(draft) {
    revealRow(draft.row)
    draft.node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const target = draft.pending ? draft.node : draft.input
    target.focus({ preventScroll: true })
  }

  function startComposer(row, trigger, reply, restored, selectedSide, ask = false, suggestion, rangeEnd) {
    const privateMode = !!questions && (reply ? reply.private : ask || !publicComposer)
    const side = reply?.side || restored?.target.side || selectedSide || (row.right == null ? 'LEFT' : 'RIGHT')
    if (composer && (composer.pending || root.dataset.dirty === 'true' ||
      !ask && !suggestion && composer.row === row && composer.target.side === side && composer.target.commentId === reply?.id)) {
      revealComposer(composer)
      return
    }
    closeComposer()
    const line = reply?.line ?? restored?.target.line ?? (side === 'LEFT' ? row.left : row.right)
    const target = { line, side, commentId: reply?.id, text: row?.text }
    if(!privateMode) restored ??= draftStore?.load({ line, side, commentId: reply?.id || 0 })
    if (restored && !reply && restored.target.text !== row.text) {
      onDraftChange?.('The saved line has changed. Open Drafts to compare the original text.')
      return
    }
    if (row) select(row, side)
    const form = element('form', 'rd-composer')
    form.tabIndex = -1
    if(privateMode)form.classList.add('rd-private-form')
    if(questions&&!reply){
      const toggle=element('div','rd-destination')
      for(const agent of [false,true]){
        const choice=button(agent?'Ask agent':'GitHub','rd-channel')
        choice.setAttribute('aria-pressed',String(agent===privateMode))
        choice.disabled=!agent&&!publicComposer
        choice.onclick=()=>{
          if(agent===privateMode||draft.pending)return
          if(input.value&&!draft.saved){
            error.textContent=privateMode?'Save or discard this question before switching.':'Save or discard your draft before switching.'
            return
          }
          closeComposer()
          startComposer(row,trigger,null,null,side,agent)
        }
        toggle.append(choice)
      }
      form.append(toggle)
    }
    const label = element('label', 'rd-composer-label', reply
      ? (local || privateMode ? 'Reply to agent' : 'Reply to ' + (reply.author || 'thread'))
      : (privateMode ? 'Private question on ' : 'Comment on ') + (side === 'LEFT' ? 'old' : 'new') + ' line ' + line)
    const input = element('textarea', 'rd-input')
    input.placeholder = reply ? 'Write a reply…' : 'Write a comment…'
    input.rows = 3
    if(privateMode){
      if(!reply)input.placeholder='Ask a question…'
      input.maxLength=16000
    }
    input.value = restored?.body || ''
    label.append(input)
    const error = element('div', 'rd-error')
    error.setAttribute('role', 'alert')
    const actions = element('div', 'rd-composer-actions')
    const idleHint = privateMode ? 'Private · Local only' : local ? shortcut('Local only · Ctrl+Enter to save') : demo ? 'Demo · This tab only' : shortcut('Ctrl+Enter to publish')
    const hint = element('span', 'rd-submit-hint', idleHint)
    hint.setAttribute('role', 'status')
    const cancel = button('Discard draft', 'rd-cancel')
    const keep = button('Keep draft', 'rd-keep')
    const copy = button('Copy text', 'rd-copy')
    copy.hidden = true
    keep.disabled = true
    if(privateMode){
      keep.hidden=true
      cancel.textContent='Discard'
    }
    const submitLabel = privateMode ? 'Save privately' : local ? (reply?'Reply to agent':'Save locally') : demo ? 'Save demo comment' : 'Publish to GitHub'
    const publish = element('button', privateMode?'rd-ask-save':'rd-publish', submitLabel)
    publish.type = 'submit'
    publish.disabled = true
    const login = typeof reviewer === 'string' ? reviewer : reviewer?.login
    if(privateMode){
      const guide=element('div','rd-private-guide')
      guide.id='rd-private-guide-' + ++nextHintId
      guide.append(hint,error,element('span','','After saving, ask your agent in chat to answer.'))
      input.setAttribute('aria-describedby',guide.id)
      actions.append(guide)
    }else actions.append(hint)
    if (typeof login === 'string' && login && !demo && !privateMode) {
      const posting = element('span', 'rd-posting-as', 'Posting as @' + login.replace(/^@/, ''))
      posting.insertAdjacentHTML('afterbegin', avatar(login, reviewer?.avatarId))
      actions.append(posting)
    }
    actions.append(copy, cancel, keep, publish)
    let end
    if((local||privateMode)&&!reply){
      end=element('select','lc-range')
      end.setAttribute('aria-label','Comment range')
      for(let n=line;n<line+20&&byLine.has(side+':'+n);n++){
        const option=element('option','',n===line?'Line '+line:'Lines '+line+'–'+n)
        option.value=String(n)
        option.selected=n===(rangeEnd??restored?.target.endLine)
        end.append(option)
      }
      target.endLine=Number(end.value)
      end.onchange=()=>{target.endLine=Number(end.value);if(input.value)save()}
      if(end.length>1)form.append(end)
    }
    form.append(label)
    if(!privateMode)form.append(error)
    form.append(actions)
    const draft = { row, side, node: form, input, trigger, hint, error, publish, keep, target, pending: false, saved: Boolean(restored) }
    composer = draft
    if (reply) placeReply()
    else (side === 'LEFT' ? row.leftNotes : row.rightNotes).append(form)
    const syncInput = () => {
      keep.disabled = !input.value
      publish.disabled = !input.value.trim() || Boolean(reply && !replyThreads.has(reply.id))
      if(privateMode){
        const state=input.value.trim()?'Private · Not saved yet':idleHint
        if(hint.textContent!==state)hint.textContent=state
      }
    }
    const save = () => {
      if(privateMode)return true
      const saved = draftStore?.save(target, input.value)
      copy.hidden = Boolean(saved)
      if (!saved) {
        root.dataset.dirty = 'true'
        if (draftStore?.unverified) draft.saved = true
        copy.textContent = 'Copy text'
        hint.textContent = 'Draft not saved. ' + (draftStore?.error || 'No active review session.')
        return false
      }
      if (draft.saved !== Boolean(input.value)) onDraftChange?.()
      draft.saved = Boolean(input.value)
      hint.textContent = draft.saved ? 'Saved in this tab. Choose Keep draft to leave.' : idleHint
      return true
    }
    if (restored) {
      syncInput()
      hint.textContent = 'Draft restored from this tab.'
    }
    input.addEventListener('input', () => {
      if(privateMode&&(!reply||replyThreads.has(reply.id)))error.textContent=''
      syncInput()
      root.dataset.dirty = 'true'
      if (save() && !input.value) delete root.dataset.dirty
    })
    if(suggestion&&!privateMode){
      if(restored)error.textContent='An existing GitHub draft was restored. It has not been overwritten.'
      else{
        input.value=suggestion
        input.dispatchEvent(new Event('input'))
        hint.textContent='Draft from private answer · Review and edit before publishing'
      }
    }
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(input.value)
        copy.textContent = 'Copied'
      } catch {
        input.select()
        copy.textContent = shortcut('Press Ctrl+C')
      }
    })
    keep.addEventListener('click', () => {
      if (save()) {
        closeComposer(true)
        onDraftChange?.()
      } else revealComposer(draft)
    })
    cancel.addEventListener('click', () => {
      if (draft.saved && !draftStore?.save(target, '')) {
        root.dataset.dirty = 'true'
        error.textContent = 'Could not discard the saved draft. ' + (draftStore?.error || 'Storage unavailable.')
        copy.hidden = false
        return
      }
      closeComposer(true)
      onDraftChange?.()
    })
    form.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
        event.preventDefault()
        if (!publish.disabled) form.requestSubmit()
      }
    })
    form.addEventListener('submit', async event => {
      event.preventDefault()
      const body = input.value.trim()
      if (draft.pending || publish.disabled || !body) return
      draft.pending = true
      root.dataset.dirty = 'true'
      input.disabled = publish.disabled = cancel.disabled = keep.disabled = true
      form.focus({ preventScroll: true })
      publish.textContent = privateMode || demo || local ? 'Saving…' : 'Publishing…'
      error.textContent = ''
      try {
        if(privateMode){
          hint.textContent='Private · Saving locally…'
          if(end)end.disabled=true
          const context=n=>byLine.get(side+':'+n)?.text?.slice(0,8192)||''
          await questions.ask(reply?{id:reply.id,body}:{
            path:file.path,previousPath:file.previousPath,side,line,endLine:target.endLine,body,
            text:Array.from({length:target.endLine-line+1},(_,i)=>context(line+i)).join('\n'),
            before:context(line-1),after:context(target.endLine+1)
          })
          if(root.firstChild===panel){
            closeComposer(true)
            onDraftChange?.()
          }
          return
        }
        const result = reply ? await onReply({ commentId: reply.id, body })
          : await onComment({ path: file.path, line, side, body, ...(local?{endLine:target.endLine}:{}) })
        const cleared = !draft.saved || draftStore.save(target, '')
        if (root.firstChild !== panel) return
        if (result && !commentCards.has(commentKey(result))) updateComments([...comments, result])
        closeComposer(true)
        onDraftChange?.(cleared ? (reply&&local?'Reply saved locally. Ask your agent in chat to check comments.':'') : 'Comment sent. Could not remove the saved draft. Discard it before continuing.')
      } catch (failure) {
        if (root.firstChild !== panel) return
        error.textContent = failure?.message || 'Could not save the comment.'
        draft.pending = false
        input.disabled = cancel.disabled = false
        if(privateMode&&end)end.disabled=false
        syncInput()
        publish.textContent = submitLabel
        input.focus()
      }
    })
    revealComposer(draft)
  }

  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    if (finder?.visible() && !event.target.closest('textarea')) {
      event.preventDefault()
      event.stopPropagation()
      finder.close(true)
      return
    }
    if (hintPanel && !hintPanel.hidden) {
      event.preventDefault()
      event.stopPropagation()
      closeHint()
      return
    }
    if (!composer) return
    event.preventDefault()
    event.stopPropagation()
    if (composer.pending || event.isComposing) return
    if (root.dataset.dirty === 'true') {
      composer.input.focus({ preventScroll: true })
    } else closeComposer(true)
  })

  const rowData = new WeakMap()
  const commentCards = new Map()
  const replyThreads = new Map()
  const threadNodes = []
  const isCSharp = /\.csx?$/i.test(file?.path || file?.previousPath || '')

  function selectionRange(selection, left) {
    const first = rowData.get(selection.first)
    const last = rowData.get(selection.last)
    // In unified mode context lines belong to both revisions. Prefer the
    // side of the change when the other endpoint has only one line number.
    const side = (node, row, fallback) => isSplit ? !!node.closest('.rd-left') :
      row.right == null || (row.left != null && fallback)
    const startLeft = side(selection.first, first, side(selection.last, last, left))
    const endLeft = side(selection.last, last, startLeft)
    return {first,last,startLeft,endLeft,start:startLeft?first.left:first.right,end:endLeft?last.left:last.right}
  }

  function addDiffActions(menu,row,left=false,range){
    const start=range?.first||row
    const old=range?.startLeft??left
    const side=old?'LEFT':'RIGHT'
    const line=old?start?.left:start?.right
    const end=range?.end??line
    if(questions&&line&&!start.extra){
      const ask=button('Ask agent','rd-quick-ask')
      const length=end-line+1
      const valid=(!range||range.startLeft===range.endLeft)&&length>0&&length<=20&&
        Array.from({length},(_,i)=>byLine.has(side+':'+(line+i))).every(Boolean)
      if(!valid){
        ask.disabled=true
        ask.textContent='Ask agent · select up to 20 lines on one side'
      }else{
        if(length>1)ask.append(element('span','clip','L'+line+'–'+end))
        ask.onclick=()=>{
          menu.close()
          startComposer(start,displayRow(start,side),null,null,side,true,null,end)
        }
      }
      menu.append(ask)
    }
    const copy=(label,index)=>{
      const text=diffText(file,index)
      if(text)addCopy(menu,'copy-diff',label+(file.truncated?' (partial)':''),'copy',text)
    }
    const section=row?.kind==='hunk'?row:row?.hunk
    if(section&&hunks.length>1)copy('Copy hunk diff',section.index)
    copy('Copy file diff')
  }

  function openDiffMenu(event,row){
    if(!hasLines||!file?.patch)return
    event.preventDefault()
    const menu=reviewMenu('Diff actions')
    addDiffActions(menu,row)
    document.body.append(menu)
    menu.showModal()
    placeMenu(menu,event.clientX,event.clientY)
  }

  function buildRow(row, oldCopy = false) {
    const node = element('div', 'rd-row rd-' + row.kind)
    rowData.set(node, row)
    const oldLine = element('span', 'rd-number', row.left)
    const newLine = element('span', 'rd-number', row.right)
    const gutter = element('span', 'rd-gutter', row.marker)
    const code = element('code', 'rd-code')
    if (!oldCopy) row.code = code
    if (isCSharp) highlight(code, row.text)
    else code.textContent = row.text
    applyInline(code, row.inline)
    if (commentable && !row.extra && (row.right > 0 || row.left > 0)) {
      const side = oldCopy || row.right == null ? 'LEFT' : 'RIGHT'
      const add = button('+', 'rd-add-comment')
      add.title = 'Add inline comment'
      add.setAttribute('aria-label', 'Add comment on ' + (side === 'LEFT' ? 'old line ' + row.left : 'new line ' + row.right))
      add.addEventListener('click', event => {
        event.stopPropagation()
        startComposer(row, add, null, null, side)
      })
      gutter.append(add)
    }
    node.append(oldLine, newLine, gutter, code)
    const oldSide = event => oldCopy || row.right == null || (!isSplit && event.target === oldLine && row.left != null)
    node.addEventListener('click', event => {
      if (event.target.closest('.rd-symbol')) return
      select(row, oldSide(event) ? 'LEFT' : 'RIGHT')
    })
    node.addEventListener('contextmenu', event => {
      const selection = selectedCode(lines, node, '.rd-code')
      if (!selection && event.target.closest('.rd-symbol')) return
      event.preventDefault()
      const left = oldSide(event)
      select(row, left ? 'LEFT' : 'RIGHT')
      const menu = reviewMenu('Line actions')
      const line = left ? row.left : row.right
      const range = selection && selectionRange(selection,left)
      const link = range ? githubLink?.(range.start,range.startLeft,range.end,range.endLeft) : githubLink?.(line, left)
      addLineActions(menu, left && file.previousPath ? file.previousPath : file.path, line, link, selection)
      addDiffActions(menu,row,left,range)
      document.body.append(menu)
      menu.showModal()
      placeMenu(menu, event.clientX, event.clientY)
    })
    return node
  }

  function buildContext(left, right, text) {
    const row = {kind:'context', marker:' ', left, right, text, extra:true}
    row.node = buildRow(row)
    row.node.classList.add('sd-extra')
    row.node.dataset.right=right
    enhanceContext?.(row)
    if (selected?.row.extra && selected.row.right===right) selected.row=row
    if (!isSplit) return row.node
    const pair = element('div', 'rd-pair')
    const old = element('div', 'rd-slot rd-left'), current = element('div', 'rd-slot rd-right')
    row.oldNode = buildRow(row,true)
    old.append(row.oldNode)
    current.append(row.node)
    pair.append(old,current)
    return pair
  }

  function previewCode(row,origin,prefix,old) {
    const code=element('code','rd-code')
    highlight(code,row.text)
    applyInline(code,row.inline)
    if (commentable && origin && origin.text===row.text) {
      const side=old?'LEFT':'RIGHT'
      const add=button('+','rd-add-comment')
      add.title='Comment on '+(old?'old line '+origin.left:'new line '+origin.right)
      add.setAttribute('aria-label',add.title)
      add.onclick=()=>startComposer(origin,origin.node.querySelector('.rd-add-comment'),null,null,side)
      prefix.append(add)
    }
    if (origin?.right && origin.text===row.text) {
      // Keep symbol actions bound to the actual head row. A preview for
      // another file must never resolve those line numbers in this file.
      const item={...row,extra:true,origin,code,right:origin.right}
      rowData.set(code,item)
      code.classList.add('sd-preview-code')
      enhanceContext?.(item)
    }
    return code
  }

  function contextChanged(first,last) {
    syncTabStop?.()
    if (!selected?.row.extra || selected.row.right<first || selected.row.right>last) return
    const node=displayRow(selected.row,selected.side)
    if (node.isConnected) return node.classList.add('rd-selected')
    selected=undefined
    openLine=firstNewLine || 1
    updateOpen()
    if (addHeaderComment) {
      addHeaderComment.disabled=false
      addHeaderComment.title='Comment on the selected line'
    }
  }

  function markComments(row) {
    row.node.classList.toggle('rd-has-comments', Boolean(row.rightNotes.querySelector('.rd-comment') ||
      ((!isSplit || !row.oldNode) && row.leftNotes.querySelector('.rd-comment'))))
    row.oldNode?.classList.toggle('rd-has-comments', Boolean(row.leftNotes.querySelector('.rd-comment')))
  }

  const foldedHunks = new Set(folds?.hunks)
  toolbar.addEventListener('contextmenu',event=>openDiffMenu(event))
  let hunk
  for (const row of rows) {
    if (row.kind === 'hunk' && hunks.length > 1) {
      row.index = hunk ? hunk.index + 1 : 0
      hunk = row
      row.node = button(row.text, 'rd-hunk')
      row.node.oncontextmenu=event=>openDiffMenu(event,row)
      row.body = element('div', 'rd-hunk-body')
      row.body.id = 'rd-hunk-' + ++nextHintId
      row.node.setAttribute('aria-controls', row.body.id)
      row.node.addEventListener('click', () => {
        setHunkFolded(row, !row.body.hidden)
        // A sticky header can be far above the viewport in normal flow.
        if (row.body.hidden) row.node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      })
      setHunkFolded(row, foldedHunks.has(row.index))
      continue
    }
    row.hunk = hunk
    if (row.kind === 'hunk' || row.kind === 'meta') {
      row.node = element('div', 'rd-' + row.kind, row.text)
      if(row.kind==='hunk')row.node.oncontextmenu=event=>openDiffMenu(event,row)
      continue
    }
    row.node = buildRow(row)
    row.leftNotes = element('div', 'rd-notes')
    row.rightNotes = element('div', 'rd-notes')
  }
  let summary
  if (!byLine.size || file?.truncated) {
    const notice = !file ? 'Select a file to view its changes.'
      : file.binary ? 'This file is binary. A text diff is unavailable.'
      : file.truncated && byLine.size ? 'Only part of this patch is available.'
      : file.truncated ? 'The patch is too large to display here.'
      : file.status === 'unchanged' ? 'These versions have identical contents.'
      : file.status === 'renamed' ? 'The file was renamed without changing its contents.'
      : 'No line changes are available for this file.'
    summary = element('div', byLine.size ? 'rd-notice rd-partial' : 'rd-notice', notice)
  }
  function commentKey(comment) {
    return comment.id ? String(comment.id) : comment
  }

  function outsideNotes() {
    if (!outsideComments) {
      outsideComments = element('section', 'rd-notes rd-outside')
      outsideComments.append(element('h3', '', 'Comments outside this patch'))
      lines.append(outsideComments)
    }
    return outsideComments
  }

  function placeReply() {
    const thread = replyThreads.get(composer.target.commentId)
    if (thread) {
      thread.node.append(composer.node)
      replyFallback?.remove()
      replyFallback = undefined
      if (!composer.pending && composer.error.textContent === 'This thread is no longer available.') composer.error.textContent = ''
    } else {
      replyFallback ??= element('div', 'rd-notes rd-outside')
      replyFallback.append(composer.node)
      lines.append(replyFallback)
      composer.error.textContent = 'This thread is no longer available.'
    }
    composer.publish.disabled = !thread || composer.pending || !composer.input.value.trim()
  }

  function updateComments(next) {
    comments = next
    const replyDraft = composer?.target.commentId ? composer : null
    const active = replyDraft?.node.contains(document.activeElement) ? document.activeElement : null
    for (const node of threadNodes) node.remove()
    threadNodes.length = 0
    commentCards.clear()
    outsideComments?.remove()
    outsideComments = undefined
    replyThreads.clear()
    const matches = next.filter(comment => file &&
      (!comment.path || comment.path === file.path || comment.path === file.previousPath))
    const byId = new Map(matches.filter(comment => comment.id).map(comment => [String(comment.id), comment]))
    const threads = new Map()
    for (const comment of matches) {
      const key = commentKey(comment)
      if (commentCards.has(key)) continue
      let anchor = comment
      const seen = new Set([key])
      while (anchor.inReplyToId && !seen.has(String(anchor.inReplyToId))) {
        const parent = byId.get(String(anchor.inReplyToId))
        if (!parent) break
        anchor = parent
        seen.add(String(anchor.id))
      }
      const side = normalizeSide(anchor.side)
      const row = anchor.outdated || anchor.fileLevel ? undefined : byLine.get(side + ':' + anchor.line)
      const card = displayComment(comment, locations, !anchor.fileLevel && (anchor.outdated||!anchor.line) && comment===anchor)
      if(comment.private&&questions){
        card.classList.add('rd-private')
        const header=card.querySelector('.rd-comment-heading')
        if(comment.pending){
          const status=element('div','rd-private-status','Saved privately on this device. Ask your agent in chat to answer.')
          status.setAttribute('role','status')
          card.append(status)
        }
        if(comment.endLine>comment.line)header.append(element('span','','Lines '+comment.line+'–'+comment.endLine))
        if(comment.outdated&&!comment.inReplyToId){
          card.insertBefore(element('pre','rd-private-source',comment.reviewedSha.slice(0,8)+' · L'+comment.line+'  '+comment.originalText),header.nextSibling)
        }
        if(comment.unread){
          const read=button('Mark read','rd-agent-unread')
          read.onclick=()=>questions.read(comment).catch(()=>{read.textContent='Retry mark read'})
          header.append(read)
        }
        if(comment.answer&&row&&!anchor.outdated&&publicComposer){
          const create=button('Draft GitHub comment','rd-to-github')
          create.onclick=()=>startComposer(row,create,null,null,side,false,comment.body)
          header.append(create)
        }
      }
      card.tabIndex = -1
      commentCards.set(key, { card, row, side })
      const threadKey = anchor.inReplyToId ? String(anchor.inReplyToId) : commentKey(anchor)
      let thread = threads.get(threadKey)
      if (!thread) {
        const id = local || anchor.private ? threadKey : typeof threadKey === 'string' ? Number(threadKey) : 0
        const node = element('div', 'rd-thread')
        const threadLine = anchor.line || anchor.originalLine || 0
        thread = { id, node, row, side, line: threadLine, private:anchor.private, author: anchor.inReplyToId ? null : anchor.author }
        threads.set(threadKey, thread)
        threadNodes.push(node)
        if (row) {
          const notes = side === 'LEFT' ? row.leftNotes : row.rightNotes
          notes.insertBefore(node, notes.querySelector(':scope > .rd-composer'))
        } else {
          const label = anchor.fileLevel ? 'File comment' :
            anchor.outdated || !anchor.line ? 'Original line' : 'Line not shown in this patch'
          node.append(element('div', 'rd-comment-anchor', label + (threadLine ? ' · ' + threadLine : '')))
          outsideNotes().append(node)
        }
      }
      card.classList.toggle('rd-comment-reply', Boolean(comment.inReplyToId))
      if (!comment.inReplyToId) thread.node.insertBefore(card, thread.node.querySelector('.rd-comment'))
      else thread.node.append(card)
    }
    for (const thread of threads.values()) {
      if(thread.private){
        if(!questions)continue
      }else{
        if (typeof onReply !== 'function') continue
        if (local ? !/^[a-f0-9]{12}$/.test(thread.id) : !Number.isSafeInteger(thread.id) || thread.id <= 0) continue
      }
      thread.trigger = button(local?'Reply to agent':thread.private?'Reply privately':'Reply', 'rd-reply')
      thread.trigger.setAttribute('aria-label', local||thread.private?'Reply to agent':'Reply to ' + (thread.author || 'thread'))
      thread.trigger.addEventListener('click', () => startComposer(thread.row, thread.trigger, thread))
      thread.node.append(thread.trigger)
      replyThreads.set(thread.id, thread)
    }
    if (replyDraft) {
      placeReply()
      active?.focus({ preventScroll: true })
    }
    // Keep hidden discussions discoverable, including comments added during review.
    showFile.textContent = 'Show file changes' + countLabel(commentCards.size)
    if (hunks.length > 1) {
      const counts = new Map()
      for (const { row } of commentCards.values()) {
        if (row) counts.set(row.hunk, (counts.get(row.hunk) || 0) + 1)
      }
      for (const hunk of hunks) {
        hunk.comments=counts.get(hunk)||0
        hunk.node.dataset.foldLabel = ' · Folded' + countLabel(hunk.comments)
      }
      refreshHunks()
    }
    for (const row of rows) if (row.leftNotes) markComments(row)
    smart?.applyFilters()
  }

  function revealComment(comment) {
    const target = commentCards.get(commentKey(comment))
    if (!target) return false
    revealRow(target.row)
    if (target.row) select(target.row, target.side)
    target.card.scrollIntoView({ block: 'center', inline: 'nearest' })
    target.card.focus({ preventScroll: true })
    return true
  }

  const labels = element('div', 'rd-pair rd-column-labels')
  for (const side of singleVersion ? [isDeleted ? 'left' : 'right'] : ['left','right']) {
    const text = (singleVersion ? isDeleted ? 'Removed · ' : 'Added · ' : '') +
      [sides[side], sides[side+'Detail']].filter(Boolean).join(' · ')
    const label = element('span', side === 'left' ? 'rd-previous' : 'rd-current', text)
    label.title = text
    labels.append(label)
  }
  // In continuous review the vertical scroll container is outside the
  // file. Pin labels to its sticky toolbar while tracking horizontal scroll.
  if (viewport && hasLines) {
    const strip = element('div', 'rd-label-window')
    strip.append(labels)
    toolbar.append(strip)
    const align = () => {
      labels.style.width = lines.offsetWidth + 'px'
      strip.scrollLeft = scroller.scrollLeft
    }
    const size = new ResizeObserver(align)
    size.observe(lines)
    comparison?.signal?.addEventListener('abort',()=>size.disconnect(),{once:true})
    scroller.addEventListener('scroll',()=>{ strip.scrollLeft = scroller.scrollLeft },{passive:true})
  }
  function renderLayout() {
    const fragment = document.createDocumentFragment()
    let section = fragment
    if (summary) fragment.append(summary)
    if (isSplit && hasLines && !viewport) fragment.append(labels)

    function pair(left, right) {
      const node = element('div', 'rd-pair')
      if (!singleVersion && (!left || !right)) node.classList.add(left ? 'rd-only-remove' : 'rd-only-add')
      if (left) {
        const oldSlot = element('div', 'rd-slot rd-left')
        if (left.kind === 'context' && !left.oldNode) left.oldNode = buildRow(left, true)
        oldSlot.append(displayRow(left, 'LEFT'), left.leftNotes)
        node.append(oldSlot)
        markComments(left)
      }
      if (right) {
        const newSlot = element('div', 'rd-slot rd-right')
        newSlot.append(right.node, right.rightNotes)
        node.append(newSlot)
        markComments(right)
      }
      section.append(node)
    }

    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]
      if (row.kind === 'hunk' && row.body) {
        section = row.body
        section.replaceChildren()
        fragment.append(row.node, section)
      } else if (row.kind === 'hunk' || row.kind === 'meta') section.append(row.node)
      else if (!isSplit) {
        section.append(row.node, row.leftNotes, row.rightNotes)
        markComments(row)
      } else if (row.kind === 'context') pair(row, row)
      else {
        const removed = [], added = [], metadata = []
        let end = index
        while (end < rows.length && ['remove', 'add', 'meta'].includes(rows[end].kind)) {
          const change = rows[end++]
          if (change.kind === 'remove') removed.push(change)
          else if (change.kind === 'add') added.push(change)
          else metadata.push(change.node)
        }
        for (const [left, right] of splitPairs(removed, added)) pair(left, right)
        section.append(...metadata)
        index = end - 1
      }
    }
    if (outsideComments) fragment.append(outsideComments)
    if (replyFallback) fragment.append(replyFallback)
    lines.replaceChildren(fragment)
    smart?.decorate()
  }

  lines.style.setProperty('--rd-digits', String(maxLine).length + 'ch')
  updateComments(comments)
  applyLayout()
  if (comparison && hasLines && !file.truncated && !file.binary) {
    smart = smartDiff({panel,scroller:vertical,lines,rows,hunks,comparison,select,revealRow,buildContext,contextChanged,previewCode,
      restoreFull:folds?.full===true,showAllHunks,refreshHunks,
      sourceReady:()=>finder?.update(),contextSelection:()=>selected?.row.extra?selected.row.right:null,
      isSplit:()=>isSplit,syncTabStop:()=>syncTabStop?.()})
  }
  function applyLayout() {
    setWrap(isSplit ? layout.splitWrap : layout.wrap)
    panel.classList.toggle('rd-split', isSplit)
    lines.classList.toggle('rd-single-version', isSplit && singleVersion)
    split.setAttribute('aria-pressed', String(isSplit))
    scroller.setAttribute('aria-label', isSplit ? 'Side-by-side diff' : 'Unified diff')
    renderLayout()
  }
  function setWrap(active) {
    panel.classList.toggle('rd-wrap', active)
    wrap.setAttribute('aria-pressed', String(active))
    if (active) scroller.scrollLeft = 0
  }
  wrap.addEventListener('click', () => {
    const field = isSplit ? 'splitWrap' : 'wrap'
    layout[field] = !layout[field]
    setWrap(layout[field])
    viewMode?.save()
  })
  split.addEventListener('click', () => {
    const anchor = composer?.row ? composer : selected
    const previous = anchor && displayRow(anchor.row, anchor.side)
    const top = previous?.getBoundingClientRect().top
    if (selected) displayRow(selected.row, selected.side).classList.remove('rd-selected')
    layout.split = isSplit = !isSplit
    onSplit?.(isSplit,panel.clientWidth<740)
    applyLayout()
    viewMode?.save()
    if (selected) select(selected.row, selected.side)
    if (anchor && displayRow(anchor.row,anchor.side).isConnected)
      vertical.scrollTop += displayRow(anchor.row, anchor.side).getBoundingClientRect().top - top
    scroller.scrollLeft = 0
  })
  async function goToLine(line, requestedSide, {center=true,find=false}={}) {
    const side = normalizeSide(requestedSide)
    line=Number(line)
    let focused = byLine.get(side + ':' + line)
    if (!focused && smart) {
      const id=++positionId
      await smart.ready()
      if (positionId!==id || !comparison.current() || !panel.isConnected) return
      focused=rowData.get(smart.contextLine(line,side))
    }
    if (!focused) {
      if (!find) onMissingLine?.(line,side)
      return
    }
    revealRow(focused)
    select(focused, side)
    const bringIntoView=()=>requestAnimationFrame(() => {
      if (root.firstChild === panel && panel.isConnected && selected?.row===focused && (!composer || viewport || find)) {
        const y=displayRow(focused,side).getBoundingClientRect().top-vertical.getBoundingClientRect().top
        const start=viewport?root.getBoundingClientRect().top-vertical.getBoundingClientRect().top:0
        vertical.scrollTop+=Math.max(start,y-vertical.clientHeight/3)
      }
    })
    if (center) {
      bringIntoView()
      // A linked declaration may be selected before the preceding lines load.
      smart?.restoring?.then(bringIntoView)
    }
    return displayRow(focused,side)
  }
  function find() {
    if (!hasLines) return false
    if (scroller.inert) setFileFolded(false)
    finder??=diffFind({toolbar,scroller,vertical,search,file,rows,smart,goToLine,sides,
      current:()=>selected,signal:comparison?.signal})
    finder.open()
    return true
  }
  search.onclick=find
  if(focusLine)goToLine(focusLine,focusSide)
  addHeaderComment?.addEventListener('click', () => {
    const row = selected?.row || byLine.get('RIGHT:' + firstNewLine) || rows.find(row => row.left > 0)
    if (row) startComposer(row, addHeaderComment, null, null, selected?.side)
  })
  const restored = (!viewport || focusDraft) && draftStore?.load(focusDraft || (focusLine ? { line: focusLine, side:normalizeSide(focusSide) } : null))
  if (restored?.target.commentId && typeof onReply === 'function') {
    const target = restored.target
    const thread = replyThreads.get(target.commentId)
    const reply = { ...target, id: target.commentId, author: thread?.author }
    startComposer(thread?.row, thread?.trigger, reply, restored)
  } else if (restored && publicComposer) {
    const { line, side, text } = restored.target
    const row = byLine.get(side + ':' + line)
    if (row && row.text === text) startComposer(row, row.node.querySelector('.rd-add-comment'), null, restored)
  }
  if (navigation) syncTabStop = attachNavigation(navigation, rows, scroller, navStatus, retry,
    () => root.firstChild === panel, select, () => selected, enhance=>{
      enhanceContext=enhance
      for (const node of lines.querySelectorAll('.sd-extra,.sd-preview-code')) enhance(rowData.get(node))
    },addDiffActions)
  if(composer && smart?.restoring) {
    const pending=composer
    smart.restoring.then(()=>{
      if (composer===pending && panel.isConnected) revealComposer(pending)
    })
  }
  if (autoReveal && !viewport && !focusLine && !focusDraft && !composer && !scroller.inert) {
    // Initial placement only. A late comparison must not steal the user's
    // scroll position, selection, search or draft.
    const abort=new AbortController()
    for (const type of ['pointerdown','wheel','keydown','scroll'])
      panel.addEventListener(type,()=>abort.abort(),{capture:true,passive:true,signal:abort.signal})
    Promise.resolve(smart?.restoring).then(()=>requestAnimationFrame(()=>{
      if (abort.signal.aborted) return
      abort.abort()
      if (!panel.isConnected || composer || positionId || finder?.visible() || scroller.scrollTop) return
      const row=rows.find(r=>r.kind==='add'||r.kind==='remove')
      if (!row) return
      const rect=row.node.getBoundingClientRect(),bounds=scroller.getBoundingClientRect()
      if (rect.height && rect.bottom>bounds.bottom) scroller.scrollTop=rect.top-bounds.top-scroller.clientHeight/3
    }))
  }
  function visibleLine(){
    if(scroller.inert||!vertical.scrollTop)return
    const box=vertical.getBoundingClientRect()
    const columns=isSplit?[.75,.25]:[.4]
    for(const fraction of columns)for(const dy of [100,150,210]){
      const x=box.left+box.width*fraction
      if(dy>=box.height)break
      const node=document.elementFromPoint(x,box.top+dy)?.closest('.rd-row')
      const row=rowData.get(node)
      if(!row||row.extra)continue
      const previous=row.right==null||node.closest('.rd-left')!=null
      return {line:previous?row.left:row.right,previous,offset:node.getBoundingClientRect().top-box.top}
    }
  }
  function restoreLine(point){
    if(!point?.line||scroller.inert||composer)return
    const side=point.previous?'LEFT':'RIGHT'
    const row=byLine.get(side+':'+point.line)
    const node=row&&displayRow(row,side)
    if(node?.offsetHeight)vertical.scrollTop+=node.getBoundingClientRect().top-vertical.getBoundingClientRect().top-point.offset
  }
  return { visibleLine,restoreLine,updateComments, revealComment, step:smart?.step, focusLine:goToLine, restoring:smart?.restoring,
    find,closeFind:()=>finder?.close(),
    keepDraft(){
      if (composer && !composer.pending && !composer.keep.hidden) composer.keep.click()
      return !composer
    },
    syncLayout(state){
      Object.assign(layout,state)
      if(isSplit!==state.split){isSplit=state.split;applyLayout()}
      else setWrap(isSplit?state.splitWrap:state.wrap)
    },
    folds: () => ({ file: scroller.inert, hunks: [...foldedHunks], ...(smart?.full() ? {full:true} : {}) }) }
}
