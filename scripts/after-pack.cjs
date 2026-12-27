// electron-builder afterPack hook: make the tiny native launcher the program Windows starts.
//
// Packaged layout after this hook (appOutDir):
//   zhixia.exe      - native launcher (copied from launcher/启动知匣.exe); shortcuts and
//                     double-clicks use this name
//   zhixia-app.exe  - the real Electron application (renamed from zhixia.exe)
//
// This keeps electron-builder's executableName / NSIS shortcut target (`zhixia`) unchanged:
// installers, shortcuts and "run after install" all start the native launcher, while the
// launcher finds the real Electron binary next to itself.
//
// If Windows code signing is enabled later, sign BOTH zhixia-app.exe and zhixia.exe (the
// launcher). electron-builder's default signing only knows the configured executable name.

const fs = require('node:fs');
const path = require('node:path');

const LAUNCHER_FILE = '启动知匣.exe';
const REAL_APP_SUFFIX = '-app.exe';
const MIN_ELECTRON_EXE_BYTES = 50 * 1024 * 1024;
const MAX_LAUNCHER_BYTES = 5 * 1024 * 1024;

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const productFilename = context.packager.appInfo.productFilename;
  const appOutDir = context.appOutDir;
  const projectDir = context.packager.projectDir;
  const launcherSource = path.join(projectDir, 'launcher', LAUNCHER_FILE);
  const mainExe = path.join(appOutDir, `${productFilename}.exe`);
  const realExe = path.join(appOutDir, `${productFilename}${REAL_APP_SUFFIX}`);

  if (!fs.existsSync(launcherSource)) {
    throw new Error(
      `Launcher ${launcherSource} is missing. Run "npm run build:launcher" before electron-builder.`
    );
  }
  if (!fs.existsSync(mainExe)) {
    throw new Error(`Packaged executable not found: ${mainExe}`);
  }

  const launcherSize = fs.statSync(launcherSource).size;
  if (launcherSize > MAX_LAUNCHER_BYTES) {
    throw new Error(`Launcher ${launcherSource} is unexpectedly large (${launcherSize} bytes).`);
  }

  if (fs.existsSync(realExe)) {
    const mainSize = fs.statSync(mainExe).size;
    if (mainSize <= MAX_LAUNCHER_BYTES) {
      // Already processed (for example a second call in the same build): wrapper + app exe.
      console.log(`[after-pack] launcher already installed; leaving ${mainExe} and ${realExe} as is.`);
      return;
    }
    throw new Error(
      `Both ${realExe} and a non-launcher ${mainExe} exist. Remove the stale ${realExe} (or clean the output directory) and package again.`
    );
  }

  const mainSize = fs.statSync(mainExe).size;
  if (mainSize < MIN_ELECTRON_EXE_BYTES) {
    throw new Error(
      `Refusing to rename ${mainExe}: it is ${mainSize} bytes, which is too small for the Electron executable. Is extraFiles overwriting it?`
    );
  }

  fs.renameSync(mainExe, realExe);
  fs.copyFileSync(launcherSource, mainExe);

  const installedSize = fs.statSync(mainExe).size;
  if (installedSize !== launcherSize) {
    throw new Error(
      `Launcher copy verification failed: ${mainExe} is ${installedSize} bytes, expected ${launcherSize}.`
    );
  }

  console.log(
    `[after-pack] renamed ${productFilename}.exe -> ${productFilename}${REAL_APP_SUFFIX}; installed native launcher as ${productFilename}.exe (${launcherSize} bytes)`
  );
};
