// Only scan first-party sources. Translated guides and Unicode fixtures are intentional.
import {execFileSync} from 'node:child_process'
import {existsSync,lstatSync,readFileSync} from 'node:fs'
import {dirname,resolve,sep} from 'node:path'

const tracked=execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean)
const root=resolve('.')+sep
const issues=[]
const testText=new Set(['diff-folding','diff-pairing','documents-only','file-find','fixture',
  'markdown','preview','repository'].map(name=>'tests/'+name+'.mjs'))
const english=new Set(['README.md','CONTRIBUTING.md','SECURITY.md','THIRD_PARTY_NOTICES.md','roadmap.md','PERFORMANCE.md'])
for(const file of tracked){
  if(/(^|\/)(?:\.atlas|node_modules|Library|desktop\/backend|desktop\/target)(?:\/|$)|\.(?:pfx|p12|pem|key|zip|dmg|exe|dll|pdb|atlas)$/i.test(file)){
    issues.push(file+' — unexpected local or binary artifact')
    continue
  }
  if(!existsSync(file)||!lstatSync(file).isFile()||file.startsWith('wwwroot/vendor/'))continue
  if(file!=='atlas'&&!/\.(?:cs|csproj|rs|js|mjs|css|html|toml|sh|ps1|ya?ml|md|json)$/.test(file))continue
  const text=readFileSync(file,'utf8')
  const translated=file.endsWith('.md')&&!english.has(file)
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
    if(/^(?:#|[a-z][a-z\d+.-]*:|\/\/)/i.test(url))continue
    const path=resolve(dirname(file),decodeURIComponent(url.split(/[?#]/)[0]))
    if(!path.startsWith(root)||!existsSync(path))issues.push(file+' — missing local link: '+url)
  }
}
if(issues.length)throw Error(issues.join('\n'))
console.log('PASS tracked files, local documentation links, English sources and Unicode fixtures')
