import assert from 'node:assert/strict'

// Compare all page cells, including revision markers and source positions.
// Sparse objects have null cells for columns present only in other rows.
export function checkTable(normal,table){
  assert.equal(table.format,'table-v1')
  assert(!('timings' in table||'cliTimings' in table))
  for(const key of ['ok','source','sha','baseSha','snapshot','pinned','freshnessChecked','changedSources'])
    assert.equal(table[key],normal[key],key)
  const {paths=[],...result}=table.result
  assert.equal(new Set(paths).size,paths.length)
  const used=new Set()
  function compare(source,target){
    if(target?.columns){
      const {columns,...page}=target
      const key='path' in target?'path':'items'
      const rows=source[key].map(item=>{
        const fields={...item}
        if(fields.symbol){
          for(const [name,value] of Object.entries(fields.symbol))fields['symbol.'+name]=value
          delete fields.symbol
        }
        for(const name of ['file','contractFile','symbol.file']){
          if(!(name in fields))continue
          const id=paths.indexOf(fields[name])
          assert(id>=0)
          used.add(id)
          fields[name+'Id']=id
          delete fields[name]
        }
        for(const field of Object.keys(fields))assert(columns.includes(field),field)
        return columns.map(column=>fields[column]??null)
      })
      assert.deepEqual(page[key],rows)
      target={...page,[key]:source[key]}
    }
    if(source&&typeof source==='object'&&!Array.isArray(source)){
      if(source.symbol===null&&source.items)source={...source,symbol:undefined}
      for(const key of new Set([...Object.keys(source),...Object.keys(target)]))compare(source[key],target[key])
    }else assert.deepEqual(target,source)
  }
  compare(normal.result,result)
  assert.equal(used.size,paths.length)
}
