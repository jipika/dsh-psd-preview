#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { writePsdFromManifest } from './psd-utils.mjs';

function main() {
  const args = process.argv.slice(2);
  if (args.length < 2) {
    console.error('Usage: node manifest-to-psd.mjs <layer_manifest.json> <output.psd>');
    process.exit(2);
  }
  const manifestPath = path.resolve(args[0]);
  const outputPath = path.resolve(args[1]);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const report = writePsdFromManifest(manifest, path.dirname(manifestPath), outputPath);

  console.log(`PSD written: ${report.file} (${(report.bytes / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`Canvas: ${report.width}x${report.height} @ ${report.ppi} PPI | Groups: ${report.groups} | Layers: ${report.totalLayers} | Text layers: ${report.textLayers} | Hidden: ${report.hiddenLayers}`);
  if (report.badTextTransforms > 0) {
    console.warn(`WARNING: ${report.badTextTransforms} text layer(s) have unexpected transform scale.`);
  }
  for (const item of report.tree.slice(0, 40)) {
    const pad = '  '.repeat(item.depth);
    const tag = item.kind === 'group' ? '[GROUP]' : (item.kind === 'text' ? '[TEXT]' : '[RASTER]');
    const hid = item.hidden ? ' (hidden)' : '';
    const dim = item.bounds ? ` (${item.bounds[0]},${item.bounds[1]} ${item.bounds[2]}x${item.bounds[3]})` : '';
    console.log(`${pad}${tag} ${item.name}${dim}${hid}`);
  }
  if (report.tree.length > 40) {
    console.log(`  ... and ${report.tree.length - 40} more items`);
  }
}

main();
