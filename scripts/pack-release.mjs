#!/usr/bin/env node
// Deterministic self-contained release tarball builder (zero external dependencies).

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const RELEASE_FILES = [
  'plugin.json',
  'agy-market.json',
  'mcp_config.json',
  'README.md',
  'README.en.md',
  'LICENSE',
  'assets/logo.svg',
  'dist/app.html',
  'dist/server.cjs',
  'skills/restart/SKILL.md',
];

function writeOctal(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, '0');
  buf.write(str, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function createUstarHeader(relPath, size) {
  const nameBuf = Buffer.from(relPath, 'utf8');
  if (nameBuf.length > 100) {
    throw new Error(`Archive entry path exceeds 100 bytes: ${relPath}`);
  }
  const header = Buffer.alloc(512, 0);
  nameBuf.copy(header, 0);
  writeOctal(header, 100, 8, 0o644); // mode
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size); // size
  writeOctal(header, 136, 12, 0); // mtime (deterministic)
  header.fill(0x20, 148, 156); // checksum placeholder (8 spaces)
  header[156] = 0x30; // typeflag '0' (regular file)
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  writeOctal(header, 329, 8, 0); // devmajor
  writeOctal(header, 337, 8, 0); // devminor

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function packRelease() {
  for (const required of ['plugin.json', 'dist/app.html', 'dist/server.cjs']) {
    if (!existsSync(join(ROOT, required))) {
      throw new Error(`Missing required file: ${required}`);
    }
  }

  const chunks = [];
  for (const relPath of RELEASE_FILES) {
    const absPath = join(ROOT, relPath);
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing non-regular file in release archive: ${relPath}`);
    }
    const content = readFileSync(absPath);
    chunks.push(createUstarHeader(relPath, content.length));
    chunks.push(content);
    const rem = content.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0)); // two 512-byte EOF blocks

  const tarBuf = Buffer.concat(chunks);
  const gzBuf = gzipSync(tarBuf, { level: 9 });
  const sha256 = createHash('sha256').update(gzBuf).digest('hex');

  const outDir = join(ROOT, 'dist');
  mkdirSync(outDir, { recursive: true });
  const tarName = 'restart-now.tar.gz';
  const tarPath = join(outDir, tarName);
  const shaPath = join(outDir, `${tarName}.sha256`);
  writeFileSync(tarPath, gzBuf);
  writeFileSync(shaPath, `${sha256}  ${tarName}\n`, 'utf8');

  console.log(
    `[pack:release] Created ${tarName} (${gzBuf.length} bytes, ${RELEASE_FILES.length} files, sha256=${sha256})`,
  );
}

packRelease();
