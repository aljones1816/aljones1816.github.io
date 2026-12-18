// Dependency-free Node harness: run the approved browser reference as-is with a
// minimal canvas adapter. Export raw RGBA frames or RGB PPM (no PNG dependency).
// Usage: node reference/render-golden.cjs [output-directory] [paletteId|'all']
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const config = require('./palettes.json');
const src = fs.readFileSync(path.join(__dirname,'approved-renderer.js'),'utf8');
const out = path.resolve(process.argv[2] || 'golden-output');
fs.mkdirSync(out,{recursive:true});
const ids = process.argv[3] && process.argv[3] !== 'all' ? [process.argv[3]] : Object.keys(config.palettes);
const rgb = h=>[1,3,5].map(i=>parseInt(h.slice(i,i+2),16));
const W=1050,H=950;
for (const id of ids) {
  const p=config.palettes[id];
  assert.ok(p,'Unknown palette: '+id);
  let photo;
  const elements={};
  for(const selector of ['#terrain','#hour','#clock','#marker','#markerRing','#play']){
    elements[selector]={value:'9.3',setAttribute(k,v){this[k]=v}};
  }
  elements['#terrain']={width:W,height:H,getContext:()=>({
    createImageData:(w,h)=>({data:new Uint8ClampedArray(w*h*4)}),
    putImageData:p=>{photo=p}
  })};
  const document={getElementById:()=>({querySelector:s=>elements[s]})};
  const program=src.replace(/const pal=\[\[.*?\]\];/, 'const pal='+JSON.stringify(p.pigments.map(rgb))+';')
    .replace(/ink=\[24,41,62\]/, 'ink='+JSON.stringify(rgb(p.shadowInk)));
  new Function('document','requestAnimationFrame',program)(document,cb=>cb(1000));
  assert.equal(photo.data.length,W*H*4);
  const frames=id==='modernist' ? [['morning',9.3],['noon',12],['afternoon',16.5]] : [['morning',9.3]];
  let last;
  for (const [label,hour] of frames) {
    elements['#hour'].value=''+hour;
    elements['#hour'].oninput();
    assert.match(elements['#clock'].textContent,/LOCAL/);
    const raw=Buffer.from(photo.data);
    if(last)assert.notDeepEqual(raw,last,'Lighting changed nothing');
    last=raw;
    const rgbFrame=Buffer.alloc(W*H*3);
    for(let i=0,j=0;i<raw.length;i+=4,j+=3){rgbFrame[j]=raw[i];rgbFrame[j+1]=raw[i+1];rgbFrame[j+2]=raw[i+2];}
    fs.writeFileSync(path.join(out,id+'-'+label+'.ppm'),Buffer.concat([Buffer.from('P6\n'+W+' '+H+'\n255\n'),rgbFrame]));
    console.log(id,label,elements['#clock'].textContent);
  }
}
