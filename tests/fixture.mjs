// Generate a throwaway local Git repository for a repeatable test. No remote.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
const count=Number(process.argv[2]||50)
if(!Number.isInteger(count)||count<2||count>20000) throw Error('Use 2..20000 files')
const cwd=mkdtempSync(join(tmpdir(),'CodeAtlas test '))
const git=(...args)=>execFileSync('git',args,{cwd,stdio:'pipe'})
function write(file,content) { writeFileSync(join(cwd,file),content) }
function commit(name) {
  git('add','.')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--no-gpg-sign','-qm',name)
}
git('init','-b','develop')
write('Root.cs','public class Root { public static int Level => 42; }')
write('note.txt','ignored')
write('Excluded.cs','public class Old { }')
mkdirSync(join(cwd,'Assets','Тест с пробелом'),{recursive:true})
write('Assets/Profile.asmdef','{"name":"Profile"}')
write('Assets/Тест с пробелом/Hit.cs','public class Hit { public int Run() => Game.Unit1.Read0(1); }')
for(let i=0; i<count; i++){
  const folder='Assets/Combat/Group'+Math.floor(i/100)
  if(i%100===0)mkdirSync(join(cwd,folder),{recursive:true})
  const methods=Array.from({length:20},(_,k)=>`
    public static int Read${k}(int power)
    {
        int damage = power + ${k};
        return damage + ${i?'Unit'+(i-1)+'.Read'+k+'(0)':'Root.Level'};
    }`).join('')
  write(folder+'/Unit'+i+'.cs',`namespace Game;
public static class Unit${i}
{${methods}
}
`)
}
commit('Fixture')
git('switch','-qc','other')
write('Root.cs','public class Other { }')
commit('Different HEAD')
write('Root.cs','// uncommitted')
console.log(cwd)
