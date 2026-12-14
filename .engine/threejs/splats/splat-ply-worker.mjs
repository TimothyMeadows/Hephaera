const properties = [
  'x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2',
  'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'
];
const sh0 = 0.28209479177387814;
const stride = properties.length * Float32Array.BYTES_PER_ELEMENT;
const decodedStride = 14;
const clamp = value => Math.max(0, Math.min(1, value));

function parseLayout(bytes, gaussianCount) {
  const header = new TextDecoder().decode(bytes.subarray(0, 64 * 1024));
  const end = /(?:^|\n)end_header\r?\n/.exec(header);
  if (!end) throw new Error('Splat PLY header exceeds its receiving bound or is incomplete.');
  const offset = end.index + end[0].length;
  const text = header.slice(0, offset);
  const [magic, format, ...declarations] = text.trimEnd().split(/\r?\n/);
  const layout = declarations.slice(0, -1).filter(line => !line.startsWith('comment '));
  const vertex = /^element +vertex +([0-9]+)$/.exec(layout.shift() ?? '');
  const names = layout.map(line => /^property +(float|float32) +([a-z0-9_]+)$/.exec(line)?.[2]);
  if (magic !== 'ply' || format !== 'format binary_little_endian 1.0' || /[^\x20-\x7e\r\n]/.test(text)
      || Number(vertex?.[1]) !== gaussianCount || names.length !== properties.length
      || properties.some(name => !names.includes(name)) || bytes.byteLength !== offset + gaussianCount * stride)
    throw new Error('Splat PLY layout or Gaussian count differs from its admitted SH0 profile.');
  return {offset, columns: properties.map(name => names.indexOf(name) * Float32Array.BYTES_PER_ELEMENT)};
}

async function decode({bytes, gaussianCount, sha256}) {
  const {offset, columns} = parseLayout(bytes, gaussianCount);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, value => value.toString(16).padStart(2, '0')).join('') !== sha256)
    throw new Error('Splat PLY bytes differ from the reviewed hash.');
  const source = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoded = new Float32Array(gaussianCount * decodedStride);
  const values = new Float32Array(properties.length);
  for (let row = 0; row < gaussianCount; row += 1) {
    const input = offset + row * stride;
    for (let column = 0; column < columns.length; column += 1)
      values[column] = source.getFloat32(input + columns[column], true);
    if (!values.every(Number.isFinite)) throw new Error('Splat PLY contains a nonfinite Gaussian.');
    const [x, y, z, , , , r, g, b, alpha, sx, sy, sz, qw, qx, qy, qz] = values;
    const norm = Math.hypot(qw, qx, qy, qz);
    if (norm < 1e-10 || norm > 1e6 || Math.max(Math.abs(sx), Math.abs(sy), Math.abs(sz)) > 30)
      throw new Error('Splat PLY scale or rotation is outside the admitted profile.');
    const target = row * decodedStride;
    decoded[target] = x; decoded[target + 1] = y; decoded[target + 2] = z;
    decoded[target + 3] = Math.exp(sx); decoded[target + 4] = Math.exp(sy); decoded[target + 5] = Math.exp(sz);
    decoded[target + 6] = qx / norm; decoded[target + 7] = qy / norm;
    decoded[target + 8] = qz / norm; decoded[target + 9] = qw / norm;
    decoded[target + 10] = 1 / (1 + Math.exp(-alpha));
    decoded[target + 11] = clamp(0.5 + sh0 * r);
    decoded[target + 12] = clamp(0.5 + sh0 * g);
    decoded[target + 13] = clamp(0.5 + sh0 * b);
  }
  return decoded;
}

self.onmessage = async ({data}) => {
  try {
    const decoded = await decode(data);
    self.postMessage({decoded}, [decoded.buffer]);
  } catch (error) {
    self.postMessage({error: error.message});
  }
};
