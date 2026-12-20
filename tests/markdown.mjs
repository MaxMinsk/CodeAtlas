// Build the Markdown vendor assets first. Optionally pass an installed jsdom entry file for DOM checks.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

let dom
if(process.argv[2]){
  const {JSDOM}=await import(pathToFileURL(resolve(process.argv[2])))
  dom=new JSDOM('<article class="md-preview"></article>',{url:'http://127.0.0.1:5187/',pretendToBeVisual:true})
  globalThis.window=dom.window
  globalThis.document=dom.window.document
  globalThis.AbortController=dom.window.AbortController
  globalThis.CSS={escape:value=>value.replaceAll(/[^a-z0-9-]/gi,match=>'\\'+match)}
  globalThis.requestAnimationFrame=dom.window.requestAnimationFrame.bind(dom.window)
}
const {mountMarkdown,resolveMarkdownLink}=await import('../wwwroot/markdown.js')
const path='docs/guide/Getting Started.md'
const sha='a'.repeat(40)
const link=target=>resolveMarkdownLink(target,path)

assert.deepEqual(link('../README.md#one%20two'),{path:'docs/README.md',anchor:'one two'})
assert.deepEqual(link('/src/Foo%20Bar.cs#L27-L31'),{path:'src/Foo Bar.cs',line:27})
assert.deepEqual(link('#setup'),{path,anchor:'setup'})
assert.deepEqual(link('./a%23b.md'),{path:'docs/guide/a#b.md'})
assert.deepEqual(link('https://example.com/picture.png'),{external:'https://example.com/picture.png'})
for(const target of [
  '../../../secret','/%2e%2e/secret','..%2f..%2fsecret','..%5Csecret','a/%00b','a/%C0%AFb','a?next=evil',
  '//example.com/image.png','javascript:alert(1)','data:image/png;base64,oops','file:///home/file',
  'https://user:pass@example.com/image.png','https:\\example.com','https://exa\nmple.com'
])assert.equal(link(target),null,target)

if(dom){
  const root=document.querySelector('.md-preview')
  const opened=[]
  const scrolled=[]
  dom.window.Element.prototype.scrollIntoView=function(){scrolled.push(this.getAttribute('data-md-anchor'))}
  const text=String.raw`# Setup

## Подготовка

## Setup

[Go to setup](#setup)
[Read the source](/src/Game.cs#L4)
[Read the docs](../README.md#intro)
[Range](/src/Game.cs#L4-L8)
[demo-green](https://example.com/team?q=one&tab=two#channel "Team channel")
[Unsafe sibling](../../../secret)
[Unsafe script](javascript:alert)

- [x] Ready
- [ ] Pending
- \[x] Literal marker

| Left | Right |
| --- | ---: |
| a | b |

> A quoted ~~draft~~.

<img src="https://example.com/raw.png" onerror="alert(1)">
<script>alert(1)</script>

![Local](../images/chart%20one.png)
![Remote](https://example.com/remote.png)

@@@js
const n = 7
@@@

@@@mermaid
graph LR
  A --> B
@@@
`.replaceAll('@@@','```')
  const cleanup=mountMarkdown(root,{path,sha,text,anchor:'setup-1',openLink:item=>opened.push(item)})
  await new Promise(done=>dom.window.requestAnimationFrame(done))
  assert.deepEqual([...root.querySelectorAll('[data-md-anchor]')].map(node=>node.dataset.mdAnchor),['setup','подготовка','setup-1'])
  assert.deepEqual(scrolled,['setup-1'])
  assert.notEqual(root.querySelector('h1').id,'setup')
  assert.deepEqual([...root.querySelectorAll('input')].map(node=>[node.type,node.checked,node.disabled]),[
    ['checkbox',true,true],['checkbox',false,true]
  ])
  assert(root.querySelector('blockquote :is(del,s)'))
  assert(root.querySelector('.md-table th.md-align-right'))
  assert(root.querySelector('pre .hljs-keyword'))
  assert.equal(root.querySelectorAll('script,[onerror]').length,0)
  assert.equal(root.querySelectorAll('img').length,1)
  const image=root.querySelector('img')
  const url=new URL(image.src)
  assert.equal(url.pathname,'/api/markdown-image')
  assert.equal(url.searchParams.get('path'),'docs/images/chart one.png')
  assert.equal(url.searchParams.get('sha'),sha)
  const remote=root.querySelector('.md-external-image')
  assert.equal(remote.href,'https://example.com/remote.png')
  assert.equal(remote.dataset.mdDestination,remote.href)
  const destinations=new Map([...root.querySelectorAll('a')].map(a=>[a.textContent,a.dataset.mdDestination]))
  assert.equal(destinations.get('Go to setup'),path+'#setup')
  assert.equal(destinations.get('Read the docs'),'docs/README.md#intro')
  assert.equal(destinations.get('Range'),'src/Game.cs#L4-L8')
  assert.equal(destinations.get('demo-green'),'https://example.com/team?q=one&tab=two#channel')
  assert.equal(root.querySelector('[data-md-caption]').dataset.mdCaption,'Team channel')
  assert.equal(destinations.get('Unsafe sibling'),undefined)
  assert.equal(remote.getAttribute('rel'),'noopener noreferrer')
  assert.equal([...root.querySelectorAll('.md-invalid-link')].some(node=>node.textContent==='Unsafe sibling'),true)

  const source=[...root.querySelectorAll('a')].find(node=>node.textContent==='Read the source')
  const internal=[...root.querySelectorAll('a')].find(node=>node.textContent==='Go to setup')
  source.click()
  internal.click()
  assert.deepEqual(opened,[{path:'src/Game.cs',line:4}])
  assert.deepEqual(scrolled,['setup-1','setup'])

  const frame=root.querySelector('iframe')
  assert.equal(frame.getAttribute('sandbox'),'allow-scripts')
  assert.equal(frame.getAttribute('src'),'/vendor/mermaid-frame.html')
  let request
  frame.contentWindow.postMessage=(body,origin)=>{request={body,origin}}
  frame.dispatchEvent(new dom.window.Event('load'))
  assert.match(request.body.diagram,/A --> B/)
  assert.equal(request.origin,'*')
  const data={type:'codeatlas-mermaid-result',id:request.body.id,height:120}
  dom.window.dispatchEvent(new dom.window.MessageEvent('message',{source:dom.window,origin:'null',data}))
  assert.equal(frame.height,'90')
  dom.window.dispatchEvent(new dom.window.MessageEvent('message',{source:frame.contentWindow,origin:'null',data}))
  assert.equal(frame.height,'120')
  dom.window.dispatchEvent(new dom.window.MessageEvent('message',{
    source:frame.contentWindow,origin:'null',data:{...data,height:240}
  }))
  assert.equal(frame.height,'240')
  cleanup()
  assert.equal(root.childElementCount,0)
  dom.window.close()
}
console.log('PASS: Markdown repository links, path safety'+(dom?', GFM rendering, safe resources, heading navigation, and sandboxed diagram messaging':''))
