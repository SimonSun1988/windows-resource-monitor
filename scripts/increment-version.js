/**
 * Patch Version Increment Script (`npm run dist` pre-build step).
 * 版號遞增腳本（供 `npm run dist` 在打包前自動更新修訂號）。
 *
 * Reads `package.json`, increments the SemVer patch number (`x.y.z`),
 * and writes formatted JSON with 2-space indentation and a trailing newline.
 * Run `npx electron-builder --win` directly when you build without a version bump.
 * 讀取 `package.json` 並將 SemVer 修訂號（`x.y.z` 第三段）加一，再以雙空白縮排與結尾換行寫回檔案。
 * 若只需打包 Windows 執行檔而不遞增版號，請直接執行 `npx electron-builder --win`。
 */

const fs = require('fs');
const path = require('path');

const packageJsonPath = path.join(__dirname, '../package.json');
const packageJson = require(packageJsonPath);

// Parse the `major.minor.patch` string and increment only the patch segment.
// 拆解 `major.minor.patch` 版號字串，僅將第三段修訂號加一。
const versionParts = packageJson.version.split('.');
versionParts[2] = parseInt(versionParts[2], 10) + 1;
const newVersion = versionParts.join('.');

packageJson.version = newVersion;

fs.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n');
console.log(`Version bumped to ${newVersion}`);
