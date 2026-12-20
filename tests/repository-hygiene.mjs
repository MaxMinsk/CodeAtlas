// Only scan first-party sources. Translated guides and Unicode fixtures are intentional.
import {execFileSync} from 'node:child_process'
import {existsSync,lstatSync,readFileSync} from 'node:fs'
import {posix} from 'node:path'

const tracked=execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean)
// Check paths against Git's spelling even on case-insensitive filesystems.
const paths=new Set(tracked)
for(const file of tracked)
  for(let dir=posix.dirname(file);dir!=='.';dir=posix.dirname(dir))paths.add(dir)
const headings=new Map()
function hasSection(file,fragment){
  if(!headings.has(file)){
    const ids=new Set()
    for(const [,title] of readFileSync(file,'utf8').replace(/^```[^]*?^```/gm,'').matchAll(/^#{1,6}\s+(.+)$/gm)){
      const slug=title.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu,'').replaceAll(' ','-')
      let id=slug
      for(let n=1;ids.has(id);n++)id=slug+'-'+n
      ids.add(id)
    }
    headings.set(file,ids)
  }
  return headings.get(file).has(fragment)
}
const issues=[]
const testText=new Set(['diff-folding','diff-pairing','documents-only','file-find','fixture',
  'markdown','preview','repository'].map(name=>'tests/'+name+'.mjs'))
for(const file of tracked){
  if(/(^|\/)(?:\.atlas|\.env(?:\.[^/]*)?|node_modules|Library|desktop\/backend|desktop\/target|release-assets)(?:\/|$)|\.(?:pfx|p12|p8|pem|key|zip|dmg|exe|dll|pdb|atlas|delta|rsp)$/i.test(file)){
    issues.push(file+' — unexpected local or binary artifact')
    continue
  }
  if(!existsSync(file)||!lstatSync(file).isFile()){
    issues.push(file+' — missing or non-regular tracked file')
    continue
  }
  if(file.startsWith('wwwroot/vendor/'))continue
  if(file!=='atlas'&&!/\.(?:cs|csproj|rs|js|mjs|css|html|toml|sh|ps1|ya?ml|md|json)$/.test(file))continue
  const text=readFileSync(file,'utf8')
  const translated=file.endsWith('.ru.md')
  for(const [index,line] of text.split('\n').entries()){
    const where=file+':'+(index+1)
    if(!translated&&/\p{Script=Cyrillic}/u.test(line)&&(!testText.has(file)||/^\s*(?:\/\/|\/\*|\*)/.test(line)))
      issues.push(where+' — keep code and comments in English')
    if(/(?:[a-z]:[\\/]+users[\\/]+|\/Users\/)[\w.-]+[\\/]/i.test(line))
      issues.push(where+' — replace the local home path with a portable example')
  }
  if(!file.endsWith('.md'))continue
  const prose=text.replace(/\x60{3}[^]*?\x60{3}|\x60[^\x60\n]*\x60/g,'')
  for(const [,url] of prose.matchAll(/\]\(([^\s)]+)\)/g)){
    if(/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url))continue
    const [location,fragment]=url.split('#')
    const name=decodeURIComponent(location.split('?')[0])
    const path=name?posix.join(posix.dirname(file),name).replace(/\/$/,''):file
    if(name.startsWith('/')||!paths.has(path)||!existsSync(path))issues.push(file+' — missing local link: '+url)
    else if(fragment&&path.endsWith('.md')&&!hasSection(path,decodeURIComponent(fragment)))
      issues.push(file+' — missing section: '+url)
  }
}
if(issues.length)throw Error(issues.join('\n'))
console.log('PASS tracked files, local documentation links, English sources and Unicode fixtures')
