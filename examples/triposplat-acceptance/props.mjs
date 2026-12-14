// Original procedural harbor beacon and succulent planter, under the repository MIT license.
// These public controls are authored directly as Gaussian data. They have no native generation or review receipt.
const tau = Math.PI * 2;
const sh0 = 0.28209479177387814;
const fields = 'x y z nx ny nz f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3'.split(' ');

// Join two rings of a profile. Coarse polygons give the clay and metalwork flat facets.
// Repeated heights form annular ledges; a zero radius caps the end of a solid.
function band(parts, y0, r0, y1, r1, color, sides = 64, cx = 0, cz = 0) {
  const apothem = Math.cos(Math.PI / sides);
  const dy = y1 - y0, dr = r0 - r1;
  const slant = Math.hypot(dy, dr * apothem);
  const area = sides * Math.sin(Math.PI / sides) * (r0 + r1) * slant;
  const rings = Array.from({length:sides + 1}, (_, i) => [Math.sin(tau*i/sides), Math.cos(tau*i/sides)]);
  parts.push({area, sample(u, v) {
    // Sample uniformly by surface area, including for a cone or a filled end cap.
    const radius = Math.sqrt(r0*r0 + v*(r1*r1 - r0*r0));
    const t = r0 === r1 ? v : (r0 - radius) / dr;
    const segment = u * sides, i = Math.floor(segment), f = segment - i;
    const [ax, az] = rings[i], [bx, bz] = rings[i+1];
    const x = cx + radius*(ax + (bx-ax)*f), z = cz + radius*(az + (bz-az)*f);
    const y = y0 + dy*t;
    const face = (i+0.5)*tau/sides;
    const rgb = typeof color === 'function' ? color(x,y,z,i,u) : color;
    return [x,y,z, Math.sin(face)*dy/slant, dr*apothem/slant, Math.cos(face)*dy/slant, rgb];
  }});
}

function beacon() {
  const parts = [];
  const granite = 0x777d79, iron = 0x293e42, copper = 0xac633b, brass = 0xe0aa62;
  band(parts,-0.62,0,-0.62,0.32,granite,12);
  band(parts,-0.62,0.32,-0.58,0.34,granite,12);
  band(parts,-0.58,0.34,-0.52,0.34,granite,12);
  band(parts,-0.52,0.34,-0.50,0.30,0xb4aaa0,12);
  band(parts,-0.50,0.30,-0.50,0.25,0xb4aaa0,12);
  band(parts,-0.50,0.25,0.19,0.143,(x,y,z) => {
    if (z > 0 && Math.abs(x) < 0.055 && y < -0.365 + Math.sqrt(Math.max(0,0.055**2-x*x)))
      return x > 0.026 && Math.abs(y + 0.414) < 0.008 ? brass : iron;
    if (z > 0 && Math.hypot(x,y-0.103) < 0.040) return Math.hypot(x,y-0.103) < 0.027 ? iron : brass;
    return (y > -0.30 && y < -0.166) || (y > -0.046 && y < 0.061) ? 0xcf503a : 0xf4e2c1;
  });
  band(parts,0.17,0.143,0.205,0.230,iron,16);
  band(parts,0.205,0.230,0.225,0.230,copper,16);
  band(parts,0.225,0.230,0.225,0.125,iron,16);
  for (let i=0; i<12; i++) {
    const a = tau*i/12;
    band(parts,0.225,0.007,0.29,0.007,iron,8,0.216*Math.sin(a),0.216*Math.cos(a));
  }
  band(parts,0.285,0.222,0.300,0.222,brass,12);
  band(parts,0.300,0.222,0.300,0.212,brass,12);
  band(parts,0.225,0.129,0.259,0.137,copper,8);
  band(parts,0.259,0.133,0.436,0.133,(_x,y,_z,facet) => {
    if (Math.abs(y-0.347) < 0.005) return brass;
    return facet%3 === 0 ? 0xffba4f : 0xffe29a;
  },8);
  for (let i=0; i<8; i++) {
    const a=tau*i/8;
    band(parts,0.253,0.010,0.442,0.010,iron,8,0.136*Math.sin(a),0.136*Math.cos(a));
  }
  band(parts,0.436,0.135,0.444,0.192,iron,8);
  band(parts,0.444,0.192,0.465,0.192,copper,8);
  band(parts,0.465,0.192,0.578,0.031,0x704736,8);
  band(parts,0.578,0.031,0.600,0.020,brass,8);
  band(parts,0.600,0.020,0.648,0,iron,8);
  return parts;
}

function leaf(parts, angle, reach, height, width, base, color) {
  const dx = Math.sin(angle), dz = Math.cos(angle);
  // Two folded halves meet at the central vein. The curled tips point out of the rosette.
  const arch = 0.16, fold = 0.035;
  const area = 1.4 * width * Math.hypot(reach,height,arch);
  parts.push({area, sample(t, v) {
    const side = 2*v-1, envelope = Math.sin(Math.PI*t), length = 0.04 + reach*t;
    const across = side * width * envelope;
    const x = dx*length + dz*across, z = dz*length - dx*across;
    const y = base + height*t + envelope*(arch + fold*(1-Math.abs(side)));
    const slope = (height + Math.PI*Math.cos(Math.PI*t)*(arch+fold)) / reach;
    const tilt = Math.sign(side)*fold/width;
    const nx = -slope*dx + tilt*dz, nz = -slope*dz - tilt*dx, norm = Math.hypot(nx,1,nz);
    const rgb = Math.abs(side) > 0.91 ? 0x92bd83 : Math.abs(side) < 0.065 ? 0xa2ca91 : color;
    return [x,y,z,nx/norm,1/norm,nz/norm,rgb];
  }});
}

function planter() {
  const parts = [];
  const glaze = 0x45868c, navy = 0x28545c, lip = 0x8ed1be;
  band(parts,-0.61,0,-0.61,0.18,navy,10);
  band(parts,-0.61,0.18,-0.57,0.19,navy,10);
  band(parts,-0.57,0.19,-0.29,0.31,(_x,y,_z,i,u) => {
    const facet = u*10-i;
    if (Math.abs(y - (-0.397 + 0.063*Math.abs(2*facet-1))) < 0.009) return 0xe6b773;
    return i%2 ? glaze : 0x4d9196;
  },10);
  band(parts,-0.29,0.31,-0.24,0.31,glaze,10);
  band(parts,-0.24,0.31,-0.23,0.33,lip,10);
  band(parts,-0.23,0.33,-0.175,0.33,0x6ba9aa,10);
  band(parts,-0.175,0.33,-0.168,0.304,lip,10);
  band(parts,-0.168,0.304,-0.19,0.292,navy,10);
  band(parts,-0.19,0.292,-0.19,0,0x665343,10);
  const tiers = [
    [10,0.46,0.19,0.117,-0.174,0x4b9e85],
    [8,0.36,0.39,0.110,-0.163,0x68ac91],
    [6,0.24,0.56,0.094,-0.150,0x70b69b],
    [4,0.11,0.70,0.060,-0.132,0x87c09b]
  ];
  tiers.forEach(([number,reach,height,width,base,color], tier) => {
    for (let i=0; i<number; i++) {
      const a = tau*i/number + tier*0.59;
      leaf(parts,a,reach*(1 + 0.04*Math.sin(3*a)),height*(1 + 0.033*Math.cos(2*a)),width,base,color);
    }
  });
  return parts;
}

function encode(parts, count, seed) {
  const header = new TextEncoder().encode(['ply','format binary_little_endian 1.0','element vertex '+count,
    ...fields.map(name=>'property float '+name),'end_header',''].join('\n'));
  const bytes = new Uint8Array(header.length + count*fields.length*4);
  bytes.set(header);
  const out = new DataView(bytes.buffer);
  const total = parts.reduce((sum, part) => sum + part.area,0);
  const logScale = Math.log(0.76*Math.sqrt(total/count));
  let area = 0, row = 0, offset = header.length;
  function random() {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  }
  function scalar(value) { out.setFloat32(offset,value,true); offset += 4; }
  for (const part of parts) {
    area += part.area;
    const end = Math.round(count*area/total), points = end-row, phase = random();
    for (let i=0; i<points; i++) {
      // Stratify the first coordinate and distribute its partner with a golden-ratio sequence.
      const [x,y,z,nx,ny,nz,color] = part.sample((i+0.5)/points,(phase+i*0.6180339887498949)%1);
      const light = 0.74 + 0.25*Math.max(0,-0.46*nx+0.80*ny+0.38*nz) + (random()-0.5)*0.035;
      scalar(x); scalar(y); scalar(z); scalar(nx); scalar(ny); scalar(nz);
      for (const shift of [16,8,0]) scalar((((color >>> shift)&255)*light/255-0.5)/sh0);
      scalar(2.3); scalar(logScale); scalar(logScale); scalar(logScale);
      scalar(1); scalar(0); scalar(0); scalar(0);
    }
    row = end;
  }
  return bytes;
}

export function createProps(count) {
  if (count !== 32768 && count !== 131072) throw new RangeError('Choose 32768 or 131072 points per prop.');
  return [
    {id:'beacon', bytes:encode(beacon(),count,0xbec03)},
    {id:'planter', bytes:encode(planter(),count,0xa10e5)}
  ];
}
