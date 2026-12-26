// Builds the installer and publishes it to download.tinywatch.co.uk (Cloudflare R2).
// Raise "version" in package.json first, then: npm run release
// The first run opens the browser to log in to Cloudflare.
// `npm run release -- --check` only runs the checks, without building or uploading.

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BUCKET = 'tinywatch-downloads';
const SITE = 'https://download.tinywatch.co.uk';
const FIXED_NAME = 'Tinywatch-Setup.exe'; // the link that never changes
const DIST = path.join(__dirname, 'dist');

const { version } = require('./package.json');
const checkOnly = process.argv.includes('--check');

function run(command) {
  const r = spawnSync(command, { cwd: __dirname, stdio: 'inherit', shell: true });
  if (r.status !== 0) throw new Error(`This command failed: ${command}`);
}

const wrangler = (args) => run(`npx --yes wrangler@4 ${args}`);

function parseLatest(text) {
  const get = (key) => text.match(new RegExp(`^${key}: (.+)$`, 'm'))?.[1].trim().replace(/^['"]|['"]$/g, '');
  const info = { version: get('version'), path: get('path'), sha512: get('sha512') };
  if (!info.version || !info.path || !info.sha512) throw new Error('latest.yml is missing its version, path or sha512');
  return info;
}

function isNewer(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// The query string stops Cloudflare answering from its cache
async function download(name) {
  const res = await fetch(`${SITE}/${name}?check=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${SITE}/${name} answered ${res.status}`);
  return res;
}

async function hashStream(stream) {
  const hash = crypto.createHash('sha512');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('base64');
}

const hashLocal = (name) => hashStream(fs.createReadStream(path.join(DIST, name)));

async function upload(local, remote, type, cacheControl) {
  console.log(`\nUploading ${remote}`);
  const cache = cacheControl ? ` --cache-control "${cacheControl}"` : '';
  wrangler(`r2 object put "${BUCKET}/${remote}" --file "dist/${local}" --content-type "${type}"${cache} --remote`);
  const [expected, actual] = await Promise.all([hashLocal(local), download(remote).then((r) => hashStream(r.body))]);
  if (expected !== actual) throw new Error(`${remote} doesn't match the local file after uploading`);
  console.log(`${remote} is online and matches`);
}

async function main() {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`"${version}" isn't a version like 1.2.3`);
  const live = parseLatest(await (await download('latest.yml')).text());
  console.log(`Live version: ${live.version}\nThis version: ${version}`);
  if (!isNewer(version, live.version)) {
    throw new Error(`Raise "version" in package.json above ${live.version} first, or nobody's app will update`);
  }
  if (checkOnly) return console.log('\nChecks passed. Nothing was built or uploaded.');

  // Before the build, so a login problem shows up straight away
  wrangler(`r2 bucket info ${BUCKET}`);

  run('npx electron-builder --win --publish never');

  const installer = `Tinywatch-Setup-${version}.exe`;
  const built = parseLatest(fs.readFileSync(path.join(DIST, 'latest.yml'), 'utf8'));
  if (built.version !== version || built.path !== installer || built.sha512 !== await hashLocal(installer)) {
    throw new Error("The installer doesn't match latest.yml, so nothing was uploaded");
  }

  const exe = 'application/x-msdownload';
  await upload(installer, installer, exe);
  await upload(`${installer}.blockmap`, `${installer}.blockmap`, 'application/octet-stream');
  await upload(installer, FIXED_NAME, exe, 'no-cache');
  // Last, because this is what tells everyone's app to update
  await upload('latest.yml', 'latest.yml', 'text/yaml', 'no-cache');

  console.log(`\nTinywatch ${version} is released.\nShare link: ${SITE}/${FIXED_NAME}`);
}

main().catch((err) => {
  console.error(`\nRelease stopped: ${err.cause?.message || err.message}`);
  process.exitCode = 1;
});
