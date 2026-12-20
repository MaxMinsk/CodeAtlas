// Parse a single Git patch. The model owns coordinates and statistics, and
// each view gets fresh rows for its own pairing, folding and comment state.
const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

function parsePatch(patch) {
  const rows = []
  let left, right, leftEnd, rightEnd
  for (const text of (patch || '').split(/\r?\n/)) {
    const hunk = hunkHeader.exec(text)
    if (hunk) {
      left = Number(hunk[1])
      right = Number(hunk[3])
      leftEnd = left + Number(hunk[2] ?? 1)
      rightEnd = right + Number(hunk[4] ?? 1)
      rows.push({ kind: 'hunk', text })
      continue
    }
    if (text === '\\ No newline at end of file' && rows.length) {
      rows.push({ kind: 'meta', text: text.slice(2) })
      continue
    }
    const marker = text[0]
    if (marker === '+' && right < rightEnd) rows.push({ kind: 'add', right: right++, marker, text: text.slice(1) })
    else if (marker === '-' && left < leftEnd) rows.push({ kind: 'remove', left: left++, marker, text: text.slice(1) })
    else if (marker === ' ' && left < leftEnd && right < rightEnd) {
      rows.push({ kind: 'context', left: left++, right: right++, marker, text: text.slice(1) })
    }
  }
  return rows
}

// Only the right side belongs to the indexed PR revision. Do not jump to
// a deletion just because its old line number matches the declaration.
export function hasReviewLine(file,line) {
  return !file.binary && Number.isSafeInteger(line) && line>0 &&
    parsePatch(file.patch).some(row=>row.right===line)
}

// A line may have moved since the PR merged. Only focus an unambiguous
// addition in that PR, never the current editor's line number.
export function blameAddition(file,text) {
  if (!file?.patch || file.truncated || !text?.trim()) return
  const hits=parsePatch(file.patch).filter(row=>row.kind==='add' && row.text===text)
  if (hits.length===1) return hits[0].right
}

export function patchModel(file) {
  const rows=parsePatch(file?.patch)
  const byLine=new Map(), hunks=[]
  let firstRight, firstAdd, added=0, removed=0, maxLine=0
  for (const row of rows) {
    if (row.kind==='hunk') hunks.push(row)
    if (row.kind==='add') {
      added++
      firstAdd??=row.right
    } else if (row.kind==='remove') removed++
    if (row.left>0) byLine.set('LEFT:'+row.left,row)
    if (row.right>0) {
      byLine.set('RIGHT:'+row.right,row)
      firstRight??=row.right
    }
    maxLine=Math.max(maxLine,row.left||0,row.right||0)
  }
  return {rows,hunks,byLine,maxLine,firstNewLine:firstAdd??firstRight,
    adds:file?.additions??added,removes:file?.deletions??removed}
}
