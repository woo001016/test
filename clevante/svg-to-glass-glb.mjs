// Usage: node make.mjs <in.svg> <out.glb>
import fs from 'node:fs';
import { DOMParser } from 'linkedom';
import * as THREE from 'three';
import { SVGLoader } from 'three/examples/jsm/loaders/SVGLoader.js';
import { mergeVertices, toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

globalThis.DOMParser = DOMParser;
const [, , inSvg, outGlb, spinArg] = process.argv;
const SPIN_SEC = spinArg ? Number(spinArg) : 0; // >0: embed looping X-axis spin animation (seconds per turn)

// ---- settings (matched to the reference monogram-dome.glb) ----
const TARGET_WIDTH = 2.0;      // reference spans x -1..1
const DEPTH_TOTAL = 0.865;     // reference z -0.432..0.432
const BEVEL_T = 0.1;           // rounded bevel depth
const BEVEL_S = 0.035;         // bevel inset in XY (strokes are thin, ~0.31)
const BEVEL_SEG = 6;

const data = new SVGLoader().parse(fs.readFileSync(inSvg, 'utf8'));
const shapes = data.paths.flatMap(p => SVGLoader.createShapes(p));

// scale shapes to target width (SVG units -> scene units), flip Y
const b = new THREE.Box2();
shapes.forEach(s => s.getPoints(32).forEach(p => b.expandByPoint(p)));
const w = b.max.x - b.min.x;
const k = (TARGET_WIDTH - 2 * BEVEL_S) / w;
const cx = (b.min.x + b.max.x) / 2, cy = (b.min.y + b.max.y) / 2;
const xf = new THREE.Matrix3().set(k, 0, -cx * k, 0, -k, cy * k, 0, 0, 1);
const tx = sh => {
  const s = new THREE.Shape(sh.getPoints(48).map(p => p.clone().applyMatrix3(xf)));
  s.holes = sh.holes.map(h => new THREE.Path(h.getPoints(48).map(p => p.clone().applyMatrix3(xf))));
  return s;
};
// flipping Y reverses winding; normalise so outer contour is CCW
const fixed = shapes.map(tx).map(s => {
  if (THREE.ShapeUtils.isClockWise(s.getPoints())) s.setFromPoints(s.getPoints().reverse());
  return s;
});

let geo = new THREE.ExtrudeGeometry(fixed, {
  depth: DEPTH_TOTAL - 2 * BEVEL_T,
  bevelEnabled: true, bevelThickness: BEVEL_T, bevelSize: BEVEL_S,
  bevelSegments: BEVEL_SEG, curveSegments: 48,
});
geo.translate(0, 0, -(DEPTH_TOTAL - 2 * BEVEL_T) / 2);
geo.deleteAttribute('uv');
geo = toCreasedNormals(geo, Math.PI / 6);
geo = mergeVertices(geo, 1e-5);

// ---- write GLB by hand (POSITION, NORMAL, indices) ----
const pos = geo.attributes.position.array, nor = geo.attributes.normal.array;
const idx = Uint32Array.from(geo.index.array);
const pad4 = n => (n + 3) & ~3;
// X-axis spin keyframes: 0..360deg, 8 steps (<=45deg each so slerp keeps direction)
const STEPS = 8;
const times = new Float32Array(STEPS + 1), quats = new Float32Array((STEPS + 1) * 4);
for (let i = 0; i <= STEPS; i++) {
  const a = (i / STEPS) * Math.PI * 2;
  times[i] = (i / STEPS) * SPIN_SEC;
  quats.set([Math.sin(a / 2), 0, 0, Math.cos(a / 2)], i * 4);
}
const arrays = [new Float32Array(pos), new Float32Array(nor), idx];
if (SPIN_SEC > 0) arrays.push(times, quats);
const bufs = arrays.map(a => Buffer.from(a.buffer, a.byteOffset, a.byteLength));
let off = 0;
const views = bufs.map((bf, i) => { const v = { buffer: 0, byteOffset: off, byteLength: bf.length, ...(i < 2 ? { target: 34962 } : i === 2 ? { target: 34963 } : {}) }; off += pad4(bf.length); return v; });
const bin = Buffer.alloc(off); { let o = 0; bufs.forEach(bf => { bf.copy(bin, o); o += pad4(bf.length); }); }
geo.computeBoundingBox();
const bb = geo.boundingBox;
const gltf = {
  asset: { version: '2.0', generator: 'three.js ExtrudeGeometry + custom writer' },
  extensionsUsed: ['KHR_materials_clearcoat', 'KHR_materials_transmission'],
  scene: 0, scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0, name: 'Logo' }],
  meshes: [{ name: 'Logo', primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
  materials: [{
    name: 'GlassBlack', doubleSided: true,
    pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.028, 1], metallicFactor: 0, roughnessFactor: 0 },
    extensions: {
      KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatRoughnessFactor: 0 },
      KHR_materials_transmission: { transmissionFactor: 0.95 },
    },
  }],
  accessors: [
    { bufferView: 0, componentType: 5126, count: pos.length / 3, type: 'VEC3', min: bb.min.toArray(), max: bb.max.toArray() },
    { bufferView: 1, componentType: 5126, count: nor.length / 3, type: 'VEC3' },
    { bufferView: 2, componentType: 5125, count: idx.length, type: 'SCALAR' },
  ],
  bufferViews: views,
  buffers: [{ byteLength: bin.length }],
};
if (SPIN_SEC > 0) {
  gltf.accessors.push(
    { bufferView: 3, componentType: 5126, count: STEPS + 1, type: 'SCALAR', min: [0], max: [SPIN_SEC] },
    { bufferView: 4, componentType: 5126, count: STEPS + 1, type: 'VEC4' });
  gltf.animations = [{ name: 'SpinX', samplers: [{ input: 3, output: 4, interpolation: 'LINEAR' }],
    channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }] }];
}
let json = Buffer.from(JSON.stringify(gltf));
json = Buffer.concat([json, Buffer.alloc(pad4(json.length) - json.length, 0x20)]);
const total = 12 + 8 + json.length + 8 + bin.length;
const hdr = Buffer.alloc(12); hdr.write('glTF', 0); hdr.writeUInt32LE(2, 4); hdr.writeUInt32LE(total, 8);
const ch = (len, type) => { const c = Buffer.alloc(8); c.writeUInt32LE(len, 0); c.writeUInt32LE(type, 4); return c; };
fs.writeFileSync(outGlb, Buffer.concat([hdr, ch(json.length, 0x4E4F534A), json, ch(bin.length, 0x004E4942), bin]));
console.log('verts', pos.length / 3, 'tris', idx.length / 3, 'bbox', bb.min.toArray().map(v => v.toFixed(3)), bb.max.toArray().map(v => v.toFixed(3)), 'bytes', total);
