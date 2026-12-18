export function addCopyLocation(menu, path, line) {
  const value = path + ':' + line
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'copy-location'
  button.title = value
  button.innerHTML = '<svg aria-hidden="true"><use href="/icons.svg#copy"/></svg>Copy Location<span class="clip" aria-hidden="true"></span>'
  button.lastElementChild.textContent = path.split('/').pop() + ':' + line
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
    message.textContent = 'Copied ' + value
    host.append(message)
    setTimeout(() => message.remove(), 1800)
  }
  menu.append(button)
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
