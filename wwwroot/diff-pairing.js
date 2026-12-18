// Match in order: maximizing the accumulated similarity leaves space for
// insertions without shifting every following row in a replacement block.
function align(a, b, score) {
  const width = b.length + 1
  const best = new Uint32Array((a.length + 1) * width)
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      const k = i * width + j
      best[k + width + 1] = Math.max(best[k + width], best[k + 1], best[k] + score(a[i], b[j]))
    }
  }
  const pairs = []
  let i = a.length, j = b.length
  while (i && j) {
    const k = i * width + j
    if (best[k] === best[k - width]) i--
    else if (best[k] === best[k - 1]) j--
    else pairs.push([--i, --j])
  }
  return pairs.reverse()
}

// Character pairs give partially renamed identifiers some weight. Ignore
// spacing here only: highlights and source coordinates use the original text.
function features(row) {
  if (row.text.length > 2048) return null
  const text = row.text.replace(/\s+/g, '')
  const grams = new Set()
  for (let i = 0; i <= text.length; i++)
    grams.add((text.charCodeAt(i - 1) << 16) | text.charCodeAt(i))
  return { text, grams }
}

function similarity(a, b) {
  if (!a || !b) return 0
  if (a.text === b.text) return 100
  if (a.grams.size > b.grams.size) [a, b] = [b, a]
  let common = 0
  for (const gram of a.grams) if (b.grams.has(gram)) common++
  // Discount weak matches so several coincidental overlaps don't outweigh
  // a near-identical line that appears further down.
  return Math.max(0, Math.round(200 * common / (a.grams.size + b.grams.size)) - 30)
}

const token = /[\p{L}\p{N}\p{M}_]+|\s+|\?\?=|>>=|<<=|=>|\?\.|\?\?|::|&&|\|\||\+\+|--|<<|>>|[<>!=+\-*/%&|^]=|./gu
function tokenScore(a, b) {
  if (a[0] !== b[0]) return 0
  return /^\s/.test(a[0]) ? 1 : 4
}

function edits(before, after, budget) {
  if (before.text === after.text || budget.tokens <= 0) return
  const a = [...before.text.matchAll(token)], b = [...after.text.matchAll(token)]
  const cost = (a.length + 1) * (b.length + 1)
  if (cost > 16384 || cost > budget.tokens) return
  budget.tokens -= cost
  const matches = align(a, b, tokenScore)
  const removed = [], added = []
  let i = 0, j = 0
  for (const [u, v] of [...matches, [a.length, b.length]]) {
    if (i < u) removed.push([a[i].index, a[u]?.index ?? before.text.length])
    if (j < v) added.push([b[j].index, b[v]?.index ?? after.text.length])
    i = u + 1
    j = v + 1
  }
  before.inline = removed
  after.inline = added
}

function pairBlock(removed, added, budget) {
  if (!removed.length || !added.length || removed.length * added.length > 65536) return
  const length = rows => rows.reduce((n, row) => n + row.text.length + 1, 0)
  const cost = Math.min(length(removed) * added.length, length(added) * removed.length)
  if (cost > budget.chars) return
  budget.chars -= cost
  const pairs = align(removed.map(features), added.map(features), similarity)
  for (const [i, j] of pairs) {
    removed[i].partner = added[j]
    edits(removed[i], added[j], budget)
  }
}

export function preparePairs(rows) {
  // Bound the work per patch as well as per block. Generated/minified files
  // retain their original diff if either alignment would get too expensive.
  const budget = { chars: 3000000, tokens: 1000000 }
  const removed = [], added = []
  for (const row of rows) {
    if (row.kind === 'remove') removed.push(row)
    else if (row.kind === 'add') added.push(row)
    else if (row.kind !== 'meta') {
      pairBlock(removed, added, budget)
      removed.length = added.length = 0
    }
  }
  pairBlock(removed, added, budget)
}

// Keep unmatched replacement runs compact. A filtered-out partner must
// never cause a row to disappear or be displayed twice.
export function* splitPairs(removed, added) {
  const positions = new Map(added.map((row, i) => [row, i]))
  let i = 0, j = 0
  for (let u = 0; u <= removed.length; u++) {
    const v = u === removed.length ? added.length : positions.get(removed[u].partner)
    if (v === undefined || v < j) continue
    while (i < u || j < v) yield [i < u ? removed[i++] : null, j < v ? added[j++] : null]
    if (u < removed.length) yield [removed[i++], added[j++]]
  }
}

// Align the two method bodies independently of Git's file-level hunks.
// Retain physical line numbers for jumps, including when the files differ.
export function methodEdits({before,after},budget) {
  const a=before.lines, b=after.lines
  if (a.length===b.length && a.every((s,i)=>s===b[i])) return []
  const work=(a.length+1)*(b.length+1)
  if (work>budget.cells || Math.max(a.length,b.length)>1500) return null
  budget.cells-=work
  const pairs=align(a,b,(x,y)=>x===y?1:0)
  const rows=[]
  let left=0,right=0
  for (const [i,j] of [...pairs,[a.length,b.length]]) {
    while (left<i) rows.push({kind:'remove',left:before.start+left,text:a[left++]})
    while (right<j) rows.push({kind:'add',right:after.start+right,text:b[right++]})
    if (i<a.length) rows.push({kind:'context',left:before.start+i,right:after.start+j,text:a[i]})
    left=i+1
    right=j+1
  }
  preparePairs(rows)
  // Only one context line around each edit. Breaks between edits are explicit.
  const result=[]
  let last=-1
  for (const [i,row] of rows.entries()) {
    if (row.kind==='context' && (rows[i-1]?.kind??'context')==='context' && (rows[i+1]?.kind??'context')==='context') continue
    if (last>=0 && last<i-1) result.push({kind:'gap',count:i-last-1})
    result.push(row)
    last=i
  }
  return result
}
