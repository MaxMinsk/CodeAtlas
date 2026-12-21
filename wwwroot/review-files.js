export function reviewFlowControls(icon){
  return '<div class="rv-flow" role="group" aria-label="Diff display">'+
    '<button type="button" data-flow="all" title="Scroll through all files" aria-label="All files">'+icon('files','small')+'<span>All files</span></button>'+
    '<button type="button" data-flow="single" title="Show the selected file in full with its own scrollbar" aria-label="One file">'+icon('panel-right','small')+'<span>One file</span></button></div>'
}

export function reviewLayoutControls(icon){
  return '<div class="rv-layout-tools"><div class="rv-layout-choice" role="group" aria-label="Changed file layout">'+
    '<button type="button" data-layout="tree" title="Directory tree">'+icon('list-tree')+'Tree</button>'+
    '<button type="button" data-layout="list" title="Flat file list">'+icon('list')+'List</button></div>'+
    '<button type="button" data-rv="folders" hidden></button></div>'
}

// Keep the provider's file indices intact. Comments, lazy patches and drafts
// use those indices even when the tree groups files in a different order.
export function reviewFileTree(files){
  const folder=name=>({name,folders:new Map(),files:[]})
  const root=folder('')
  files.forEach(({path},index)=>{
    const parts=path.split('/')
    parts.pop()
    let parent=root
    for(const name of parts){
      if(!parent.folders.has(name))parent.folders.set(name,folder(name))
      parent=parent.folders.get(name)
    }
    parent.files.push(index)
  })

  const order=[]
  let nextId=0
  function group(node,prefix){
    const folders=[]
    for(let child of node.folders.values()){
      // Compress single-child chains, but keep every branching point visible.
      let label=child.name
      while(!child.files.length&&child.folders.size===1){
        child=child.folders.values().next().value
        label+='/'+child.name
      }
      const path=prefix+label
      folders.push({id:nextId++,label,path,...group(child,path+'/')})
    }
    for(const index of node.files)order.push(index)
    return {folders,files:node.files}
  }
  const tree=group(root,'')
  return {tree,order}
}

export function renderFileTree(tree,renderFile,collapsed,icon,esc){
  function visit(group,depth){
    let count=0,html=''
    for(const child of group.folders){
      const contents=visit(child,depth+1)
      if(!contents.count)continue
      count+=contents.count
      const open=!collapsed.has(child.id)
      const id='rv-folder-'+child.id
      html+='<button type="button" data-rvdir="'+child.id+'" aria-expanded="'+open+'" aria-controls="'+id+
        '" title="'+esc(child.path)+'" style="--depth:'+depth+'">'+icon('chevron-right','small')+icon('folder')+
        '<span class="clip">'+esc(child.label)+'</span><span class="rv-folder-count">'+contents.count+'</span></button>'+
        '<div id="'+id+'" class="rv-folder"'+(open?'':' hidden')+'>'+contents.html+'</div>'
    }
    for(const index of group.files){
      const row=renderFile(index,depth)
      if(row){count++;html+=row}
    }
    return {html,count}
  }
  return visit(tree,0).html
}

const key='atlas.reviewFileLayout'
export function reviewFileLayout(storage=()=>localStorage){
  let mode='tree'
  try{if(storage().getItem(key)==='list')mode='list'}catch{/* Use the default. */}
  return {
    get mode(){return mode},
    set(next){
      mode=next==='list'?'list':'tree'
      try{storage().setItem(key,mode);return true}
      catch{return false}
    }
  }
}
