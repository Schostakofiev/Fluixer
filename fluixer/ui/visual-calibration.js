// Photo measurement runs locally. Positions are always in decoded image pixels.
(function (root) {
  'use strict';
  const defaults = { hLow: 26, hHigh: 32, sLow: 130, vLow: 230, minArea: 150, closeK: 0 };
  function hsv(r, g, b) {
    const hi = Math.max(r, g, b), lo = Math.min(r, g, b), d = hi - lo;
    let h = !d ? 0 : hi === r ? (g - b) / d : hi === g ? (b - r) / d + 2 : (r - g) / d + 4;
    if (h < 0) h += 6;
    return [h * 30, hi ? d / hi * 255 : 0, hi];
  }
  function morphology(mask, w, h, radius, dilate) {
    const sum = new Int32Array((w + 1) * (h + 1)), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += mask[y * w + x];
        sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
      }
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const l = Math.max(0, x - radius), r = Math.min(w, x + radius + 1);
      const t = Math.max(0, y - radius), b = Math.min(h, y + radius + 1);
      const count = sum[b * (w + 1) + r] - sum[t * (w + 1) + r] - sum[b * (w + 1) + l] + sum[t * (w + 1) + l];
      out[y * w + x] = dilate ? Number(count > 0) : Number(count === (r - l) * (b - t));
    }
    return out;
  }
  // Refraction can leave a dark rim beyond the last pixel that matches the liquid hue.
  // Follow the transition into the adjacent gas, using the gas on this scanline as reference.
  function tipEdge(data, w, y, edge, height) {
    const span = Math.min(Math.round(height * .65), Math.round(w * .025));
    if (span < 3 || edge + span + 3 >= w) return edge;
    const rgba = x => (y*w+x)*4;
    const gas = [0,0,0];
    for (let x=edge+span; x<=edge+span+2; x++) {
      const k=rgba(x);
      if (data[k+3]<128) return edge;
      for (let c=0; c<3; c++) gas[c] += data[k+c]/3;
    }
    function distanceToGas(x) {
      const k=rgba(x);
      return Math.hypot(data[k]-gas[0], data[k+1]-gas[1], data[k+2]-gas[2]);
    }
    let best=edge, score=18;
    for (let x=Math.max(2,edge-Math.round(span*.45)); x<edge+span; x++) {
      if (data[rgba(x)+3] < 128) break;
      const left = (distanceToGas(x) + distanceToGas(x - 2)) / 2;
      const right = (distanceToGas(x + 1) + distanceToGas(x + 3)) / 2;
      const transition=left-right;
      if (transition > score && right < left * .65) {
        best = x;
        score = transition;
      }
    }
    return best;
  }

  // Find the dark interfaces between adjacent turns in a connected color patch.
  function splitBands(data, w, indices, top, bottom, minArea, points) {
    const rows = Array.from({ length: bottom - top + 1 }, () => ({ left: w, right: -1, count: 0, light: 0, samples: 0 }));
    for (const i of indices) {
      const x = i % w, row = rows[Math.floor(i / w) - top];
      row.left = Math.min(row.left, x);
      row.right = Math.max(row.right, x);
      row.count++;
    }
    for (const i of indices) {
      const x = i % w, row = rows[Math.floor(i / w) - top];
      if (x < row.left + (row.right - row.left) * .2 || x > row.right - (row.right - row.left) * .2) continue;
      const k = i * 4;
      row.light += Math.max(data[k], data[k+1], data[k+2]);
      row.samples++;
    }
    const light = rows.map(row => row.light / (row.samples || 1));
    const width = median(rows.map(row => row.count));
    const reach = Math.max(4, Math.min(Math.round(width / 2), Math.ceil(w * .06)));
    const valleys = [];
    for (let i = 2; i + 2 < rows.length; i++) {
      if (light[i] > light[i-1] || light[i] >= light[i+1]) continue;
      let before = light[i], after = before;
      for (let j = 1; j <= reach; j++) {
        if (i-j >= 0) before = Math.max(before, light[i-j]);
        if (i+j < rows.length) after = Math.max(after, light[i+j]);
      }
      const depth = Math.min(before, after) - light[i];
      if (depth >= 17 && rows[i].count >= width * .3) valleys.push({i, depth});
    }
    const cuts = [];
    const separation = Math.max(4, Math.min(width * .13, w * .014));
    for (const {i} of valleys.sort((a,b) => b.depth-a.depth)) {
      if (i < separation || rows.length-i < separation || cuts.some(j => Math.abs(i-j) < separation)) continue;
      cuts.push(i);
    }
    cuts.sort((a,b) => a-b);
    let start = 0;
    for (const end of [...cuts, rows.length]) {
      const band = rows.slice(start,end), area = band.reduce((sum,row) => sum+row.count,0);
      if (area >= minArea) {
        // Avoid mixing adjacent turns where a horizontal dividing line crosses a sloping end.
        const height = band.length, margin = Math.floor(height * .18);
        const middle = band.slice(margin, height-margin);
        const edges = middle.map((row,j) => ({
          x: tipEdge(data, w, top+start+margin+j, row.right, height),
          y: top+start+margin+j
        }));
        const sorted = edges.map(p=>p.x).sort((a,b)=>a-b);
        const x = sorted[Math.floor((sorted.length-1)*.70)];
        const near = edges.filter(p=>Math.abs(p.x-x) <= Math.max(2,height*.15));
        points.push({x, y: median(near.map(p=>p.y)), left: Math.min(...band.map(r=>r.left)), top: top+start, bottom: top+end-1, area});
      }
      start = end;
    }
  }
  // One calibration series is made up of neighboring horizontal marks of comparable size.
  function rowSeries(points) {
    const bands = points.filter(p => p.x-p.left+1 >= 1.25*(p.bottom-p.top+1));
    const paths = [];
    for (const [i,p] of bands.entries()) {
      let previous = -1, length = 1;
      const width = p.x-p.left+1, height = p.bottom-p.top+1;
      for (let j=i-1; j>=0; j--) {
        const q=bands[j], qw=q.x-q.left+1, qh=q.bottom-q.top+1, dy=p.y-q.y;
        if (dy<=0 || dy<Math.min(qh,height)*.5 || dy>Math.max(qh,height)*6 ||
            Math.abs(q.x-p.x)>Math.max(qw,width)*1.4 || Math.min(width,qw)<Math.max(width,qw)*.42 ||
            Math.min(height,qh)<Math.max(height,qh)*.32) continue;
        if (paths[j].length >= length) {
          previous = j;
          length = paths[j].length + 1;
        }
      }
      paths.push({previous,length});
    }
    if (!bands.length) return [];
    let k=paths.reduce((best,v,i)=>v.length>paths[best].length?i:best,0);
    const series=[];
    while (k >= 0) {
      series.push(bands[k]);
      k = paths[k].previous;
    }
    return series.reverse();
  }

  function colorBands(data, w, h, settings) {
    const p = { ...defaults, ...settings };
    if (![w, h].every(v => Number.isInteger(v) && v > 0) || data.length !== w * h * 4) throw Error('Invalid photo');
    if (p.hLow > p.hHigh) throw Error('Hue minimum must not exceed hue maximum');
    let mask = new Uint8Array(w * h);
    for (let i = 0; i < mask.length; i++) {
      const [hue, s, v] = hsv(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
      mask[i] = Number(data[i * 4 + 3] >= 128 && (p.hCenter == null ? hue >= p.hLow && hue <= p.hHigh : Math.min(Math.abs(hue - p.hCenter), 180 - Math.abs(hue - p.hCenter)) <= p.hRadius) && s >= p.sLow && v >= p.vLow);
    }
    mask = morphology(morphology(mask, w, h, 1, false), w, h, 1, true);
    const radius = Math.floor(p.closeK / 2);
    if (radius) mask = morphology(morphology(mask, w, h, radius, true), w, h, radius, false);
    const seen = new Uint8Array(w * h), queue = new Int32Array(w * h), points = [];
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i] || seen[i]) continue;
      let head = 0, tail = 1, top = h, bottom = 0;
      queue[0] = i; seen[i] = 1;
      while (head < tail) {
        const j = queue[head++], x = j % w, y = Math.floor(j / w);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy, k = ny * w + nx;
          if (nx >= 0 && nx < w && ny >= 0 && ny < h && mask[k] && !seen[k]) { seen[k] = 1; queue[tail++] = k; }
        }
      }
      if (tail >= p.minArea) splitBands(data, w, queue.subarray(0, tail), top, bottom, p.minArea, points);
    }
    return points.sort((a, b) => a.y - b.y);
  }
  function detect(data, w, h, settings = defaults) {
    const points = colorBands(data, w, h, settings);
    const series = rowSeries(points);
    return series.length >= 3 ? series : points;
  }
  const hueDistance = (a,b) => Math.min(Math.abs(a-b),180-Math.abs(a-b));
  function autoSettings(data, w, h) {
    // Search every hue; neutral pipe/background pixels do not vote for a color.
    const samples=[], histogram=new Uint32Array(180);
    const stride=Math.max(1,Math.floor(w*h/120000));
    for(let i=0;i<w*h;i+=stride){
      if(data[i*4+3]<128)continue;
      const pixel=hsv(data[i*4],data[i*4+1],data[i*4+2]);
      if(pixel[1]>=40 && pixel[2]>=30){samples.push(pixel);histogram[Math.round(pixel[0])%180]++;}
    }
    if(samples.length<12)return {...defaults};
    const scores=Array.from({length:180},(_,h)=>{
      let sum=0;for(let d=-3;d<=3;d++)sum+=histogram[(h+d+180)%180];
      return sum;
    });
    const peaks=[];
    for(const h of Array.from({length:180},(_,i)=>i).sort((a,b)=>scores[b]-scores[a]||histogram[b]-histogram[a])){
      if(scores[h]<12 || peaks.some(p=>hueDistance(p,h)<14))continue;
      peaks.push(h);if(peaks.length===8)break;
    }
    // Evaluate repeated horizontal components on a small image so a large colored
    // background does not automatically win over the liquid color.
    const ratio=Math.min(1,600/Math.max(w,h)),sw=Math.max(1,Math.round(w*ratio)),sh=Math.max(1,Math.round(h*ratio));
    const reduced=new Uint8ClampedArray(sw*sh*4);
    for(let y=0;y<sh;y++)for(let x=0;x<sw;x++){
      const src=(Math.min(h-1,Math.floor(y/ratio))*w+Math.min(w-1,Math.floor(x/ratio)))*4;
      reduced.set(data.subarray(src,src+4),(y*sw+x)*4);
    }
    let best=null;
    for(const peak of peaks){
      const selected=samples.filter(p=>hueDistance(p[0],peak)<=6);
      const quantile=(index,fraction)=>{const values=selected.map(p=>p[index]).sort((a,b)=>a-b);return values[Math.floor((values.length-1)*fraction)];};
      const base={...defaults,hCenter:peak,hRadius:6,
        sLow:Math.max(30,Math.round(quantile(1,.2)*.7)),vLow:Math.max(20,Math.round(quantile(2,.2)*.7)),
        minArea:Math.max(9,Math.round(w*h*.00002)),closeK:0};
      const rows=colorBands(reduced,sw,sh,{...base,minArea:Math.max(6,Math.round(base.minArea*ratio*ratio))})
        .filter(p=>p.x-p.left>=(p.bottom-p.top+1)*1.5 && p.bottom-p.top<sh*.15 && p.area<sw*sh*.15);
      const series = rowSeries(rows);
      const score = (series.length >= 2 ? series.length * Math.sqrt(median(series.map(p=>p.area))) * quantile(2, .6) / 255 : 0) + scores[peak]/samples.length;
      if(!best||score>best.score)best={base,score};
    }
    const base=best?.base||{...defaults};
    const rows=detect(data,w,h,base).filter(p=>p.x-p.left>=(p.bottom-p.top+1)*1.5 && p.bottom-p.top<h*.15 && p.area<w*h*.15);
    if(rows.length>=2)base.minArea=Math.max(9,Math.min(3000,Math.round(median(rows.map(p=>p.area))*.2)));
    return base;
  }
  // Sample original image pixels, never the endpoint/scale overlays.
  function pickedSettings(data, w, h, x, y, base = defaults) {
    x = Math.max(0, Math.min(w - 1, Math.floor(x)));
    y = Math.max(0, Math.min(h - 1, Math.floor(y)));
    const i = (y * w + x) * 4;
    const [hue, saturation, value] = hsv(data[i], data[i + 1], data[i + 2]);
    if (data[i + 3] < 128 || saturation < 30 || value < 20)
      throw Error('Select a colored liquid area, away from glare or shadows');
    return { ...base, hCenter: hue, hRadius: 6,
      sLow: Math.max(30, Math.round(saturation * .55)),
      vLow: Math.max(20, Math.round(value * .55)) };
  }
  function adjustedSettings(base, sensitivity = 50, noise = 50) {
    const delta = (sensitivity - 50) / 50;
    return { ...base,
      ...(base.hCenter == null ? {} : { hRadius: Math.max(1, base.hRadius + delta * 5) }),
      hLow: Math.max(0, base.hLow - Math.round(delta * 3)),
      hHigh: Math.min(179, base.hHigh + Math.round(delta * 3)),
      sLow: Math.max(0, Math.min(255, Math.round(base.sLow - delta * 60))),
      vLow: Math.max(0, Math.min(255, Math.round(base.vLow - delta * 60))),
      minArea: Math.max(1, Math.round(base.minArea * Math.pow(4, (noise - 50) / 50))), closeK: 0 };
  }
  const median = a => { const b = [...a].sort((x, y) => x - y); return b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2; };

  function referenceScale(points) {
    if (!Array.isArray(points) || points.length !== 2) throw Error('Calibrate 80 mm by selecting two points in the photo');
    if (points.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y))) throw Error('Invalid scale points');
    const pixels=Math.hypot(points[1].x-points[0].x,points[1].y-points[0].y);
    if(pixels<2)throw Error('Select two distinct points for the 80 mm reference');
    return {pixels,mmPerPixel:80/pixels};
  }

  function slopes(xs, ys) {
    const n = xs.length, h = [], d = [], m = new Array(n);
    for (let i = 0; i < n - 1; i++) { h.push(xs[i + 1] - xs[i]); d.push((ys[i + 1] - ys[i]) / h[i]); }
    if (n === 2) return [d[0], d[0]];
    function end(h0, h1, d0, d1) {
      let v = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
      if (v * d0 <= 0) v = 0;
      else if (d0 * d1 <= 0 && Math.abs(v) > 3 * Math.abs(d0)) v = 3 * d0;
      return v;
    }
    m[0] = end(h[0], h[1], d[0], d[1]);
    m[n - 1] = end(h[n - 2], h[n - 3], d[n - 2], d[n - 3]);
    for (let i = 1; i < n - 1; i++) {
      const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
      m[i] = d[i - 1] * d[i] <= 0 ? 0 : (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
    return m;
  }
  function interpolate(x, xs, ys) {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
    const m = slopes(xs, ys);
    let i = 0;
    while (xs[i + 1] < x) i++;
    const h = xs[i + 1] - xs[i], t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * m[i + 1];
  }
  function measurement(points, scale) {
    if (points.length < 2 || points.length > 256) throw Error('Use 2–256 endpoints');
    if (!Number.isFinite(scale) || scale <= 0 || points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) throw Error('Invalid measurement');
    const pts = [...points].sort((a, b) => a.y - b.y);
    if (pts.some((p, i) => i && p.y - pts[i - 1].y < 1)) throw Error('Use one endpoint per liquid segment at distinct heights');
    const center = pts.reduce((sum, p) => sum + p.x, 0) / pts.length;
    const offsets = pts.map(p => (center - p.x) * scale);
    const amplitude = Math.max(...offsets.map(Math.abs));
    if (amplitude > 80) throw Error('Measured compensation exceeds 80 mm');
    return {
      center,
      rows: pts.map((p, i) => ({ point_id: i + 1, x_px: p.x, y_px: p.y, offset_mm: offsets[i] })),
      curve: { interpolation: 'pchip', amplitude: amplitude || 1, x: pts.map(p => (p.y - pts[0].y) / (pts[pts.length - 1].y - pts[0].y)), y: offsets.map(v => amplitude ? v / amplitude : 0) },
    };
  }
  const api = { defaults, pickedSettings, autoSettings, adjustedSettings, hsv, detect, referenceScale, measurement, slopes, interpolate };
  if (typeof module !== 'undefined') module.exports = api;
  else root.FluixerCalibration = api;
})(typeof window === 'undefined' ? {} : window);

if (typeof window !== 'undefined') window.FluixerCalibration.init = function ({ locked, syncSlider, apply }) {
  const api = window.FluixerCalibration, $ = id => document.getElementById('calibration-' + id);
  const dialog = $('dialog'), canvas = $('photo'), ctx = canvas.getContext('2d');
  const keys = ['sensitivity', 'noise'];
  let baseSettings = { ...api.defaults }, picking = false, scalePicking = false, scaleDraft = [], scalePoints = [];
  function setPicking(value) {
    if(value)setScalePicking(false);
    picking = value;
    $('pick-color').textContent = value ? 'Cancel Pick' : 'Pick Color';
    $('pick-color').setAttribute('aria-pressed', String(value));
    $('pick-color').classList.toggle('btn-primary', value);
    $('pick-color').classList.toggle('btn-outline', !value);
    canvas.style.cursor = value ? 'crosshair' : '';
  }
  function setScalePicking(value) {
    if(value)setPicking(false);
    scalePicking=value;scaleDraft=[];
    $('scale-pick').textContent=value?'Select First Point':'Calibrate 80 mm';
    $('scale-pick').setAttribute('aria-pressed',String(value));
    $('scale-pick').classList.toggle('btn-primary',value);
    $('scale-pick').classList.toggle('btn-outline',!value);
    canvas.style.cursor=value?'crosshair':'';
  }
  $('scale-pick').addEventListener('click',()=>{
    if(locked()||reading||!photo)return;
    setScalePicking(!scalePicking);paint();
  });
  $('pick-color').addEventListener('click', () => {
    if (locked() || reading || !photo) return;
    setPicking(!picking);
  });
  dialog.addEventListener('close', () => {setPicking(false);setScalePicking(false);});
  let guideEndpoints = null;
  let photo = null, automatic = [], manual = [], scale = null, result = null, timer = null, readId = 0, reading = false;
  function resetParameters() {
    for (const id of keys) {
      $(id).value = 50; $(id + '-slider').value = 50; syncSlider($(id + '-slider'));
    }
  }
  function settings() {
    const values = keys.map(id => {
      const raw = $(id).value, value = Number(raw);
      if (!raw.trim() || !Number.isInteger(value) || value < 0 || value > 100) throw Error('Enter a value from 0 to 100');
      return value;
    });
    return api.adjustedSettings(baseSettings, ...values);
  }
  const points = () => $('mode').value === 'manual' ? manual : automatic;
  function paint() {
    if (!photo) return;
    canvas.width = photo.width; canvas.height = photo.height;
    ctx.putImageData(photo, 0, 0);
    const line = Math.max(1, photo.width / 500);
    ctx.lineWidth = line;
    const reference=scalePicking&&scaleDraft.length?scaleDraft:scalePoints;
    if(reference.length){
      ctx.strokeStyle='#329962';ctx.fillStyle='#329962';ctx.beginPath();ctx.moveTo(reference[0].x,reference[0].y);
      if(reference.length===2)ctx.lineTo(reference[1].x,reference[1].y);
      ctx.stroke();
      for(const p of reference){ctx.beginPath();ctx.arc(p.x,p.y,line*3,0,Math.PI*2);ctx.fill();}
    }
    if (result) {
      ctx.strokeStyle = '#2488cc'; ctx.setLineDash([line * 4, line * 4]);
      ctx.beginPath(); ctx.moveTo(result.center, 0); ctx.lineTo(result.center, photo.height); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.fillStyle = '#ed4141'; ctx.strokeStyle = '#ffffff';
    for (const p of points()) { ctx.beginPath(); ctx.arc(p.x, p.y, line * 2.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
  }
  function refresh() {
    $('points-clear').disabled = locked() || reading || !manual.length;
    clearTimeout(timer); result = null; scale = null;
    $('apply').disabled = true; $('download').disabled = true;
    $('result').textContent = ''; $('error').textContent = '';
    if (!photo || reading) return;
    try {
      const guiding = window.FluixerTour?.active;
      // Reveal guide detections only after the two reference points are valid.
      if (guiding) { automatic = []; scale = api.referenceScale(scalePoints); }
      automatic = guideEndpoints && guiding
        ? guideEndpoints.map(p=>({...p}))
        : api.detect(photo.data, photo.width, photo.height, settings());
      const selected = points();
      scale ??= api.referenceScale(scalePoints);
      result = api.measurement(selected, scale.mmPerPixel);
      $('result').textContent = `${selected.length} points · 80 mm / ${scale.pixels.toFixed(1)} px · ±${result.curve.amplitude.toFixed(2)} mm`;
      $('apply').disabled = locked(); $('download').disabled = locked();
    } catch (error) { $('error').textContent = error.message; }
    paint();
    commitPhotoHistory();
  }
  function schedule() {
    clearTimeout(timer); result = null; $('apply').disabled = true; $('download').disabled = true;
    timer = setTimeout(refresh, 120);
  }
  $('open').addEventListener('click', () => {
    if (locked()) return;
    dialog.showModal(); refresh();
  });
  $('close').addEventListener('click', () => dialog.close());
  $('file-open').addEventListener('click', () => { if (!locked() && !reading) $('file').click(); });
  $('file').addEventListener('change', async () => {
    const file = $('file').files[0]; $('file').value = '';
    if (!file || locked()) return;
    const token = ++readId; guideEndpoints=null; reading = true; clearTimeout(timer); photo = null; automatic = []; manual = []; scale = null; result = null;
    setPicking(false);setScalePicking(false);scalePoints=[];$('scale-pick').disabled=true; $('pick-color').disabled = true;
    canvas.hidden = true; $('apply').disabled = true; $('download').disabled = true;
    $('result').textContent = ''; $('error').textContent = '';
    const url = URL.createObjectURL(file);
    try {
      if (file.size > 20 * 1024 * 1024) throw Error('Photo exceeds 20 MB');
      const image = new Image(); image.src = url; await image.decode();
      if (token !== readId) return;
      if (!image.naturalWidth || image.naturalWidth * image.naturalHeight > 40000000) throw Error('Photo must not exceed 40 megapixels');
      const ratio = Math.min(1, 1200 / Math.max(image.naturalWidth, image.naturalHeight));
      const buffer = document.createElement('canvas'); buffer.width = Math.max(1, Math.round(image.naturalWidth * ratio)); buffer.height = Math.max(1, Math.round(image.naturalHeight * ratio));
      const g = buffer.getContext('2d'); g.drawImage(image, 0, 0, buffer.width, buffer.height);
      photo = g.getImageData(0, 0, buffer.width, buffer.height);
      baseSettings = api.autoSettings(photo.data, photo.width, photo.height);
      resetParameters();
      $('mode').value = 'auto'; canvas.hidden = false; reading = false; $('pick-color').disabled = false; $('scale-pick').disabled=false; refresh();
    } catch (error) { if (token === readId) $('error').textContent = error.message || 'Could not decode photo'; }
    finally { URL.revokeObjectURL(url); if (token === readId) reading = false; }
  });
  for (const id of keys) {
    const number = $(id), slider = $(id + '-slider'); syncSlider(slider);
    slider.addEventListener('input', () => { if (locked()) return; number.value = slider.value; syncSlider(slider); schedule(); });
    number.addEventListener('input', () => { if (locked()) return; slider.value = number.value; syncSlider(slider); schedule(); });
  }
  $('parameters-reset').addEventListener('click', () => {
    if (locked() || reading) return;
    resetParameters(); refresh();
  });
  $('mode').addEventListener('change', refresh);
  $('points-clear').addEventListener('click', () => { if (locked()) return; manual = []; $('mode').value = 'manual'; refresh(); });
  canvas.addEventListener('click', event => {
    if (locked() || reading || !photo) return;
    const r = canvas.getBoundingClientRect(), x = (event.clientX - r.left) / r.width * photo.width, y = (event.clientY - r.top) / r.height * photo.height;
    if(scalePicking){
      if(scaleDraft.length===0){scaleDraft=[{x,y}];$('scale-pick').textContent='Select Second Point';paint();return;}
      const pair=[scaleDraft[0],{x,y}];
      try {api.referenceScale(pair);scalePoints=pair;setScalePicking(false);refresh();}
      catch(error){$('error').textContent=error.message;}
      return;
    }
    if (picking) {
      try {
        baseSettings = api.pickedSettings(photo.data, photo.width, photo.height, x, y, baseSettings);
        resetParameters(); $('mode').value = 'auto'; setPicking(false); refresh();
      } catch (error) { $('error').textContent = error.message; }
      return;
    }
    if ($('mode').value !== 'manual') return;
    if (event.altKey) {
      let best = -1, distance = 14 * photo.width / r.width;
      manual.forEach((p, i) => { const d = Math.hypot(x - p.x, y - p.y); if (d < distance) { distance = d; best = i; } });
      if (best >= 0) manual.splice(best, 1);
    } else if (manual.length < 256) manual.push({ x, y });
    refresh();
  });
  $('apply').addEventListener('click', () => {
    if (locked() || reading) return;
    refresh();
    if (!result) return;
    apply(result.curve); dialog.close();
  });
  $('download').addEventListener('click', () => {
    if (locked() || reading) return;
    refresh(); if (!result) return;
    const csv = 'point_id,x_px,y_px,offset_mm\r\n' + result.rows.map(r => [r.point_id, r.x_px.toFixed(3), r.y_px.toFixed(3), r.offset_mm.toFixed(6)].join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), link = document.createElement('a');
    link.href = url; link.download = 'fluixer-calibration.csv'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  // The photo dialog owns a separate undo stack; applying a curve is one main-project edit.
  function capturePhotoEdit() {
    return { photo, baseSettings: { ...baseSettings }, manual: structuredClone(manual), scalePoints: structuredClone(scalePoints),
      mode: $('mode').value, values: keys.map(id => $(id).value) };
  }
  const photoHistory = new FluixerHistory.History({
    capture: capturePhotoEdit,
    equal: (a, b) => a.photo === b.photo && JSON.stringify({ ...a, photo: null }) === JSON.stringify({ ...b, photo: null }),
    restore: state => {
      ++readId; reading = false; clearTimeout(timer);
      photo = state.photo; baseSettings = { ...state.baseSettings }; manual = structuredClone(state.manual);scalePoints=structuredClone(state.scalePoints);setScalePicking(false);
      $('mode').value = state.mode;
      keys.forEach((id, index) => { $(id).value = state.values[index]; $(id + '-slider').value = state.values[index]; syncSlider($(id + '-slider')); });
      setPicking(false); $('pick-color').disabled = !photo; $('scale-pick').disabled=!photo;
      canvas.hidden = !photo; refresh();
    },
  });
  let photoPointer = null;
  function commitPhotoHistory() { if (!reading && !locked()) photoHistory.checkpoint(); }
  dialog.addEventListener('pointerdown', event => {
    if (event.button !== 0 || reading || locked()) return;
    photoHistory.begin(); photoPointer = event.pointerId;
  }, true);
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) document.addEventListener(name, event => {
    if (event.pointerId !== photoPointer) return;
    photoPointer = null;
    queueMicrotask(() => { photoHistory.held = false; commitPhotoHistory(); });
  });
  window.addEventListener('blur', () => {
    photoPointer = null;
    queueMicrotask(() => { photoHistory.held = false; commitPhotoHistory(); });
  });
  // The guide uses the real import/measurement controls, then restores the photo session.
  api.setGuideEndpoints = points => {
    if(!window.FluixerTour?.active || !photo)throw Error('Guide photo is not active');
    if(!Array.isArray(points)||points.length<2||points.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y)||p.x<0||p.x>1||p.y<0||p.y>1))throw Error('Invalid guide endpoints');
    guideEndpoints=points.map(p=>({x:p.x*photo.width,y:p.y*photo.height}));
    $('mode').value='auto';refresh();
  };
  api.beginGuide = () => {
    const state=capturePhotoEdit(), undo=photoHistory.undo.slice(), redo=photoHistory.redo.slice(), current=photoHistory.current;
    return () => {
      guideEndpoints=null;photoHistory.restore(state);
      photoHistory.undo=undo;photoHistory.redo=redo;photoHistory.current=current;
    };
  };
  for (const name of ['change', 'click']) dialog.addEventListener(name, () => queueMicrotask(commitPhotoHistory));
  dialog.addEventListener('keydown', event => {
    const action = FluixerHistory.shortcut(event);
    if (!action) return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat && !reading && !locked()) photoHistory.move(action === 'redo');
  });
};
