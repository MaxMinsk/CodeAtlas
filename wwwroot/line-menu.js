// Snapshot the selection before focusing a menu or awaiting symbol details.
// A DOM Range is ordered even when the user selected from bottom to top.
export function selectedCode(root, clicked, selector) {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  if (!range.intersectsNode(clicked)) return
  const block = node => (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest(selector)
  const first = block(range.startContainer)
  let last = block(range.endContainer)
  if (!first || !last || !root.contains(first) || !root.contains(last)) return
  if (first !== last) {
    // Ending at column zero selects only the preceding newline. In split
    // diffs the preceding row in the same column can skip a sibling cell.
    const prefix = range.cloneRange()
    prefix.setStart(last, 0)
    if (!prefix.toString()) {
      if (clicked === last.parentElement) return
      const column = el => el.closest('.rd-left,.rd-right')?.classList.contains('rd-left')
      const side = column(last)
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
        acceptNode: el => el instanceof Element && el.matches(selector) && !el.closest('[hidden]') && column(el) === side
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
      })
      walker.currentNode = last
      last = walker.previousNode()
      if (!last || !range.intersectsNode(last)) return
    }
  }
  return {first:first.parentElement, last:last.parentElement, text:selection.toString()}
}

export function githubFileLink(repo, sha, path, line, end = line) {
  if (!repo || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) return
  const plain = /\.(md|markdown)$/i.test(path) ? '?plain=1' : ''
  return 'https://github.com/' + repo + '/blob/' + sha + '/' + path.split('/').map(encodeURIComponent).join('/') +
    plain + '#L' + line + (end > line ? '-L' + end : '')
}

export async function githubDiffLinks(repo, data, file) {
  if (!repo) return
  // GitHub uses the same diff anchor on both sides of a rename. Prepare it once
  // so clipboard writes still run synchronously from the click in WebKit.
  let prefix
  if (crypto.subtle) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(file.path))
    const hash = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('')
    const page = data.pull ? 'pull/' + data.pull.number + '/files' : 'commit/' + data.sha
    prefix = 'https://github.com/' + repo + '/' + page + '#diff-' + hash
  }
  return (line, left, end = line, endLeft = left) => {
    if (prefix && (data.pull || left !== endLeft)) {
      const from = (left ? 'L' : 'R') + line
      const to = (endLeft ? 'L' : 'R') + end
      return prefix + from + (from === to ? '' : '-' + to)
    }
    if (left !== endLeft) return
    return githubFileLink(repo, left ? data.parent : data.headSha || data.sha,
      left && file.previousPath ? file.previousPath : file.path, line, end)
  }
}

export function addLineActions(menu, path, line, githubLink, selection) {
  if (selection?.text) addCopy(menu, 'copy-selection', 'Copy', 'copy', selection.text)
  const local = addCopy(menu, 'copy-location', 'Copy Location', 'copy', path + ':' + line)
  const hint = document.createElement('span')
  hint.className = 'clip'
  hint.setAttribute('aria-hidden', 'true')
  hint.textContent = path.split('/').pop() + ':' + line
  local.append(hint)
  if (githubLink) {
    const github = addCopy(menu, 'copy-github', 'Copy GitHub Link', 'link', githubLink)
    const range = githubLink.match(/([LR]\d+-[LR]\d+)$/)
    if (range) {
      const label = hint.cloneNode()
      label.textContent = range[1]
      github.append(label)
    }
  }
}

export function addCopy(menu, className, label, icon, value) {
  const multiline = className === 'copy-selection' || className === 'copy-diff'
  const button = document.createElement('button')
  button.type = 'button'
  button.className = className
  if (!multiline) button.title = value
  button.innerHTML = '<svg aria-hidden="true"><use href="/icons.svg#' + icon + '"/></svg>'
  button.append(label)
  button.onclick = async event => {
    event.stopPropagation()
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      // Keep the exact location selectable in webviews without clipboard access.
      const input = document.createElement(multiline ? 'textarea' : 'input')
      input.readOnly = true
      input.value = value
      input.setAttribute('aria-label', 'Copy manually with Ctrl+C or ⌘C')
      button.replaceWith(input)
      input.select()
      return
    }
    if (menu instanceof HTMLDialogElement) menu.close()
    else if (button.isConnected) menu.hidden = true
    const host = document.querySelector('#reviews[open]') || document.body
    host.querySelector('.location-copied')?.remove()
    const message = document.createElement('div')
    message.className = 'location-copied'
    message.setAttribute('role', 'status')
    message.textContent = className === 'copy-github' ? 'GitHub link copied' :
      className === 'copy-diff' ? 'Diff copied' : className === 'copy-selection' ? 'Text copied' : 'Copied ' + value
    host.append(message)
    setTimeout(() => message.remove(), 1800)
  }
  menu.append(button)
  return button
}

export function reviewMenu(label) {
  const menu = document.createElement('dialog')
  menu.className = 'rv-symbols'
  menu.setAttribute('aria-label', label)
  menu.addEventListener('close', () => menu.remove(), {once:true})
  menu.addEventListener('click', event => {
    if (event.target === menu || (event.target instanceof Element && event.target.closest('[data-dismiss]'))) menu.close()
  })
  return menu
}

export function placeMenu(menu, x, y) {
  menu.style.left = Math.max(6, Math.min(innerWidth - menu.offsetWidth - 6, x)) + 'px'
  menu.style.top = Math.max(6, Math.min(innerHeight - menu.offsetHeight - 6, y)) + 'px'
}
