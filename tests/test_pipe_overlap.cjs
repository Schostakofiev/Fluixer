const assert=require('node:assert/strict');
const {pipeOverlap}=require('../fluixer/ui/interactive-constraints.js');
const line=[[0,0,0],[50,0,0],[100,0,0]];
assert.deepEqual(pipeOverlap(line,20,10),{outer:false,inner:false,bend:false});
// Long parallel runs: closest locations, not tessellation density, determine proximity.
const hairpin=[[0,0,0],[100,0,0],[100,3,0],[0,3,0]];
assert.equal(pipeOverlap(hairpin,4,2).outer,true);assert.equal(pipeOverlap(hairpin,4,2).inner,false);
assert.equal(pipeOverlap(hairpin,4,3.5).inner,true);assert.equal(pipeOverlap(hairpin,2,1).outer,false);
assert.equal(pipeOverlap(hairpin,3,1).outer,false); // Touching only.
const crossing=[[-20,-20,0],[20,20,0],[-20,20,0],[20,-20,0]];
assert.equal(pipeOverlap(crossing,4,2).inner,true);
const separated=[[-20,-20,0],[20,20,0],[-20,20,10],[20,-20,10]];
assert.equal(pipeOverlap(separated,4,2).outer,false);
const arc=Array.from({length:65},(_,i)=>[Math.cos(i*Math.PI/64),Math.sin(i*Math.PI/64),0]);
assert.equal(pipeOverlap(arc,3,1).bend,true);assert.equal(pipeOverlap(arc,1,.5).outer,false);
const duplicate=line.flatMap(p=>[p,p]);assert.equal(pipeOverlap(duplicate,4,2).outer,false);
console.log('PASS pipe overlap, inner channel, contact tolerance, 3D clearance, tight bends and duplicate boundaries');
