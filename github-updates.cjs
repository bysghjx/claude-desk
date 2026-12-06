// GitHub only supplies release metadata and the zip; the existing updater verifies and installs it.
const fs = require('./disk-fs.cjs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { newer, readZipEntry, UPDATE_FILE } = require('./updates.cjs');
const { normalizeUpdateNetwork } = require('./update-network.cjs');
const { VERSION_SOURCE, validVersion, prereleaseVersion } = require('./update-version.cjs');

const REPOSITORY = 'https://github.com/bysghjx/claude-desk';
const RELEASES = REPOSITORY + '/releases';
const API = 'https://api.github.com/repos/bysghjx/claude-desk/releases/latest';
const CHECK_INTERVAL = 60 * 60 * 1000;
const VERSION = new RegExp('^v?(' + VERSION_SOURCE + ')$(?![\\s\\S])');
const PACKAGE = new RegExp('^ClaudeDesk-(' + VERSION_SOURCE + ')-to-(' + VERSION_SOURCE + ')-update[.]zip$(?![\\s\\S])');
const DIGEST = /^sha256:([a-f0-9]{64})$/i;

function releaseInfo(release, version, includePrerelease = false) {
  const to = VERSION.exec(release.tag_name)?.[1];
  const prerelease = Boolean(release.prerelease || prereleaseVersion(to));
  if (release.draft || !to || (prerelease && !includePrerelease)) throw Error('GitHub 返回的不是受支持的正式版本或所选更新通道的版本');
  const releaseUrl = RELEASES + '/tag/' + encodeURIComponent(release.tag_name);
  if (!newer(to, version)) return { status: 'current', version: to, releaseUrl };
  for (const asset of release.assets || []) {
    const match = PACKAGE.exec(asset.name);
    if (!match || match[1] !== version || match[2] !== to || asset.state !== 'uploaded') continue;
    let url;try { url = new URL(asset.browser_download_url); } catch { continue; }
    if (url.origin !== 'https://github.com' || url.username || url.password || !url.pathname.startsWith('/bysghjx/claude-desk/releases/download/')) continue;
    if (!Number.isSafeInteger(asset.id) || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 2 ** 31 || !DIGEST.test(asset.digest || '')) continue;
    return { status: 'available', version: to, prerelease, releaseUrl, update: { file: 'github:' + asset.id, source: 'github', prerelease, name: asset.name, from: version, to, size: asset.size, url: url.href, sha256: DIGEST.exec(asset.digest)[1].toLowerCase() } };
  }
  // A locally built Beta may have no published delta base. Use the stable full
  // package and its independently hashed release manifest in that case.
  if (prereleaseVersion(version) && !prerelease) {
    const full = (release.assets || []).find(a => a.name === `ClaudeDesk-${to}-win-x64.zip` && validAsset(a));
    const manifest = (release.assets || []).find(a => a.name === to + '.json' && validAsset(a) && a.size <= 4 * 1024 * 1024);
    if (full && manifest) return { status: 'available', version: to, prerelease: false, releaseUrl, update: {
      file: 'github:' + full.id, source: 'github', full: true, prerelease: false, name: full.name, from: version, to,
      size: full.size, url: full.browser_download_url, sha256: DIGEST.exec(full.digest)[1].toLowerCase(),
      manifest: { size: manifest.size, url: manifest.browser_download_url, sha256: DIGEST.exec(manifest.digest)[1].toLowerCase() }
    } };
  }
  return { status: 'manual', version: to, prerelease, releaseUrl };
}

function validAsset(asset) {
  let url; try { url = new URL(asset.browser_download_url); } catch { return false; }
  return asset.state === 'uploaded' && Number.isSafeInteger(asset.id) && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= 2 ** 31 && DIGEST.test(asset.digest || '') &&
    url.origin === 'https://github.com' && !url.username && !url.password && url.pathname.startsWith('/bysghjx/claude-desk/releases/download/');
}

class GitHubUpdates {
  constructor({ version, downloadDir, fetch = globalThis.fetch, now = Date.now, network = {} }) {
    Object.assign(this, { version, downloadDir, fetch, now });
    this.network = normalizeUpdateNetwork(network);
    this.checkRevision = 0; this.checkedAt = 0; this.result = null; this.checking = null; this.downloading = null;
  }
  async configure(network) {
    const next = normalizeUpdateNetwork(network);
    if (this.downloading) throw Error('请等待更新包下载完成后再修改更新设置');
    if (this.checking) await this.checking;
    if (this.downloading) throw Error('请等待更新包下载完成后再修改更新设置');
    this.network = next; this.invalidate();
    return next;
  }
  invalidate() { this.checkRevision++; this.result = null; this.checkedAt = 0; }
  async check(force = false) {
    if (this.checking) return this.checking;
    const interval = this.result?.status === 'error' ? 60000 : CHECK_INTERVAL;
    if (!force && this.result && this.now() - this.checkedAt < interval) return this.result;
    const revision = this.checkRevision;
    this.checking = (async () => {
      try {
        const options = { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ClaudeDesk/' + this.version, 'X-GitHub-Api-Version': '2022-11-28' }, signal: AbortSignal.timeout(15000) };
        const request = async url => {
          const response = await this.fetch(url, options, this.network.updateProxy);
          if ([403, 429].includes(response.status)) throw Error('GitHub 暂时限制了检查频率，请稍后重试');
          if (!response.ok && response.status !== 404) throw Error('GitHub 检查失败（HTTP ' + response.status + '）');
          return response;
        };
        if (!this.network.updatePrerelease) {
          const response = await request(API);
          return response.status === 404 ? { status: 'empty', releaseUrl: RELEASES } : releaseInfo(await response.json(), this.version);
        }
        // GitHub's /latest endpoint excludes prereleases. Compare published versions across the list.
        let latest, stable, page = 1;
        while (true) {
          const response = await request(API.replace('/latest', '?per_page=100&page=' + page));
          if (response.status === 404) break;
          const releases = await response.json();
          if (!Array.isArray(releases)) throw Error('GitHub 版本列表格式无效');
          for (const item of releases) {
            const version = VERSION.exec(item.tag_name)?.[1];
            if (!item.draft && validVersion(version) && (!latest || newer(version, VERSION.exec(latest.tag_name)[1]))) latest = item;
            if (!item.draft && !item.prerelease && validVersion(version) && !prereleaseVersion(version) && (!stable || newer(version, VERSION.exec(stable.tag_name)[1]))) stable = item;
          }
          if (!/rel="next"/.test(response.headers.get('link') || '')) break;
          page++;
        }
        // Beta users graduate to an available newer stable release first, even if
        // the preview channel also offers the next development version.
        if (prereleaseVersion(this.version) && stable && newer(VERSION.exec(stable.tag_name)[1], this.version)) latest = stable;
        return latest ? releaseInfo(latest, this.version, true) : { status: 'empty', releaseUrl: RELEASES };
      } catch (e) {
        return { status: 'error', message: '无法检查 GitHub 更新：' + e.message, releaseUrl: RELEASES };
      }
    })();
    try {
      const result = await this.checking;
      if (revision === this.checkRevision) { this.result = result; this.checkedAt = this.now(); }
      return result;
    }
    finally { this.checking = null; }
  }
  async download(update, progress = () => {}) {
    if (this.downloading) throw Error('更新包正在下载，请稍候');
    this.downloading = true;
    let partial, output;
    try {
      fs.mkdirSync(this.downloadDir, { recursive: true });
      // The digest makes the cached file specific to these exact release bytes.
      output = path.join(this.downloadDir, update.sha256 + '-' + update.name);
      if (fs.existsSync(output)) {
        const { hashFile } = require('./updates.cjs');
        if (fs.statSync(output).size === update.size && await hashFile(output) === update.sha256) return output;
        fs.rmSync(output);
      }
      partial = output + '.part';
      const urls = [update.url];
      if (this.network.updateMirror) urls.push(this.network.updateMirror + update.url);
      let firstError;
      for (let i = 0; i < urls.length; i++) {
        const route = i ? 'mirror' : this.network.updateProxy ? 'proxy' : 'direct';
        try {
          progress({ file: update.file, received: 0, total: update.size, route });
          await this.downloadFile(urls[i], update, partial, event => progress({ ...event, route }));
          fs.renameSync(partial, output);
          return output;
        } catch (e) {
          fs.rmSync(partial, { force: true });
          // A different server cannot fix a local disk failure.
          if (['ENOSPC', 'EACCES', 'EPERM', 'EIO', 'EROFS'].includes(e.code)) throw e;
          if (i === urls.length - 1) throw firstError ? Error('GitHub 下载失败：' + firstError.message + '；加速下载也失败：' + e.message) : e;
          firstError = e;
        }
      }
    } finally {
      try { if (partial) fs.rmSync(partial, { force: true }); }
      finally { this.downloading = false; }
    }
  }
  async fullManifest(update) {
    if (!update.full || !update.manifest) return null;
    const expected = update.manifest;
    const response = await this.fetch(expected.url, { signal: AbortSignal.timeout(15000) }, this.network.updateProxy);
    if (!response.ok || !response.body) throw Error('下载完整包文件清单失败');
    let size = 0; const chunks = [];
    for await (const chunk of response.body) { size += chunk.length; if (size > expected.size) throw Error('完整包文件清单大小不一致'); chunks.push(Buffer.from(chunk)); }
    const bytes = Buffer.concat(chunks);
    if (size !== expected.size || createHash('sha256').update(bytes).digest('hex') !== expected.sha256) throw Error('完整包文件清单校验失败');
    const manifest = JSON.parse(bytes.toString('utf8'));
    if (manifest.app !== 'ClaudeDesk' || manifest.version !== update.to || !manifest.files || Array.isArray(manifest.files) || typeof manifest.files !== 'object' || !Object.keys(manifest.files).length) throw Error('完整包文件清单内容无效');
    for (const [rel, hash] of Object.entries(manifest.files)) { require('./updates.cjs').safe(rel); if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('完整包文件清单哈希无效'); }
    return manifest;
  }
  async downloadFile(url, update, partial, progress) {
    const controller = new AbortController();
    let timer;
    const timeout = (ms, message) => { clearTimeout(timer); timer = setTimeout(() => controller.abort(Error(message)), ms); timer.unref?.(); };
    timeout(15000, '连接下载地址超时');
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60 * 1000)]);
      const response = await this.fetch(url, { signal }, this.network.updateProxy);
      if (!response.ok || !response.body) throw Error('下载失败（HTTP ' + response.status + '）');
      timeout(30000, '更新包下载连续 30 秒没有收到数据');
      let received = 0, notifiedAt = 0;
      const hash = createHash('sha256');
      const counter = new Transform({ transform: (chunk, encoding, done) => {
        timeout(30000, '更新包下载连续 30 秒没有收到数据');
        received += chunk.length;
        if (received > update.size) return done(Error('更新包大小与 GitHub 记录不一致'));
        hash.update(chunk);
        if (this.now() - notifiedAt >= 250 || received === update.size) { progress({ file: update.file, received, total: update.size }); notifiedAt = this.now(); }
        done(null, chunk);
      } });
      await pipeline(Readable.fromWeb(response.body), counter, fs.createWriteStream(partial), { signal });
      if (received !== update.size || hash.digest('hex') !== update.sha256) throw Error('更新包下载不完整或 SHA-256 校验失败，请重试');
      if (update.full) {
        const entry = readZipEntry(partial, 'ClaudeDesk/claude-desk-version.json') || readZipEntry(partial, 'ClaudeDesk\\claude-desk-version.json');
        const info = JSON.parse(entry?.toString('utf8') || '{}');
        if (info.app !== 'ClaudeDesk' || info.version !== update.to) throw Error('GitHub 完整包内容与发布版本不一致');
      } else {
        const info = JSON.parse(readZipEntry(partial, UPDATE_FILE)?.toString('utf8') || '{}');
        if (info.app !== 'ClaudeDesk' || info.from !== this.version || info.to !== update.to) throw Error('GitHub 更新包内容与发布版本不一致');
      }
    } catch (e) {
      throw controller.signal.aborted ? controller.signal.reason : e;
    } finally {
      clearTimeout(timer); controller.abort();
    }
  }
}

module.exports = { GitHubUpdates, releaseInfo, CHECK_INTERVAL, RELEASES, REPOSITORY };
