let editHistory = null, imageHistoryPending = 0;
let compensatedPreview = false;
let importedCsv = null, csvReadId = 0, csvReading = false;
const calibrationPreview = {active:false,pending:false,reading:false,requestId:0,sequence:null,plan:null,previousProgress:1};
function previewMode() { return calibrationPreview.active ? 'calibration' : importedCsv ? 'csv' : 'pattern'; }
let animatedCache = null, viewDrawFrame = null;
let serialPlayback = null;
function previewSequence() { return serialPlayback?.sequence || (calibrationPreview.active ? calibrationPreview.sequence : importedCsv); }
function requestViewDraw() {
  if (viewDrawFrame !== null) return;
  viewDrawFrame = window.requestAnimationFrame(() => {
    viewDrawFrame = null;
    draw();
  });
}
let spatialWindows = [],
  spatialErase = null,
  spatialStroke = null;
function uiColor(name, fallback) {
  return typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement)
        .getPropertyValue('--' + name)
        .trim() || fallback
    : fallback;
}
const $ = (id) => document.getElementById(id),
  canvas = $('preview'),
  ctx = canvas.getContext('2d');
let printPreview = null, printPending = false, printErrorKey = null, printExporting = false, printRequest = null;
let renderMode = 'lines',
  innerDiameter = 2,
  pipeRenderer = null;
let planeVisible = false,
  pipeCenter = null;
let initialPlacement = null,
  placement = null,
  planeHandles = [],
  planeDrag = null;
let interactivePoints = defaultInteractivePoints(), interactiveDrag = null, interactiveTargetLength = 80;
let obstacleData = null, obstacleMesh = null, obstacleEditing = false, obstacleReadId = 0, obstacleBusy = false, obstacleDrag = null, obstacleHandles = [];
let interactivePins = [], interactiveTool = null, interactiveStiffness = .2;
let selectedInteractivePin = null;
let interactivePreviewDirty=false,interactivePreviewTimer=null;
const DEFAULT_VIEW_YAW = -Math.PI / 4, DEFAULT_VIEW_PITCH = Math.atan(1 / Math.sqrt(2));
let display = null,
  yaw = DEFAULT_VIEW_YAW,
  pitch = DEFAULT_VIEW_PITCH,
  zoom = 1,
  panX = 0,
  panY = 0,
  requestId = 0,
  exporting = false;
let projectBusy = false,
  previewLoading = false,
  previewQueued = false,
  previewTask = null;
let animationProgress = 1,
  animationPlaying = false,
  animationLoop = false,
  animationFrame = null,
  animationTime = null;
let motionCache = null,
  motionSource = null;
function stopAnimation(refresh = true) {
  animationPlaying = false;
  animationTime = null;
  if (animationFrame !== null) window.cancelAnimationFrame(animationFrame);
  animationFrame = null;
  if (refresh) syncPlayback();
}
function syncSliderFill(input) {
  const min = Number(input.min || 0),
    max = Number(input.max || 100),
    value = Number(input.value);
  const fraction =
    max > min && Number.isFinite(value) ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0;
  input.style.backgroundSize = `calc(${16 * (0.5 - fraction)}px + ${fraction * 100}%) 100%`;
}
function selectedStepLength() {
  const value = Number($('length-per-100-steps').value);
  if (!Number.isFinite(value) || value <= 0)
    throw Error('100 Steps Length must be a positive number in mm');
  return value;
}
function selectedPreAdd() {
  const raw = $('pre-add').value,
    value = Number(raw);
  if (String(raw).trim() === '' || !Number.isFinite(value) || value < 0 || value > 10000)
    throw Error('Pre-Add must be between 0 and 10000 mm');
  return value;
}
function selectedMachine(validateLengths = true) {
  return {
    pre_add: validateLengths ? selectedPreAdd() : Number($('pre-add').value),
    length_per_100_steps: validateLengths ? selectedStepLength() : Number($('length-per-100-steps').value),
    speed: Number($('speed').value),
    k_gas: Number($('k-gas').value),
    k_liquid: Number($('k-liquid').value),
    unit: $('unit').value,
  };
}
function machinePreviewSettings(machine) {
  return { kGas: machine.k_gas, kLiquid: machine.k_liquid,
    lengthPer100Steps: machine.length_per_100_steps, preAdd: machine.pre_add, unit: machine.unit };
}
function setPreAdd(value) {
  $('pre-add').value = value;
}
setPreAdd(730);
function syncAppControls() {
  window.FluixerTour?.sync();
  syncCsvControls();
  syncSpatialControls();
  syncPlayback();
}
function syncPlayback() {
  const play = $('playback-play');
  play.classList.toggle('is-playing', animationPlaying);
  play.ariaLabel = play.title = animationPlaying ? 'Pause' : 'Play';
  $('playback-loop').ariaPressed = String(animationLoop);
  for (const id of [
    'playback-loop',
    'playback-play',
    'playback-start',
    'playback-final',
    'playback-progress',
    'playback-rate',
  ])
    $(id).disabled = !!serialPlayback?.active || interactivePreviewDirty || !display || projectBusy || previewLoading || csvReading || (previewMode()==='pattern' && !outputPlanForCurrent()) || calibrationPreview.reading || (calibrationPreview.active&&!calibrationPreview.sequence);
  syncPlaybackProgress();
}
// Per-frame updates never refresh unrelated controls or start requests.
function previewCycleProgress() {
  return animationLoop && animationProgress > 1 ? animationProgress % 1 : animationProgress;
}
function syncPlaybackProgress() {
  const progress = previewCycleProgress();
  $('playback-progress').value = Math.round(progress * 1000);
  syncSliderFill($('playback-progress'));
  $('playback-progress').ariaValueText = Math.round(progress * 100) + '%';
  syncCurrentOutput();
}
function resetAnimation(refresh = true) {
  if (!serialPlayback?.active) serialPlayback = null;
  stopAnimation(false);
  animationProgress = 1;
  motionCache = null;
  motionSource = null;
  if (refresh) syncPlayback();
}
function parsePreviewCsv(source, settings, parsedRows = null) {
  return commandPreviewSequence(FluixerCsv.validateDevice(parsedRows || FluixerCsv.parse(source)), settings);
}
function commandPreviewSequence(rows, settings) {
  const kGas = Math.trunc(Number(settings.kGas)),
    kLiquid = Math.trunc(Number(settings.kLiquid)),
    preAdd = Number(settings.preAdd),
    stepLength = Number(settings.lengthPer100Steps);
  if (![kGas, kLiquid].every(v => Number.isFinite(v) && v > 0))
    throw Error('k_Gas and k_Liquid must be at least 1 for CSV preview');
  if (!Number.isFinite(preAdd) || preAdd < 0 || preAdd > 10000)
    throw Error('Pre-Add must be between 0 and 10000 mm');
  if (!Number.isFinite(stepLength) || stepLength <= 0)
    throw Error('100 Steps Length must be a positive number in mm');
  if(rows.length>10000)throw Error('CSV exceeds the 10000 command preview limit');
  const commands = [], outputCommands = [], units = new Set();
  let total = 0;
  for(const row of rows){
    if('seconds' in row||row.direction!=='fwd')throw Error(`Line ${row.line}: preview supports forward moves only`);
    const {motor,unit,count:amount,speed:commandSpeed}=row;
    const steps = unit === 'segments' ? amount * 200 / 3 : amount;
    const length = steps * 625 / (motor === 'g' ? kGas : kLiquid) * stepLength / 100;
    total += length;
    if (!Number.isFinite(total) || total > 1e8) throw Error('CSV sequence is too long');
    const phase = motor === 'g' ? 'gas' : 'liquid';
    const timingSteps = unit === 'segments' ? Math.floor(amount / 3) * 200 + (amount % 3) * 67 : amount;
    outputCommands.push({ phase, length, steps, speed: commandSpeed, timingSteps });
    if (commands.length && commands[commands.length - 1].phase === phase)
      commands[commands.length - 1].length += length;
    else commands.push({ phase, length });
    units.add(unit);
  }
  // Pre-Add belongs to the final gas command. Exclude it from preview only;
  // preserve the imported command sequence and its total for CSV fidelity.
  const previewCommands = commands.map(command => ({ ...command }));
  const tail = previewCommands[previewCommands.length - 1];
  const omittedPreAdd = tail?.phase === 'gas' ? Math.min(preAdd, tail.length) : 0;
  if (omittedPreAdd > 0) {
    tail.length -= omittedPreAdd;
    if (tail.length <= 1e-8) previewCommands.pop();
  }
  const previewTotal = previewCommands.reduce((sum, command) => sum + command.length, 0);
  return { commands, outputCommands, total, previewCommands, previewTotal, preAdd, omittedPreAdd,
    kGas, kLiquid, lengthPer100Steps: stepLength, rows: rows.length, approximate: units.has('segments') };
}
function csvPreviewWindows(sequence, pathLength, progress, repeat = false) {
  const period = sequence.previewTotal;
  if (!(period > 0) || !(pathLength > 0)) return [];
  const pumped = Math.max(0, repeat ? progress : Math.min(1, progress)) * period;
  const windows = [];
  // Visit only repetitions that can still occupy the pipe, not every elapsed cycle.
  const first = repeat ? Math.max(0, Math.floor((pumped - pathLength) / period)) : 0;
  const last = repeat ? Math.floor(pumped / period) : 0;
  for (let cycle = first; cycle <= last; cycle++) {
    let injected = cycle * period;
    for (const command of sequence.previewCommands) {
      const start = Math.max(0, pumped - injected - command.length);
      const end = Math.min(pathLength, pumped - injected);
      if (command.phase === 'liquid' && end > start) windows.push([start, end]);
      injected += command.length;
    }
  }
  // Injection order is opposite to increasing distance along the pipe.
  return windows.reverse();
}

function roundOutputSteps(value) {
  // Match Python round, including half-to-even ties.
  const lower = Math.floor(value);
  return value - lower === 0.5 ? lower + (lower % 2) : Math.round(value);
}
function outputAtProgress(commands, total, progress) {
  if (!(total > 0) || !commands.length) return null;
  if(progress>=1&&commands.at(-1).length===0){
    const last=commands.at(-1);
    return {...last,amount:last.split?last.amount%last.split||last.split:last.amount};
  }
  const distance = Math.max(0, Math.min(1, progress)) * total;
  let start = 0;
  for (const command of commands) {
    const end = start + command.length;
    if (command.length > 0 && (distance < end || (progress >= 1 && distance <= end + 1e-8))) {
      let amount = command.amount ?? command.steps;
      if (command.split) {
        const passed = Math.max(0, Math.min(1, (distance - start) / command.length)) * amount;
        const index = Math.min(Math.ceil(amount / command.split) - 1, Math.floor(passed / command.split));
        amount = Math.min(command.split, amount - index * command.split);
      }
      return { phase: command.phase, amount, unit: command.unit || 'steps' };
    }
    start = end;
  }
  return null;
}
function currentOutputText(command, unit) {
  if (!command || !Number.isFinite(command.amount)) return { text: '—', unit };
  const amount = command.unit === unit ? command.amount
    : unit === 'segments' ? command.amount * 3 / 200 : command.amount * 200 / 3;
  return {
    text: `${command.phase === 'liquid' ? 'L' : 'G'} ${unit === 'steps' ? roundOutputSteps(amount) : Number(amount.toFixed(2))}`,
    unit,
  };
}

var currentOutputCache;
function outputPlanKey() { return JSON.stringify(selectedMachine(false)); }
function outputPlanForCurrent() {
  return currentOutputCache?.display===display && currentOutputCache.key===outputPlanKey()
    ? currentOutputCache.plan : null;
}
function requestCurrentOutputPlan() {
  const key=outputPlanKey();
  if(currentOutputCache?.display===display&&currentOutputCache.key===key)return;
  currentOutputCache?.abort?.abort();
  const entry={display,key,plan:null,abort:new AbortController()};
  currentOutputCache=entry;
  // Keep playback paused until timing and displayed commands describe the same settings.
  stopAnimation(false);
  syncPlayback();
  const payload={pattern:display.pattern_config, cylinder:display.cylinder,
    compensation:display.compensation,...selectedMachine(false)};
  fetch('/api/output-plan',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(payload),signal:entry.abort.signal})
    .then(async response=>{const plan=await response.json();if(!response.ok)throw Error(plan.error||'Output calculation failed');return plan;})
    .then(plan=>{
      if(currentOutputCache!==entry||display!==entry.display||outputPlanKey()!==key)return;
      entry.plan=plan;$('current-output-value').removeAttribute('title');syncCurrentOutput();syncPlayback();
    }).catch(error=>{
      if(error.name==='AbortError'||currentOutputCache!==entry)return;
      $('current-output-value').title=error.message;
    });
}
function syncCurrentOutput() {
  const el = $('current-output-value');
  const unitLabel = $('current-output-unit');
  const unit = $('unit').value === 'segments' ? 'segments' : 'steps';
  if (interactivePreviewDirty || !display || previewLoading || projectBusy || csvReading || (calibrationPreview.active&&!calibrationPreview.sequence)) {
    el.textContent = '—';
    unitLabel.textContent = unit;
    return;
  }
  let timeline;
  if (previewSequence()) {
    timeline = { commands: previewSequence().outputCommands, total: previewSequence().previewTotal };
  } else {
    requestCurrentOutputPlan();
    timeline=outputPlanForCurrent();
    if(!timeline){el.textContent='—';unitLabel.textContent=unit;return;}
  }
  const command = outputAtProgress(timeline.commands, timeline.total, previewCycleProgress());
  const output = currentOutputText(command, unit);
  el.textContent = output.text;
  unitLabel.textContent = output.unit;
}
for (const id of ['k-gas', 'k-liquid', 'length-per-100-steps', 'pre-add', 'speed'])
  $(id).addEventListener('input', syncCurrentOutput);
$('unit').addEventListener('change', syncCurrentOutput);


function movingWindows(segments, length, progress, repeat = false) {
  if (repeat) {
    let last = segments.length - 1;
    while (last >= 0 && segments[last].phase !== 'liquid') last--;
    const commands = segments.slice(0, last + 1).reverse();
    return csvPreviewWindows({
      previewCommands: commands,
      previewTotal: commands.reduce((total, segment) => total + segment.length, 0),
    }, length, progress, true);
  }
  // Injection order is reversed: the last liquid in the final path enters first.
  // Start with its leading boundary at the inlet, skipping terminal gas only.
  let position = 0,
    lastLiquidEnd = 0;
  for (const s of segments) {
    position += s.length;
    if (s.phase === 'liquid') lastLiquidEnd = position;
  }
  const shift = (Math.max(0, Math.min(1, progress)) - 1) * lastLiquidEnd,
    result = [];
  position = 0;
  for (const s of segments) {
    const start = Math.max(0, position + shift),
      end = Math.min(length, position + s.length + shift);
    if (s.phase === 'liquid' && end > start) result.push([start, end]);
    position += s.length;
  }
  return result;
}
function motionGeometry(data) {
  const edges = [];
  let position = 0;
  for (const segment of data.segments) {
    const lengths = segment.points
        .slice(1)
        .map((p, i) => Math.hypot(...p.map((v, j) => v - segment.points[i][j]))),
      total = lengths.reduce((a, b) => a + b, 0);
    let local = 0;
    for (let i = 0; i < lengths.length; i++) {
      const next = local + (total ? (lengths[i] / total) * segment.length : 0);
      if (next > local)
        edges.push({
          a: segment.points[i],
          b: segment.points[i + 1],
          start: position + local,
          end: position + next,
        });
      local = next;
    }
    position += segment.length;
  }
  return edges;
}
function animatedSegments(data, progress) {
  if (animatedCache?.data === data && animatedCache.csv === previewSequence() && animatedCache.progress === progress && animatedCache.loop === animationLoop)
    return animatedCache.segments;
  const segments = computeAnimatedSegments(data, progress);
  animatedCache = { data, csv: previewSequence(), progress, loop: animationLoop, segments };
  return segments;
}
function computeAnimatedSegments(data, progress) {
  if (!previewSequence() && !animationLoop && progress >= 1) return data.segments;
  if (motionSource !== data) {
    motionCache = motionGeometry(data);
    motionSource = data;
  }
  const result = data.segments.map((s) => ({ phase: 'gas', points: s.points }));
  const interpolate = (edge, d) =>
    edge.a.map((v, j) => v + ((edge.b[j] - v) * (d - edge.start)) / (edge.end - edge.start));
  let cursor = 0;
  const windows = previewSequence()
    ? csvPreviewWindows(previewSequence(), data.path_length, progress, animationLoop)
    : movingWindows(data.segments, data.path_length, progress, animationLoop);
  for (const [start, end] of windows) {
    while (cursor < motionCache.length && motionCache[cursor].end <= start) cursor++;
    for (let i = cursor; i < motionCache.length && motionCache[i].start < end; i++) {
      const edge = motionCache[i],
        a = Math.max(start, edge.start),
        b = Math.min(end, edge.end);
      if (b > a)
        result.push({ phase: 'liquid', points: [interpolate(edge, a), interpolate(edge, b)] });
    }
  }
  return result;
}
// Measured machine timing: 2000 steps at speed 625 takes 3.30 seconds.
const PLAYBACK_SECONDS_FACTOR = 3.30 * 625 / 2000;
let playbackTimingCache = null;
function playbackTiming() {
  const sequence=previewSequence();
  const machine = selectedMachine(false);
  const key = JSON.stringify([machine.speed, machine.k_gas, machine.k_liquid, machine.length_per_100_steps]);
  if (playbackTimingCache?.display === display && playbackTimingCache.csv === sequence && playbackTimingCache.key === key && playbackTimingCache.plan === outputPlanForCurrent())
    return playbackTimingCache.timing;
  let commands;
  if (sequence) {
    commands = sequence.outputCommands.map(c => ({ ...c, amount: c.timingSteps ?? c.steps }));
    // Exclude the extension from duration as well as from the visible sequence.
    let remaining = sequence.omittedPreAdd || 0;
    for (let i=commands.length-1; i>=0 && remaining>0; i--) {
      const c=commands[i], removed=Math.min(remaining,c.length), fraction=c.length>0?removed/c.length:0;
      c.amount*=1-fraction;c.length-=removed;remaining-=removed;
    }
  } else {
    const plan=outputPlanForCurrent();
    if(!plan)return {commands:[],length:0,seconds:0};
    commands=plan.timing;
  }
  const timing = { commands:[], length:0, seconds:0 };
  for (const c of commands) {
    if (!(c.length>0) || !(c.speed>0)) continue;
    const seconds=c.amount/c.speed*PLAYBACK_SECONDS_FACTOR;
    if (!(seconds>0) || !Number.isFinite(seconds)) continue;
    timing.commands.push({ length:c.length, seconds });
    timing.length+=c.length;timing.seconds+=seconds;
  }
  playbackTimingCache={display,csv:sequence,key,plan:outputPlanForCurrent(),timing};
  return timing;
}
function advancePlayback(progress, elapsed, timing, repeat) {
  if (!(timing.length>0) || !(timing.seconds>0)) return repeat?progress:1;
  const cycle=Math.floor(progress), fraction=repeat?progress-cycle:Math.min(1,progress);
  let distance=fraction*timing.length, seconds=0;
  for (const c of timing.commands) {
    const part=Math.min(distance,c.length);
    seconds+=part/c.length*c.seconds;distance-=part;
    if(distance<=0)break;
  }
  seconds+=Math.max(0,elapsed);
  if(!repeat && seconds>=timing.seconds)return 1;
  const cycles=repeat?cycle+Math.floor(seconds/timing.seconds):0;
  if(repeat)seconds%=timing.seconds;
  distance=0;
  for(const c of timing.commands){
    const part=Math.min(seconds,c.seconds);
    distance+=part/c.seconds*c.length;seconds-=part;
    if(seconds<=0)break;
  }
  return cycles+distance/timing.length;
}
function animationTick(time) {
  animationFrame = null;
  if (!animationPlaying || !display) return;
  const rate = Number($('playback-rate').value) || 1;
  if (animationTime !== null) {
    animationProgress = advancePlayback(animationProgress, Math.max(0, time - animationTime) / 1000 * rate, playbackTiming(), animationLoop);
  }
  animationTime = time;
  if (!animationLoop && animationProgress >= 1) {
    animationPlaying = false;
    animationTime = null;
  }
  if (animationPlaying) syncPlaybackProgress();
  else syncPlayback();
  draw();
  if (animationPlaying) animationFrame = window.requestAnimationFrame(animationTick);
}
$('playback-loop').addEventListener('click', () => {
  if ($('playback-loop').disabled) return;
  animationLoop = !animationLoop;
  if (!animationLoop && animationProgress > 1) {
    animationProgress = 1;
    stopAnimation(false);
  }
  syncPlayback();
  draw();
});
$('playback-play').addEventListener('click', () => {
  if (serialPlayback?.active) return;
  serialPlayback = null;
  if (!display || projectBusy || previewLoading) return;
  if (animationPlaying) {
    stopAnimation();
    draw();
    return;
  }
  if (!animationLoop && animationProgress >= 1) animationProgress = 0;
  animationPlaying = true;
  animationTime = null;
  syncPlayback();
  draw();
  animationFrame = window.requestAnimationFrame(animationTick);
});
$('playback-progress').addEventListener('input', () => {
  const next = Number($('playback-progress').value) / 1000;
  stopAnimation(false);
  animationProgress = Math.max(0, Math.min(1, next));
  syncPlayback();
  draw();
});
for (const [id, p] of [
  ['playback-start', 0],
  ['playback-final', 1],
])
  $(id).addEventListener('click', () => {
    stopAnimation(false);
    animationProgress = p;
    syncPlayback();
    draw();
  });
$('playback-rate').addEventListener('change', () => {
  animationTime = null;
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopAnimation();
});

const status = (message, error = false, loading = false) => {
  const el = $('status');
  el.textContent = loading ? '' : message;
  el.classList.toggle('error', error);
  el.classList.toggle('loading', loading);
  el.ariaLabel = loading ? 'Calculating' : null;
  el.ariaBusy = String(loading);
};
const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
function cameraBasis(azimuth = yaw, elevation = pitch) {
  // World +Z is up. back points from target towards camera, not into screen.
  const back = [
    -Math.sin(azimuth) * Math.cos(elevation),
    -Math.cos(azimuth) * Math.cos(elevation),
    Math.sin(elevation),
  ];
  // Derive right from yaw directly so the frame stays stable at either pole.
  const right = [Math.cos(azimuth), -Math.sin(azimuth), 0],
    up = cross(back, right);
  // right x up = back; this is a right-handed camera frame (determinant +1).
  return { right, up, back };
}
function viewAxisTriad(rect) {
  const {right,up,back}=cameraBasis(), anchor=[rect.width-50,rect.height-48];
  return {anchor,axes:['X','Y','Z'].map((label,index)=>{
    const x=anchor[0]+22*right[index],y=anchor[1]-22*up[index];
    const collapsed=Math.hypot(x-anchor[0],y-anchor[1])<3;
    return {index,label,color:['#ae5947','#55815b','#47778e'][index],x,y,collapsed,
      text:collapsed?(back[index]>0?'⊙ ':'⊗ ')+label:label,
      labelX:collapsed?anchor[0]-12:x+3,labelY:collapsed?anchor[1]+17:y-3};
  })};
}
function viewAxisAt(x,y,rect) {
  const {anchor,axes}=viewAxisTriad(rect);
  return axes.map(axis=>{
    const labelDistance=Math.hypot(x-axis.labelX-(axis.collapsed?12:4),y-axis.labelY+4);
    let distance=labelDistance;
    if(!axis.collapsed){
      const dx=axis.x-anchor[0],dy=axis.y-anchor[1],t=Math.max(.35,Math.min(1,((x-anchor[0])*dx+(y-anchor[1])*dy)/(dx*dx+dy*dy)));
      distance=Math.min(distance,Math.hypot(x-anchor[0]-t*dx,y-anchor[1]-t*dy));
    }
    return {axis,distance};
  }).filter(hit=>hit.distance<=8).sort((a,b)=>a.distance-b.distance)[0]?.axis;
}
function alignViewAxis(index) {
  const positive=cameraBasis().back[index]>=0;
  if(index===2)pitch=positive?Math.PI/2:-Math.PI/2;
  else {pitch=0;yaw=index===0?(positive?-Math.PI/2:Math.PI/2):(positive?Math.PI:0);}
  requestViewDraw();
}
canvas.addEventListener('pointerdown',event=>{
  if(event.button!==0||event.isPrimary===false||dragging||planeDrag||brushStroke||spatialStroke||obstacleDrag||interactiveDrag)return;
  const rect=canvas.getBoundingClientRect(),axis=viewAxisAt(event.clientX-rect.left,event.clientY-rect.top,rect);
  if(!axis)return;
  event.preventDefault();event.stopImmediatePropagation();alignViewAxis(axis.index);
},true);
function modelFrame() {
  if (display?.bounds) {
    const [a, b] = display.bounds;
    return {
      center: a.map((v, i) => (v + b[i]) / 2),
      extent: Math.max(1, Math.hypot(...b.map((v, i) => v - a[i])) + display.cylinder.diameter),
    };
  }
  const c = display?.cylinder || { radius: 40, diameter: 4, height: 75 };
  return {
    center: [c.radius, c.type && c.type !== 'cylinder' ? 0 : c.radius, c.height / 2],
    extent: Math.hypot(
      2 * c.radius + c.diameter + (c.type === 's-curve' ? c.height / (2 * c.wind) : 0),
      c.height,
    ),
  };
}
function viewScale(w, h) {
  return Math.min(w / 130, h / 120) * zoom * (Math.hypot(84, 75) / modelFrame().extent);
}
function createProjector(w, h) {
  const center = modelFrame().center, basis = cameraBasis(), scale = viewScale(w, h);
  const cx = w / 2 + panX, cy = h / 2 + panY;
  return (point) => {
    const x = point[0] - center[0], y = point[1] - center[1], z = point[2] - center[2];
    const xx = x * basis.right[0] + y * basis.right[1] + z * basis.right[2];
    const zz = x * basis.up[0] + y * basis.up[1] + z * basis.up[2];
    const depth = -(x * basis.back[0] + y * basis.back[1] + z * basis.back[2]);
    return [cx + xx * scale, cy - zz * scale, depth];
  };
}
function drawWorldGrid(rect, projectPoint) {
  const scale = viewScale(rect.width, rect.height);
  if (!Number.isFinite(scale) || scale <= 0) return;
  // Grid coordinates remain anchored to world XY (Z = 0), never to the model.
  const target = 24 / scale;
  const power = 10 ** Math.floor(Math.log10(target));
  const step = [1, 2, 5, 10].find(n => n * power >= target) * power;
  const center = modelFrame().center;
  const reach = Math.hypot(rect.width, rect.height, panX * 2, panY * 2) / scale;
  const extent = Math.max(modelFrame().extent, reach);
  const radius = Math.min(150, Math.ceil(extent / step));
  const ix = Math.round(center[0] / step), iy = Math.round(center[1] / step);
  const x0 = (ix - radius) * step, x1 = (ix + radius) * step;
  const y0 = (iy - radius) * step, y1 = (iy + radius) * step;
  const line = (a, b) => {
    const p = projectPoint(a), q = projectPoint(b);
    ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke();
  };
  ctx.save();
  ctx.lineWidth = 1;
  ctx.strokeStyle = uiColor('secondary', '#585A5A');
  for (let i = -radius; i <= radius; i++) {
    ctx.globalAlpha = (ix + i) % 5 === 0 ? .16 : .07;
    line([(ix + i) * step, y0, 0], [(ix + i) * step, y1, 0]);
    ctx.globalAlpha = (iy + i) % 5 === 0 ? .16 : .07;
    line([x0, (iy + i) * step, 0], [x1, (iy + i) * step, 0]);
  }
  ctx.globalAlpha = .45;
  ctx.strokeStyle = '#ae5947'; line([x0, 0, 0], [x1, 0, 0]);
  ctx.strokeStyle = '#55815b'; line([0, y0, 0], [0, y1, 0]);
  const origin = projectPoint([0, 0, 0]);
  ctx.fillStyle = uiColor('secondary', '#585A5A');
  ctx.font = canvasFont(11);
  ctx.fillText('0', origin[0] + 5, origin[1] + 13);
  ctx.restore();
}
function draw() {
  syncPipeOverlapWarning();
  syncPrintExport();
  syncCurrentOutput();
  if (viewDrawFrame !== null) {
    window.cancelAnimationFrame(viewDrawFrame);
    viewDrawFrame = null;
  }
  const rect = canvas.getBoundingClientRect(),
    ratio = window.devicePixelRatio || 1;
  const width = Math.round(rect.width * ratio), height = Math.round(rect.height * ratio);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const projectPoint = createProjector(rect.width, rect.height);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);
  drawWorldGrid(rect, projectPoint);
  // Drawing and picking share CSS-pixel geometry, independent of camera zoom.
  const {anchor,axes}=viewAxisTriad(rect);
  ctx.font = canvasFont(11);
  ctx.lineWidth = 1.5;
  for (const {x,y,label,color,collapsed,text,labelX,labelY} of axes) {
    if(collapsed){ctx.fillStyle=color;ctx.fillText(text,labelX,labelY);continue;}
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(...anchor);
    ctx.lineTo(x, y);
    ctx.stroke();
    ctx.fillText(label, x + 3, y - 3);
    const angle = Math.atan2(y - anchor[1], x - anchor[0]);
    ctx.beginPath();
    ctx.moveTo(x - 5 * Math.cos(angle - 0.45), y - 5 * Math.sin(angle - 0.45));
    ctx.lineTo(x, y);
    ctx.lineTo(x - 5 * Math.cos(angle + 0.45), y - 5 * Math.sin(angle + 0.45));
    ctx.stroke();
  }
  drawObstacle(rect);
  if (interactiveDrag || (interactivePreviewDirty && $('pipe-type').value==='interactive')) {
    $('pipe-webgl').hidden = true;
    drawInteractiveCurve(rect);drawInteractivePins(rect);
    return;
  }
  const printModel=renderMode==='print' && display ? currentPrintPreview() : null;
  $('pipe-webgl').hidden = renderMode==='lines' || (renderMode==='print'&&!printModel) || !display;
  if (!display) return;
  if ((renderMode === 'shaded' || (renderMode==='print'&&printModel)) && window.FluixerPipeRenderer) {
    try {
      pipeRenderer = pipeRenderer || new window.FluixerPipeRenderer($('pipe-webgl'));
      pipeRenderer.draw(
        display,
        animatedSegments(display, animationProgress),
        Math.min(innerDiameter, display.cylinder.diameter * 0.999),
        modelFrame(),
        cameraBasis(),
        viewScale(rect.width, rect.height),
        [panX, panY],
        rect,
        ratio,
        printModel,
      );
    } catch (error) {
      $('pipe-render-error').textContent = error.message;
    }
    drawPlane(rect);drawCurveEndpoints(display.segments,projectPoint);drawInteractivePins(rect);
    return;
  }
  const strokes = [];
  for (const segment of animatedSegments(display, animationProgress)) {
    for (let i = 1; i < segment.points.length; i++) {
      const a = projectPoint(segment.points[i - 1]),
        b = projectPoint(segment.points[i]);
      strokes.push({ a, b, depth: (a[2] + b[2]) / 2, phase: segment.phase });
    }
  }
  strokes.sort((a, b) => b.depth - a.depth);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const liquidColor = uiColor('accent-text', '#C2141C'), gasColor = uiColor('secondary', '#585A5A');
  for (const s of strokes) {
    const near = 1 - Math.max(0, Math.min(1, (s.depth + 50) / 100));
    ctx.globalAlpha = s.phase === 'liquid' ? 0.55 + near * 0.45 : 0.22 + near * 0.48;
    ctx.strokeStyle =
      s.phase === 'liquid' ? liquidColor : gasColor;
    ctx.lineWidth = (s.phase === 'liquid' ? 3.8 : 2.2) * Math.min(zoom, 1.6);
    ctx.beginPath();
    ctx.moveTo(s.a[0], s.a[1]);
    ctx.lineTo(s.b[0], s.b[1]);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  drawPlane(rect);drawCurveEndpoints(display.segments,projectPoint);drawInteractivePins(rect);
}
// Screen-sized arrows show entry into the first point and exit from the last.
// Read the complete path, so animation progress never moves these markers.
function drawCurveEndpoints(segments,projectPoint) {
  const groups=segments.filter(segment=>segment.points.length);
  if(!groups.length)return;
  const first=groups[0].points[0],last=groups.at(-1).points.at(-1);
  function direction(endpoint,reverse) {
    const origin=projectPoint(endpoint);
    for(let g=reverse?groups.length-1:0;reverse?g>=0:g<groups.length;g+=reverse?-1:1) {
      const points=groups[g].points;
      for(let i=reverse?points.length-1:0;reverse?i>=0:i<points.length;i+=reverse?-1:1) {
        const p=projectPoint(points[i]),dx=(p[0]-origin[0])*(reverse?-1:1),dy=(p[1]-origin[1])*(reverse?-1:1);
        const length=Math.hypot(dx,dy);
        if(length>.5)return {origin,unit:[dx/length,dy/length]};
      }
    }
    return {origin,unit:[0,-1]};
  }
  ctx.save();ctx.globalAlpha=1;ctx.lineCap='round';ctx.lineJoin='round';
  for(const [endpoint,end] of [[first,false],[last,true]]) {
    const {origin,unit:[dx,dy]}=direction(endpoint,end);
    const tail=end?4:-16,tip=end?16:-4;
    const x=origin[0]+dx*tip,y=origin[1]+dy*tip;
    ctx.beginPath();ctx.moveTo(origin[0]+dx*tail,origin[1]+dy*tail);ctx.lineTo(x,y);
    ctx.moveTo(x-dx*4.5-dy*2.8,y-dy*4.5+dx*2.8);ctx.lineTo(x,y);
    ctx.lineTo(x-dx*4.5+dy*2.8,y-dy*4.5-dx*2.8);
    ctx.strokeStyle=uiColor('surface','#FFFFFF');ctx.lineWidth=4;ctx.stroke();
    ctx.strokeStyle=uiColor('primary','#1C1C1C');ctx.lineWidth=1.5;ctx.stroke();
  }
  ctx.restore();
}
function syncPrintExport() {
  const button=$('print-export');
  button.hidden=renderMode!=='print';
  button.disabled=!!pipeOverlapCache?.overlap.inner || printExporting || printPending || previewLoading || projectBusy || !display || interactivePreviewDirty || printPreview?.key!==JSON.stringify([display?.cylinder,innerDiameter]);
  button.setAttribute('aria-busy',String(printExporting));
}
$('print-export').addEventListener('click',async()=>{
  if($('print-export').disabled)return;
  const payload={cylinder:display.cylinder,inner:innerDiameter};
  printExporting=true;syncPrintExport();
  try {
    const response=await fetch('/api/print-step',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    if(!response.ok){const error=await response.json();throw Error(error.error||'STEP export failed');}
    downloadBlob(await response.blob(),'fluixer-print.step');
    $('pipe-render-error').textContent='';
  }catch(error){$('pipe-render-error').textContent=error.message;}
  finally{printExporting=false;syncPrintExport();}
});
function cancelPrintPreview() {
  const request=printRequest;
  printRequest=null;
  request?.controller.abort();
  printPending=false;
  $('view-print').setAttribute('aria-busy','false');
}
function currentPrintPreview() {
  if(pipeOverlapCache?.overlap.inner){cancelPrintPreview();return null;}
  if (renderMode!=='print' || $('pipe-type').value === 'cylinder' || (display.cylinder.type || 'cylinder') === 'cylinder') return null;
  const key=JSON.stringify([display.cylinder,innerDiameter]);
  if(printRequest && printRequest.key!==key)cancelPrintPreview();
  if(printPreview?.key===key)return printPreview.model;
  if(!printPending && printErrorKey!==key){
    const request={key,controller:new AbortController()};
    printRequest=request;
    printPending=true;
    $('view-print').setAttribute('aria-busy','true');
    fetch('/api/print-preview',{method:'POST',signal:request.controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({cylinder:display.cylinder,inner:innerDiameter})})
      .then(async response=>{
        const data=await response.json();
        if(printRequest!==request || renderMode!=='print')return;
        if(!response.ok)throw Error(data.error||'Print preview failed');
        printPreview={key,model:data};printErrorKey=null;$('pipe-render-error').textContent='';
      })
      .catch(error=>{
        if(printRequest!==request || error.name==='AbortError')return;
        printErrorKey=key;$('pipe-render-error').textContent=error.message;
      })
      .finally(()=>{
        if(printRequest!==request)return;
        printRequest=null;printPending=false;$('view-print').setAttribute('aria-busy','false');requestViewDraw();
      });
  }
  return null;
}
let pipeOverlapCache=null;
function syncPipeOverlapWarning() {
  const node=$('pipe-overlap-warning'),kind=$('pipe-type').value;
  const outer=Number($('pipe-diameter').value),inner=innerDiameter;
  if(!display||(kind==='custom-step'&&!pipeStepSource)||!(outer>inner&&inner>0)) {node.textContent='';pipeOverlapCache=null;return;}
  if(interactiveDrag)return;
  const editable=kind==='interactive',key=editable?JSON.stringify(interactivePoints):display;
  if(!editable&&(display.cylinder.type||'cylinder')!==kind){node.textContent='';pipeOverlapCache=null;return;}
  if(pipeOverlapCache?.key===key&&pipeOverlapCache.outer===outer&&pipeOverlapCache.inner===inner)return;
  const points=editable?interactiveSamples(interactivePoints).map(sample=>sample.point):display.segments.flatMap(segment=>segment.points);
  const overlap=FluixerInteractive.pipeOverlap(points,outer,inner);
  node.dataset.severity=overlap.inner?'error':'warning';
  node.textContent=overlap.inner?'Inner-wall self-intersection. Not printable. Reduce the inner diameter or increase curve spacing.'
    :overlap.outer?'Outer-wall self-intersection. Allowed in 3D Print mode if the inner channel remains clear.' : '';
  pipeOverlapCache={key,outer,inner,overlap};
}
function syncRenderControls() {
  const printDisabled = $('pipe-type').value === 'cylinder';
  $('view-print').disabled = printDisabled;
  if (printDisabled && renderMode === 'print') renderMode = 'lines';
  if (renderMode !== 'print') cancelPrintPreview();
  $('view-lines').ariaPressed = String(renderMode === 'lines');
  $('view-shaded').ariaPressed = String(renderMode === 'shaded');
  $('view-print').ariaPressed = String(renderMode === 'print');
  const outer = Number($('pipe-diameter').value) || 4;
  if (innerDiameter >= outer) innerDiameter = outer * 0.5;
  for (const id of ['pipe-inner', 'pipe-inner-slider']) {
    $(id).max = Math.max(0.01, outer - 0.01);
    $(id).value = innerDiameter;
  }
  syncSliderFill($('pipe-inner-slider'));
}
for (const mode of ['lines', 'shaded', 'print'])
  $('view-' + mode).addEventListener('click', () => {
    if ($('view-' + mode).disabled) return;
    renderMode = mode;
    syncRenderControls();
    draw();
  });
for (const id of ['pipe-inner', 'pipe-inner-slider'])
  $(id).addEventListener('input', () => {
    const value = Number($(id).value),
      outer = Number($('pipe-diameter').value);
    if (!Number.isFinite(value) || value <= 0 || value >= outer) {
      $('pipe-render-error').textContent =
        'Inner diameter must be positive and smaller than the outer diameter';
      return;
    }
    $('pipe-render-error').textContent = '';
    innerDiameter = value;
    syncRenderControls();
    draw();
  });
const DEFAULT_PIPE = { radius: 40, diameter: 4, height: 75, wind: 16 };
let pipeStepSource = null,
  pipeReverse = false,
  pipeStepReadId = 0;
const pipeNames = ['radius', 'diameter', 'height', 'wind'];
function validatePipe(c) {
  if (
    !c ||
    !pipeNames.every((n) => Object.hasOwn(c, n)) ||
    Object.keys(c).some(
      (n) =>
        ![
          ...pipeNames,
          'type',
          'placement',
          'source',
          'reverse',
          'center',
          'initial_placement',
          'points',
          'target_length',
          'pins',
          'stiffness',
        ].includes(n),
    )
  )
    throw Error('Incomplete pipe parameters');
  for (const [n, lo, hi] of [
    ['radius', 1, 500],
    ['diameter', 0.1, 100],
    ['height', 1, 1000],
    ['wind', 1, 64],
  ])
    if (typeof c[n] !== 'number' || !Number.isFinite(c[n]) || c[n] < lo || c[n] > hi)
      throw Error('Pipe parameter out of range: ' + n);
  if (c.type !== undefined && !['cylinder', 's-curve', 'hilbert', 'custom-step', 'interactive'].includes(c.type))
    throw Error('Invalid pipe type');
  if (c.type === 'interactive') {
    validateInteractivePoints(c.points);
    if (!Number.isFinite(c.target_length) || c.target_length <= 0 || !Array.isArray(c.pins) || new Set(c.pins).size !== c.pins.length || c.pins.some(i=>!Number.isInteger(i)||i<0||i>=c.points.length)) throw Error('Invalid Interactive constraints');
    if(!Number.isFinite(c.stiffness)||c.stiffness<0||c.stiffness>1)throw Error('Invalid Interactive stiffness');
  }
  if (c.reverse !== undefined && typeof c.reverse !== 'boolean') throw Error('Invalid pipe direction');
  if (c.type === 'hilbert' && c.wind > 6) throw Error('Hilbert order must be between 1 and 6');
  if (
    c.type === 'custom-step' &&
    (typeof c.source !== 'string' ||
      !c.source ||
      c.source.length > 2097152 ||
      typeof c.reverse !== 'boolean')
  )
    throw Error('Choose a valid STEP centerline');
  if (
    c.center !== undefined &&
    (!Array.isArray(c.center) ||
      c.center.length !== 3 ||
      c.center.some((v) => !Number.isFinite(v) || Math.abs(v) > 1e6))
  )
    throw Error('Invalid pipe center');
  if (!Number.isInteger(c.wind)) throw Error('Windings must be an integer');
  return c;
}
function selectedPipe() {
  const c = {};
  for (const n of pipeNames) {
    if (String($('pipe-' + n).value).trim() === '') throw Error('Complete all pipe parameters');
    c[n] = Number($('pipe-' + n).value);
  }
  if ($('pipe-type').value !== 'cylinder') {
    c.type = $('pipe-type').value;
    c.radius /= 2;
  }
  if (pipeCenter) c.center = pipeCenter.slice();
  if (placement) c.placement = clonePlane(placement);
  if (initialPlacement) c.initial_placement = clonePlane(initialPlacement);
  c.reverse = pipeReverse;
  if (c.type === 'custom-step') c.source = pipeStepSource;
  if (c.type === 'interactive') { c.points = structuredClone(interactivePoints); delete c.center;
    c.target_length = interactiveTargetLength;
    c.pins = interactivePins.slice(); c.stiffness = interactiveStiffness; }
  return validatePipe(c);
}
function planeKey(p) {
  return p
    ? JSON.stringify([
        p.position,
        p.rotation,
        p.scale,
        p.direction,
        p.depth ?? null,
        p.size ?? null,
      ])
    : null;
}
function samePipe(a, b) {
  return (
    !!b &&
    JSON.stringify(a.center || null) === JSON.stringify(b.center || null) &&
    (a.source || null) === (b.source || null) &&
    !!a.reverse === !!b.reverse &&
    JSON.stringify(a.points || null) === JSON.stringify(b.points || null) &&
    a.stiffness === b.stiffness && a.target_length === b.target_length && JSON.stringify(a.pins) === JSON.stringify(b.pins) &&
    planeKey(a.placement) === planeKey(b.placement) &&
    (a.type || 'cylinder') === (b.type || 'cylinder') &&
    pipeNames.every((n) => a[n] === b[n])
  );
}
let pipeKind = 'cylinder';
function setPipeControlRanges() {
  const type = $('pipe-type').value;
  for (const id of ['pipe-wind', 'pipe-slider-wind']) $(id).max = type === 'hilbert' ? 6 : 64;
  for (const id of ['pipe-radius', 'pipe-slider-radius']) {
    $(id).min = type === 'cylinder' ? 1 : 2;
    $(id).max = type === 'cylinder' ? 500 : 1000;
  }
}
function pipeLabels() {
  setPipeControlRanges();
  syncPipeView();
}
function syncPipeView() {
  const calibrationAvailable = ['cylinder', 's-curve'].includes($('pipe-type').value);
  $('tab-calibration').disabled = !calibrationAvailable;
  if (!calibrationAvailable && !$('panel-calibration').hidden) {
    selectSidebarTab('pipe');
  }
  const isS = $('pipe-type').value !== 'cylinder',
    isH = $('pipe-type').value === 'hilbert';
  const custom = $('pipe-type').value === 'custom-step';
  const interactive = $('pipe-type').value === 'interactive';
  $('interactive-fields').hidden = !interactive;
  syncInteractiveControls();
  $('pipe-step-fields').hidden = !custom;
  for (const n of ['radius', 'height', 'wind']) $('pipe-' + n + '-field').hidden = custom || interactive;
  $('pipe-radius-label').textContent = isS ? 'Width (mm)' : 'Radius (mm)';
  $('pipe-wind-label').textContent = isH ? 'Order' : isS ? 'Passes' : 'Windings';
  for (const n of pipeNames) syncSliderFill($('pipe-slider-' + n));
}
function setPipe(c) {
  if (c.type === "interactive") {
    interactivePoints = structuredClone(c.points || defaultInteractivePoints());
    interactiveTargetLength = c.target_length ?? FluixerInteractive.length(interactivePoints);
    interactivePins = c.pins.slice();
    interactiveStiffness = c.stiffness;
  }
  pipeCenter = c.center ? c.center.slice() : null;
  if (c.type === 'custom-step') {
    pipeStepSource = c.source;
  }
  pipeReverse = !!c.reverse;
  $('pipe-reverse').ariaPressed = String(pipeReverse);
  initialPlacement = clonePlane(c.initial_placement || defaultPlacement(c));
  placement = clonePlane(c.placement || initialPlacement);
  planeVisible = !!c.placement;
  $('plane-toggle').ariaPressed = String(planeVisible);
  pipeKind = c.type || 'cylinder';
  $('pipe-type').value = pipeKind;
  setPipeControlRanges();
  for (const n of pipeNames) {
    const value = n === 'radius' && pipeKind !== 'cylinder' ? c[n] * 2 : c[n];
    $('pipe-' + n).value = value;
    $('pipe-slider-' + n).value = value;
  }
  syncPipeView();
  syncRenderControls();
}
$('pipe-type').addEventListener('change', () => {
  spatialStroke = null;
  const next = $('pipe-type').value;
  acceptInteractiveDrag();
  if (next !== pipeKind) {
    ++pipeStepReadId;
    planeDrag = null;
  }
  if (next !== pipeKind) pipeCenter = null;
  setPipeControlRanges();
  if (next !== pipeKind) {
    const input = $('pipe-radius'),
      v = Number(input.value);
    input.value = pipeKind === 'cylinder' ? v * 2 : next === 'cylinder' ? v / 2 : v;
    if (next === 'hilbert' || pipeKind === 'hilbert')
      for (const id of ['pipe-wind', 'pipe-slider-wind']) $(id).value = next === 'hilbert' ? 3 : 16;
    $('pipe-slider-radius').value = input.value;
    pipeKind = next;
  }
  syncPipeView();
  loadDisplay();
});
function pipeAvailability() {
  $('pipe-reverse').disabled=projectBusy||csvReading||exporting;
  syncRenderControls();
  for (const n of pipeNames)
    for (const prefix of ['pipe-', 'pipe-slider-'])
      $(prefix + n).disabled =
        projectBusy || (['custom-step', 'interactive'].includes($('pipe-type').value) && n !== 'diameter');
}
setPipe(DEFAULT_PIPE);
for (const n of pipeNames) {
  $('pipe-' + n).addEventListener('input', () => {
    const v = Number($('pipe-' + n).value);
    if (Number.isFinite(v) && $('pipe-' + n).value !== '') {
      $('pipe-slider-' + n).value = v;
      syncSliderFill($('pipe-slider-' + n));
    }
  });
  $('pipe-' + n).addEventListener('change', loadDisplay);
  $('pipe-slider-' + n).addEventListener('input', () => {
    $('pipe-' + n).value = $('pipe-slider-' + n).value;
    syncSliderFill($('pipe-slider-' + n));
    loadDisplay();
  });
  // Range input fires for dragging and keyboard edits; change would repeat the final request.
}
$('pipe-reset').addEventListener('click', () => {
  cancelInteractiveDrag();
  const csvDiameter = importedCsv ? Number($('pipe-diameter').value) : null;
  if (!importedCsv) innerDiameter = 2;
  const type = $('pipe-type').value;
  pipeReverse=false;$('pipe-reverse').ariaPressed='false';
  if (type === 'interactive') {
    interactivePoints = defaultInteractivePoints(); interactiveTargetLength = 80; interactivePins = []; interactiveStiffness = .2; pipeCenter = null; syncInteractiveControls();
    loadDisplay(); return;
  }
  if (type === 'custom-step') {
    pipeReverse = false;
    $('pipe-reverse').ariaPressed = 'false';
    $('pipe-diameter').value = csvDiameter ?? 4;
    $('pipe-slider-diameter').value = csvDiameter ?? 4;
    loadDisplay();
    return;
  }
  const savedPlane = clonePlane(placement),
    savedInitial = clonePlane(initialPlacement),
    visible = planeVisible,
    center =
      pipeCenter ||
      (display?.bounds ? display.bounds[0].map((v, i) => (v + display.bounds[1][i]) / 2) : null);
  setPipe({
    ...DEFAULT_PIPE,
    ...(csvDiameter !== null ? { diameter: csvDiameter } : {}),
    placement: savedPlane,
    initial_placement: savedInitial,
    ...(center ? { center } : {}),
    ...(type !== 'cylinder' ? { type } : {}),
    ...(type === 'hilbert' ? { wind: 3 } : {}),
  });
  planeVisible = visible;
  syncPlaneTools();
  loadDisplay();
});
$('pipe-step-open').addEventListener('click', () => $('pipe-step-file').click());
$('pipe-reverse').addEventListener('click', () => {
  if ($('pipe-reverse').disabled) return;
  acceptInteractiveDrag();spatialStroke=null;
  spatialWindows=spatialWindows.map(([a,b])=>[1-b,1-a]).reverse();
  pipeReverse = !pipeReverse;
  $('pipe-reverse').ariaPressed = String(pipeReverse);
  loadDisplay();
});
$('pipe-step-file').addEventListener('change', async () => {
  const file = $('pipe-step-file').files?.[0],
    id = ++pipeStepReadId;
  if (!file) return;
  $('pipe-step-file').value = '';
  status('');
  try {
    if (!/\.(stp|step)$/i.test(file.name) || file.size > 2097152)
      throw Error('Choose an STP / STEP file up to 2 MB');
    const source = await file.text(),
      response = await fetch('/api/pipe-step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source }),
      }),
      data = await response.json();
    if (!response.ok) throw Error(data.error || 'Centerline validation failed');
    if (id !== pipeStepReadId || $('pipe-type').value !== 'custom-step') return;
    pipeStepSource = source;
    pipeReverse = false;
    pipeCenter = null;
    $('pipe-reverse').ariaPressed = 'false';
    await loadDisplay();
  } catch (error) {
    if (id === pipeStepReadId && $('pipe-type').value === 'custom-step') status(error.message, true);
  }
});
function validatePatternBounds(shape, pipe = DEFAULT_PIPE) {
  pipe = patternFrame(pipe);
  if (
    !shape ||
    typeof shape !== 'object' ||
    Array.isArray(shape) ||
    Object.keys(shape).sort().join('|') !== 'height|width|x|z'
  )
    throw Error('Incomplete pattern bounds');
  for (const n of ['width', 'height', 'x', 'z'])
    if (typeof shape[n] !== 'number' || !Number.isFinite(shape[n]))
      throw Error('Pattern bounds must be finite numbers');
  if (
    shape.width <= 0 ||
    shape.height <= 0 ||
    shape.x < 0 ||
    shape.z < 0 ||
    shape.x + shape.width > 2 * pipe.radius ||
    shape.z + shape.height > pipe.height
  )
    throw Error('Pattern exceeds its frame bounds. Adjust its size or position');
  return shape;
}
function patternType() {
  const kind=$('pattern-type').value;
  return kind==='brush'&&$('brush-mode').value==='3d'?'spatial-brush':kind;
}
function syncPatternFields() {
  const type = patternType();
  for (const [id, mode] of [
    ['spatial-fields', 'spatial-brush'],
    ['image-fields', 'image'],
    ['brush-fields', 'brush'],
    ['step-fields', 'step'],
  ]) $(id).hidden = type !== mode;
}
function resetBrushTools(selectPen = false) {
  brushErase = selectPen && patternType() === 'brush' ? false : null;
  spatialErase = selectPen && patternType() === 'spatial-brush' ? false : null;
}
function syncBrushMode(openPlane=false) {
  $('brush-mode-fields').hidden=$('pattern-type').value!=='brush';
  if(openPlane&&patternType()==='brush') {
    planeVisible=true;
    placement=placement||defaultPlacement(selectedPipe(),display?.bounds);
    if(!initialPlacement)initialPlacement=clonePlane(placement);
    $('plane-tool').value='';
  }
  if(patternType()==='spatial-brush')planeHandles=[];
  syncBrushTool();
  syncSpatialControls();
  syncPlaneTools();
}
function selectedPattern() {
  if (patternType() === 'spatial-brush')
    return { type: 'spatial-brush', windows: spatialWindows.map((w) => w.slice()) };
  if (patternType() === 'image')
    return imageActive ? validateImagePattern(imageActive, selectedPipe()) : { type: 'empty' };
  if (patternType() === 'brush') {
    if (!brushActive) {
      const pipe = patternFrame(selectedPipe());
      brushActive = {
        type: 'brush',
        source: brushSource(),
        width: 2*pipe.radius,
        height: pipe.height,
        x: 0,
        z: 0,
      };
    }
    return validateBrushPattern(brushActive, selectedPipe());
  }
  if (patternType() === 'step') {
    if (!stepActive) return { type: 'empty' };
    return validateStepPattern(stepActive, selectedPipe());
  }
  return { type: 'captured-s' };
}
let imageActive = null,
  imageRaster = null,
  imagePhoto = null,
  imagePhotoPending = null,
  imagePhotoSource = null,
  imageReadId = 0,
  imageProcessId = 0;
function validateImagePattern(shape, pipe) {
  if (!shape || shape.type !== 'image') throw Error('Invalid image pattern');
  validateBrushPattern({ ...shape, type: 'brush' }, pipe);
  return shape;
}
function sameImage(a, b) {
  return !!b && b.type === 'image' && sameBrush({ ...a, type: 'brush' }, { ...b, type: 'brush' });
}
function paintImage() {
  $('image-clear').disabled = projectBusy || !(imageRaster || imageActive || imagePhotoSource);
  const g = $('image-preview').getContext('2d');
  g.clearRect(0, 0, 256, 256);
  g.fillStyle = uiColor('accent-text', '#C2141C');
  if (imageActive) {
    const rows = JSON.parse(imageActive.source).rows;
    for (let y = 0; y < 256; y++)
      for (let x = 0; x < 256; x++) if (rows[y][x] === '1') g.fillRect(x, y, 1, 1);
  }
  for (const id of ['image-mode', 'image-threshold', 'image-invert'])
    $(id).disabled = !imageRaster || projectBusy;
}
function rasterImage(bitmap) {
  const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height)),
    w = Math.max(1, Math.round(bitmap.width * scale)),
    h = Math.max(1, Math.round(bitmap.height * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').drawImage(bitmap, 0, 0, w, h);
  return c.getContext('2d').getImageData(0, 0, w, h);
}
async function processImage() {
  if (!imageRaster) return;
  imageHistoryPending++;
  const id = ++imageProcessId,
    read = imageReadId,
    mode = $('image-mode').value;
  let raster = imageRaster;
  try {
    if (mode === 'photo') {
      $('image-status').textContent = 'Extracting subject…';
      if (!imagePhoto) {
        if (!imagePhotoPending) {
          const source = imagePhotoSource;
          imagePhotoPending = (async () => {
            const response = await fetch('/api/image', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source }),
              }),
              data = await response.json();
            if (!response.ok) throw Error(data.error || 'Subject extraction failed');
            const blob = await (await fetch('data:image/png;base64,' + data.png)).blob(),
              bitmap = await createImageBitmap(blob);
            const next = rasterImage(bitmap);
            bitmap.close();
            return next;
          })();
        }
        const pending = imagePhotoPending;
        try {
          const next = await pending;
          if (read !== imageReadId || id !== imageProcessId) return;
          imagePhoto = next;
        } finally {
          if (imagePhotoPending === pending && read === imageReadId) imagePhotoPending = null;
        }
      }
      raster = imagePhoto;
    }
    if (read !== imageReadId || id !== imageProcessId) return;
    const bits = window.FluixerImage.extract(raster.data, raster.width, raster.height, {
      mode,
      threshold: Number($('image-threshold').value),
      invert: $('image-invert').checked,
    });
    if (!bits.some((v) => v))
      throw Error('No subject detected. Adjust the threshold or extraction mode');
    const ox = Math.floor((256 - raster.width) / 2),
      oy = Math.floor((256 - raster.height) / 2),
      rows = Array.from({ length: 256 }, () => Array(256).fill('0'));
    for (let y = 0; y < raster.height; y++)
      for (let x = 0; x < raster.width; x++)
        rows[y + oy][x + ox] = String(bits[y * raster.width + x]);
    const frame = patternFrame(selectedPipe()),
      side = Math.min(frame.radius * 2, frame.height) * 0.8;
    imageActive = {
      type: 'image',
      source: JSON.stringify({ size: 256, rows: rows.map((r) => r.join('')) }),
      width: side,
      height: side,
      x: (2 * frame.radius - side) / 2,
      z: (frame.height - side) / 2,
    };
    $('image-status').textContent = '';
    paintImage();
    if (patternType() === 'image') loadDisplay();
  } catch (error) {
    if (read === imageReadId && id === imageProcessId)
      $('image-status').textContent = error.message;
  } finally {
    imageHistoryPending--;
    commitEditHistory();
  }
}
$('image-open').addEventListener('click', () => $('image-file').click());
$('image-file').addEventListener('change', async () => {
  const file = $('image-file').files?.[0],
    id = ++imageReadId;
  ++imageProcessId;
  if (!file) return;
  $('image-file').value = '';
  try {
    if (
      !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
      file.size > 10 * 1024 * 1024
    )
      throw Error('Choose a PNG, JPEG or WebP image up to 10 MB');
    const bitmap = await createImageBitmap(file);
    if (bitmap.width * bitmap.height > 24000000) {
      bitmap.close();
      throw Error('Images must not exceed 24 megapixels');
    }
    const raster = rasterImage(bitmap),
      c = document.createElement('canvas'),
      scale = Math.min(1, 768 / Math.max(bitmap.width, bitmap.height));
    c.width = Math.max(1, Math.round(bitmap.width * scale));
    c.height = Math.max(1, Math.round(bitmap.height * scale));
    c.getContext('2d').drawImage(bitmap, 0, 0, c.width, c.height);
    bitmap.close();
    if (id !== imageReadId) return;
    imageRaster = raster;
    imagePhoto = null;
    imagePhotoPending = null;
    imagePhotoSource = c.toDataURL('image/png').split(',')[1];
    paintImage();
    await processImage();
  } catch (error) {
    if (id === imageReadId) $('image-status').textContent = error.message;
  }
});
for (const id of ['image-mode', 'image-invert']) $(id).addEventListener('change', processImage);
$('image-threshold').addEventListener('input', () => {
  syncSliderFill($('image-threshold'));
  processImage();
});
$('image-clear').addEventListener('click', () => {
  imageReadId++;
  imageProcessId++;
  imageActive = null;
  imageRaster = null;
  imagePhoto = null;
  imagePhotoPending = null;
  imagePhotoSource = null;
  $('image-status').textContent = '';
  paintImage();
  loadDisplay();
});
syncSliderFill($('image-threshold'));
let stepDraft = null,
  stepActive = null,
  stepReadId = 0,
  stepBusy = false;
const stepControlIds = ['step-open', 'step-apply', 'step-clear'];
let stepPlacement = { width: 50, height: 50, x: 15, z: 12.5 };
function validateStepPattern(shape, pipe = DEFAULT_PIPE) {
  if (
    !shape ||
    Object.keys(shape).sort().join('|') !== 'height|source|type|width|x|z' ||
    shape.type !== 'step' ||
    typeof shape.source !== 'string' ||
    shape.source.length > 2097152
  )
    throw Error('Invalid STEP project parameters');
  validatePatternBounds(
    { width: shape.width, height: shape.height, x: shape.x, z: shape.z },
    pipe,
  );
  return shape;
}
function sameStep(a, b) {
  return (
    !!b &&
    b.type === 'step' &&
    a.source === b.source &&
    ['width', 'height', 'x', 'z'].every((n) => a[n] === b[n])
  );
}
function uncompensatedPreviewCurve() {
  return { amplitude: 0, x: [0, 1 / 3, 2 / 3, 1], y: [0, 0, 0, 0] };
}
function previewCurveFor(curve, pipe) {
  return compensatedPreview && ['cylinder', 's-curve'].includes(pipe.type || 'cylinder')
    ? curve : uncompensatedPreviewCurve();
}
function fetchDisplay(shape, pipe, curve = uncompensatedPreviewCurve()) {
  return fetch('/api/display', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pattern: shape, compensation: curve, cylinder: pipe }),
  });
}
function clearStepResult() {
  if (patternType() !== 'step') return;
  stepActive = null;
  stopAnimation();
  loadDisplay();
}
function stepDimensions() {
  return { ...stepPlacement };
}
function drawStepDraft() {
  const canvas = $('step-preview'),
    rect = canvas.getBoundingClientRect();
  const width = canvas.clientWidth || rect.width,
    height = canvas.clientHeight || rect.height;
  if (width <= 0 || height <= 0) return;
  const ratio = window.devicePixelRatio || 1,
    g = canvas.getContext('2d');
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  g.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  g.clearRect(0, 0, width, height);
  if (!stepDraft) return;
  let d;
  try {
    d = stepDimensions();
  } catch {
    return;
  }
  if (!Number.isFinite(d.width) || !Number.isFinite(d.height) || d.width <= 0 || d.height <= 0)
    return;
  const scale = Math.min(Math.max(1, width - 44) / d.width, Math.max(1, height - 50) / d.height),
    w = d.width * scale,
    h = d.height * scale,
    ox = (width - w) / 2,
    oy = (height - 26 - h) / 2;
  g.strokeStyle = uiColor('line-2', '#CFCFCF');
  g.lineWidth = 1;
  g.strokeRect(ox, oy, w, h);
  g.fillStyle = uiColor('accent-text', '#C2141C');
  for (const [rule, rings] of stepDraft.parsed.groups) {
    g.beginPath();
    for (const ring of rings) {
      ring.forEach((p, i) => {
        const x = ox + p[0] * w,
          y = oy + (1 - p[1]) * h;
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      });
      g.closePath();
    }
    g.fill(rule);
  }
  g.fillStyle = uiColor('secondary', '#585A5A');
  g.font = canvasFont(11);
  g.fillText('X →   Z ↑', 12, height - 8);
  g.textAlign = 'right';
  g.fillText(d.width.toFixed(2) + ' × ' + d.height.toFixed(2) + ' mm', width - 12, height - 8);
  g.textAlign = 'left';
}
new ResizeObserver(drawStepDraft).observe($('step-preview'));
$('step-open').addEventListener('click', () => {
  if (!stepBusy && !projectBusy) $('step-file').click();
});
$('step-file').addEventListener('change', async () => {
  const file = $('step-file').files[0];
  $('step-file').value = '';
  if (!file || projectBusy) return;
  const token = ++stepReadId;
  stepBusy = true;
  stepDraft = null;
  clearStepResult();
  $('step-apply').disabled = true;
  $('step-open').disabled = true;
  drawStepDraft();
  $('step-status').textContent = 'Checking STEP…';
  try {
    if (!/\.(stp|step)$/i.test(file.name) || file.size > 2097152)
      throw Error('Choose a STEP file up to 2 MB');
    const source = await file.text();
    const response = await fetch('/api/step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source }),
      }),
      data = await response.json();
    if (!response.ok) throw Error(data.error || 'STEP validation failed');
    if (token !== stepReadId) return;
    stepDraft = { source, parsed: data };
    const pipe = patternFrame(selectedPipe()),
      ratio = data.view_box[2] / data.view_box[3];
    let width = 2 * pipe.radius * 0.7,
      height = width / ratio;
    if (height > pipe.height * 0.7) {
      height = pipe.height * 0.7;
      width = height * ratio;
    }
    stepPlacement = {
      width,
      height,
      x: (2 * pipe.radius - width) / 2,
      z: (pipe.height - height) / 2,
    };
    drawStepDraft();
    $('step-apply').disabled = false;
    $('step-status').textContent = 'Validated · ' + data.ring_count + ' contours';
  } catch (e) {
    if (token === stepReadId) $('step-status').textContent = 'Import failed: ' + e.message;
  } finally {
    if (token === stepReadId) {
      stepBusy = false;
      syncStepControls();
    }
  }
});
function syncStepControls() {
  $('step-open').disabled = projectBusy || stepBusy;
  $('step-apply').disabled = projectBusy || stepBusy || !stepDraft;
  $('step-clear').disabled = projectBusy || stepBusy || !(stepDraft || stepActive);
}
$('step-clear').addEventListener('click', () => {
  if (projectBusy || stepBusy) return;
  ++stepReadId;
  stepDraft = null;
  stepActive = null;
  $('step-file').value = '';
  $('step-status').textContent = '';
  drawStepDraft();
  syncStepControls();
  loadDisplay();
});
$('step-apply').addEventListener('click', () => {
  if (!stepDraft || stepBusy || projectBusy) return;
  try {
    stepActive = validateStepPattern(
      { type: 'step', source: stepDraft.source, ...stepDimensions() },
      selectedPipe(),
    );
    $('step-status').textContent = 'STEP confirmed. Generating pipe segments…';
    loadDisplay();
  } catch (e) {
    $('step-status').textContent = 'Could not apply: ' + e.message;
  }
});
const DEFAULT_CURVE = { amplitude: 40, x: [0, 1 / 3, 2 / 3, 1], y: [0, 0, 0, 0] };
$('brush-size').addEventListener('input', () => syncSliderFill($('brush-size')));
syncSliderFill($('brush-size'));
const BRUSH_SIZE = 256,
  brushControls = ['brush-pen', 'brush-eraser', 'brush-size', 'brush-clear'];
let brushPixels = new Uint8Array(BRUSH_SIZE * BRUSH_SIZE),
  brushActive = null,
  brushStroke = null,
  brushErase = null;
const brushCanvas = document.createElement('canvas');
brushCanvas.width=brushCanvas.height=256;
let brushPreviewTimer=null;
function validateBrushPattern(shape, pipe) {
  if (
    !shape ||
    Object.keys(shape).sort().join('|') !== 'height|source|type|width|x|z' ||
    shape.type !== 'brush' ||
    typeof shape.source !== 'string' ||
    shape.source.length > 70000
  )
    throw Error('Invalid brush parameters');
  const data = JSON.parse(shape.source);
  if (
    !data ||
    Object.keys(data).sort().join('|') !== 'rows|size' ||
    data.size !== 256 ||
    !Array.isArray(data.rows) ||
    data.rows.length !== 256 ||
    data.rows.some((r) => typeof r !== 'string' || !/^[01]{256}$/.test(r))
  )
    throw Error('Brush canvas is invalid or empty');
  validatePatternBounds(
    { width: shape.width, height: shape.height, x: shape.x, z: shape.z },
    pipe,
  );
  return shape;
}
function sameBrush(a, b) {
  return (
    !!b &&
    b.type === 'brush' &&
    a.source === b.source &&
    ['width', 'height', 'x', 'z'].every((n) => a[n] === b[n])
  );
}
function brushSource() {
  return JSON.stringify({
    size: 256,
    rows: Array.from({ length: 256 }, (_, y) =>
      Array.from(brushPixels.slice(y * 256, (y + 1) * 256)).join(''),
    ),
  });
}
function paintBrush() {
  $('brush-clear').disabled = projectBusy || !brushPixels.some(Boolean);
  const g = brushCanvas.getContext('2d');
  g.clearRect(0, 0, 256, 256);
  g.fillStyle = uiColor('accent-text', '#C2141C');
  for (let y = 0; y < 256; y++) {
    let start = -1;
    for (let x = 0; x <= 256; x++) {
      const on = x < 256 && brushPixels[y * 256 + x];
      if (on && start < 0) start = x;
      else if (!on && start >= 0) {
        g.fillRect(start, y, x - start, 1);
        start = -1;
      }
    }
  }

}
function updateBrushPreview() {
  requestViewDraw();
  if(brushPreviewTimer!==null)return;
  brushPreviewTimer=setTimeout(()=>{brushPreviewTimer=null;flushBrushPreview();},90);
}
function flushBrushPreview() {
  if (projectBusy || patternType() !== 'brush') return;
  $('brush-status').textContent = '';
  try {
    const pipe = patternFrame(selectedPipe());
    const placement = brushActive || {width:2*pipe.radius,height:pipe.height,x:0,z:0};
    brushActive = validateBrushPattern(
      {
        type: 'brush',
        source: brushSource(),
        width: placement.width,
        height: placement.height,
        x: placement.x,
        z: placement.z,
      },
      pipe,
    );
    loadDisplay();
  } catch (e) {
    ++requestId;
    previewQueued = false;
    display = null;
    draw();
    setExportDisabled(true);
    $('project-save').disabled = true;
    $('brush-status').textContent = e.message;
  }
}
function brushPlaneMapping() {
  if(!display||!placement||!planeVisible)return null;
  const frame=patternFrame(display.cylinder),region=brushActive||{x:0,z:0,width:2*frame.radius,height:frame.height};
  const rect=canvas.getBoundingClientRect(),screen=createProjector(rect.width,rect.height);
  const o=screen(planePoint(region.x,region.z+region.height)),
    u=screen(planePoint(region.x+region.width,region.z+region.height)),v=screen(planePoint(region.x,region.z));
  const ax=(u[0]-o[0])/256,ay=(u[1]-o[1])/256,bx=(v[0]-o[0])/256,by=(v[1]-o[1])/256,det=ax*by-ay*bx;
  if(Math.abs(det)<.0001)return null;
  return {rect,o,ax,ay,bx,by,det};
}
function brushPoint(e,mapping=brushPlaneMapping()) {
  if(!mapping)return null;
  const {rect,o,ax,ay,bx,by,det}=mapping,x=e.clientX-rect.left-o[0],y=e.clientY-rect.top-o[1];
  const point=[(x*by-y*bx)/det,(ax*y-ay*x)/det];
  return point.every(v=>v>=0&&v<=256)?point:null;
}
function brushLine(a, b, radius, erase) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1],
    length = dx * dx + dy * dy;
  for (
    let y = Math.max(0, Math.floor(Math.min(a[1], b[1]) - radius));
    y < Math.min(256, Math.ceil(Math.max(a[1], b[1]) + radius));
    y++
  )
    for (
      let x = Math.max(0, Math.floor(Math.min(a[0], b[0]) - radius));
      x < Math.min(256, Math.ceil(Math.max(a[0], b[0]) + radius));
      x++
    ) {
      const t = length
        ? Math.max(0, Math.min(1, ((x + 0.5 - a[0]) * dx + (y + 0.5 - a[1]) * dy) / length))
        : 0;
      if ((x + 0.5 - a[0] - t * dx) ** 2 + (y + 0.5 - a[1] - t * dy) ** 2 <= radius * radius)
        brushPixels[y * 256 + x] = erase ? 0 : 1;
    }
}
function finishBrush(cancel = false, silent = false) {
  if (!brushStroke) return;
  const stroke = brushStroke;
  brushStroke = null;
  if (cancel) brushPixels = stroke.before;
  if (canvas.hasPointerCapture(stroke.id)) canvas.releasePointerCapture(stroke.id);
  paintBrush();
  if (!silent) {clearTimeout(brushPreviewTimer);brushPreviewTimer=null;flushBrushPreview();}
}
canvas.addEventListener('pointerdown',e=>{
  if($('panel-pattern').hidden||patternType()!=='brush'||brushErase===null||!planeVisible||e.button!==0||e.isPrimary===false||brushStroke||projectBusy||exporting||previewMode()!=='pattern')return;
  const mapping=brushPlaneMapping(),point=brushPoint(e,mapping);if(!point)return;
  e.preventDefault();e.stopImmediatePropagation();
  brushStroke={id:e.pointerId,before:brushPixels.slice(),point,mapping,
    radius:Math.max(1,Math.min(32,Number($('brush-size').value)/2||8)),erase:brushErase};
  canvas.setPointerCapture(e.pointerId);
  brushLine(point,point,brushStroke.radius,brushStroke.erase);paintBrush();updateBrushPreview();
},true);
canvas.addEventListener('pointermove',e=>{
  if(!brushStroke||e.pointerId!==brushStroke.id)return;
  e.preventDefault();e.stopImmediatePropagation();
  if(!(e.buttons&1)){finishBrush();return;}
  const point=brushPoint(e,brushStroke.mapping);
  if(point){brushLine(brushStroke.point||point,point,brushStroke.radius,brushStroke.erase);paintBrush();updateBrushPreview();}
  brushStroke.point=point;
},true);
canvas.addEventListener('pointerup',e=>{
  if(brushStroke?.id!==e.pointerId)return;
  e.preventDefault();e.stopImmediatePropagation();finishBrush();
},true);
for(const name of ['pointercancel','lostpointercapture'])canvas.addEventListener(name,e=>{if(brushStroke?.id===e.pointerId)finishBrush(true);},true);
window.addEventListener('blur',()=>finishBrush(true));
function syncBrushTool() {
  $('brush-size-control').hidden=brushErase===null;
  $('brush-pen').ariaPressed=String(brushErase===false);
  $('brush-eraser').ariaPressed=String(brushErase===true);
  if(patternType()==='brush')canvas.style.cursor=brushErase===null?'':'crosshair';
}
for(const [id,erase] of [['brush-pen',false],['brush-eraser',true]]) {
  $(id).addEventListener('click',()=>{
    finishBrush();
    acceptInteractiveDrag();interactiveTool=null;syncInteractiveControls();selectSidebarTab('pattern');
    brushErase=brushErase===erase?null:erase;
    if(brushErase!==null){planeVisible=true;$('plane-tool').value='';}
    syncBrushTool();draw();
  });
}
syncBrushTool();
$('brush-clear').addEventListener('click', () => {
  if (projectBusy) return;
  finishBrush(true);
  if (brushPixels.some((v) => v)) {
    brushPixels.fill(0);
    paintBrush();
    updateBrushPreview();
  }
});
function restoreBrush(shape) {
  finishBrush(true, true);
  brushPixels = Uint8Array.from(JSON.parse(shape.source).rows.join(''), (v) => Number(v));

  brushActive = shape;
  paintBrush();
  $('brush-status').textContent = '';
}

const curveIds = ['curve-amplitude'];
let curveState = JSON.parse(JSON.stringify(DEFAULT_CURVE)),
  selectedPoint = null;
function validateCurve(c) {
  if (
    !c ||
    !['amplitude|x|y', 'amplitude|interpolation|x|y'].includes(Object.keys(c).sort().join('|')) ||
    ('interpolation' in c && c.interpolation !== 'pchip') ||
    !Array.isArray(c.x) ||
    !Array.isArray(c.y) ||
    c.x.length < 2 ||
    c.x.length > (c.interpolation ? 256 : 12) ||
    c.y.length !== c.x.length
  )
    throw Error('Incomplete compensation curve parameters');
  if (
    typeof c.amplitude !== 'number' ||
    !Number.isFinite(c.amplitude) ||
    c.amplitude < -80 ||
    c.amplitude > 80
  )
    throw Error('Compensation amplitude must be within -80–80 mm');
  if (
    c.x.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) ||
    c.y.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < -1 || v > 1) ||
    c.x[0] !== 0 ||
    c.x[c.x.length - 1] !== 1 ||
    c.x.some((v, i) => i > 0 && (c.interpolation ? v <= c.x[i - 1] : v < c.x[i - 1]))
  )
    throw Error('X must be ordered within 0–1; Y must be within -1–1');
  return c;
}
function selectedCurve() {
  for (const id of curveIds)
    if (String($(id).value).trim() === '') throw Error('Complete all compensation parameters');
  return validateCurve({
    ...(curveState.interpolation ? { interpolation: curveState.interpolation } : {}),
    amplitude: Number($('curve-amplitude').value),
    x: [...curveState.x],
    y: [...curveState.y],
  });
}
function setCurve(c) {
  curveState = JSON.parse(JSON.stringify(c));
  $('curve-amplitude').value = c.amplitude;
  if (selectedPoint >= c.x.length) selectedPoint = null;
  drawCurve(c);
}
function bezierCoordinate(values, t) {
  let v = [...values];
  while (v.length > 1) v = v.slice(0, -1).map((a, i) => (1 - t) * a + t * v[i + 1]);
  return v[0];
}

function drawCurve(c) {
  const canvas = $('curve-preview'),
    g = canvas.getContext('2d'),
    w = 280,
    h = 280;
  const side = Math.max(
    1,
    Math.round(
      (canvas.clientWidth || canvas.getBoundingClientRect().width || 280) *
        (window.devicePixelRatio || 1),
    ),
  );
  canvas.width = side;
  canvas.height = side;
  g.setTransform(side / 280, 0, 0, side / 280, 0, 0);
  g.clearRect(0, 0, w, h);
  // Rotate only the editor view; compensation values stay unchanged.
  g.translate(w, 0);
  g.rotate(Math.PI / 2);
  g.lineWidth = 1;
  g.strokeStyle = uiColor('line', '#E2E2E2');
  for (let i = 0; i <= 4; i++) {
    g.beginPath();
    g.moveTo(24 + i * 60, 16);
    g.lineTo(24 + i * 60, 256);
    g.moveTo(24, 16 + i * 60);
    g.lineTo(264, 16 + i * 60);
    g.stroke();
  }
  g.strokeStyle = uiColor('secondary', '#585A5A');
  g.lineWidth = 1.5;
  g.beginPath();
  g.moveTo(24, 136);
  g.lineTo(264, 136);
  g.stroke();
  const px = (x) => 24 + 240 * x,
    py = (y) => 136 - 120 * y;
  g.strokeStyle = uiColor('muted', '#9A9A9A');
  g.beginPath();
  g.moveTo(px(c.x[0]), py(c.y[0]));
  for (let i = 1; i < c.x.length; i++) g.lineTo(px(c.x[i]), py(c.y[i]));
  g.stroke();
  g.strokeStyle = uiColor('accent-text', '#C2141C');
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(px(c.x[0]), py(c.y[0]));
  for (let j = 1; j <= 256; j++) {
    const u = j / 256;
    g.lineTo(px(c.interpolation ? u : bezierCoordinate(c.x, u)),
      py(c.interpolation ? FluixerCalibration.interpolate(u, c.x, c.y) : bezierCoordinate(c.y, u)));
  }
  g.stroke();
  g.fillStyle = uiColor('primary', '#1C1C1C');
  g.font = canvasFont(11);
  for (let i = 0; i < c.x.length; i++) {
    g.beginPath();
    g.arc(px(c.x[i]), py(c.y[i]), i === selectedPoint ? 6 : 3, 0, Math.PI * 2);
    g.fill();
  }
  // Keep text upright while placing it beside the rotated geometry.
  const textScale = (canvas.clientWidth || 280) / 280;
  const pixelRatio = side / (canvas.clientWidth || 280);
  g.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  g.font = canvasFont(11);
  const text = (label, x, y) => g.fillText(label, x * textScale, y * textScale);
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  for (let i = 0; i < c.x.length; i++) {
    if (c.interpolation && i % Math.max(1, Math.ceil(c.x.length / 12)) && i !== c.x.length - 1) continue;
    const label = 'P' + i,
      x = w - py(c.y[i]),
      y = px(c.x[i]),
      textWidth = g.measureText(label).width / textScale;
    const labelX = x + 5 + textWidth <= w - 4 ? x + 5 : x - 5 - textWidth;
    text(label, Math.max(4, labelX), Math.max(12, y - 5));
  }
  g.textAlign = 'center';
  text('-1', 24, 16);
  text('0', 144, 16);
  text('+1', 264, 16);
  g.textAlign = 'right';
  g.textBaseline = 'middle';
  text('0', 16, 24);
  text('1', 16, 264);
}
function sameCurve(a, b) {
  return (
    !!b &&
    a.interpolation === b.interpolation &&
    a.x.length === b.x?.length &&
    a.y.length === b.y?.length &&
    a.amplitude === b.amplitude &&
    a.x.every((v, i) => v === b.x?.[i]) &&
    a.y.every((v, i) => v === b.y?.[i])
  );
}
let curveDrag = null;
const curveCanvas = $('curve-preview');
function curvePosition(e) {
  const r = curveCanvas.getBoundingClientRect();
  const screenX = ((e.clientX - r.left) * 280) / r.width;
  const screenY = ((e.clientY - r.top) * 280) / r.height;
  // Invert the clockwise view rotation for dragging and click hit testing.
  return [screenY, 280 - screenX];
}
curveCanvas.addEventListener('pointerdown', (e) => {
  if (projectBusy || (previewMode()==='csv') || csvReading || curveDrag || e.altKey || !e.isPrimary || e.button !== 0) return;
  let c;
  try {
    c = selectedCurve();
  } catch {
    return;
  }
  const [x, y] = curvePosition(e);
  let best = -1,
    distance = 15;
  for (let i = 0; i < c.x.length; i++) {
    const d = Math.hypot(x - (24 + 240 * c.x[i]), y - (136 - 120 * c.y[i]));
    if (d < distance) {
      best = i;
      distance = d;
    }
  }
  if (best < 0) return;
  selectedPoint = best;
  drawCurve(c);
  e.preventDefault();
  curveCanvas.setPointerCapture(e.pointerId);
  curveDrag = { id: e.pointerId, index: best, original: c };
});
curveCanvas.addEventListener('pointermove', (e) => {
  if (!curveDrag || curveDrag.id !== e.pointerId) return;
  if (!(e.buttons & 1)) {
    finishCurveDrag(e, true);
    return;
  }
  const [x, y] = curvePosition(e),
    c = selectedCurve(),
    i = curveDrag.index;
  c.y[i] = Math.max(-1, Math.min(1, (136 - y) / 120));
  if (i > 0 && i < c.x.length - 1) {
    // Interpolated samples must remain strictly ordered, even when dragged onto a neighbor.
    const gap = c.interpolation ? Math.min(1e-6, (c.x[i + 1] - c.x[i - 1]) / 4) : 0;
    c.x[i] = Math.max(c.x[i - 1] + gap, Math.min(c.x[i + 1] - gap, (x - 24) / 240));
  }
  setCurve(c);
  loadDisplay();
});
function finishCurveDrag(e, cancel = false, silent = false) {
  if (!curveDrag || (e && e.pointerId !== curveDrag.id)) return;
  const d = curveDrag;
  curveDrag = null;
  if (cancel) setCurve(d.original);
  if (curveCanvas.hasPointerCapture(d.id)) curveCanvas.releasePointerCapture(d.id);
  if (!silent) loadDisplay();
}
curveCanvas.addEventListener('pointerup', (e) => finishCurveDrag(e));
for (const name of ['pointercancel', 'lostpointercapture'])
  curveCanvas.addEventListener(name, (e) => finishCurveDrag(e, true));
window.addEventListener('blur', () => finishCurveDrag(null, true));
new ResizeObserver(() => {
  try {
    drawCurve(selectedCurve());
  } catch {}
}).observe(curveCanvas);
setCurve(DEFAULT_CURVE);
for (const id of curveIds)
  $(id).addEventListener('change', () => {
    try {
      drawCurve(selectedCurve());
      $('curve-status').textContent = 'Updated';
    } catch (e) {
      $('curve-status').textContent = e.message;
    }
    loadDisplay();
  });
$('curve-reset').addEventListener('click', () => {
  selectedPoint = null;
  setCurve(DEFAULT_CURVE);
  loadDisplay();
});
curveCanvas.addEventListener('click', (e) => {
  if (projectBusy || (previewMode()==='csv') || csvReading || curveDrag || e.button !== 0) return;
  let c;
  try {
    c = selectedCurve();
  } catch {
    return;
  }
  const [x, y] = curvePosition(e);
  let best = -1,
    distance = 12;
  for (let i = 0; i < c.x.length; i++) {
    const d = Math.hypot(x - 24 - 240 * c.x[i], y - 136 + 120 * c.y[i]);
    if (d < distance) {
      best = i;
      distance = d;
    }
  }
  if (e.altKey) {
    if (best <= 0 || best >= c.x.length - 1) return;
    c.x.splice(best, 1);
    c.y.splice(best, 1);
    selectedPoint = null;
  } else {
    if (best >= 0 || c.x.length >= (c.interpolation ? 256 : 12)) return;
    let point = null,
      nearest = 9;
    for (let j = 1; j < 400; j++) {
      const px = c.interpolation ? j / 400 : bezierCoordinate(c.x, j / 400),
        py = c.interpolation ? FluixerCalibration.interpolate(px, c.x, c.y) : bezierCoordinate(c.y, j / 400),
        d = Math.hypot(x - 24 - 240 * px, y - 136 + 120 * py);
      if (d < nearest) {
        nearest = d;
        point = [px, py];
      }
    }
    if (!point) return;
    const i = c.x.findIndex((v) => v > point[0]);
    if (i <= 0 || (c.interpolation && Math.min(point[0] - c.x[i - 1], c.x[i] - point[0]) < 1e-6)) return;
    c.x.splice(i, 0, point[0]);
    c.y.splice(i, 0, point[1]);
    selectedPoint = i;
  }
  e.preventDefault();
  setCurve(c);
  loadDisplay();
});
function patternFrame(c = DEFAULT_PIPE) {
  return c.placement?.size
    ? { ...c, radius: c.placement.size[0] / 2, height: c.placement.size[1] }
    : c;
}
function followPipeResize() {
  let next;
  try {
    next = selectedPipe();
  } catch {
    return;
  }
  if (
    next.type !== 'interactive' && !pipeCenter &&
    display?.bounds &&
    (next.type || 'cylinder') === (display.cylinder.type || 'cylinder') &&
    pipeNames.some((n) => next[n] !== display.cylinder[n])
  )
    pipeCenter = display.bounds[0].map((v, i) => (v + display.bounds[1][i]) / 2);
}
function loadDisplay() {
  if(calibrationPreview.active)calibrationPreview.pending=true;
  if (!serialPlayback?.active) serialPlayback = null;
  cancelObstacleDrag();
  clearTimeout(interactivePreviewTimer);interactivePreviewTimer=null;
  acceptInteractiveDrag(false);
  if (csvReading) return;
  if ($('pipe-type').value === 'custom-step' && !pipeStepSource) {
    // An empty STEP input has no preview; invalidate any previous pipe request.
    ++requestId;
    previewQueued = false;
    display = null;
    interactivePreviewDirty = false;
    cancelPrintPreview();
    stopAnimation(false);
    commitEditHistory();
    pipeAvailability();
    setExportDisabled(true);
    $('project-save').disabled = true;
    $('project-open').disabled = false;
    for (const id of ['total', 'current-output-value', 'count']) $(id).textContent = '—';
    status('');
    syncAppControls();
    draw();
    return Promise.resolve();
  }
  if (!editHistory?.restoring) followPipeResize();
  commitEditHistory();
  ++requestId;
  if (previewLoading) {
    previewQueued = true;
    return previewTask;
  }
  previewLoading = true;
  previewTask = renderDisplay(requestId).finally(() => {
    previewLoading = false;
    if (previewQueued) {
      previewQueued = false;
      if(!interactiveDrag&&!obstacleDrag)loadDisplay();
    } else {
      syncAppControls();
      startCalibPreview();
    }
  });
  return previewTask;
}
async function renderDisplay(current) {
  // Keep the CSV sequence and current progress when changing its preview path.
  if (previewMode()!=='pattern') stopAnimation(false);
  else resetAnimation(false);
  pipeAvailability();
  syncPatternFields();
  syncAppControls();
  draw();
  setExportDisabled(true);
  $('project-save').disabled = true;
  $('project-open').disabled = true;
  status('', false, true);
  $('export-status').textContent = '';
  for (const id of ['total', 'current-output-value', 'count']) $(id).textContent = '—';
  try {
    const requestedPattern = selectedPattern(),
      requestedCurve = selectedCurve(),
      requestedPipe = selectedPipe();
    const previewCurve = previewCurveFor(requestedCurve, requestedPipe);
    const response = await fetchDisplay(requestedPattern, requestedPipe, previewCurve);
    const data = await response.json();
    if (!response.ok) throw Error(data.error || 'Calculation failed');
    if (current !== requestId) return;
    if (requestedPattern.type === 'image' && !sameImage(requestedPattern, data.pattern_config))
      throw Error('Image result mismatch');
    if (requestedPattern.type === 'brush' && !sameBrush(requestedPattern, data.pattern_config))
      throw Error('Brush result mismatch');
    if (requestedPattern.type === 'step' && !sameStep(requestedPattern, data.pattern_config))
      throw Error('STEP result does not match the current pattern');
    if (!sameCurve(previewCurve, data.compensation))
      throw Error('Compensation parameter response mismatch. Restart the local server');
    if (!samePipe(requestedPipe, data.cylinder || DEFAULT_PIPE))
      throw Error('Pipe parameter response mismatch. Restart the server');
    if (
      requestedPattern.type === 'spatial-brush' &&
      JSON.stringify(requestedPattern) !== JSON.stringify(data.pattern_config)
    )
      throw Error('Spatial brush result mismatch');
    display = data;
    interactivePreviewDirty=false;
    csvPreviewMetrics();
    const pending = current !== requestId;
    status('', false, pending);
    setExportDisabled(exporting || pending);
    $('project-save').disabled = pending;
    $('project-open').disabled = pending;
    syncAppControls();
    draw();
  } catch (error) {
    if (current === requestId) {
      if (calibrationPreview.active) { calibrationPreview.sequence=null; calibrationPreview.plan=null; }
      if (!placement) display = null;
      draw();
      status(error.message + '. Check the parameters or local server.', true);
      $('project-open').disabled = false;
    }
  }
}
$('pattern-type').addEventListener('change', () => {
  finishBrush(true,true);resetBrushTools(true);syncBrushMode(true);
  spatialStroke = null;
  loadDisplay();
});
$('brush-mode').addEventListener('change',()=>{finishBrush(true,true);spatialStroke=null;resetBrushTools(true);syncBrushMode(true);loadDisplay();});
$('reset').addEventListener('click', () => {
  endDrag();
  yaw = DEFAULT_VIEW_YAW;
  pitch = DEFAULT_VIEW_PITCH;
  zoom = 1;
  panX = 0;
  panY = 0;
  draw();
});
// STEP collision object. Transform values are rigid and never rescale the mesh.
function setObstacle(data) {
  ++obstacleReadId;
  obstacleBusy=false;
  obstacleData=data;
  obstacleMesh=data?FluixerObstacle.create(data):null;
  if(!data)obstacleEditing=false;
  syncObstacleControls();
}
function syncObstacleControls() {
  const busy=projectBusy||csvReading||exporting||obstacleBusy;
  $('obstacle-open').disabled=busy;
  $('obstacle-transform').hidden=!obstacleData;
  $('obstacle-edit').ariaPressed=String(obstacleEditing);
  for(const id of ['obstacle-edit','obstacle-clear'])$(id).disabled=busy||!obstacleData;
  $('obstacle-status').textContent=obstacleBusy?'':obstacleData?.name||'';
}
function interactiveCollides(points,diameter) {
  return FluixerInteractive.collides(points,diameter)||FluixerInteractive.obstacleCollides(points,diameter,obstacleMesh);
}
function settleObstacle(before) {
  if(!obstacleMesh){commitEditHistory();draw();return;}
  const radius=Number($('pipe-diameter').value)/2+.06;
  if(interactivePins.some(i=>obstacleMesh.contact(interactivePoints[i],radius))) {
    setObstacle(before);draw();status('The object overlaps a fixed pin. Move the object or unpin the curve.',true);return;
  }
  const solver=FluixerInteractive.create(interactivePoints,interactiveSolverOptions());
  startInteractiveSolve(solver,'obstacle');
  interactiveDrag.obstacleBefore=before;
  if(interactiveCollides(interactivePoints,solver.diameter))interactiveDrag.lastValid=null;
}
$('obstacle-open').addEventListener('click',()=>{if(!$('obstacle-open').disabled)$('obstacle-file').click();});
$('obstacle-file').addEventListener('change',async()=>{
  const file=$('obstacle-file').files[0];$('obstacle-file').value='';if(!file)return;
  const id=++obstacleReadId;obstacleBusy=true;syncObstacleControls();
  try {
    if(!/\.(stp|step)$/i.test(file.name)||file.size>2097152)throw Error('Choose a STEP solid smaller than 2 MB');
    const response=await fetch('/api/obstacle-step',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:await file.text()})});
    const result=await response.json();if(!response.ok)throw Error(result.error||'Could not import STEP');
    if(id!==obstacleReadId)return;
    acceptInteractiveDrag();
    const before=obstacleData;
    const next={name:file.name,triangles:result.triangles,position:[0,0,0],rotation:[0,0,0]};
    FluixerObstacle.validate(next);setObstacle(next);obstacleEditing=false;
    settleObstacle(before);
  }catch(error){if(id===obstacleReadId)status(error.message,true);}
  finally{if(id===obstacleReadId){obstacleBusy=false;syncObstacleControls();}}
});
$('obstacle-clear').addEventListener('click',()=>{
  acceptInteractiveDrag();setObstacle(null);commitEditHistory();draw();
});
$('obstacle-edit').addEventListener('click',()=>{
  acceptInteractiveDrag();
  obstacleEditing=!obstacleEditing;interactiveTool=null;selectedInteractivePin=null;
  if(obstacleEditing){$('plane-tool').value='';syncPlaneTools();}
  syncInteractiveControls();draw();
});
function obstacleAxes(rect) {
  if(!obstacleEditing||!obstacleMesh||$('pipe-type').value!=='interactive')return [];
  const project=createProjector(rect.width,rect.height),point=obstacleMesh.center,origin=project(point);
  const size=65/viewScale(rect.width,rect.height);
  return [0,1,2].map(k=>{
    const direction=FluixerObstacle.rotation([0,1,2].map(i=>i===k?1:0),obstacleData.rotation);
    return {k,direction,size,origin,end:project(point.map((v,i)=>v+direction[i]*size))};
  });
}
function drawObstacle(rect) {
  obstacleHandles=[];
  if(!obstacleMesh||$('pipe-type').value!=='interactive')return;
  const project=createProjector(rect.width,rect.height);
  const triangles=obstacleMesh.triangles.map(t=>{
    const p=t.map(v=>project(obstacleMesh.world(v)));return {p,depth:p.reduce((sum,v)=>sum+v[2],0)/3};
  }).sort((a,b)=>b.depth-a.depth);
  ctx.save();ctx.lineWidth=.5;ctx.strokeStyle='rgba(90,96,100,.12)';ctx.fillStyle='rgba(150,158,165,.16)';
  for(const {p} of triangles){ctx.beginPath();ctx.moveTo(p[0][0],p[0][1]);ctx.lineTo(p[1][0],p[1][1]);ctx.lineTo(p[2][0],p[2][1]);ctx.closePath();ctx.fill();ctx.stroke();}
  for(const axis of ($('panel-pipe').hidden ? [] : obstacleAxes(rect))){
    const color=['#ae5947','#55815b','#47778e'][axis.k];
    ctx.strokeStyle=ctx.fillStyle=color;ctx.lineWidth=2;
    ctx.beginPath();ctx.moveTo(axis.origin[0],axis.origin[1]);ctx.lineTo(axis.end[0],axis.end[1]);ctx.stroke();
    const angle=Math.atan2(axis.end[1]-axis.origin[1],axis.end[0]-axis.origin[0]);
    ctx.beginPath();ctx.moveTo(axis.end[0],axis.end[1]);
    ctx.lineTo(axis.end[0]-13*Math.cos(angle-.4),axis.end[1]-13*Math.sin(angle-.4));
    ctx.lineTo(axis.end[0]-13*Math.cos(angle+.4),axis.end[1]-13*Math.sin(angle+.4));ctx.closePath();ctx.fill();
    ctx.fillText('XYZ'[axis.k],axis.end[0]+10,axis.end[1]);
    obstacleHandles.push({axis,mode:'move',x:axis.end[0],y:axis.end[1]});
    const center=obstacleMesh.center,u=objectAxis(obstacleData.rotation,(axis.k+1)%3),v=objectAxis(obstacleData.rotation,(axis.k+2)%3);
    const radius=axis.size*.48;
    const offset=direction=>project(center.map((x,k)=>x+radius*direction[k])).slice(0,2).map((x,k)=>x-axis.origin[k]);
    const rotateU=offset(u),rotateV=offset(v);
    ctx.lineWidth=1;ctx.beginPath();
    for(let j=0;j<=64;j++){
      const a=j*Math.PI/32;
      const p=project(center.map((x,k)=>x+radius*(u[k]*Math.cos(a)+v[k]*Math.sin(a))));
      if(j)ctx.lineTo(p[0],p[1]);else ctx.moveTo(p[0],p[1]);
      if(j<64)obstacleHandles.push({axis,mode:'rotate',x:p[0],y:p[1],origin:axis.origin.slice(0,2),angle:a,rotateU,rotateV});
    }
    ctx.stroke();
  }
  ctx.restore();
}
canvas.addEventListener('pointerdown',e=>{
  if($('panel-pipe').hidden||e.button!==0||!e.isPrimary||!obstacleEditing||!obstacleData||projectBusy||csvReading||exporting)return;
  const rect=canvas.getBoundingClientRect(),x=e.clientX-rect.left,y=e.clientY-rect.top;
  const hit=obstacleHandles.map(h=>({...h,distance:Math.hypot(x-h.x,y-h.y)}))
    .filter(h=>h.distance<12).sort((a,b)=>a.distance-b.distance)[0];
  if(!hit)return;
  e.preventDefault();e.stopImmediatePropagation();if(interactiveDrag)acceptInteractiveDrag();
  markInteractiveEditing();
  const dx=hit.axis.end[0]-hit.axis.origin[0],dy=hit.axis.end[1]-hit.axis.origin[1];
  obstacleDrag={...hit,dx,dy,sq:dx*dx+dy*dy,id:e.pointerId,x:e.clientX,y:e.clientY,
    lastX:x,lastY:y,turn:0,targetAngle:0,currentAngle:0,before:obstacleData,
    original:structuredClone(interactivePoints),target:obstacleData.position.slice(),
    solver:FluixerInteractive.create(interactivePoints,interactiveSolverOptions()),frame:null};
  obstacleDrag.frame=requestAnimationFrame(advanceObstacleDrag);
  canvas.setPointerCapture(e.pointerId);canvas.focus({preventScroll:true});
},true);
canvas.addEventListener('pointermove',e=>{
  const d=obstacleDrag;if(!d||d.id!==e.pointerId)return;
  if(!(e.buttons&1)){finishObstacleDrag(e);return;}
  e.preventDefault();e.stopImmediatePropagation();
  if(d.mode==='rotate') {
    const rect=canvas.getBoundingClientRect();
    d.targetAngle=rotationDragStep(d,e.clientX-rect.left,e.clientY-rect.top);
  }else if(d.sq>4){
    const amount=((e.clientX-d.x)*d.dx+(e.clientY-d.y)*d.dy)/d.sq*d.axis.size;
    const position=d.before.position.map((v,k)=>v+amount*d.axis.direction[k]);
    if(position.some(v=>Math.abs(v)>10000))return;
    d.target=position;
  }
},true);
function advanceObstacleDrag() {
  const d=obstacleDrag;if(!d)return;
  const before=obstacleData;
  let next,angle=d.currentAngle;
  if(d.mode==='rotate'){
    const difference=d.targetAngle-d.currentAngle;
    const cap=d.solver.diameter*.25/Math.max(obstacleMesh.radius,1)*180/Math.PI;
    angle+=Math.sign(difference)*Math.min(Math.abs(difference),cap);
    next={...before,rotation:localAxisRotation(d.before.rotation,d.axis.k,angle)};
  }else{
    const delta=d.target.map((v,k)=>v-before.position[k]),distance=Math.hypot(...delta);
    const factor=Math.min(1,d.solver.diameter*.25/(distance||1));
    next={...before,position:before.position.map((v,k)=>v+delta[k]*factor)};
  }
  const mesh=FluixerObstacle.create(next);
  if(!interactivePins.some(i=>mesh.contact(interactivePoints[i],d.solver.diameter/2+.06))) {
    obstacleData=next;obstacleMesh=mesh;d.currentAngle=angle;
  }
  d.solver.obstacle=obstacleMesh;
  interactivePoints=FluixerInteractive.step(d.solver,null,4);
  syncObstacleControls();requestViewDraw();
  d.frame=requestAnimationFrame(advanceObstacleDrag);
}
function cancelObstacleDrag() {
  if(obstacleDrag)finishObstacleDrag({pointerId:obstacleDrag.id,type:'pointercancel',preventDefault(){},stopImmediatePropagation(){}});
}
function finishObstacleDrag(e) {
  const d=obstacleDrag;if(!d||d.id!==e.pointerId)return;
  e.preventDefault();e.stopImmediatePropagation();obstacleDrag=null;cancelAnimationFrame(d.frame);
  if(canvas.hasPointerCapture(e.pointerId))canvas.releasePointerCapture(e.pointerId);
  if(e.type==='pointercancel'||e.type==='lostpointercapture'){
    interactivePoints=d.original;setObstacle(d.before);scheduleInteractivePreview();draw();return;
  }
  settleObstacle(d.before);
  if(interactiveDrag){interactiveDrag.original=d.original;interactiveDrag.lastValid=null;}

}
for(const type of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(type,finishObstacleDrag,true);

// INTERACTIVE_EDITOR_START
function defaultInteractivePoints() {
  return Array.from({ length: 33 }, (_, i) => [i * 2.5, 0, 37.5]);
}
function validateInteractivePoints(points) {
  if (!Array.isArray(points) || points.length < 3 || points.length > 129 ||
      points.some(p => !Array.isArray(p) || p.length !== 3 || p.some(v => !Number.isFinite(v) || Math.abs(v) > 10000)) ||
      points.some((p,i) => i && Math.hypot(...p.map((v,k) => v-points[i-1][k])) < .01) ||
      Math.hypot(...points[0].map((v,k) => v-points.at(-1)[k])) < .01)
    throw Error('Interactive curve must be open with distinct, finite points');
  return points;
}
function interactiveSamples(points) {
  const samples = [];
  for (let i=0; i<points.length-1; i++) {
    const a=points[i], b=points[i+1], prev=points[Math.max(0,i-1)], after=points[Math.min(points.length-1,i+2)];
    for (let j=0;j<8;j++) {
      const t=j/8;
      samples.push({u:i+t, point:a.map((v,k)=>{
        const m=i ? (b[k]-prev[k])/2 : b[k]-v;
        const n=i<points.length-2 ? (after[k]-v)/2 : b[k]-v;
        return v+t*(m+t*(3*(b[k]-v)-2*m-n+t*(2*(v-b[k])+m+n)));
      })});
    }
  }
  samples.push({u:points.length-1,point:points.at(-1)});
  return samples;
}
function drawInteractiveCurve(rect) {
  const projectPoint=createProjector(rect.width,rect.height);
  const samples=interactiveSamples(interactivePoints);
  ctx.save();ctx.globalAlpha=1;ctx.strokeStyle=uiColor('primary','#1C1C1C');ctx.lineWidth=3;
  ctx.beginPath();samples.forEach(({point},i)=>{const p=projectPoint(point);i?ctx.lineTo(p[0],p[1]):ctx.moveTo(p[0],p[1]);});ctx.stroke();
  ctx.restore();
  drawCurveEndpoints([{points:(pipeReverse?samples.slice().reverse():samples).map(sample=>sample.point)}],projectPoint);
}
function markInteractiveEditing() {
  clearTimeout(interactivePreviewTimer);interactivePreviewTimer=null;
  interactivePreviewDirty=true;
  ++requestId;previewQueued=false;
  setExportDisabled(true);syncAppControls();$('count').textContent='—';
}
function scheduleInteractivePreview() {
  clearTimeout(interactivePreviewTimer);
  interactivePreviewTimer=setTimeout(()=>{
    interactivePreviewTimer=null;
    if(interactiveDrag||obstacleDrag)return;
    loadDisplay();
  },700);
}
function acceptInteractiveDrag(schedule=true) {
  const d=interactiveDrag;if(!d)return;
  cancelAnimationFrame(d.frame);
  if(d.collision&&interactiveCollides(interactivePoints,d.diameter)) {
    interactivePoints=d.lastValid||d.original;
    if(d.obstacleBefore!==undefined&&!d.lastValid)setObstacle(d.obstacleBefore);
  }
  if(d.solver.spanEdit)interactiveTargetLength=FluixerInteractive.length(interactivePoints);
  interactiveDrag=null;
  if(d.id!==null&&canvas.hasPointerCapture(d.id))canvas.releasePointerCapture(d.id);
  syncInteractiveControls();commitEditHistory();
  if(schedule){scheduleInteractivePreview();draw();}
}
function cancelInteractiveDrag(schedule=true) {
  if (!interactiveDrag) return;
  const drag=interactiveDrag; cancelAnimationFrame(drag.frame); interactivePoints=drag.original; interactiveDrag=null;
  if(drag.obstacleBefore!==undefined)setObstacle(drag.obstacleBefore);
  interactiveTargetLength=drag.originalTarget??interactiveTargetLength;
  interactiveStiffness=drag.originalStiffness??interactiveStiffness;
  if(drag.id!==null&&canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id);
  syncInteractiveControls();draw();
  if(schedule&&interactivePreviewDirty)scheduleInteractivePreview();
}
for(const id of ['interactive-radius','interactive-radius-value']) $(id).addEventListener('input',()=>{
  const value=Number($(id).value);
  if(!Number.isFinite(value) || value<1 || value>50) return;
  $('interactive-radius').value=value;$('interactive-radius-value').value=value;
  syncSliderFill($('interactive-radius'));
});
syncSliderFill($('interactive-radius'));
function syncViewEditTools() {
  const pipeTab=!$('panel-pipe').hidden, patternTab=!$('panel-pattern').hidden;
  const interactive=pipeTab && $('pipe-type').value==='interactive';
  const spatial=patternTab && patternType()==='spatial-brush',brush=patternTab && patternType()==='brush';
  $('brush-mode-fields').hidden=$('pattern-type').value!=='brush';
  $('brush-view-tools').hidden=!brush;
  $('interactive-view-tools').hidden=!interactive;
  $('spatial-view-tools').hidden=!spatial;
  $('view-edit-tools').hidden=!interactive&&!spatial&&!brush;
}
function syncInteractiveControls() {
  syncObstacleControls();
  syncViewEditTools();
  const active=$('pipe-type').value==='interactive';
  if(!active)interactiveTool=null;
  if(!active || !interactivePins.includes(selectedInteractivePin))selectedInteractivePin=null;
  $('interactive-pin').hidden=!active;
  $('interactive-pin').disabled=projectBusy||csvReading||exporting;
  $('interactive-pin').ariaPressed=String(interactiveTool==='pin');
  $('interactive-tension').ariaPressed=String(interactiveTool==='tension');
  $('interactive-tension').disabled=projectBusy||csvReading||exporting;
  $('interactive-slack').ariaPressed=String(interactiveTool==='slack');
  $('interactive-slack').disabled=projectBusy||csvReading||exporting;
  for(const id of ['interactive-stiffness','interactive-stiffness-value'])$(id).value=Math.round(interactiveStiffness*100);
  syncSliderFill($('interactive-stiffness'));
  for(const id of ['interactive-length','interactive-length-value']) {
    $(id).min=Math.round(Math.min(interactiveTargetLength,FluixerInteractive.minimumLength(interactivePoints,interactivePins))*1000)/1000;
    $(id).value=Math.round(interactiveTargetLength*1000)/1000;
  }
  syncSliderFill($('interactive-length'));
}
function drawInteractivePins(rect) {
  if($('panel-pipe').hidden||$('pipe-type').value!=='interactive')return;
  const projectPoint=createProjector(rect.width,rect.height);
  ctx.save();ctx.globalAlpha=1;ctx.lineWidth=1.7;
  ctx.strokeStyle=uiColor('accent-text','#C2141C');ctx.fillStyle=uiColor('surface','#FFFFFF');
  for(const index of interactivePins) {
    const [x,y]=projectPoint(interactivePoints[index]);
    ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x,y-12);ctx.stroke();
    ctx.beginPath();ctx.arc(x,y-15,4,0,Math.PI*2);ctx.fill();ctx.stroke();
    ctx.beginPath();ctx.arc(x,y,2,0,Math.PI*2);ctx.stroke();
  }
  if(interactiveTool==='pin'&&selectedInteractivePin!==null) {
    for(const axis of interactivePinAxes(projectPoint,rect)) {
      const [x,y]=axis.end,[ox,oy]=axis.origin;
      ctx.strokeStyle=axis.color;ctx.fillStyle=axis.color;ctx.lineWidth=2;
      ctx.beginPath();ctx.moveTo(ox,oy);ctx.lineTo(x,y);ctx.stroke();
      const angle=Math.atan2(y-oy,x-ox);
      ctx.beginPath();ctx.moveTo(x,y);
      ctx.lineTo(x-9*Math.cos(angle-.4),y-9*Math.sin(angle-.4));
      ctx.lineTo(x-9*Math.cos(angle+.4),y-9*Math.sin(angle+.4));ctx.closePath();ctx.fill();
      ctx.font=canvasFont(11);ctx.fillText(axis.name,x+6,y-6);
    }
  }
  ctx.restore();
}
function interactivePinAxes(projectPoint,rect) {
  if(selectedInteractivePin===null||!interactivePins.includes(selectedInteractivePin))return [];
  const point=interactivePoints[selectedInteractivePin],origin=projectPoint(point),size=70/viewScale(rect.width,rect.height);
  return ['X','Y','Z'].map((name,k)=>{
    const end=projectPoint(point.map((v,j)=>v+(k===j?size:0)));
    return {name,k,origin,end,color:['#c54444','#488c58','#397ca8'][k],size};
  }).filter(a=>Math.hypot(a.end[0]-a.origin[0],a.end[1]-a.origin[1])>15);
}
function startInteractivePinMove(e,axis,projectPoint) {
  markInteractiveEditing();
  stopAnimation();animationProgress=1;canvas.focus({preventScroll:true});
  const index=selectedInteractivePin,original=structuredClone(interactivePoints);
  const options=interactiveSolverOptions(index);
  options.pins=interactivePins.filter(i=>i!==index);
  options.pinAxis={index,axis:axis.k};
  options.grabStep=2*axis.size/Math.hypot(axis.end[0]-axis.origin[0],axis.end[1]-axis.origin[1]);
  const solver=FluixerInteractive.create(interactivePoints,options);
  const dx=axis.end[0]-axis.origin[0],dy=axis.end[1]-axis.origin[1];
  interactiveDrag={id:e.pointerId,kind:'pin-move',x:e.clientX,y:e.clientY,original,
    originalTarget:interactiveTargetLength,solver,collision:true,diameter:options.diameter,
    project:projectPoint,mouse:original[index].slice(),axis:{...axis,dx,dy},
    settled:0,releaseSteps:0,lastValid:original};
  canvas.setPointerCapture(e.pointerId);draw();
  interactiveDrag.frame=requestAnimationFrame(advanceInteractive);
}
let interactiveLengthEdit=null;
for(const id of ['interactive-length','interactive-length-value']) {
  $(id).addEventListener('pointerdown',()=>{
    acceptInteractiveDrag();interactiveLengthEdit=id==='interactive-length'?structuredClone(interactivePoints):null;
  });
  $(id).addEventListener(id==='interactive-length'?'input':'change',()=>{
    const value=Number($(id).value);if(!Number.isFinite(value)||value<=0){syncInteractiveControls();return;}
    acceptInteractiveDrag();
    try {
      const next=FluixerInteractive.resize(interactiveLengthEdit||interactivePoints,value,interactivePins);
      validateInteractivePoints(next);
      if(interactiveCollides(next,Number($('pipe-diameter').value)))throw Error('The end extension meets the pipe or collision object. Move the end before extending it.');
      interactivePoints=next;interactiveTargetLength=FluixerInteractive.length(next);
      syncInteractiveControls();loadDisplay();
    }catch(error){syncInteractiveControls();status(error.message,true);}
  });
  $(id).addEventListener('change',()=>{interactiveLengthEdit=null;syncInteractiveControls();});
}
for(const tool of ['pin','tension','slack']) $('interactive-'+tool).addEventListener('click',()=>{
  acceptInteractiveDrag();obstacleEditing=false;selectSidebarTab('pipe');interactiveTool=interactiveTool===tool?null:tool;
  syncInteractiveControls();draw();
});
for(const id of ['plane-toggle','tool-gumball','tool-direction','plane-reset']) $(id).addEventListener('click',()=>{
  obstacleEditing=false;
  if(interactiveTool)interactiveTool=null;
  syncInteractiveControls();draw();
});
function startInteractiveSolve(solver,kind,originalStiffness=interactiveStiffness) {
  markInteractiveEditing();
  const rect=canvas.getBoundingClientRect();
  stopAnimation();animationProgress=1;
  interactiveDrag={id:null,kind,originalStiffness,original:structuredClone(interactivePoints),originalTarget:interactiveTargetLength,
    solver,collision:true,diameter:Number($('pipe-diameter').value),released:true,
    project:createProjector(rect.width,rect.height),settled:0,releaseSteps:0,
    lastValid:structuredClone(interactivePoints)};
  interactiveDrag.frame=requestAnimationFrame(advanceInteractive);draw();
}
function interactiveSolverOptions(u=0) {
  return {u,pins:interactivePins.slice(),target:interactiveTargetLength,stiffness:interactiveStiffness,
    collision:true,screenGrab:true,obstacle:obstacleMesh,diameter:Number($('pipe-diameter').value)};
}
for(const id of ['interactive-stiffness','interactive-stiffness-value']) {
  $(id).addEventListener(id==='interactive-stiffness'?'input':'change',()=>{
    const value=Number($(id).value);
    if(!Number.isFinite(value)||value<0||value>100){syncInteractiveControls();return;}
    if(interactiveDrag?.kind!=='relax')acceptInteractiveDrag();
    const originalStiffness=interactiveStiffness;
    interactiveStiffness=value/100;syncInteractiveControls();
    if(interactiveDrag){interactiveDrag.solver.stiffness=interactiveStiffness;interactiveDrag.releaseSteps=0;interactiveDrag.settled=0;}
    else startInteractiveSolve(FluixerInteractive.create(interactivePoints,interactiveSolverOptions()),'relax',originalStiffness);
  });
}

function editInteractivePin(x,y,best,projectPoint,remove=false) {
  if(!best)for(const end of [0,interactivePoints.length-1]) {
    const p=projectPoint(interactivePoints[end]);
    if(Math.hypot(x-p[0],y-p[1])<14)best={u:end};
  }
  const existing=interactivePins.findIndex(i=>{
    const p=projectPoint(interactivePoints[i]);
    return Math.hypot(x-p[0],y-p[1])<10||Math.hypot(x-p[0],y-p[1]+15)<10;
  });
  if(existing>=0) {
    if(remove){interactivePins.splice(existing,1);selectedInteractivePin=null;}
    else {selectedInteractivePin=interactivePins[existing];draw();return;}
  }
  else if(best) {
    // Pins attach to material particles. Endpoints have a larger magnetic target.
    let index=Math.round(best.u),nearest=14;
    for(const end of [0,interactivePoints.length-1]) {
      const p=projectPoint(interactivePoints[end]),distance=Math.hypot(x-p[0],y-p[1]);
      if(distance<nearest){index=end;nearest=distance;}
    }
    if(!interactivePins.includes(index))interactivePins.push(index);
    interactivePins.sort((a,b)=>a-b);selectedInteractivePin=index;
  }else return;
  syncInteractiveControls();commitEditHistory();loadDisplay();
}

canvas.addEventListener('pointerdown',e=>{
  if(e.button!==0 || !e.isPrimary || $('pipe-type').value!=='interactive' || $('panel-pipe').hidden ||
      projectBusy || csvReading || exporting || !display || (interactiveDrag&&!interactiveDrag.released)) return;
  if(interactiveDrag?.released)acceptInteractiveDrag();
  const rect=canvas.getBoundingClientRect(), projectPoint=createProjector(rect.width,rect.height);
  const x=e.clientX-rect.left,y=e.clientY-rect.top, samples=interactiveSamples(interactivePoints);
  if(interactiveTool==='pin'&&!e.altKey) {
    const axes=interactivePinAxes(projectPoint,rect);
    const hit=axes.map(axis=>{
      const dx=axis.end[0]-axis.origin[0],dy=axis.end[1]-axis.origin[1];
      const t=((x-axis.origin[0])*dx+(y-axis.origin[1])*dy)/(dx*dx+dy*dy);
      return {axis,t,distance:Math.hypot(x-axis.origin[0]-t*dx,y-axis.origin[1]-t*dy)};
    }).filter(h=>h.t>.25&&h.t<1.15&&h.distance<8).sort((a,b)=>a.distance-b.distance)[0];
    if(hit){e.preventDefault();e.stopImmediatePropagation();startInteractivePinMove(e,hit.axis,projectPoint);return;}
  }
  let best=null;
  for(let i=1;i<samples.length;i++) {
    const a=projectPoint(samples[i-1].point), b=projectPoint(samples[i].point),dx=b[0]-a[0],dy=b[1]-a[1],sq=dx*dx+dy*dy;
    const t=sq?Math.max(0,Math.min(1,((x-a[0])*dx+(y-a[1])*dy)/sq)):0;
    const distance=Math.hypot(x-a[0]-t*dx,y-a[1]-t*dy),depth=a[2]+t*(b[2]-a[2]);
    if(distance<Math.max(8,Math.min(40,Number($('interactive-radius').value)*viewScale(rect.width,rect.height))) && (!best || distance<best.distance-1 || (Math.abs(distance-best.distance)<=1 && depth<best.depth)))
      best={distance,depth,u:samples[i-1].u+t*(samples[i].u-samples[i-1].u)};
  }
  if(['tension','slack'].includes(interactiveTool)) {
    e.preventDefault();e.stopImmediatePropagation();canvas.focus({preventScroll:true});
    if(best)try {
      const solver=FluixerInteractive[interactiveTool==='slack'?'createSlack':'createTension'](interactivePoints,interactiveSolverOptions(best.u));
      FluixerInteractive.setSpanDuration(solver,0);
      startInteractiveSolve(solver,interactiveTool);
      interactiveDrag.id=e.pointerId;interactiveDrag.released=false;
      interactiveDrag.holdStart=performance.now();
      interactiveDrag.spanRate=48/viewScale(rect.width,rect.height); // 48 screen pixels of length per second.
      canvas.setPointerCapture(e.pointerId);
    }
    catch(error){status(error.message,true);}
    return;
  }
  if(interactiveTool==='pin') {
    e.preventDefault();e.stopImmediatePropagation();canvas.focus({preventScroll:true});
    editInteractivePin(x,y,best,projectPoint,e.altKey);return;
  }
  if(!best) return;
  markInteractiveEditing();
  e.preventDefault();e.stopImmediatePropagation();stopAnimation();animationProgress=1;
  canvas.focus({preventScroll:true});
  interactiveDrag={id:e.pointerId,x:e.clientX,y:e.clientY,original:structuredClone(interactivePoints),
    u:best.u,pins:interactivePins.slice(),stiffness:interactiveStiffness,originalTarget:interactiveTargetLength,
    target:interactiveTargetLength,
    collision:true,diameter:Number($('pipe-diameter').value),
    basis:cameraBasis(),scale:viewScale(rect.width,rect.height),project:projectPoint};
  const d=interactiveDrag;
  d.screenGrab=true; // RAF sets a time-based screen-space travel budget.
  d.grabStep=9/d.scale;
  d.obstacle=obstacleMesh;
  d.solver=FluixerInteractive.create(interactivePoints,d);
  d.mouse=d.solver.anchor.slice();d.settled=0;d.releaseSteps=0;
  if(d.solver.taut) status('The pinned section has no slack. Remove a pin to bend it.',true);
  canvas.setPointerCapture(e.pointerId);draw();
  d.frame=requestAnimationFrame(advanceInteractive);
},true);
canvas.addEventListener('pointermove',e=>{
  const d=interactiveDrag;if(!d || d.id!==e.pointerId || d.released)return;
  if(!(e.buttons&1)){finishInteractiveDrag(e);return;}
  e.preventDefault();e.stopImmediatePropagation();
  if(d.solver.spanEdit)return;
  if(d.kind==='pin-move') {
    const a=d.axis,amount=((e.clientX-d.x)*a.dx+(e.clientY-d.y)*a.dy)/(a.dx*a.dx+a.dy*a.dy)*a.size;
    d.mouse=d.solver.anchor.map((v,k)=>v+(k===a.k?amount:0));return;
  }
  const dx=(e.clientX-d.x)/d.scale,dy=(e.clientY-d.y)/d.scale;
  const delta=d.basis.right.map((v,k)=>dx*v-dy*d.basis.up[k]);
  d.mouse=d.solver.anchor.map((v,k)=>v+delta[k]);
},true);
function advanceInteractive(time=performance.now()) {
  const d=interactiveDrag;if(!d)return;
  try {
    const start=performance.now();
    const elapsed=Math.max(0,Math.min(.05,(time-(d.lastFrameTime??time-1000/60))/1000));
    d.lastFrameTime=time;
    const grabbing=!d.released&&!d.solver.spanEdit;
    if(grabbing) {
      const worldPerPixel=d.kind==='pin-move'
        ? d.axis.size/Math.hypot(d.axis.dx,d.axis.dy) : 1/d.scale;
      d.solver.grabStep=540*elapsed*worldPerPixel;
    }
    if(d.solver.spanEdit){
      d.solver.spanStep=d.spanRate*elapsed/3;
      if(!d.released)FluixerInteractive.setSpanDuration(d.solver,(start-d.holdStart)/1000,d.spanRate);
    }
    // Physics continues while the pointer is stationary and after release.
    // Bound the work per paint; pointer events only update the grab target.
    for(let substep=0;substep<(grabbing?1:3);substep++) {
      interactivePoints=FluixerInteractive.step(d.solver,d.released&&d.kind!=='pin-move'?null:d.mouse);
      if(d.released){
        d.releaseSteps++;
        const ramp=d.solver.spanEdit;
        d.settled=d.solver.speed<.001&&(!ramp||Math.abs(ramp.target-ramp.desired)<1e-6)?d.settled+1:0;
      }
      if(performance.now()-start>10)break;
    }
    validateInteractivePoints(interactivePoints);
    if(d.solver.spanEdit){interactiveTargetLength=FluixerInteractive.length(interactivePoints);syncInteractiveControls();}
    if(!d.collision || !interactiveCollides(interactivePoints,d.diameter))
      d.lastValid=structuredClone(interactivePoints);
    if(d.released && (d.settled>=4 || d.releaseSteps>=180)) {
      if(d.collision && interactiveCollides(interactivePoints,d.diameter)) {
        interactivePoints=d.lastValid || d.original;
        if(d.obstacleBefore!==undefined&&!d.lastValid)setObstacle(d.obstacleBefore);
        status('The constraints could not settle. The last valid curve was retained.',true);
      }
      if(d.solver.spanEdit)interactiveTargetLength=FluixerInteractive.length(interactivePoints);
      acceptInteractiveDrag();return;
    }
    requestViewDraw();d.frame=requestAnimationFrame(advanceInteractive);
  } catch(error) {cancelInteractiveDrag();status(error.message,true);}
}
function finishInteractiveDrag(e) {
  if(!interactiveDrag || e.pointerId!==interactiveDrag.id)return;
  const d=interactiveDrag;
  if(d.released)return; // Releasing capture after pointerup is not cancellation.
  e.preventDefault();e.stopImmediatePropagation();
  if(e.type==='pointercancel' || e.type==='lostpointercapture') {cancelInteractiveDrag();return;}
  if(d.solver.spanEdit)FluixerInteractive.setSpanDuration(d.solver,(performance.now()-d.holdStart)/1000,d.spanRate);
  d.released=true;
  if(canvas.hasPointerCapture(d.id))canvas.releasePointerCapture(d.id);
}
for(const name of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(name,finishInteractiveDrag,true);
window.addEventListener('blur',()=>acceptInteractiveDrag());
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&obstacleDrag){e.preventDefault();cancelObstacleDrag();return;}if(e.key==='Escape' && interactiveDrag){e.preventDefault();cancelInteractiveDrag();}});
// INTERACTIVE_EDITOR_END

let dragging = null;
function endDrag(e) {
  if (!dragging || (e && e.pointerId !== dragging.id)) return;
  const id = dragging.id;
  dragging = null;
  if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
}
canvas.addEventListener('pointerdown', (e) => {
  if ((interactiveDrag&&!interactiveDrag.released) || dragging || !e.isPrimary || e.button !== 2) return;
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  dragging = { id: e.pointerId, x: e.clientX, y: e.clientY };
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging || e.pointerId !== dragging.id) return;
  if (!(e.buttons & 2) || !canvas.hasPointerCapture(e.pointerId)) {
    endDrag(e);
    return;
  }
  const dx = e.clientX - dragging.x,
    dy = e.clientY - dragging.y;
  if (e.shiftKey && !e.ctrlKey) {
    panX += dx;
    panY += dy;
  } else if (e.ctrlKey && !e.shiftKey) {
    zoom = Math.max(0.1, Math.min(10, zoom * Math.exp(-dy * 0.01)));
  } else {
    yaw += dx * 0.008;
    pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch + dy * 0.008));
  }
  dragging.x = e.clientX;
  dragging.y = e.clientY;
  requestViewDraw();
});
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'])
  canvas.addEventListener(name, endDrag);
window.addEventListener('blur', () => endDrag());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) endDrag();
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (interactiveDrag&&!interactiveDrag.released) return;
    const rect = canvas.getBoundingClientRect(), previousZoom = zoom;
    const cursorX = e.clientX - rect.left - rect.width / 2;
    const cursorY = e.clientY - rect.top - rect.height / 2;
    zoom = Math.max(
      0.1,
      Math.min(
        10,
        zoom * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 500 : 1) * 0.001),
      ),
    );
    // Keep the world point under the cursor fixed, including at zoom limits.
    const ratio = zoom / previousZoom;
    panX = cursorX - (cursorX - panX) * ratio;
    panY = cursorY - (cursorY - panY) * ratio;
    requestViewDraw();
  },
  { passive: false },
);
canvas.addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0,
    dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
  if (e.shiftKey) {
    panX += dx * 20;
    panY += dy * 20;
  } else {
    yaw += dx * 0.1;
    pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch + dy * 0.1));
  }
  requestViewDraw();
});
new ResizeObserver(requestViewDraw).observe(canvas);
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

async function requestOutputCsv(compensated) {
  if(interactivePreviewDirty)throw Error('Wait for the updated curve preview before output');
    const data = {
      cylinder: display.cylinder || DEFAULT_PIPE,
      compensation: compensated ? selectedCurve() : uncompensatedPreviewCurve(),
      pattern: display.pattern_config || { type: 'captured-s' },
      ...selectedMachine(),
    };
    const response = await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!response.ok) {
      const error = await response.json();
      throw Error(error.error || 'Export failed');
    }
    return { response, data };
}

$('export-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!display || previewMode()!=='pattern' || exporting || previewLoading) return;
  const compensated = event.submitter?.id !== 'export-original';
  exporting = true;
  setExportDisabled(true);
  try {
    $('export-status').textContent = 'Generating CSV…';
    const { response, data } = await requestOutputCsv(compensated);
    downloadBlob(await response.blob(), `fluixer_${compensated ? 'compensated' : 'original'}_${data.unit}.csv`);
    $('export-status').textContent =
      `Generated ${response.headers.get('X-Row-Count')} rows. Browser download requested (${data.unit}).`;
  } catch (error) {
    $('export-status').textContent = 'Export failed: ' + error.message;
  } finally {
    exporting = false;
    setExportDisabled(!display || previewLoading);
    startCalibPreview();
  }
});
const PROJECT_FORMAT = 'fluixer-project',
  PROJECT_SCHEMA_VERSION = 11;

function projectPatternPayload(pattern) {
  // A saved empty input retains its UI type; the solver only needs an empty region.
  return pattern.source === null ? { type: 'empty' } : pattern;
}

function validateProject(value) {
  const keys = (object, names) => {
    if (
      !object ||
      typeof object !== 'object' ||
      Array.isArray(object) ||
      Object.keys(object).sort().join('|') !== names.slice().sort().join('|')
    )
      throw Error('Project fields are incomplete or unsupported');
  };
  if (value?.format !== PROJECT_FORMAT || value?.schema_version !== PROJECT_SCHEMA_VERSION)
    throw Error('Unsupported project format or version. Only schema 11 is supported');
  keys(value, ['format', 'schema_version', 'pattern', 'compensation', 'cylinder', 'machine', 'view', ...(Object.hasOwn(value,'obstacle')?['obstacle']:[])]);
  FluixerObstacle.validate(value.obstacle ?? null);
  validateCurve(value.compensation);
  const pipe = validatePipe(value.cylinder);
  keys(pipe, [
    ...pipeNames, 'type', 'placement', 'initial_placement', 'reverse',
    ...(Object.hasOwn(pipe, 'center') ? ['center'] : []),
    ...(pipe.type === 'custom-step' ? ['source'] : []),
    ...(pipe.type === 'interactive' ? ['points', 'target_length', 'pins', 'stiffness'] : []),
  ]);
  if (!['cylinder', 's-curve', 'hilbert', 'custom-step', 'interactive'].includes(pipe.type))
    throw Error('Invalid project pipe type');
  const vector = (v, length, min, max) =>
    Array.isArray(v) && v.length === length &&
    v.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max);
  for (const name of ['placement', 'initial_placement']) {
    const p = pipe[name];
    keys(p, ['position', 'rotation', 'scale', 'direction', 'depth', 'size']);
    if (!vector(p.position, 3, -10000, 10000) ||
        !vector(p.rotation, 3, -10000, 10000) ||
        !vector(p.scale, 3, 0.01, 100) ||
        !vector(p.direction, 3, -Number.MAX_VALUE, Number.MAX_VALUE) ||
        !Number.isFinite(Math.hypot(...p.direction)) || Math.hypot(...p.direction) < 1e-8 ||
        !vector(p.size, 2, Number.MIN_VALUE, 10000) ||
        !Number.isFinite(p.depth) || p.depth <= 0 || p.depth > 10000)
      throw Error('Invalid project projection parameters');
    const normal = rotatePlane([0, 1, 0], p.rotation);
    if (Math.abs(dot(normal, p.direction) / Math.hypot(...p.direction)) < 0.02)
      throw Error('Projection direction is nearly parallel to the pattern plane');
  }
  const pattern = value.pattern;
  switch (pattern?.type) {
    case 'captured-s':
      keys(pattern, ['type']);
      break;
    case 'step':
    case 'image':
      if (pattern.source === null) keys(pattern, ['type', 'source']);
      else if (pattern.type === 'step') validateStepPattern(pattern, pipe);
      else validateImagePattern(pattern, pipe);
      break;
    case 'brush':
      validateBrushPattern(pattern, pipe);
      break;
    case 'spatial-brush':
      validateSpatialPattern(pattern);
      break;
    default:
      throw Error('Invalid project pattern type');
  }
  keys(value.machine, ['speed', 'k_gas', 'k_liquid', 'unit', 'pre_add', 'length_per_100_steps']);
  if (!Number.isFinite(value.machine.length_per_100_steps) || value.machine.length_per_100_steps <= 0)
    throw Error('100 Steps Length must be a positive number in mm');
  if (!Number.isFinite(value.machine.pre_add) || value.machine.pre_add < 0 || value.machine.pre_add > 10000)
    throw Error('Pre-Add must be between 0 and 10000 mm');
  for (const key of ['speed', 'k_gas', 'k_liquid']) {
    if (!Number.isSafeInteger(value.machine[key]) || value.machine[key] < 0)
      throw Error('Project speed and k parameters must be nonnegative integers');
  }
  if (!['steps', 'segments'].includes(value.machine.unit))
    throw Error('Invalid project output unit');
  keys(value.view, ['yaw', 'pitch', 'zoom', 'pan_x', 'pan_y', 'render', 'plane_visible']);
  if (typeof value.view.plane_visible !== 'boolean')
    throw Error('Invalid pattern plane visibility setting');
  const render = value.view.render;
  keys(render, ['mode', 'inner']);
  if (!['lines', 'shaded', 'print'].includes(render.mode) ||
      !Number.isFinite(render.inner) || render.inner <= 0 || render.inner >= pipe.diameter)
    throw Error('Invalid inner or outer pipe diameter');
  const ranges = {
    yaw: [-Math.PI, Math.PI], pitch: [-Math.PI / 2, Math.PI / 2], zoom: [0.1, 10],
    pan_x: [-1e6, 1e6], pan_y: [-1e6, 1e6],
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    const n = value.view[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)
      throw Error('Invalid project camera parameter: ' + key);
  }
  return JSON.parse(JSON.stringify(value));
}

function currentProject() {
  const rect = canvas.getBoundingClientRect();
  const shape = display.pattern_config;
  const pipe = display.cylinder;
  return validateProject({
    format: PROJECT_FORMAT,
    schema_version: PROJECT_SCHEMA_VERSION,
    obstacle: obstacleData,
    pattern: shape.type === 'empty' ? { type: patternType(), source: null } : shape,
    compensation: selectedCurve(),
    cylinder: {
      ...pipe,
      type: pipe.type || 'cylinder',
    },
    machine: selectedMachine(),
    view: {
      plane_visible: planeVisible,
      render: { mode: renderMode, inner: innerDiameter },
      yaw: Math.atan2(Math.sin(yaw), Math.cos(yaw)),
      pitch, zoom,
      pan_x: panX / rect.width,
      pan_y: panY / rect.height,
    },
  });
}

function restoreProject(project, data) {
  // Commit only after both project validation and geometry calculation succeed.
  const pattern = projectPatternPayload(project.pattern);
  if (pattern.type === 'empty' && data.pattern_config?.type !== 'empty')
    throw Error('Empty pattern result mismatch');
  if (pattern.type === 'image' && !sameImage(project.pattern, data.pattern_config))
    throw Error('Image result mismatch');
  if (pattern.type === 'brush' && !sameBrush(project.pattern, data.pattern_config))
    throw Error('Brush result mismatch');
  if (pattern.type === 'step' && !sameStep(project.pattern, data.pattern_config))
    throw Error('STEP result mismatch');
  if (!sameCurve(previewCurveFor(project.compensation, project.cylinder), data.compensation))
    throw Error('Compensation parameter response mismatch');
  if (!samePipe(project.cylinder, data.cylinder || DEFAULT_PIPE))
    throw Error('Pipe parameter response mismatch');
  if (
    project.pattern?.type === 'spatial-brush' &&
    JSON.stringify(project.pattern) !== JSON.stringify(data.pattern_config)
  )
    throw Error('Spatial brush result mismatch');
  if (importedCsv || csvReading) clearCsvPreview();
  setObstacle(project.obstacle ?? null);
  setPipe(project.cylinder);
  setCurve(project.compensation);
  endDrag();
  display = data;
  resetAnimation();
  const shape = project.pattern;
  $('pattern-type').value = shape.type==='spatial-brush'?'brush':shape.type;
  $('brush-mode').value=shape.type==='spatial-brush'?'3d':'2d';
  syncBrushMode(shape.type==='brush');
  syncPatternFields();
  if (shape.type === 'spatial-brush') {
    spatialWindows = shape.windows.map((w) => w.slice());

  }
  pipeAvailability();
  if (shape.type === 'image') {
    imageReadId++;
    imageProcessId++;
    imageRaster = null;
    imagePhoto = null;
    imagePhotoPending = null;
    imagePhotoSource = null;
    imageActive = shape.source === null ? null : shape;
    paintImage();
  }
  if (shape.type === 'brush') restoreBrush(shape);
  if (shape.type === 'step') {
    stepActive = shape.source === null ? null : shape;
    stepDraft = null;
    stepPlacement = stepActive
      ? Object.fromEntries(['width', 'height', 'x', 'z'].map((n) => [n, shape[n]]))
      : null;
    $('step-status').textContent = stepActive ? 'Project STEP validated and restored.' : '';
    $('step-apply').disabled = true;
  }
  setPreAdd(project.machine.pre_add);
  $('length-per-100-steps').value = project.machine.length_per_100_steps;
  $('speed').value = project.machine.speed;
  $('k-gas').value = project.machine.k_gas;
  $('k-liquid').value = project.machine.k_liquid;
  $('unit').value = project.machine.unit;
  const rect = canvas.getBoundingClientRect();
  planeVisible = patternType()==='brush'||project.view.plane_visible;
  syncPlaneTools();
  yaw = project.view.yaw;
  pitch = project.view.pitch;
  zoom = project.view.zoom;
  renderMode = project.view.render.mode;
  innerDiameter = project.view.render.inner;
  syncRenderControls();
  panX = project.view.pan_x * rect.width;
  panY = project.view.pan_y * rect.height;
  $('total').textContent = data.path_length.toFixed(2) + ' mm';
  syncCurrentOutput();
  $('count').textContent = data.segments.length;
  $('export-status').textContent = '';
  status('');
  draw();
}
const projectMenu=$('project-menu');
document.addEventListener('pointerdown',event=>{
  if(projectMenu.open&&!projectMenu.contains(event.target))projectMenu.open=false;
});
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&projectMenu.open){
    projectMenu.open=false;$('project-menu-toggle').focus();event.preventDefault();
  }
});
$('project-save').addEventListener('click', () => {
  if (importedCsv) return;
  if (!display || projectBusy || previewLoading) return;
  try {
    if (!$('export-form').reportValidity()) return;
    const project = currentProject(),
      blob = new Blob([JSON.stringify(project, null, 2) + '\n'], { type: 'application/json' });
    downloadBlob(blob, 'Fluixer-project.fluixer');
    $('project-status').textContent = 'Project saved';
  } catch (error) {
    $('project-status').textContent = 'Save failed: ' + error.message;
  }
});
$('project-open').addEventListener('click', () => {
  if (!projectBusy && !exporting) $('project-file').click();
});
$('project-file').addEventListener('change', async () => {
  const file = $('project-file').files[0];
  $('project-file').value = '';
  if (!file || projectBusy || exporting) return;
  stopAnimation();
  finishBrush(true, true);
  finishCurveDrag(null, true, true);
  projectBusy = true;
  ++stepReadId;
  stepBusy = false;
  syncAppControls();
  const previousDisplay = display;
  ++requestId;
  endDrag();
  const controls = [
    'image-open',
    'image-mode',
    'image-threshold',
    'image-invert',
    'image-clear',
    'pipe-type',
    'pipe-reverse',
    ...brushControls,
    ...stepControlIds,
    ...pipeNames.flatMap((n) => ['pipe-' + n, 'pipe-slider-' + n]),
    'pipe-reset',
    ...curveIds,
    'curve-reset',
    'project-open',
    'project-save',
    'export',
    'export-original',
    'pre-add',
    'length-per-100-steps',
    'speed',
    'k-gas',
    'k-liquid',
    'unit',
    'pattern-type', 'brush-mode',
  ];
  for (const id of controls) $(id).disabled = true;
  $('project-status').textContent = 'Opening project…';
  try {
    if (file.size > 4194304) throw Error('Project file exceeds the 4 MB limit');
    const project = validateProject(
      JSON.parse((await file.text()).replace(/^\uFEFF/, '')),
    );
    let parsedStep = null;
    if (project.pattern.type === 'step' && project.pattern.source !== null) {
      const check = await fetch('/api/step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: project.pattern.source }),
      });
      parsedStep = await check.json();
      if (!check.ok) throw Error(parsedStep.error || 'STEP validation failed');
    }
    const response = await fetchDisplay(
        projectPatternPayload(project.pattern),
        project.cylinder,
        previewCurveFor(project.compensation, project.cylinder),
      ),
      data = await response.json();
    if (!response.ok) throw Error(data.error || 'Project calculation failed');
    restoreProject(project, data);
    editHistory?.reset();
    if (parsedStep) {
      stepDraft = { source: project.pattern.source, parsed: parsedStep };
      drawStepDraft();
    }
    $('project-status').textContent = 'Opened: ' + file.name;
  } catch (error) {
    display = previousDisplay;
    $('project-status').textContent =
      'Open failed; previous configuration retained: ' + error.message;
  } finally {
    projectBusy = false;
    for (const id of controls) $(id).disabled = false;
    syncAppControls();
    pipeAvailability();
    paintBrush();
    $('step-apply').disabled = !stepDraft;
    setExportDisabled(!display || exporting);
    $('project-save').disabled = !display;
    startCalibPreview();
  }
});

function rotatePlane(p, r) {
  let [x, y, z] = p;
  r.forEach((a, i) => {
    const c = Math.cos((a * Math.PI) / 180),
      s = Math.sin((a * Math.PI) / 180);
    if (i === 0) [y, z] = [y * c - z * s, y * s + z * c];
    else if (i === 1) [x, z] = [x * c + z * s, -x * s + z * c];
    else [x, y] = [x * c - y * s, x * s + y * c];
  });
  return [x, y, z];
}
function followPlaneDirection(direction, oldRotation, newRotation) {
  const axes = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ].map((axis) => rotatePlane(axis, oldRotation));
  const local = axes.map((axis) => dot(direction, axis));
  const next = rotatePlane(local, newRotation),
    length = Math.hypot(...next);
  return next.map((v) => v / length);
}
function planePoint(x, z) {
  const c = patternFrame(display.cylinder),
    p = placement || display.cylinder?.placement;
  return rotatePlane(
    [(x - c.radius) * p.scale[0], 0, (z - c.height / 2) * p.scale[2]],
    p.rotation,
  ).map((v, i) => v + p.position[i]);
}
function clonePlane(p) {
  return JSON.parse(JSON.stringify(p));
}
function defaultPlacement(c = selectedPipe(), bounds = null) {
  const planar = c.type && c.type !== 'cylinder' && c.type !== 'custom-step';
  const center =
    c.center ||
    (bounds
      ? bounds[0].map((v, i) => (v + bounds[1][i]) / 2)
      : [c.radius, planar ? 0 : c.radius, c.height / 2]);
  const front = bounds ? bounds[0][1] : planar ? center[1] : center[1] - c.radius - c.diameter / 2;
  const y = front - 20;
  return {
    size: [2 * c.radius, c.height],
    position: [center[0], y, center[2]],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    direction: [0, 1, 0],
    depth: Math.min(10000, center[1] - y + (planar ? 0.001 : 0)),
  };
}
function rotationDragStep(h, x, y) {
  const u = h.rotateU,
    v = h.rotateV,
    det = u[0] * v[1] - u[1] * v[0];
  let delta = 0;
  if (Math.abs(det) > 0.04 * Math.hypot(...u) * Math.hypot(...v)) {
    const angle = (px, py) => {
      const dx = px - h.origin[0],
        dy = py - h.origin[1];
      return Math.atan2((u[0] * dy - u[1] * dx) / det, (dx * v[1] - dy * v[0]) / det);
    };
    if (
      Math.hypot(x - h.origin[0], y - h.origin[1]) > 3 &&
      Math.hypot(h.lastX - h.origin[0], h.lastY - h.origin[1]) > 3
    ) {
      const d = angle(x, y) - angle(h.lastX, h.lastY);
      delta = Math.atan2(Math.sin(d), Math.cos(d));
    }
  } else {
    // Edge-on rings have no invertible screen ellipse. Use the picked side's tangent.
    const tx = -u[0] * Math.sin(h.angle) + v[0] * Math.cos(h.angle),
      ty = -u[1] * Math.sin(h.angle) + v[1] * Math.cos(h.angle),
      n = tx * tx + ty * ty;
    if (n > 4) delta = ((x - h.lastX) * tx + (y - h.lastY) * ty) / n;
  }
  h.lastX = x;
  h.lastY = y;
  h.turn = (h.turn || 0) + delta;
  return (h.turn * 180) / Math.PI;
}
function localAxisRotation(rotation, axis, degrees) {
  const delta = [0, 0, 0];
  delta[axis] = degrees;
  const c = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ].map((v) => rotatePlane(rotatePlane(v, delta), rotation));
  const y = Math.asin(Math.max(-1, Math.min(1, -c[0][2]))),
    regular = Math.abs(Math.cos(y)) > 1e-7;
  return [
    ((regular ? Math.atan2(c[1][2], c[2][2]) : Math.atan2(-c[2][1], c[1][1])) * 180) / Math.PI,
    (y * 180) / Math.PI,
    ((regular ? Math.atan2(c[0][1], c[0][0]) : 0) * 180) / Math.PI,
  ];
}
function objectAxis(rotation, axis) {
  return rotatePlane(
    [0, 1, 2].map((i) => (i === axis ? 1 : 0)),
    rotation,
  );
}
function depthFromDrag(depth, dx, dy, unit, travel, maxDepth) {
  if (travel < 1e-6) return depth;
  return Math.max(
    0.01,
    Math.min(
      10000,
      Math.min(maxDepth, depth + ((dx * unit[0] + dy * unit[1]) / travel) * maxDepth),
    ),
  );
}
function projectionArrowGeometry(p, screen) {
  const origin = screen(p.position),
    depth = p.depth || 160,
    n = Math.hypot(...p.direction);
  const end = screen(p.position.map((v, i) => v + (p.direction[i] / n) * depth)).slice(0, 2);
  const dx = end[0] - origin[0],
    dy = end[1] - origin[1],
    length = Math.hypot(dx, dy),
    unit = length > 1e-9 ? [dx / length, dy / length] : [0, -1];
  // The handle sits at 65% of the real arrow; its screen size stays constant.
  const knob = [origin[0] + dx * 0.65, origin[1] + dy * 0.65],
    maxDepth = 10000;
  return { end, unit, knob, maxDepth, travel: (length / depth) * 0.65 * maxDepth };
}
function activePlanePlacement() {
  return placement;
}
function drawPlane(rect) {
  if (patternType() === 'spatial-brush') {
    planeHandles = [];
    return;
  }
  const placement = activePlanePlacement() || display?.cylinder?.placement;
  syncPlaneTools();
  planeHandles = [];
  if (!placement || !planeVisible || !display) return;
  const c = patternFrame(display.cylinder),
    screen = createProjector(rect.width, rect.height),
    corners = [
      [0, 0],
      [2 * c.radius, 0],
      [2 * c.radius, c.height],
      [0, c.height],
    ].map((p) => screen(planePoint(...p)));
  ctx.save();
  ctx.fillStyle = uiColor('secondary', '#585A5A');
  ctx.globalAlpha = 0.08;
  ctx.beginPath();
  corners.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha = 0.65;
  ctx.strokeStyle = uiColor('secondary', '#585A5A');
  ctx.stroke();
  ctx.lineWidth = 1;
  ctx.strokeStyle = uiColor('accent-text', '#C2141C');
  for (const [x, z, a, b] of patternType()==='brush'?[]:(display.plane || [])) {
    const p = screen(planePoint(x, z)),
      q = screen(planePoint(a, b));
    ctx.beginPath();
    ctx.moveTo(p[0], p[1]);
    ctx.lineTo(q[0], q[1]);
    ctx.stroke();
  }
  if(patternType()==='brush') {
    const m=brushPlaneMapping();
    if(m){ctx.save();ctx.transform(m.ax,m.ay,m.bx,m.by,m.o[0],m.o[1]);ctx.imageSmoothingEnabled=false;ctx.drawImage(brushCanvas,0,0);ctx.restore();}
  }
  if(!$('plane-tool').value||(patternType()==='brush'&&brushErase!==null)){ctx.restore();return;}
  ctx.globalAlpha = 1;
  const origin = screen(placement.position),
    length = modelFrame().extent * 0.25,
    colors = ['#ae5947', '#55815b', '#47778e'];
  const mode = $('plane-tool').value;
  function handle(end, axis, kind, color) {
    ctx.fillStyle = color;
    const x = end[0],
      y = end[1];
    if (kind === 'scale') {
      ctx.fillRect(x - 5, y - 5, 10, 10);
    } else {
      const a = Math.atan2(y - origin[1], x - origin[0]);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - 13 * Math.cos(a - 0.4), y - 13 * Math.sin(a - 0.4));
      ctx.lineTo(x - 13 * Math.cos(a + 0.4), y - 13 * Math.sin(a + 0.4));
      ctx.closePath();
      ctx.fill();
    }
    planeHandles.push({ x, y, axis, origin: origin.slice(0, 2), mode: kind });
  }
  if (mode === 'direction') {
    const { end, unit, knob, travel, maxDepth } = projectionArrowGeometry(placement, screen),
      depth = placement.depth || 160;
    ctx.strokeStyle = uiColor('accent-text', '#C2141C');
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(...origin.slice(0, 2));
    ctx.lineTo(...end);
    ctx.stroke();
    handle(end, 0, 'direction', ctx.strokeStyle);
    ctx.save();
    ctx.translate(...knob);
    ctx.rotate(Math.atan2(unit[1], unit[0]));
    ctx.fillStyle = uiColor('surface', '#FFFFFF');
    ctx.fillRect(-5, -9, 10, 18);
    ctx.strokeRect(-5, -9, 10, 18);
    ctx.restore();
    ctx.fillStyle = uiColor('primary', '#1C1C1C');
    ctx.fillText(depth.toFixed(1) + ' mm', knob[0] - unit[1] * 18, knob[1] + unit[0] * 18);
    planeHandles.push({
      x: knob[0],
      y: knob[1],
      axis: 0,
      origin: origin.slice(0, 2),
      mode: 'depth',
      unit,
      travel,
      maxDepth,
    });
  } else
    for (let i = 0; i < 3; i++) {
      const axis = objectAxis(placement.rotation, i),
        u = objectAxis(placement.rotation, (i + 1) % 3),
        v = objectAxis(placement.rotation, (i + 2) % 3);
      const offset = (axis, d) => placement.position.map((x, j) => x + axis[j] * d);
      const end = screen(offset(axis, length));
      ctx.strokeStyle = colors[i];
      ctx.beginPath();
      ctx.moveTo(...origin.slice(0, 2));
      ctx.lineTo(...end.slice(0, 2));
      ctx.stroke();
      handle(end, i, 'move', colors[i]);
      ctx.fillText('XYZ'[i], end[0] + 10, end[1]);
      // The pattern lies in local XZ; local Y is its normal and has no scale handle.
      if (i !== 1) handle(screen(offset(axis, length * 0.7)), i, 'scale', colors[i]);
      const rotateU = screen(offset(u, length * 0.48))
          .slice(0, 2)
          .map((v, j) => v - origin[j]),
        rotateV = screen(offset(v, length * 0.48))
          .slice(0, 2)
          .map((v, j) => v - origin[j]);
      ctx.beginPath();
      for (let k = 0; k <= 64; k++) {
        const angle = (k / 64) * Math.PI * 2,
          q = placement.position.map(
            (x, j) => x + length * 0.48 * (u[j] * Math.cos(angle) + v[j] * Math.sin(angle)),
          );
        const pt = screen(q);
        if (k) ctx.lineTo(pt[0], pt[1]);
        else ctx.moveTo(pt[0], pt[1]);
        if (k < 64)
          planeHandles.push({
            x: pt[0],
            y: pt[1],
            axis: i,
            origin: origin.slice(0, 2),
            mode: 'rotate',
            angle,
            rotateU,
            rotateV,
          });
      }
      ctx.stroke();
    }
  const depth = placement.depth;
  if (depth) {
    const n = Math.hypot(...placement.direction),
      offset = placement.direction.map((x) => (x / n) * depth),
      far = [
        [0, 0],
        [2 * c.radius, 0],
        [2 * c.radius, c.height],
        [0, c.height],
      ].map((p) => screen(planePoint(...p).map((v, i) => v + offset[i])));
    ctx.globalAlpha = 0.3;
    ctx.strokeStyle = uiColor('secondary', '#585A5A');
    ctx.beginPath();
    far.forEach((p, i) => {
      ctx.moveTo(...corners[i].slice(0, 2));
      ctx.lineTo(...p.slice(0, 2));
      ctx.lineTo(...far[(i + 1) % 4].slice(0, 2));
    });
    ctx.stroke();
  }
  ctx.restore();
}
function syncPlaneTools() {
  for (const [id, mode] of [
    ['tool-gumball', 'gumball'],
    ['tool-direction', 'direction'],
  ]) {
    $(id).ariaPressed = String(!!placement && planeVisible && $('plane-tool').value === mode);
    $(id).disabled = patternType()==='spatial-brush' || !placement || !planeVisible || projectBusy || previewMode()!=='pattern' || csvReading;
  }
  $('plane-reset').disabled = patternType()==='spatial-brush' || projectBusy || previewMode()!=='pattern' || csvReading;
  $('plane-toggle').disabled = patternType()==='spatial-brush' || previewMode()!=='pattern' || csvReading || projectBusy;
  $('plane-toggle').ariaPressed = String(patternType()!=='spatial-brush' && !!placement && planeVisible);
}
for (const [id, mode] of [
  ['tool-gumball', 'gumball'],
  ['tool-direction', 'direction'],
])
  $(id).addEventListener('click', () => {
    if (!placement || !planeVisible || projectBusy || previewMode()!=='pattern' || csvReading) return;
    if(patternType()==='brush'){brushErase=null;syncBrushTool();}
    $('plane-tool').value = $('plane-tool').value === mode ? '' : mode;
    syncPlaneTools();
    draw();
  });
$('plane-toggle').addEventListener('click', () => {
  if ($('plane-toggle').disabled || previewMode()!=='pattern' || csvReading || projectBusy) return;
  planeVisible = !planeVisible;
  $('plane-tool').value = '';
  syncPlaneTools();
  draw();
});
$('plane-reset').addEventListener('click', () => {
  if (projectBusy || previewMode()!=='pattern' || csvReading) return;
  placement = clonePlane(initialPlacement);
  loadDisplay();
});
$('plane-tool').addEventListener('change', draw);
canvas.addEventListener(
  'pointerdown',
  (e) => {
    if (
      patternType() === 'spatial-brush' ||
      e.button !== 0 ||
      !placement ||
      !planeVisible ||
      previewMode()!=='pattern' ||
      csvReading ||
      projectBusy
    )
      return;
    const r = canvas.getBoundingClientRect(),
      x = e.clientX - r.left,
      y = e.clientY - r.top,
      h = planeHandles
        .map((h) => ({ h, d: Math.hypot(x - h.x, y - h.y) }))
        .filter((v) => v.d < 14)
        .sort((a, b) => a.d - b.d)[0]?.h;
    if (!h) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    stopAnimation();
    planeDrag = {
      ...h,
      id: e.pointerId,
      x,
      y,
      lastX: x,
      lastY: y,
      turn: 0,
      worldLength: modelFrame().extent * 0.25,
      basis: cameraBasis(),
      start: JSON.parse(JSON.stringify(placement)),
    };
    canvas.setPointerCapture(e.pointerId);
  },
  true,
);
canvas.addEventListener(
  'pointermove',
  (e) => {
    if (!planeDrag || planeDrag.id !== e.pointerId) return;
    if (!(e.buttons & 1)) { finishPlane(e); return; }
    e.preventDefault();
    e.stopImmediatePropagation();
    const r = canvas.getBoundingClientRect(),
      h = planeDrag,
      dx = e.clientX - r.left - h.x,
      dy = e.clientY - r.top - h.y,
      p = JSON.parse(JSON.stringify(h.start));
    if (h.mode === 'depth') {
      p.depth = depthFromDrag(h.start.depth || 160, dx, dy, h.unit, h.travel, h.maxDepth);
    } else if (h.mode === 'direction') {
      const b = h.basis;
      p.direction = p.direction.map((v, i) => v + (dx * b.right[i] - dy * b.up[i]) / 80);
      const n = Math.hypot(...p.direction);
      if (n < 0.01) return;
      p.direction = p.direction.map((v) => v / n);
    } else if (h.mode === 'rotate') {
      const degrees = rotationDragStep(h, h.x + dx, h.y + dy);
      p.rotation = localAxisRotation(h.start.rotation, h.axis, degrees);
      p.direction = followPlaneDirection(h.start.direction, h.start.rotation, p.rotation);
    } else {
      const vx = h.x - h.origin[0],
        vy = h.y - h.origin[1],
        n = Math.hypot(vx, vy);
      if (n < 4) return;
      const delta = (dx * vx + dy * vy) / n;
      if (h.mode === 'move') {
        const axis = objectAxis(h.start.rotation, h.axis),
          distance = (delta * h.worldLength) / n;
        p.position = p.position.map((v, i) => v + axis[i] * distance);
      } else {
        const factor = Math.max(0.01, Math.min(100, 1 + delta / 80));
        if (e.shiftKey) p.scale = p.scale.map((v) => Math.max(0.01, Math.min(100, v * factor)));
        else p.scale[h.axis] = Math.max(0.01, Math.min(100, p.scale[h.axis] * factor));
      }
    }
    placement = p;
    draw();
  },
  true,
);
function finishPlane(e) {
  if (!planeDrag || e.pointerId !== planeDrag.id) return;
  const drag = planeDrag;
  planeDrag = null;
  if (e.type === 'pointercancel' || e.type === 'lostpointercapture') placement = clonePlane(drag.start);
  if (canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id);
  loadDisplay();
}
canvas.addEventListener('lostpointercapture', finishPlane, true);
canvas.addEventListener('pointerup', finishPlane, true);
canvas.addEventListener('pointercancel', finishPlane, true);
loadDisplay();

function validateSpatialPattern(shape) {
  if (
    !shape ||
    shape.type !== 'spatial-brush' ||
    Object.keys(shape).sort().join('|') !== 'type|windows' ||
    !Array.isArray(shape.windows) ||
    shape.windows.length > 10000
  )
    throw Error('Invalid spatial brush data');
  let end = 0;
  for (const w of shape.windows) {
    if (
      !Array.isArray(w) ||
      w.length !== 2 ||
      !w.every(Number.isFinite) ||
      w[0] < end ||
      w[0] < 0 ||
      w[1] > 1 ||
      w[0] >= w[1]
    )
      throw Error('Invalid spatial brush intervals');
    end = w[1];
  }
  return shape;
}
function mergeSpatial(windows) {
  const result = [];
  for (const w of windows.sort((a, b) => a[0] - b[0])) {
    const last = result[result.length - 1];
    if (last && w[0] <= last[1] + 1e-9) last[1] = Math.max(last[1], w[1]);
    else result.push(w.slice());
  }
  return result;
}
// A screen-space depth buffer: every pixel belongs only to its frontmost pipe.
function spatialHitMap(data, rect, projection, scale) {
  const cell = 2,
    width = Math.ceil(rect.width / cell),
    height = Math.ceil(rect.height / cell);
  const depths = new Float64Array(width * height).fill(Infinity),
    hits = new Float64Array(width * height).fill(-1);
  const radius = Math.max(1.5, (data.cylinder.diameter * scale) / 2);
  let distance = 0;
  for (const segment of data.segments) {
    const points = segment.points,
      lengths = points.slice(1).map((p, i) => Math.hypot(...p.map((v, k) => v - points[i][k])));
    const total = lengths.reduce((a, b) => a + b, 0);
    let along = 0;
    for (let i = 0; i < lengths.length; i++) {
      const a = projection(points[i]),
        b = projection(points[i + 1]),
        dx = b[0] - a[0],
        dy = b[1] - a[1],
        sq = dx * dx + dy * dy;
      const minX = Math.max(0, Math.floor((Math.min(a[0], b[0]) - radius) / cell)),
        maxX = Math.min(width - 1, Math.ceil((Math.max(a[0], b[0]) + radius) / cell));
      const minY = Math.max(0, Math.floor((Math.min(a[1], b[1]) - radius) / cell)),
        maxY = Math.min(height - 1, Math.ceil((Math.max(a[1], b[1]) + radius) / cell));
      for (let y = minY; y <= maxY; y++)
        for (let x = minX; x <= maxX; x++) {
          const px = (x + 0.5) * cell,
            py = (y + 0.5) * cell,
            t = sq ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / sq)) : 0;
          const d2 = (px - a[0] - t * dx) ** 2 + (py - a[1] - t * dy) ** 2;
          if (d2 > radius * radius) continue;
          const depth = a[2] + (b[2] - a[2]) * t - Math.sqrt(radius * radius - d2) / scale,
            index = y * width + x;
          if (depth < depths[index]) {
            depths[index] = depth;
            hits[index] =
              (distance + (segment.length * (along + lengths[i] * t)) / (total || 1)) /
              data.path_length;
          }
        }
      along += lengths[i];
    }
    distance += segment.length;
  }
  return { cell, width, height, hits, depths, scale, diameter: data.cylinder.diameter,
    pad: cell / scale / data.path_length };
}
// Select a foreground layer for the whole brush footprint, not a ray per pixel.
// Gaps between front pipes must not expose distant pipes to paint or erase.
function spatialStamp(x, y, stroke, windows = []) {
  const { map, radius } = stroke;
  stroke.visited ||= new Uint8Array(map.width * map.height);
  const radiusSquared = radius * radius, candidates = [];
  let front = Infinity;
  for (let row = Math.max(0, Math.floor((y - radius) / map.cell));
    row <= Math.min(map.height - 1, Math.ceil((y + radius) / map.cell)); row++) {
    const dy = (row + .5) * map.cell - y;
    for (let col = Math.max(0, Math.floor((x - radius) / map.cell));
      col <= Math.min(map.width - 1, Math.ceil((x + radius) / map.cell)); col++) {
      const dx = (col + .5) * map.cell - x;
      if (dx * dx + dy * dy > radiusSquared) continue;
      const index = row * map.width + col;
      if (map.hits[index] < 0) continue;
      // Already painted cells still occlude the back layer on later stamps.
      front = Math.min(front, map.depths[index]);
      candidates.push(index);
    }
  }
  // Allow local surface curvature and pipe thickness, independently of zoom.
  const back = front + Math.max(map.diameter, radius / map.scale);
  for (const index of candidates) {
    if (stroke.visited[index] || map.depths[index] > back) continue;
    stroke.visited[index] = 1;
    const u = map.hits[index];
    windows.push([Math.max(0, u - map.pad), Math.min(1, u + map.pad)]);
  }
  return windows;
}
function applySpatialMarks(windows, erase) {
  if (!windows.length) return false;
  const marks = mergeSpatial(windows);
  if (erase) {
    for (const [a, b] of marks)
      spatialWindows = spatialWindows.flatMap(([lo, hi]) =>
        hi <= a || lo >= b
          ? [[lo, hi]]
          : [...(lo < a ? [[lo, a]] : []), ...(hi > b ? [[b, hi]] : [])],
      );
  } else spatialWindows = mergeSpatial([...spatialWindows, ...marks]);
  return true;
}
let spatialRefresh = null;
function scheduleSpatialRefresh() {
  if (spatialRefresh !== null) return;
  const flush = () => {
    if (patternType() !== 'spatial-brush' || previewMode()!=='pattern' || projectBusy) {
      spatialRefresh = null;
      return;
    }
    // Let the active response render instead of invalidating it on every move.
    if (previewLoading) { spatialRefresh = setTimeout(flush, 32); return; }
    spatialRefresh = null;
    loadDisplay();
  };
  spatialRefresh = requestAnimationFrame(flush);
}
function syncSpatialControls() {
  $('spatial-size-control').hidden=spatialErase===null;
  syncViewEditTools();
  $('spatial-pen').ariaPressed = String(spatialErase===false);
  $('spatial-eraser').ariaPressed = String(spatialErase===true);
  canvas.style.cursor=(patternType()==='spatial-brush'&&spatialErase!==null)||(patternType()==='brush'&&brushErase!==null)?'crosshair':'';
  for (const id of ['spatial-pen', 'spatial-eraser', 'spatial-size']) $(id).disabled = projectBusy || csvReading || previewMode()!=='pattern';

  $('spatial-clear').disabled = projectBusy || !spatialWindows.length;
  syncSliderFill($('spatial-size'));
}
$('spatial-size').addEventListener('input', () => syncSliderFill($('spatial-size')));
syncSpatialControls();
for(const [id,erase] of [['spatial-pen',false],['spatial-eraser',true]]) {
  $(id).addEventListener('click',()=>{
    acceptInteractiveDrag();interactiveTool=null;syncInteractiveControls();selectSidebarTab('pattern');
    spatialErase=spatialErase===erase?null:erase;
    syncSpatialControls();
  });
}
$('spatial-clear').addEventListener('click', () => {
  if (projectBusy || !spatialWindows.length) return;
  spatialWindows = [];
  loadDisplay();
});
canvas.addEventListener(
  'pointerdown',
  (e) => {
    if (
      e.button !== 0 ||
      $('panel-pattern').hidden ||
      patternType() !== 'spatial-brush' ||
      spatialErase === null ||
      previewMode()!=='pattern' ||
      csvReading ||
      !display ||
      projectBusy ||
      previewLoading
    )
      return;
    e.preventDefault();
    stopAnimation();
    animationProgress = 1;
    const rect = canvas.getBoundingClientRect();
    spatialStroke = {
      id: e.pointerId,
      rect,
      erase: spatialErase,
      radius: Number($('spatial-size').value) / 2,
      map: spatialHitMap(
        display,
        rect,
        createProjector(rect.width, rect.height),
        viewScale(rect.width, rect.height),
      ),
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
    canvas.setPointerCapture(e.pointerId);
    if (applySpatialMarks(spatialStamp(spatialStroke.x, spatialStroke.y, spatialStroke), spatialStroke.erase))
      scheduleSpatialRefresh();
  },
  true,
);
canvas.addEventListener(
  'pointermove',
  (e) => {
    const stroke = spatialStroke;
    if (!stroke || stroke.id !== e.pointerId) return;
    if (!(e.buttons & 1)) {
      spatialStroke = null;
      return;
    }
    e.preventDefault();
    const x = e.clientX - stroke.rect.left,
      y = e.clientY - stroke.rect.top,
      n = Math.max(
        1,
        Math.ceil(Math.hypot(x - stroke.x, y - stroke.y) / Math.max(1, stroke.radius / 3)),
      );
    const marks = [];
    for (let i = 1; i <= n; i++)
      spatialStamp(
        stroke.x + ((x - stroke.x) * i) / n,
        stroke.y + ((y - stroke.y) * i) / n,
        stroke, marks,
      );
    stroke.x = x;
    stroke.y = y;
    if (applySpatialMarks(marks, stroke.erase)) scheduleSpatialRefresh();
  },
  true,
);
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'])
  canvas.addEventListener(event, () => {
    spatialStroke = null;
  });

window.addEventListener('blur', () => {
  spatialStroke = null;
});

// Canvas text uses the same typography token as labels and numeric inputs.
function canvasFont(size) {
  size = size <= 11 ? 11 : Math.ceil(size / 2) * 2;
  const family =
    typeof getComputedStyle === 'function'
      ? getComputedStyle(document.documentElement).getPropertyValue('--f-mono').trim()
      : '';
  return `${size}px ${family || '"Geist Mono", "Microsoft YaHei", sans-serif'}`;
}
if (document.fonts) {
  Promise.all([document.fonts.load('11px "Geist Mono"'), document.fonts.ready]).then(() => {
    draw();
    drawCurve(curveState);
    if (stepDraft) drawStepDraft();
  });
}

const sidebarTabKeys = Array.from(document.querySelectorAll('.sidebar-tabs [role="tab"]'),
  (button) => button.id.slice('tab-'.length));

function selectSidebarTab(key, focus = false) {
  if ($('tab-' + key).disabled) return;
  const enteringCalib = key === 'calibration' && $('panel-calibration').hidden;
  const leavingCalib = key !== 'calibration' && !$('panel-calibration').hidden;
  for (const name of sidebarTabKeys) {
    const button = $('tab-' + name),
      active = name === key;
    button.ariaSelected = String(active);
    button.tabIndex = active ? 0 : -1;
    $('panel-' + name).hidden = !active;
    if (active && focus) button.focus();
  }
  if (leavingCalib) {
    stopCalibPreview();
    csvPreviewMetrics();syncAppControls();draw();
  }
  if (enteringCalib) {
    planeVisible = false;
    $('plane-tool').value = '';
    calibrationPreview.previousProgress=animationProgress;
    calibrationPreview.active=true;
    calibrationPreview.pending=true;
    stopAnimation(false);
    syncAppControls();startCalibPreview();
  }
  syncViewEditTools();
  requestViewDraw();
  if (key === 'calibration') drawCurve(curveState);
  if (key === 'pattern') {
    paintBrush();
    if (stepDraft) drawStepDraft();
  }
}

for (const key of sidebarTabKeys) {
  const button = $('tab-' + key);
  button.addEventListener('click', () => selectSidebarTab(key));
  button.addEventListener('keydown', (event) => {
    const keys = sidebarTabKeys.filter((k) => !$('tab-' + k).hidden && !$('tab-' + k).disabled);
    const index = keys.indexOf(key);
    const next =
      event.key === 'ArrowRight'
        ? keys[(index + 1) % keys.length]
        : event.key === 'ArrowLeft'
          ? keys[(index + keys.length - 1) % keys.length]
          : event.key === 'Home'
            ? keys[0]
            : event.key === 'End'
              ? keys[keys.length - 1]
              : null;
    if (next) {
      event.preventDefault();
      selectSidebarTab(next, true);
    }
  });
}
selectSidebarTab('output');

function setExportDisabled(disabled) {
  $('export').disabled = disabled || interactivePreviewDirty;
  $('export-original').disabled = disabled || interactivePreviewDirty;
}
function syncCompensationPreview() {
  const standard = calibrationPreview.active;
  const supported = ['cylinder', 's-curve'].includes($('pipe-type').value);
  $('view-compensated').setAttribute('aria-pressed', String(standard || (supported && compensatedPreview)));
  $('view-compensated').disabled = !supported || previewMode()!=='pattern' || csvReading || projectBusy || exporting || previewLoading;
}
$('view-compensated').addEventListener('click', () => {
  if ($('view-compensated').disabled) return;
  compensatedPreview = !compensatedPreview;
  loadDisplay();
});

function syncCsvControls() {
  syncStepControls();
  $('image-clear').disabled = projectBusy || !(imageRaster || imageActive || imagePhotoSource);
  $('brush-clear').disabled = projectBusy || !brushPixels.some(Boolean);
  syncCompensationPreview();
  // A disabled fieldset preserves each control's own enabled/disabled state.
  // Inert also locks canvas editors and prevents keyboard focus while previewing.
  const mode=previewMode();
  const locked=mode!=='pattern'||csvReading;
  for (const group of document.querySelectorAll('.csv-edit-controls')) {
    const editableCompensation = mode==='calibration' && !!group.closest('#geometry-compensation, #calibration-dialog');
    group.disabled = locked && !editableCompensation;
    group.inert = group.disabled;
  }
  for (const group of document.querySelectorAll('.csv-pipe-controls')) {
    group.disabled = projectBusy || csvReading || mode==='calibration';
    group.inert = group.disabled;
  }
  syncPlaneTools();
  const busy = projectBusy || previewLoading || exporting || csvReading;
  $('csv-import').disabled = !display || busy || mode==='calibration';
  $('csv-preview-clear').hidden = !importedCsv;
  $('csv-preview-clear').disabled = busy;
  $('csv-import').setAttribute('aria-pressed', String(!!importedCsv));
  if (mode!=='pattern') {
    setExportDisabled(true);
    $('project-save').disabled = true;
  } else {
    setExportDisabled(!display||busy);
    $('project-save').disabled=!display||busy||display.pattern_config?.type==='empty';
  }
  window.FluixerSerial?.refresh?.();
}
function csvPreviewMetrics() {
  syncCurrentOutput();
  if (!display) return;
  $('total').textContent = display.path_length.toFixed(2) + ' mm';
  const sequence=previewSequence();
  if (sequence) {
    const windows = csvPreviewWindows(sequence, display.path_length, 1);
    let count = 0, cursor = 0;
    for (const [a, b] of windows) { if (a > cursor) count++; count++; cursor = b; }
    if (cursor < display.path_length) count++;
    $('count').textContent = count;
  } else {
    $('count').textContent = display.segments.length;
  }
}
function clearCsvPreview() {
  ++csvReadId;
  csvReading = false;
  importedCsv = null;
  $('calibration-standard-status').textContent = '';
  $('csv-import-status').textContent = '';
  $('csv-import-status').removeAttribute('title');
  $('csv-import-status').hidden = true;
  resetAnimation();
  csvPreviewMetrics();
  setExportDisabled(!display || exporting || projectBusy || previewLoading);
  $('project-save').disabled = !display || projectBusy || previewLoading || display.pattern_config?.type === 'empty';
  syncAppControls();
}
$('csv-import').addEventListener('click', () => {
  if (display && !projectBusy && !previewLoading && !exporting && !csvReading) $('csv-file').click();
});
$('csv-file').addEventListener('change', async () => {
  const file = $('csv-file').files[0];
  $('csv-file').value = '';
  if (!file || !display || projectBusy || previewLoading || exporting || csvReading) return;
  const token = ++csvReadId, sourceDisplay = display, sourceRequest = requestId;
  csvReading = true;
  syncAppControls();
  $('csv-import-status').hidden = true;
  $('csv-import-status').textContent = 'Reading CSV…';
  try {
    if (file.size > 4194304) throw Error('CSV exceeds the 4 MB limit');
    const settings = machinePreviewSettings(selectedMachine());
    const source = await file.text();
    if (token !== csvReadId || sourceDisplay !== display || sourceRequest !== requestId || projectBusy) return;
    const parsed = parsePreviewCsv(source, settings);
    stopAnimation();
    importedCsv = { ...parsed, serialSource: source };
    planeVisible = false;
    $('plane-tool').value = '';
    selectSidebarTab('output');
    animationProgress = 0;
    $('csv-import-status').textContent = file.name + (parsed.approximate ? ' · Approximate CSV Preview' : ' · CSV Preview');
    $('csv-import-status').title = `k_Gas: ${parsed.kGas}; k_Liquid: ${parsed.kLiquid}; 100 Steps Length: ${parsed.lengthPer100Steps} mm; Pre-Add excluded from preview: ${parsed.omittedPreAdd} mm. Playback timing uses the measured 2000 steps / 625 speed / 3.30 s reference.`;
    $('export-status').textContent = '';
    csvPreviewMetrics();
    syncAppControls();
    draw();
  } catch (error) {
    if (token === csvReadId) {
      $('csv-import-status').hidden = false;
      $('csv-import-status').textContent = 'Import failed: ' + error.message;
    }
  } finally {
    if (token === csvReadId) {
      csvReading = false;
      syncAppControls();
      startCalibPreview();
    }
  }
});
$('csv-preview-clear').addEventListener('click', () => { clearCsvPreview(); draw(); });
syncAppControls();


FluixerCalibration.init({
  locked: () => projectBusy || (previewMode()==='csv') || csvReading || !['cylinder', 's-curve'].includes($('pipe-type').value),
  syncSlider: syncSliderFill,
  apply: (curve) => {
    finishCurveDrag(null, true, true);
    selectedPoint = null;
    setCurve(validateCurve(curve));
    selectSidebarTab('calibration');
    $('curve-status').textContent = '';
    loadDisplay();
  },
});


async function fetchStandardPattern(compensation = selectedCurve(), cylinder = selectedPipe()) {
  const { speed, k_gas, pre_add, length_per_100_steps } = selectedMachine();
  const payload={cylinder,compensation,speed,k_gas,pre_add,length_per_100_steps};
  const response=await fetch('/api/calibration-standard',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
  });
  const plan=await response.json();
  if(!response.ok)throw Error(plan.error||'Standard pattern failed');
  return {...plan,payload};
}
function standardPreviewSequence(plan) {
  return commandPreviewSequence(plan.commands,{
    kGas:plan.payload.k_gas,kLiquid:625,preAdd:plan.payload.pre_add,
    lengthPer100Steps:plan.payload.length_per_100_steps,
  });
}
function stopCalibPreview(restoreProgress=true) {
  ++calibrationPreview.requestId;
  calibrationPreview.active=false;
  calibrationPreview.pending=false;
  calibrationPreview.reading=false;
  calibrationPreview.sequence=null;
  calibrationPreview.plan=null;
  stopAnimation(false);
  if(restoreProgress)animationProgress=calibrationPreview.previousProgress;
  $('calibration-standard-status').textContent='';
}
async function startCalibPreview() {
  const state=calibrationPreview;
  if(!state.active||!state.pending||state.reading||$('panel-calibration').hidden||projectBusy||csvReading||exporting||previewLoading||!display)return;
  if(!['cylinder','s-curve'].includes($('pipe-type').value))return;
  state.pending=false;state.reading=true;
  const token=++state.requestId,sourceDisplay=display,sourceRequest=requestId;
  $('calibration-standard-status').textContent='';syncAppControls();
  try {
    const plan=await fetchStandardPattern();
    if(token!==state.requestId||!state.active||projectBusy)return;
    if(sourceDisplay!==display||sourceRequest!==requestId){state.pending=true;return;}
    const sequence=standardPreviewSequence(plan);
    stopAnimation(false);state.plan=plan;state.sequence=sequence;animationProgress=1;
    csvPreviewMetrics();draw();
  } catch(error) {
    if(token===state.requestId){state.plan=null;state.sequence=null;$('calibration-standard-status').textContent=error.message;}
  } finally {
    if(token===state.requestId){state.reading=false;syncAppControls();startCalibPreview();}
  }
}


// Model edits have their own snapshots; camera and playback are intentionally absent.
const editFieldIds = [
  'pattern-type', 'brush-mode', 'pipe-type', ...pipeNames.map(n => 'pipe-' + n),
  'pre-add', 'length-per-100-steps', 'speed', 'k-gas', 'k-liquid', 'unit',
  'image-mode', 'image-threshold', 'image-invert',

];
let brushHistorySnapshot = null;
function captureEditState() {
  brushHistorySnapshot = FluixerHistory.snapshotBuffer(brushHistorySnapshot, brushPixels);
  return {
    fields: Object.fromEntries(editFieldIds.map(id => [id, { value: $(id).value, checked: $(id).checked }])),
    curve: { ...structuredClone(curveState), amplitude: $('curve-amplitude').value },
    center: structuredClone(pipeCenter), placement: clonePlane(placement), initialPlacement: clonePlane(initialPlacement),
    obstacleData,
    pipeStepSource, pipeReverse, innerDiameter, interactivePoints: structuredClone(interactivePoints), interactiveTargetLength, interactivePins: interactivePins.slice(), interactiveStiffness,
    brushPixels: brushHistorySnapshot, brushActive: structuredClone(brushActive),
    spatialWindows: structuredClone(spatialWindows), stepActive: structuredClone(stepActive), stepPlacement: structuredClone(stepPlacement),
    imageActive: structuredClone(imageActive), imageRaster, imagePhoto, imagePhotoSource,
  };
}
function sameEditState(a, b) {
  if (a.obstacleData !== b.obstacleData || a.imageRaster !== b.imageRaster || a.imagePhotoSource !== b.imagePhotoSource) return false;
  // ImageData is immutable here. Comparing it pixel-by-pixel on every edit is unnecessary.
  return FluixerHistory.equal(
    {...a, imagePhoto:null}, {...b, imagePhoto:null}
  );
}
function restoreEditState(s) {
  if (obstacleDrag) finishObstacleDrag({pointerId:obstacleDrag.id,type:"pointercancel",preventDefault(){},stopImmediatePropagation(){}});
  if (interactiveDrag) cancelInteractiveDrag();
  ++requestId; ++imageReadId; ++imageProcessId; ++stepReadId; ++pipeStepReadId;
  imagePhotoPending = null;
  for (const [id, field] of Object.entries(s.fields)) {
    $(id).value = field.value;
    if (typeof field.checked === 'boolean') $(id).checked = field.checked;
  }
  pipeKind = $('pipe-type').value;
  pipeCenter = structuredClone(s.center); placement = clonePlane(s.placement); initialPlacement = clonePlane(s.initialPlacement);
  interactivePoints = structuredClone(s.interactivePoints);
  interactiveTargetLength = s.interactiveTargetLength;
  interactivePins = s.interactivePins.slice();
  interactiveStiffness = s.interactiveStiffness;
  setObstacle(s.obstacleData ?? null);
  pipeStepSource = s.pipeStepSource; pipeReverse = s.pipeReverse;
  $('pipe-reverse').ariaPressed = String(pipeReverse);
  innerDiameter = s.innerDiameter;
  selectedPoint = null;
  setCurve({ ...structuredClone(s.curve), amplitude: Number(s.curve.amplitude) });
  brushPixels = s.brushPixels.slice(); brushActive = structuredClone(s.brushActive);
  spatialWindows = structuredClone(s.spatialWindows);
  stepActive = structuredClone(s.stepActive); stepPlacement = structuredClone(s.stepPlacement); stepDraft = null;
  $('step-apply').disabled = true;
  imageActive = structuredClone(s.imageActive); imageRaster = s.imageRaster;
  imagePhoto = s.imagePhoto; imagePhotoSource = s.imagePhotoSource;
  for (const n of pipeNames) $('pipe-slider-' + n).value = $('pipe-' + n).value;
  canvas.style.cursor = patternType() === 'spatial-brush' && spatialErase !== null ? 'crosshair' : '';
  syncBrushMode(patternType()==='brush');
  pipeLabels(); paintBrush(); paintImage(); syncRenderControls(); syncPlaneTools();
  document.querySelectorAll('input[type="range"]').forEach(syncSliderFill);
  loadDisplay();
}
function commitEditHistory() {
  if(window.FluixerTour?.active)return;
  if (!editHistory || projectBusy || csvReading || imageHistoryPending || interactiveDrag || obstacleDrag || obstacleBusy) return;
  editHistory.checkpoint();
}
function moveEditHistory(redo = false) {
  if(obstacleDrag){cancelObstacleDrag();return;}
  if (interactiveDrag) {cancelInteractiveDrag();return;}
  if (!editHistory || projectBusy || csvReading || stepBusy || exporting || imageHistoryPending) return;
  editHistory.move(redo);
}
editHistory = new FluixerHistory.History({
  capture: captureEditState, restore: restoreEditState, equal: sameEditState,
  scope: () => previewMode()==='csv' ? importedCsv : null,
});
let editPointer = null;
document.addEventListener('pointerdown', event => {
  if (event.button !== 0 || event.target.closest('dialog') || projectBusy || csvReading || imageHistoryPending) return;
  if (!event.target.matches('input[type="range"], #curve-preview, #preview')) return;
  editHistory.held = true; editPointer = event.pointerId;
}, true);
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) document.addEventListener(name, event => {
  if (event.pointerId !== editPointer) return;
  editPointer = null;
  queueMicrotask(() => { editHistory.held = false; commitEditHistory(); });
});
window.addEventListener('blur', () => {
  editPointer = null;
  queueMicrotask(() => { editHistory.held = false; commitEditHistory(); });
});
for (const name of ['change', 'click']) document.addEventListener(name, event => {
  if (!event.target.closest('dialog')) queueMicrotask(commitEditHistory);
});
document.addEventListener('keydown', event => {
  const action = FluixerHistory.shortcut(event);
  if (!action || document.querySelector('dialog[open]')) return;
  event.preventDefault();
  if (!event.repeat) moveEditHistory(action === 'redo');
});


function prepareSerialPlayback(csv, {calibration=false,rows=null,sequence:preparedSequence=null}={}) {
  const machine=selectedMachine(false);
  const settings=machinePreviewSettings(machine);
  if(calibration)settings.kLiquid=625;
  const sequence=preparedSequence || parsePreviewCsv(csv,settings,rows);
  stopAnimation();
  const state={active:true,sequence,pumped:0,move:null,frame:null,delay:Math.max(0,machine.pre_add)};
  serialPlayback=state;animationLoop=false;animationProgress=0;
  const cancel=()=>{if(state.frame!==null)cancelAnimationFrame(state.frame);state.frame=null;};
  const paint=()=>{
    state.frame=null;
    if(serialPlayback!==state||!state.active)return;
    const m=state.move;
    const fraction=m?Math.min(1,Math.max(0,(performance.now()-m.started)/m.milliseconds)):0;
    const pumped=state.pumped+(m?m.length*fraction:0);
    animationProgress=sequence.previewTotal>0?Math.min(1,Math.max(0,pumped-state.delay)/sequence.previewTotal):0;
    animationPlaying=!!m&&pumped>=state.delay&&animationProgress<1;
    syncPlayback();draw();
    if(m&&fraction<1)state.frame=requestAnimationFrame(paint);
  };
  syncPlayback();draw();
  return {
    move(row){
      cancel();
      const c=sequence.outputCommands[row.index];
      const total=row.unit==='segments'?Math.floor(row.count/3)*200+(row.count%3)*67:row.count;
      state.move={length:c.length*row.amount/total,started:performance.now(),milliseconds:row.amount/row.speed*PLAYBACK_SECONDS_FACTOR*1000};
      paint();
    },
    settled(){
      cancel();if(state.move)state.pumped+=state.move.length;state.move=null;paint();
    },
    complete(){cancel();state.move=null;paint();},
    finish(){
      // A stop/error freezes at the last displayed position; it never jumps to the end.
      cancel();state.active=false;state.move=null;stopAnimation();syncPlayback();draw();
    },
  };
}

FluixerSerial.init({
  preparePlayback: prepareSerialPlayback,
  state: () => ({
    imported: previewMode()==='csv',
    calibrationAvailable: !!display && !projectBusy && !previewLoading && !csvReading && !exporting &&
      !calibrationPreview.pending && !interactivePreviewDirty && ['cylinder', 's-curve'].includes($('pipe-type').value) &&
      previewMode()!=='csv' && !!calibrationPreview.plan && !calibrationPreview.reading,
    available: !interactivePreviewDirty && !!display && !projectBusy && !previewLoading && !csvReading && !exporting &&
      !calibrationPreview.active,
  }),
  calibrationSource: async () => {
    const plan=calibrationPreview.plan || await fetchStandardPattern();
    return {rows:plan.commands,sequence:standardPreviewSequence(plan)};
  },
  source: async compensated => {
    if (previewMode()==='csv') {
      if (!importedCsv.serialSource) throw Error('Import the CSV again before running');
      return importedCsv.serialSource;
    }
    const { response } = await requestOutputCsv(compensated);
    return response.text();
  },
  changed: () => syncCsvControls(),
});
