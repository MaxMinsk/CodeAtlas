// Painted once per resize. The sky never spins behind text or consumes an idle frame.
function random(s){return ()=>{s=(1664525*s+1013904223)>>>0;return s/4294967296}}
export function nebula(bg,w,h){
 const scale=Math.min(.85,720/w,640/h)
 const width=bg.width=Math.max(1,Math.round(w*scale)),height=bg.height=Math.max(1,Math.round(h*scale)),g=bg.getContext('2d')
 const rnd=random(643),field=Float32Array.from({length:65536},rnd)
 function noise(x,y){
   const a=Math.floor(x),b=Math.floor(y),k=a&255,l=(a+1)&255,m=(b&255)*256,n=((b+1)&255)*256
   x-=a;y-=b;x=x*x*(3-2*x);y=y*y*(3-2*y)
   return (field[m+k]*(1-x)+field[m+l]*x)*(1-y)+(field[n+k]*(1-x)+field[n+l]*x)*y
 }
 const img=g.createImageData(width,height)
 for(let j=0,q=0;j<height;j++)for(let i=0;i<width;i++,q+=4){
   let x=i/width,y=j/height,u=x*4+3,v=y*3+27,grain=rnd()*2.1
   let f=0,amp=.54
   for(let t=0;t<7;t++){f+=noise(u,v)*amp;u=u*2.06+11;v=v*2.08;amp*=.55}
   const wave=y-.77+.53*x+.24*(noise(x*4+70,y*3+10)-.5)+.36*(f-.51)
   const gas=Math.exp(-17*wave*wave)*(.22+Math.pow(f,3)*4)*80/100
   const cold=gas*(.42+.7*x),hot=gas*(1-x)
   img.data[q]=7+grain+hot*38+cold*6
   img.data[q+1]=11+grain+hot*12+cold*26
   img.data[q+2]=22+grain+hot*57+cold*57
   img.data[q+3]=255
 }
 g.putImageData(img,0,0)
 for(let k=0;k<width*height/123;k++){
  const x=rnd()*width,y=rnd()*height,s=rnd()**7
  g.fillStyle='rgba(197,218,255,'+(.1+rnd()*.54)+')'
  g.beginPath();g.arc(x,y,.26+.62*s,0,6.29);g.fill()
  if(k%103===0){
    const a=g.createRadialGradient(x,y,0,x,y,4)
    a.addColorStop(0,'#ddecffba');a.addColorStop(.3,'#8ebafe50');a.addColorStop(1,'#acbfff00')
    g.fillStyle=a;g.fillRect(x-4,y-4,8,8)
    g.fillStyle='#e4f5ff88';g.fillRect(x-2.5,y-.22,5,.44);g.fillRect(x-.22,y-2.5,.44,5)
  }
 }
 const shade=g.createLinearGradient(0,0,0,height)
 shade.addColorStop(0,'#070b18ad');shade.addColorStop(.24,'#070b1800');shade.addColorStop(.78,'#070b1800');shade.addColorStop(1,'#070b18ca')
 g.fillStyle=shade;g.fillRect(0,0,width,height)
}

export const colors=['#64c9ff','#af93ff','#ffba6a','#60e5d6']
export const outColor='#5af1d9',inColor='#b391ff'
const adjacent=(a,b)=>a.refs.has(b.i)||a.used.has(b.i)

export function paint(sky,graph,view,hover){
 const matte=document.documentElement.dataset.theme==='graphite'
 const canvas=sky.querySelector('.network'),ctx=canvas.getContext('2d')
 const {w,h,zoom,panX,panY}=view
 const $=s=>sky.querySelector(s)
 const points=new Map(),labels=[],active=[]
 const selected=graph.current.i
 for(const n of graph.nodes.values()){
   const x=(n.x-w/2)*zoom+w/2+panX,y=(n.y-h/2)*zoom+h/2+panY,r=n.r*zoom
   const p={...n,x,y,r}
   points.set(n.i,p)
   if(x+r>=0&&x-r<=w&&y+r>=0&&y-r<=h)active.push(p)
 }
 ctx.clearRect(0,0,w,h)
 const current=points.has(hover)?hover:selected,pick=points.get(current)
 // Direction is relative to the inspector selection, even while hovering a
 // neighbor. Draw dependencies last so they stay legible at crossings.
 const incoming=[],outgoing=[]
 for(const link of graph.edges){
   const [i,j,count]=link
   if(i===selected)outgoing.push(link)
   else if(j===selected)incoming.push(link)
   else if(i===hover||j===hover)edge(points.get(i),points.get(j),'#9ac3f187',false,count)
   else if(graph.edges.length<5500)edge(points.get(i),points.get(j),active.length>80?'#89a7d62e':'#99b6ec36',false,count)
 }
 for(const [i,j,count] of incoming)edge(points.get(i),points.get(j),'#8874b8',true,count)
 for(const [i,j,count] of outgoing)edge(points.get(i),points.get(j),outColor,true,count)
 const order=n=>n===pick?Infinity:n.i===selected?1e12:(adjacent(pick,n)?1e10:0)+n.lines
 active.sort((a,b)=>order(b)-order(a))
 for(let i=active.length-1;i>=0;i--){
   const n=active[i],primary=n.i===selected
   if(n.r<4&&!primary&&n!==pick){
     ctx.fillStyle=colors[n.type];ctx.beginPath();ctx.arc(n.x,n.y,n.r,0,6.29);ctx.fill()
   }else planet(n,n===pick||adjacent(pick,n)||primary||graph.expanded.has(n.group),primary)
 }
 const occupied=active.filter(n=>active.length<90||n===pick||n.i===selected||adjacent(pick,n))
   .map(({x,y,r})=>[x-r-2,y-r-2,x+r+2,y+r+2])
 const reserve=el=>{const a=$(el).getBoundingClientRect(),b=sky.getBoundingClientRect();occupied.push([a.left-b.left-4,a.top-b.top-4,a.right-b.left+4,a.bottom-b.top+4])}
 for(const s of ['.searchbox label','.tools','.category','.modes'])reserve(s)
 for(const n of active.slice(0,180)){
   const {x,y,r}=n,main=selected===n.i,bright=n===pick||main||adjacent(pick,n)
   if(active.length>=90&&!bright&&r<10)continue
   if(x<0||x>w||y<0||y>h)continue
   const size=main?13:bright||n.lines>5000?12:11
   ctx.font=(main?600:bright?500:400)+' '+size+'px "Segoe UI", sans-serif'
   let name=n.members?n.name+' · '+n.children.length:n.name
   if(name.length>35)name=name.slice(0,12)+'…'+name.slice(-18)
   const tw=ctx.measureText(name).width+10,th=main?23:18,step=r+(main?14:5)
   let tx=Math.max(5,Math.min(x-tw/2,w-tw-5))
   const tries=[[tx,y+step],[tx,y-step-th],[x+step,y-th/2],[x-step-tw,y-th/2],[tx,y+step+10]]
   if(main)for(let d=20;d<=120;d+=12)tries.push([tx,y+step+d],[tx,y-step-th-d])
   for(let [u,v] of tries){
    u=Math.round(u);v=Math.round(v)
    if(u<3||u+tw>w-3||v<6||v+th>h-5||occupied.some(([l,t,rr,b])=>rr>u&&l<u+tw&&b>v&&t<v+th))continue
    if(main&&Math.abs(v+th/2-y)>step+th/2+10){
      ctx.strokeStyle='#d6edff';ctx.lineWidth=1
      ctx.beginPath();ctx.moveTo(x,y+Math.sign(v-y)*(r+6));ctx.lineTo(u+tw/2,v+th/2);ctx.stroke()
    }
    ctx.fillStyle=main?'#234477':bright?'#0c1429e6':'#0a1121a8'
    ctx.beginPath();ctx.roundRect(u,v,tw,th,4);ctx.fill()
    if(main){ctx.strokeStyle='#639bd5';ctx.lineWidth=.9;ctx.stroke()}
    ctx.fillStyle=main?'#fff':bright?'#e2edff':'#acbedf'
    ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(name,u+tw/2,v+th/2+.6)
    labels.push({i:n.i,u,v,tw,th})
    occupied.push([u-2,v-2,u+tw+2,v+th+2]);break
   }
 }
 return (x,y,proximity=11)=>{
   const label=labels.find(l=>x>=l.u&&x<=l.u+l.tw&&y>=l.v&&y<=l.v+l.th)
   if(label)return label.i
   let near=-1,d=Infinity
   for(const n of active){
     const dist=Math.hypot(n.x-x,n.y-y)
     if(dist<=Math.max(proximity,n.r+5)&&dist<d){d=dist;near=n.i}
   }
   return near
 }

function edge(a,b,color,highlight,count){
 const s=a,t=b,dx=t.x-s.x,dy=t.y-s.y,d=Math.hypot(dx,dy)
 if(d<s.r+t.r+6)return
 const sign=(a.i+b.i)%2?1:-1
 const cx=(s.x+t.x)/2-dy*.085*sign,cy=(s.y+t.y)/2+dx*.085*sign
 const from=Math.atan2(cy-s.y,cx-s.x),to=Math.atan2(t.y-cy,t.x-cx)
 const g=t.r+(highlight?4:1)+(b.i===selected?7:0),ex=t.x-Math.cos(to)*g,ey=t.y-Math.sin(to)*g
 ctx.beginPath();ctx.moveTo(s.x+Math.cos(from)*s.r,s.y+Math.sin(from)*s.r);ctx.quadraticCurveTo(cx,cy,ex,ey)
 const dependency=s.i===selected
 ctx.strokeStyle=color
 ctx.lineWidth=highlight?(dependency?1.95:1.25)+Math.min(2,Math.log2(count)*.45):.8
 if(!matte&&dependency&&active.length<250){ctx.shadowColor=color;ctx.shadowBlur=5}
 ctx.stroke();ctx.shadowBlur=0
 if(highlight){
  ctx.save();ctx.translate(ex,ey);ctx.rotate(to);ctx.fillStyle=dependency?outColor:inColor
  ctx.beginPath();ctx.moveTo(0,0);ctx.lineTo(-8,-3.7);ctx.lineTo(-6,0);ctx.lineTo(-8,3.7);ctx.fill();ctx.restore()
 }
}
function planet(n,bright,primary){
 const {x,y,r}=n,c=colors[n.type]
 ctx.save();ctx.translate(x,y)
 ctx.globalAlpha=bright ? 1 : active.length>85 ? .50 : .72
 if(matte){
  ctx.fillStyle=c+'38';ctx.strokeStyle=c;ctx.lineWidth=1.5
  ctx.beginPath();ctx.arc(0,0,r,0,Math.PI*2);ctx.fill();ctx.stroke()
  ctx.fillStyle=c;ctx.beginPath();ctx.arc(0,0,Math.min(3,r*.45),0,Math.PI*2);ctx.fill()
 }else surface()
 function surface(){
 const flare=ctx.createRadialGradient(0,0,r*.55,0,0,r*(primary?3.1:2.2))
 flare.addColorStop(0,c+'8f');flare.addColorStop(.42,c+(primary?'34':'20'));flare.addColorStop(1,c+'00')
 ctx.fillStyle=flare;ctx.fillRect(-r*3.2,-r*3.2,r*6.4,r*6.4)
 const orb=ctx.createRadialGradient(-r*.39,-r*.49,r*.01,0,0,r)
 orb.addColorStop(0,'#f0faff');orb.addColorStop(.29,c);orb.addColorStop(.63,['#348ee6','#8055dc','#e88940','#16c6bc'][n.type]);orb.addColorStop(.9,['#194783','#492693','#953e26','#155a65'][n.type]);orb.addColorStop(1,c)
 ctx.fillStyle=orb;ctx.beginPath();ctx.arc(0,0,r,0,6.29);ctx.fill()
 if(r>11&&!n.members){
   ctx.save();ctx.clip();ctx.rotate(-.43)
   const rand=random(n.i+66)
   for(let k=0;k<48;k++){
    const f=rand()*2-1
    ctx.strokeStyle=rand()<.42?'#bce8ff1b':'#07184b16';ctx.lineWidth=rand()*r/13
    ctx.beginPath();ctx.moveTo(-r,f*r);ctx.quadraticCurveTo(0,(f+.36)*r,r,f*r);ctx.stroke()
   }
   ctx.restore()
 }
 }
 if(n.members){
   ctx.save();ctx.rotate(-.45);ctx.strokeStyle='#89fff0';ctx.lineWidth=1.15
   ctx.beginPath();ctx.ellipse(0,0,1.48*r,.41*r,0,-.85,Math.PI+.85);ctx.stroke()
   ctx.fillStyle='#f1fffc';ctx.beginPath();ctx.arc(r*1.48,0,Math.max(1.5,r*.09),0,6.29);ctx.fill()
   ctx.restore()
 }
 if(n.changed){
  ctx.globalAlpha=1
  ctx.fillStyle='#ffd080';ctx.strokeStyle='#34250d';ctx.lineWidth=1.3
  ctx.beginPath();ctx.arc(.76*r,-.76*r,4,0,Math.PI*2);ctx.fill();ctx.stroke()
 }
 if(primary||n.i===hover){
  ctx.strokeStyle=primary?'#f4faff':'#9fdcff';ctx.lineWidth=1.5
  ctx.beginPath();ctx.arc(0,0,r+5,0,6.29);ctx.stroke()
  if(primary){
   ctx.strokeStyle=c;ctx.lineWidth=1.4
   for(let k=0;k<4;k++){ctx.beginPath();ctx.arc(0,0,r+9,k*1.571+.48,k*1.571+1.09);ctx.stroke()}
  }
 }
 ctx.restore()
}
}
