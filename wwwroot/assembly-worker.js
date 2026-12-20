import {layout} from './assembly-layout.js'
self.onmessage=event=>self.postMessage(layout(event.data))
