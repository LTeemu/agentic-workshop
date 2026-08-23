const fs = require('fs');
const path = require('path');
const {
  tryResolveBin,
  hasBuildOutput,
  runNpmBuild,
  ensureDependencies,
} = require('../server-utils/project-utils');

/**
 * Prepare npm execution: install deps + handle missing build output.
 * Mutates `run` to dev mode when appropriate.
 * @returns {Promise<string|null>} error message or null on success
 */
async function prepareNpmRun(projectPath, name, run, pushLog) {
  const depErr = await ensureDependencies(projectPath, name, pushLog);
  if (depErr) return depErr;

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf-8'));
  } catch (err) {
    const msg = `Failed to parse package.json for ${name}: ${err.message}`;
    pushLog(name, 'system', `Failed to parse package.json: ${err.message}`);
    return msg;
  }

  const usesStart = !!(pkg.scripts && pkg.scripts.start);
  const hasDev = !!(pkg.scripts && pkg.scripts.dev);
  const isNpmRunStart = run.cmd === 'npm' && run.args[0] === 'run' && run.args[1] === 'start';
  // Prefer dev for live-reload — dashboard is iframe-embedded so instant
  // feedback beats prod parity. If dev exists, run it (file-change relies on watch/HMR).
  if (usesStart && isNpmRunStart && hasDev) {
    const devScript = pkg.scripts.dev;
    const binPath = tryResolveBin(projectPath, devScript);
    if (binPath) {
      pushLog(name, 'system', 'Starting in dev mode (prefers watch/HMR for iframe)');
      run.cmd = binPath;
      run.args = devScript.split(/\s+/).filter(Boolean).slice(1);
    } else {
      pushLog(name, 'system', 'Starting in dev mode (npm run dev)');
      run.args = ['run', 'dev'];
    }
    return null;
  }
  if (usesStart && !hasBuildOutput(projectPath) && pkg.scripts && pkg.scripts.build) {
    pushLog(name, 'system', 'Build output not found — running npm run build...');
    try {
      await runNpmBuild(projectPath, name, pushLog);
      pushLog(name, 'system', 'Build completed');
    } catch (err) {
      pushLog(name, 'system', `Build failed: ${err.message}`);
      return `Build failed: ${err.message}`;
    }
  }
  return null;
}

module.exports = { prepareNpmRun };
