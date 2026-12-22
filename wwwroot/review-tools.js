// Use the original Git patch even when the viewer shows full context, split
// columns or semantic decorations. No comment text belongs in the clipboard.
export function diffText(file,hunk){
  if(!file?.patch||file.binary)return
  const chunks=file.patch.replace(/\r\n/g,'\n').split(/^(?=@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m)
  if(!chunks[0].startsWith('@@ '))chunks.shift()
  const patch=hunk==null?chunks.join(''):chunks[hunk]
  if(!patch)return
  const path=value=>/[\n\r\t"]/.test(value)?JSON.stringify(value):value
  const before=file.status==='added'?'/dev/null':path('a/'+(file.previousPath||file.path))
  const after=['removed','deleted'].includes(file.status)?'/dev/null':path('b/'+file.path)
  return '--- '+before+'\n+++ '+after+'\n'+patch.replace(/\n?$/,'\n')
}

export const defaultMasks=['*.meta','*.lock','package-lock.json','*.g.cs','*.g.i.cs','*.generated.cs','*.designer.cs']

// Match literal fragments with '*' wildcards. Masks without a slash apply
// to the basename at any depth. No regular expressions from user input.
export function collapseFile(path,masks){
  const full=path.toLowerCase()
  const name=full.slice(full.lastIndexOf('/')+1)
  return masks.some(mask=>{
    const value=mask.includes('/')?full:name
    const parts=mask.toLowerCase().split('*')
    if(parts.length===1)return value===parts[0]
    const start=parts.shift(),end=parts.pop()
    if(!value.startsWith(start)||!value.endsWith(end))return false
    let pos=start.length
    for(const part of parts){
      const next=value.indexOf(part,pos)
      if(next<0)return false
      pos=next+part.length
    }
    return pos<=value.length-end.length
  })
}
