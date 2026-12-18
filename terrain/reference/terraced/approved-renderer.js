(()=>{
const root=document.getElementById('terraced-home'),$=s=>root.querySelector(s),canvas=$('#terrain'),ctx=canvas.getContext('2d'),W=canvas.width,H=canvas.height;
const nx=240,ny=210,stride=nx+1,N=stride*(ny+1),cl=(v,a=0,b=1)=>Math.max(a,Math.min(b,v)),mix=(a,b,t)=>a+(b-a)*t,ss=(a,b,x)=>{let t=cl((x-a)/(b-a));return t*t*(3-2*t)};
function hash(x,y){let n=Math.imul(x+721,374761393)+Math.imul(y+183,668265263);n=Math.imul(n^(n>>>13),1274126177);return ((n^(n>>>16))>>>0)/4294967295}
function noise(x,y){let a=Math.floor(x),b=Math.floor(y),u=x-a,v=y-b;u=u*u*(3-2*u);v=v*v*(3-2*v);return mix(mix(hash(a,b),hash(a+1,b),u),mix(hash(a,b+1),hash(a+1,b+1),u),v)}
function fb(x,y){return .58*noise(x,y)+.28*noise(x*2.1+7,y*2.1)+.14*noise(x*4.3,y*4.3+3)}
function coast(x){return .86+.035*Math.sin(x*10)+.018*Math.sin(x*23+1)+.025*(noise(x*17,3)-.5)}
function height(x,y){
let warp=(fb(x*4+4,y*4)-.5)*.15;
let a=.28+.09*Math.sin(x*5.5)+.045*Math.sin(x*14+1);
let b=.53+.08*Math.sin(x*6.4+1)+.028*Math.sin(x*20);
let ridge=Math.exp(-Math.pow((y+warp-a)/.18,2))+.68*Math.exp(-Math.pow((y+warp-b)/.13,2));
let valley=Math.abs(2*noise(x*12+noise(x*4,y*6)*2.8,y*5)-1);
let tributary=Math.abs(2*noise(x*23+noise(x*8,y*8)*2,y*9)-1);
return Math.max(0,ridge*(.45+.35*valley+.12*tributary+.24*fb(x*5,y*7))*ss(-.1,.14,y)*ss(0,.19,coast(x)-y));
}
// A shelf is a genuinely horizontal surface at a discrete elevation.
// Each step has a vertical riser, not a sloping or smoothed interpolation.
const ex=1.4,tilt=25*Math.PI/180,cos=Math.cos(tilt),sin=Math.sin(tilt);
const pal=[[229,216,181],[214,178,83],[198,129,57],[185,77,59],[77,91,117],[35,55,78]];
const paper=[238,236,226],ink=[24,41,62];
const GX=480,GY=384,GS=GX+1,field=new Float32Array(GS*(GY+1));
for(let y=0;y<=GY;y++)for(let x=0;x<=GX;x++)field[y*GS+x]=height(x/GX,y/GY);
function hAt(x,y){
 x=cl(x,0,1)*GX;y=cl(y,0,1)*GY;
 let ix=Math.min(GX-1,Math.floor(x)),iy=Math.min(GY-1,Math.floor(y)),fx=x-ix,fy=y-iy,i=iy*GS+ix;
 return mix(mix(field[i],field[i+1],fx),mix(field[i+GS],field[i+GS+1],fx),fy);
}
// Smooth only the underlying geographic field, then quantize.
function band(x,y){
 let h=hAt(x,y);
 let v=cl(Math.pow(h,.9)*.89);
 return Math.min(5,Math.floor(v*6));
}
const step=.172,level=b=>b*step;
const rows=680,YS=rows+1,topBand=new Uint8Array(W*YS),coastRows=new Uint16Array(W),normalX=new Float32Array(W*YS),normalY=new Float32Array(W*YS);
const xcoord=x=>(x/W+.04445)/1.0889;
for(let x=0;x<W;x++){
 let u=xcoord(x);coastRows[x]=Math.min(rows,Math.floor(coast(u)*rows));
 for(let y=0;y<=coastRows[x];y++){
  let v=y/rows,i=x*YS+y;topBand[i]=band(u,v);
  // Outward-facing normal of a cut contour wall, not terrain slope shading.
  let dx=hAt(u+.003,v)-hAt(u-.003,v),dy=hAt(u,v+.003)-hAt(u,v-.003),n=Math.hypot(dx,dy)||1;
  normalX[i]=-dx/n;normalY[i]=-dy/n;
 }
}
let photo=ctx.createImageData(W,H),pix=new Uint32Array(photo.data.buffer),bg=(255<<24)|(paper[2]<<16)|(paper[1]<<8)|paper[0];
const SX=380,SY=300,shadows=new Float32Array(SX*SY),shelf=new Uint8Array(SX*SY);
for(let y=0;y<SY;y++)for(let x=0;x<SX;x++)shelf[y*SX+x]=band(x/(SX-1),y/(SY-1));
function shadowAt(u,v){let x=Math.round(cl(u)*(SX-1)),y=Math.round(cl(v)*(SY-1));return shadows[y*SX+x]}
function sunShadows(alt,sx,sy){
 let tan=Math.tan(Math.asin(alt)),stepSize=.0065;
 for(let y=0;y<SY;y++)for(let x=0;x<SX;x++){
  let i=y*SX+x,u=x/(SX-1),v=y/(SY-1),z=level(shelf[i]),max=0;
  for(let k=1;k<=52;k++){
   let d=k*stepSize,xx=u+sx*d,yy=v+sy*d;
   if(xx<0||xx>1||yy<0||yy>1||yy>coast(xx))break;
   let b=shelf[Math.round(yy*(SY-1))*SX+Math.round(xx*(SX-1))];
   let delta=level(b)-z-d*tan/(.31*ex);
   if(delta>0){max=Math.max(max,ss(0,.045,delta));if(max>.99)break}
  }
  shadows[i]=max;
 }
}
function packed(c){return (255<<24)|(Math.round(cl(c[2],0,255))<<16)|(Math.round(cl(c[1],0,255))<<8)|Math.round(cl(c[0],0,255))}
function py(y,b){return (65/710+(y/rows-.5)*.87*cos+.44-level(b)*.31*ex*sin)*H}
function strip(x,a,b,col){
 let y0=Math.max(0,Math.floor(Math.min(a,b))),y1=Math.min(H-1,Math.ceil(Math.max(a,b)));
 for(let y=y0;y<=y1;y++)pix[y*W+x]=col;
}
let pending=false,playing=false,last=0;
function render(){
 pending=false;let t=+$('#hour').value,alt=.08+.85*Math.sin((t-6)/12*Math.PI),az=mix(-1.5,1.5,(t-6)/12),sx=Math.sin(az),sy=-Math.cos(az);
 sunShadows(alt,sx,sy);
 pix.fill(bg);
 // Back-to-front scan of the truly stepped solid. A drop from one shelf
 // to the next exposes its perpendicular cut face in the oblique view.
 for(let x=0;x<W;x++){
  let u=xcoord(x),start=x*YS,end=coastRows[x];
  for(let y=0;y<end;y++){
   let i=start+y,b=topBand[i],next=topBand[i+1],v=y/rows,cast=shadowAt(u,v);
   const pigment=pal[b];
   let col=packed(pigment.map((p,ch)=>mix(p,ink[ch],cast*.44)));
   let top=py(y,b),edge=py(y+1,b);
   strip(x,top,edge,col);
   if(next<b){
    let facing=normalX[i]*sx+normalY[i]*sy;
    for(let l=b;l>next;l--){
     let t0=py(y+1,l),t1=py(y+1,l-1);
     // Vertical surfaces retain inherent depth even under overhead illumination.
     let darkness=cl(.38-.11*facing+.17*cast,.17,.65);
     let wall=packed(pal[l].map((p,ch)=>mix(p,ink[ch],darkness)));
     strip(x,t0,t1,wall);
     // Fine dark bevel at the lip, like the cut edge of a printed board.
     strip(x,t0,t0+.65,packed(pal[l].map((p,ch)=>mix(p,ink[ch],.36))));
    }
   }
  }
 }
 // Lightly fade the distant plate into the cream paper and add stable print grain.
 let data=photo.data;
 for(let y=0;y<H;y++)for(let x=0;x<W;x++){
  let j=(y*W+x)*4,fade=1-ss(H*.09,H*.27,y),g=(hash(x,y)-.5)*5;
  for(let ch=0;ch<3;ch++)data[j+ch]=cl(mix(data[j+ch],paper[ch],fade)+g,0,255);
 }
 ctx.putImageData(photo,0,0);
 let mins=Math.round(t*60),u=(t-6)/12;
 $('#clock').textContent='SUN '+Math.round(90+180*u)+'° · '+Math.round(Math.asin(alt)*180/Math.PI)+'° — '+String(Math.floor(mins/60)).padStart(2,'0')+':'+String(mins%60).padStart(2,'0')+' LOCAL';
 for(let id of ['#marker','#markerRing']){$(id).setAttribute('cx',8+404*u);$(id).setAttribute('cy',28-64*u*(1-u))}
}
function schedule(){if(!pending){pending=true;requestAnimationFrame(render)}}
$('#hour').oninput=schedule;
function animate(t){if(!playing)return;if(t-last>220){$('#hour').value=+$('#hour').value>=17.95?6:+$('#hour').value+.15;last=t;schedule()}requestAnimationFrame(animate)}
$('#play').onclick=()=>{playing=!playing;$('#play').textContent=playing?'Ⅱ':'▶';$('#play').setAttribute('aria-label',playing?'Pause sunlight animation':'Animate sunlight');if(playing)requestAnimationFrame(animate)};
render();
})();
