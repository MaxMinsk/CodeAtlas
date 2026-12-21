// Run against an already started demo. Does not modify Git or application state.
import assert from 'node:assert/strict'

const base = 'http://127.0.0.1:5187/api/'
let sha
async function get(route, params={}) {
    const response = await fetch(base+route+'?'+new URLSearchParams({...params,sha}))
    assert.equal(response.status,200,route)
    return response.json()
}
const status=await get('status')
sha=status.sha
const load = path=>get('file',{path})
const service=await load('Starfall.Core/Combat/DamageService.cs')
assert.equal(new Set(service.blame.map(row=>row.author)).size,4)
assert.equal(service.blame[20].author,'Sofia Rossi')
const find=async (file,needle)=>{
    const member=file.members.find(m=>m.declaration.label.includes(needle))
    assert.ok(member,needle)
    return get('symbol/'+member.declaration.id)
}
const amount=await find(service,'ApplyDamage(Character target, int amount)')
const weapon=await find(service,'ApplyDamage(Character target, Weapon weapon)')
assert.equal(amount.usages.length,4)
assert.equal(weapon.usages.length,1)
assert.ok(amount.calls.some(h=>h.label.includes('TakeDamage')))
assert.ok(amount.calls.some(h=>h.label.includes('Publish')))
assert.equal((await find(service,'DamageService.DamageService')).usages.length,1)
for(const method of [amount,weapon]){
    for (const hit of method.usages){
        const file=await load(hit.file)
        const token=file.tokens[hit.line-1].find(t=>t.start===hit.column-1)
        assert.equal(token.id,method.id)
        assert.equal(file.lines[hit.line-1].slice(token.start,token.start+token.length),method.name)
    }
}
const contract=await load('Starfall.Core/Combat/IDamageService.cs')
assert.equal((await find(contract,'ApplyDamage(Character target, int amount)')).implementations[0].id,amount.id)
assert.equal((await get('search',{q:'applydamage',scope:'symbols'})).length,4)
assert.equal((await get('search',{q:'damage.APPLYDAMAGE',scope:'text'})).length,4)
assert.equal((await get('search',{q:'Fireball',scope:'files'})).length,1)
assert.equal((await fetch(base+'file?sha=wrong&path='+service.path)).status,409)
assert.equal((await fetch(base+'file?sha='+sha+'&path=missing')).status,404)
console.log('PASS: declarations, usages, overloads, calls, constructors, implementations, search, blame, snapshot isolation')
