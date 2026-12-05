const assert = require('node:assert/strict');
const api = require('../fluixer/ui/visual-calibration.js');
function photo(rgb) {
  const data = new Uint8ClampedArray(20 * 20 * 4);
  for (let i = 0; i < 400; i++) data.set([...rgb, 255], i * 4);
  return data;
}
for (const rgb of [[255,0,0],[255,0,10],[0,0,255],[0,255,0],[255,255,0]]) {
  const data = photo(rgb), settings = api.pickedSettings(data,20,20,10,10);
  assert.equal(api.detect(data,20,20,settings).length,1);
}
const red = api.pickedSettings(photo([255,0,10]),20,20,10,10);
assert.equal(api.detect(photo([255,10,0]),20,20,red).length,1, 'red hue wraps');
assert.equal(api.detect(photo([0,0,255]),20,20,red).length,0);
assert.throws(()=>api.pickedSettings(photo([255,255,255]),20,20,10,10));
assert.equal(api.detect(photo([0,0,255]),20,20).length,0,'yellow default unchanged');
assert(api.adjustedSettings(red,100).hRadius > red.hRadius);
console.log('PASS: picked colors, hue wrap, background rejection, sensitivity, default.');
// Automatic selection adapts to each photo without manual picking.
function stripes(rgb, background=[210,210,210], distractor=null) {
  const w=240,h=180,data=new Uint8ClampedArray(w*h*4);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    let color=distractor&&x<85?distractor:background;
    for(let row=0;row<4;row++)if(x>=110&&x<205&&y>=30+row*32&&y<40+row*32)
      color=rgb.map(v=>Math.round(v*(1-row*.12)));
    data.set([...color,255],(y*w+x)*4);
  }
  return {w,h,data};
}
for(const rgb of [[240,15,15],[240,15,30],[15,60,240],[15,220,60],[240,220,15],[230,30,190],[20,210,210],[230,100,15],[15,30,95]]){
  const {w,h,data}=stripes(rgb),base=api.autoSettings(data,w,h),points=api.detect(data,w,h,base);
  assert.equal(points.length,4,`automatic color ${rgb}`);
  assert(points.every(p=>p.x===204),'right endpoints retained');
  assert(points.every((p,i)=>!i||p.y>points[i-1].y),'ordered top to bottom');
}
const scene=stripes([20,60,230],[200,200,200],[40,210,40]);
const auto=api.autoSettings(scene.data,scene.w,scene.h);
assert.equal(api.detect(scene.data,scene.w,scene.h,auto).length,4,'repeated liquid rows beat a larger colored background');
assert.equal(api.detect(photo([220,220,220]),20,20,api.autoSettings(photo([220,220,220]),20,20)).length,0,'neutral photo does not invent a color');
console.log('PASS: automatic red, blue, green, yellow, purple, cyan, orange, dark blue, shading and colored background rejection.');

const {referenceScale}=require('../fluixer/ui/visual-calibration.js');
assert.equal(referenceScale([{x:0,y:0},{x:60,y:80}]).mmPerPixel,.8);
assert.equal(referenceScale([{x:220,y:10},{x:20,y:10}]).mmPerPixel,.4);
assert.throws(()=>referenceScale([]));
assert.throws(()=>referenceScale([{x:5,y:5},{x:5,y:5}]));
console.log('PASS: 80mm two-point Euclidean scale, reversed endpoints and invalid reference rejection.');


// Adjacent turns retain the same hue through their dark seams. Each dark, nearly
// neutral meniscus ends at a known x; short reflections protrude farther right.
{
  const w = 360, h = 180, pitch = 18;
  const data = new Uint8ClampedArray(w * h * 4);
  const tips = [204, 200, 190, 195, 187, 180];
  for (let y = 0; y < h; y++) {
    const row = Math.floor((y - 27) / pitch);
    const offset = (y - 27) % pitch;
    for (let x = 0; x < w; x++) {
      let rgb = [208, 210, 208];
      if (x < 75 && y % 9 < 4) rgb = [50, 80, 93];
      if (row >= 0 && row < tips.length && x >= tips[row] - 50) {
        if (x <= tips[row] - 3) rgb = offset === 0 ? [107, 127, 107] : [184, 220, 184];
        else if (x <= tips[row]) rgb = [116, 119, 117];
        else if (offset === 2 && x < tips[row] + 6) rgb = [184, 220, 184];
      }
      data.set([...rgb, 255], (y * w + x) * 4);
    }
  }
  const picked = api.pickedSettings(data, w, h, 174, 37);
  const auto = api.autoSettings(data, w, h);
  for (const settings of [picked, auto]) {
    const found = api.detect(data, w, h, settings);
    assert.equal(found.length, tips.length, 'one endpoint per touching liquid turn');
    found.forEach((point, row) => {
      assert(Math.abs(point.x - tips[row]) <= 1, 'endpoint includes the low-chroma meniscus');
      assert(Math.abs(point.y - (27 + row * pitch + pitch / 2)) <= 2, 'endpoint is on its row');
    });
  }
}
console.log('PASS: touching turns, pale liquid, dark menisci and isolated reflections.');
