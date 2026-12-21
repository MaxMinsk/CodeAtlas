import {readFileSync as read,writeFileSync as write,copyFileSync as copy,mkdirSync} from 'node:fs';
mkdirSync('wwwroot',{recursive:true});
const icons = 'folder folder-open folders files panels-top-left git-branch git-commit-horizontal chevron-down chevron-up chevron-right arrow-left arrow-right arrow-up arrow-down search settings check check-check circle-check circle-dot code-xml braces list-tree network x minus link link-2 history clock text crosshair locate-fixed chevrons-down-up chevrons-up-down panel-bottom panel-left panel-right ellipsis layers file-code-2 box boxes book-open lock-keyhole corner-down-left list-filter list-collapse list tree-pine text-search command copy refresh-cw keyboard git-fork menu maximize-2 minimize-2 combine whole-word external-link'.split(' ');
let sprite = '<svg xmlns="http://www.w3.org/2000/svg">';
for (const id of icons) {
    const svg = read('node_modules/lucide-static/icons/'+id+'.svg','utf8');
    sprite += '<symbol viewBox="0 0 24 24" id="'+id+'">'+svg.slice(svg.indexOf('>',svg.indexOf('<svg'))+1,svg.indexOf('</svg>'))+'</symbol>';
}
write('wwwroot/icons.svg',sprite+'</svg>');
copy('node_modules/lucide-static/LICENSE','wwwroot/Lucide-LICENSE.txt');
const font='node_modules/@fontsource/jetbrains-mono/';
copy(font+'LICENSE','wwwroot/JetBrainsMono-LICENSE.txt');
copy(font+'files/jetbrains-mono-latin-400-normal.woff2','wwwroot/jetbrains.woff2');
