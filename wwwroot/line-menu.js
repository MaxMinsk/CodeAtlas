export function githubFileLink(repo, sha, path, line) {
  if (!repo || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) return
  return 'https://github.com/' + repo + '/blob/' + sha + '/' + path.split('/').map(encodeURIComponent).join('/') + '#L' + line
}

export async function githubDiffLinks(repo, data, file) {
  if (!repo) return
  if (!data.pull) {
    return (line, left) => githubFileLink(repo, left ? data.parent : data.sha,
      left && file.previousPath ? file.previousPath : file.path, line)
  }
  // GitHub uses the same diff anchor on both sides of a rename. Prepare it once
  // so clipboard writes still run synchronously from the click in WebKit.
  if (crypto.subtle) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(file.path))
    const hash = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('')
    const prefix = 'https://github.com/' + repo + '/pull/' + data.pull.number + '/files#diff-' + hash
    return (line, left) => prefix + (left ? 'L' : 'R') + line
  }
  return (line, left) => left ? undefined : githubFileLink(repo, data.headSha, file.path, line)
}

export function addLineActions(menu, path, line, githubLink) {
  const local = addCopy(menu, 'copy-location', 'Copy Location', 'copy', path + ':' + line)
  const hint = document.createElement('span')
  hint.className = 'clip'
  hint.setAttribute('aria-hidden', 'true')
  hint.textContent = path.split('/').pop() + ':' + line
  local.append(hint)
  if (githubLink) addCopy(menu, 'copy-github', 'Copy GitHub Link', 'link', githubLink)
}

function addCopy(menu, className, label, icon, value) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = className
  button.title = value
  button.innerHTML = '<svg aria-hidden="true"><use href="/icons.svg#' + icon + '"/></svg>'
  button.append(label)
  button.onclick = async event => {
    event.stopPropagation()
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      // Keep the exact location selectable in webviews without clipboard access.
      const input = document.createElement('input')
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
    message.textContent = className === 'copy-github' ? 'GitHub link copied' : 'Copied ' + value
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
    if (event.target === menu || event.target.closest('[data-dismiss]')) menu.close()
  })
  return menu
}

export function placeMenu(menu, x, y) {
  menu.style.left = Math.max(6, Math.min(innerWidth - menu.offsetWidth - 6, x)) + 'px'
  menu.style.top = Math.max(6, Math.min(innerHeight - menu.offsetHeight - 6, y)) + 'px'
}
