import {MarkdownIt, DOMPurify} from './vendor/markdown.js'

const markdown = new MarkdownIt({html:true, breaks:true, linkify:true})
const policy = {
  ALLOWED_TAGS: [
    'p','div','br','hr','h1','h2','h3','h4','h5','h6','em','strong','b','i','del','s',
    'code','pre','kbd','sub','sup','blockquote','ol','ul','li','details','summary','a',
    'table','thead','tbody','tr','td','th'
  ],
  ALLOWED_ATTR: ['href','start','open'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  RETURN_DOM_FRAGMENT: true
}
const actions = new Map([['/open','Fix in Cursor'], ['/agents','Fix in Web']])

function sourceText(text) {
  // Some clipboard clients escape the whole report and wrap URLs inside existing links.
  if (!/^\\<!-- BUGBOT_BUG_ID:/m.test(text) || !/^\\<!-- DESCRIPTION START/m.test(text)) return text
  return text.replace(/\\(?=\r?\n|[<>*_(&-])/g, '')
    .replace(/\[(https:\/\/[^\]\s]+)\]\(\1\)/g, '$1')
}

// Use the permalink itself, not the display text. The review backend checks
// membership before it opens a linked commit other than the current PR head.
function reviewLocation(url, review) {
  if (!review) return
  const match = /^\/([^/]+\/[^/]+)\/blob\/([0-9a-f]{40}|[0-9a-f]{64})\/(.+)$/i.exec(url.pathname)
  const range = /^#L(\d+)(?:-L(\d+))?$/.exec(url.hash)
  if (!match || !range || match[1].toLowerCase() !== review.repo.toLowerCase()) return
  const line = Number(range[1]), endLine = Number(range[2] || range[1])
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || line < 1 || endLine < line) return
  let file
  try { file = decodeURIComponent(match[3]) } catch { return }
  if (/[\\\u0000-\u001f\u007f]/.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) return
  return {file, line, endLine, commit:match[2].toLowerCase()}
}

function formatLink(link, review) {
  let url
  try { url = new URL(link.getAttribute('href')) } catch {}
  const cursor = url?.origin === 'https://cursor.com'
  const action = cursor && actions.get(url.pathname)
  const allowed = url?.origin === 'https://github.com' || action ||
    (cursor && url.pathname === '/bugbot') ||
    (url?.origin === 'https://www.cursor.com' && url.pathname === '/dashboard/bugbot')
  if (!allowed || url.protocol !== 'https:' || url.username || url.password) {
    link.replaceWith(...link.childNodes)
    return
  }
  link.href = url.href
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  if (action && link.textContent.trim() === action) {
    link.className = 'rc-action'
  } else if (link.closest('details') && url.origin === 'https://github.com' && /^#L\d+(-L\d+)?$/.test(url.hash)) {
    link.className = 'rc-location'
    const hit = reviewLocation(url, review)
    if (hit) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'rc-location'
      button.title = 'Open in CodeAtlas · ' + hit.file + url.hash + ' · ' + hit.commit.slice(0, 8)
      button.append(...link.childNodes)
      button.onclick = () => review.open(hit)
      link.replaceWith(button)
    }
  }
}

function formatReport(body) {
  const heading = body.firstElementChild
  const label = heading?.nextElementSibling
  if (!heading?.matches('h1,h2,h3,h4,h5,h6') || !label?.matches('p')) return
  const level = /^(critical|high|medium|low|info) severity$/i.exec(label.textContent.trim())
  if (!level) return
  const title = document.createElement('div')
  title.className = 'rc-title'
  heading.before(title)
  title.append(heading, label)
  label.className = 'rc-severity'
  label.dataset.level = level[1].toLowerCase()
  for (const footer of body.querySelectorAll(':scope > p:last-child > sup:only-child')) {
    footer.className = 'rc-footer'
    for (const node of [...footer.childNodes]) {
      if (node.nodeType !== Node.TEXT_NODE) continue
      const sha = /\b[0-9a-f]{40}\b/i.exec(node.data)
      if (!sha) continue
      const short = document.createElement('code')
      short.textContent = sha[0].slice(0, 8)
      short.title = sha[0]
      node.replaceWith(node.data.slice(0, sha.index), short, node.data.slice(sha.index + 40))
    }
  }
}

export function renderCommentBody(text = '', review) {
  const body = document.createElement('div')
  body.className = 'rd-comment-body'
  // The template is inert. Keep image labels without loading remote assets, including
  // picture/srcset variants. Only the sanitized fragment reaches the live document.
  const template = document.createElement('template')
  template.innerHTML = markdown.render(sourceText(text || ''))
  for (const img of template.content.querySelectorAll('img')) img.replaceWith(img.alt)
  body.append(DOMPurify.sanitize(template.content, policy))
  for (const link of body.querySelectorAll('a')) formatLink(link, review)
  formatReport(body)
  return body
}

export function commentPreview(body) {
  const badge = body.querySelector('.rc-severity')
  const first = body.querySelector('.rc-title > :first-child') || body.firstElementChild || body
  for (const br of first.querySelectorAll('br')) br.replaceWith(' ')
  const text = first.textContent.trim().replace(/\s+/g, ' ').slice(0, 150)
  const preview = document.createElement('span')
  if (badge) {
    const chip = document.createElement('span')
    chip.className = 'rc-severity'
    chip.dataset.level = badge.dataset.level
    chip.textContent = badge.textContent
    preview.append(chip, ' ')
  }
  preview.append(text)
  return preview
}
