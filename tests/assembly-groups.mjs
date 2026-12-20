import assert from 'node:assert/strict'
import test from 'node:test'
import {assemblyGroups} from '../wwwroot/assembly-groups.js'

const row=(name,dir)=>({name,path:dir?dir+'/'+name+'.asmdef':null})
test('folders override names and isolate nested projects',()=>{
  const input=['one','two'].flatMap(project=>['Public','Internal'].map(role=>
    row(project+'.'+role,project+'/Assets/Features/Shop/'+role)))
  input.push(row('Shop.UI','Assets/Common/Scripts/Login'),row('Shop.State','Assets/Common/Scripts/Login'))
  const result=assemblyGroups(input)
  assert.deepEqual(result.map(g=>g.members),[['Shop.State','Shop.UI'],['one.Internal','one.Public'],['two.Internal','two.Public']])
  assert.equal(new Set(result.map(g=>g.name)).size,3)
  assert.deepEqual(assemblyGroups(input.reverse()),result)
})
test('names without paths and singletons',()=>{
  const names=['Features.Shop.API','Feature.Shop.Internal','Common.Shop.Public','Common.Shop.Editor','Assembly-CSharp','Other']
  assert.deepEqual(assemblyGroups(names.map(n=>row(n))),[
    {name:'Common.Shop',members:['Common.Shop.Editor','Common.Shop.Public']},
    {name:'Features.Shop',members:['Feature.Shop.Internal','Features.Shop.API']}])
})
test('Cuesta submodules group across editor, runtime and tests without vendor-only groups',()=>{
  const input=[row('Cuesta.Flight','flight/Runtime'),row('Cuesta.Flight.Editor','flight/Editor'),row('Cuesta.Flight.Tests','flight/Tests'),
    row('Cuesta.Map','package/Runtime/Map'),row('Cuesta.Map.Integration.Editor.Tests','package/Tests/MapIntegration'),
    row('Cuesta.Map.Tiles','package/Runtime/Tiles'),row('Cuesta.World','package/Runtime/World'),row('Cuesta.Look','package/Runtime/Look')]
  assert.deepEqual(assemblyGroups(input),[
    {name:'Cuesta.Flight',members:['Cuesta.Flight','Cuesta.Flight.Editor','Cuesta.Flight.Tests']},
    {name:'Cuesta.Map',members:['Cuesta.Map','Cuesta.Map.Integration.Editor.Tests','Cuesta.Map.Tiles']}])
})
