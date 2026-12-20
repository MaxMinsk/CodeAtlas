// Read through the previous Windows key only for the requested setting.
// The PR, reviewer and source must stay part of the key across the migration.
export function readRepositorySetting(stats,keyFor,storage=localStorage){
  const key=keyFor(stats.repositoryKey||stats.name)
  const current=storage.getItem(key)
  if(current!==null||!stats.previousRepositoryKey)return current
  const saved=storage.getItem(keyFor(stats.previousRepositoryKey))
  if(saved!==null){
    try{storage.setItem(key,saved)}catch{/* A full store can still be read. */}
  }
  return saved
}
