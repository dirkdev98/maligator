const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { buffer } = require('node:stream/consumers');
const tar = require('tar-stream');

async function archive(files) {
  const pack = tar.pack();
  const bytes = buffer(pack);
  for (const [name, text] of files) {
    pack.entry({ name, mode: 0o644, mtime: new Date(0) }, text);
  }
  pack.finalize();
  return bytes;
}

async function unpack(input) {
  const extract = tar.extract();
  const files = new Map();
  extract.on('entry', async (header, stream, next) => {
    try {
      if (files.has(header.name)) throw new Error('duplicate catalog member');
      const body = await buffer(stream);
      files.set(header.name, { text: body.toString(), size: header.size, type: header.type });
      next();
    } catch (error) {
      next(error);
    }
  });
  await pipeline(Readable.from([input.subarray(0, 700), input.subarray(700)]), extract);
  return files;
}

async function main() {
  const source = [['catalog.txt', 'ridge\ncreek\n'], ['notes/creek.txt', 'cross after rain']];
  const packed = await archive(source);
  const files = await unpack(packed);
  assert.deepEqual([...files.keys()], source.map(([name]) => name));
  console.log('archive members:', files.size);
  for (const [name, text] of source) {
    const file = files.get(name);
    assert.deepEqual(file, { text, size: Buffer.byteLength(text), type: 'file' });
    console.log('member:', name === 'catalog.txt' ? 'catalog' : 'creek note');
    console.log('member type:', file.type);
    console.log('member content:', file.text.trim().replaceAll('\n', ', '));
    console.log('member size:', file.size);
  }

  const duplicate = await archive([source[0], source[0]]);
  await assert.rejects(unpack(duplicate), /duplicate catalog member/);
  console.log('duplicate member: rejected');
  await assert.rejects(unpack(packed.subarray(0, 600)), /unexpected end/i);
  console.log('truncated archive: rejected');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
