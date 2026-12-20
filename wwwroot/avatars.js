// All photos are delivered by the review backend. Local Git authors never
// trigger a username or email lookup. The initials remain if an image fails.
export function avatar(author,id){
  const name=String(author||'').replace(/\[bot\]$| · Demo$/i,'').replace(/(\p{Ll})(\p{Lu})/gu,'$1 $2')
  const words=name.match(/[\p{L}\p{N}]+/gu)||[]
  const initials=words.slice(0,2).map(word=>String.fromCodePoint(word.codePointAt(0))).join('').toUpperCase()||'?'
  let color=0
  for(const ch of name.toLowerCase()) color=(color*31+ch.codePointAt(0))%6
  const photo=Number.isSafeInteger(id)&&id>0
    ? '<img alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" src="/api/reviews/avatar/'+id+'">'
    : ''
  return '<span aria-hidden="true" class="rv-avatar rv-avatar-'+color+'" data-initials="'+initials+'">'+photo+'</span>'
}

globalThis.document?.addEventListener('load',event=>{
  const img=event.target
  if(img instanceof HTMLImageElement&&img.matches('.rv-avatar > img')&&img.naturalWidth)img.parentElement.classList.add('rv-photo')
},true)
