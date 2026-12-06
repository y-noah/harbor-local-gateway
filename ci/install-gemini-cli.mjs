import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const url = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.18-6386224290725888/linux-x64/cli_linux_x64.tar.gz';
const archiveSize = 103_438_061;
const archiveDigest = 'ef379ec869719112f696e8c7cfddf776618712e58fc38e53df80801d6528abb4677782c7c8778f9c09c9123fa44c2c32675d228c06f2a8f7a8f4214e75f5bb26';
const binaryDigest = '7c96ad8c944c1a8d195ca34d2041a3d74d5166c96662b52183b748a3c455d52f';
const [target, source] = process.argv.slice(2);

async function verifyBinary(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== binaryDigest) {
    throw new Error('Gemini CLI executable did not match the pinned release');
  }
}

async function downloadArchive() {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body) throw new Error(`Gemini CLI download failed (HTTP ${response.status})`);
  return Readable.fromWeb(response.body);
}

async function install(destination, localArchive) {
  const scratch = await mkdtemp(join(tmpdir(), 'harbor-gemini-cli-'));
  try {
    const archive = join(scratch, 'cli.tar.gz');
    const hash = createHash('sha512');
    let bytes = 0;
    const verifier = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > archiveSize) {
          callback(new Error('Gemini CLI archive exceeds the pinned size'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      }
    });
    const input = localArchive ? createReadStream(localArchive) : await downloadArchive();
    await pipeline(input, verifier, createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
    if (bytes !== archiveSize || hash.digest('hex') !== archiveDigest) {
      throw new Error('Gemini CLI archive did not match the pinned release');
    }
    const extraction = spawnSync('tar', ['-xzf', archive, '-C', scratch, 'antigravity'], { stdio: 'inherit' });
    if (extraction.error || extraction.status !== 0) throw new Error('Gemini CLI archive extraction failed');

    const binary = join(scratch, 'antigravity');
    await verifyBinary(binary);

    await mkdir(destination, { recursive: true, mode: 0o755 });
    const installed = join(destination, 'agy');
    await pipeline(createReadStream(binary), createWriteStream(installed, { flags: 'wx', mode: 0o555 }));
    await chmod(installed, 0o555);
    console.log('Installed verified Gemini CLI 1.5.18');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (target === '--verify-installed') {
  if (!source) throw new Error('Gemini CLI executable path is required');
  await verifyBinary(source);
  console.log('Verified Gemini CLI 1.5.18 from image');
} else {
  await install(resolve(target || '/opt/harbor-gemini'), source);
}
