import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const output = path.join(dist, 'raccoon-usage-monitor');
fs.mkdirSync(dist, { recursive: true });
if (fs.realpathSync(dist) !== dist) throw new Error('Expected a local dist directory');
const stage = fs.mkdtempSync(path.join(dist, '.stage-'));
try {
  for (const name of ['plugin.json', 'mcp.json', 'src', 'skills']) {
    fs.cpSync(path.join(root, name), path.join(stage, name), {
      recursive: true,
      filter: (file) =>
        !fs.lstatSync(file).isSymbolicLink() &&
        (fs.statSync(file).isDirectory()
          ? !path.basename(file).startsWith('.')
          : /\.(mjs|html|md)$/.test(file) || file === path.join(root, name)),
    });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(stage, 'plugin.json')));
  if (manifest.name !== path.basename(output)) throw new Error('Unexpected plugin name');
  if (fs.existsSync(output)) {
    const old = JSON.parse(fs.readFileSync(path.join(output, 'plugin.json')));
    if (old.name !== manifest.name || fs.lstatSync(output).isSymbolicLink())
      throw new Error('Unexpected build directory');
    fs.rmSync(output, { recursive: true });
  }
  fs.renameSync(stage, output);
  console.log(manifest.version, output);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
