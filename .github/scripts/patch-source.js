'use strict';

/**
 * Patch-source addressing: which forge a `patch_repos[*].repo` value points at,
 * and how its patches bundle is located and verified.
 *
 * A bare `owner/repo` is GitHub. `gitlab:` and `codeberg:` select the public
 * forges. Encoding the forge in the existing `repo` string
 * keeps one identity flowing through `patches.json` keys, `patchSlug`, caches,
 * README tables and `detect-new-repos.js` untouched — only the functions that
 * build URLs parse it.
 *
 * GitLab bundles are resolved through the **generic package registry**, not the
 * Releases API, because that registry is the only gitlab.com endpoint that
 * publishes a per-file SHA-256 (`file_sha256`). GitLab's release API exposes
 * asset links with no digest at all, so a release-driven route could not
 * satisfy the integrity gate that `gh_asset_sha256` provides on GitHub. Every
 * function here fails closed when a digest is missing.
 *
 * Codeberg uses Forgejo release attachments and publisher SHA-256 files.
 */

const GITLAB_API = 'https://gitlab.com/api/v4';
const CODEBERG = 'https://codeberg.org';

const NAMESPACE = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
const GITHUB_SLUG = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*\/[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MPP_FILE = /^patches-[A-Za-z0-9._+-]+\.mpp$/;
/** A version with a pre-release part: 1.2.3-dev.4, 1.2.3-rc1, 1.2.3-beta. */
const PRERELEASE = /[-+]/;

/** Forges this builder can verify end to end. */
const SUPPORTED_HOSTS = ['github', 'gitlab', 'codeberg'];
const SOURCE_FORMAT = 'owner/repo, gitlab:group[/subgroup]/project, or codeberg:owner/repo';

/**
 * Parse a `repo` value into `{ host, repo, projectPath }`.
 *
 * Only fixed forge hosts are supported; repo values are identities, not URLs.
 */
function parsePatchSource(repo) {
  if (typeof repo !== 'string' || !repo) {
    throw new Error(`Patch source must be a non-empty string: ${SOURCE_FORMAT}`);
  }
  const colon = repo.indexOf(':');
  if (colon === -1) {
    if (!GITHUB_SLUG.test(repo)) throw new Error(`Patch source "${repo}" is not an "owner/repo" GitHub slug`);
    return { host: 'github', repo, projectPath: repo };
  }
  const host = repo.slice(0, colon);
  const projectPath = repo.slice(colon + 1);
  if (host === 'github' || !SUPPORTED_HOSTS.includes(host)) {
    throw new Error(`Unsupported patch source host "${host}" in "${repo}". Supported: ${SOURCE_FORMAT}.`);
  }
  const parts = projectPath.split('/');
  if (parts.length < 2 || (host === 'codeberg' && parts.length !== 2) || !parts.every(part => NAMESPACE.test(part))) {
    throw new Error(`Patch source "${repo}" is not a supported project path. Expected ${SOURCE_FORMAT}.`);
  }
  return { host, repo, projectPath };
}

/** True when `repo` addresses GitHub. */
function isGitHubSource(repo) {
  return parsePatchSource(repo).host === 'github';
}

/** `owner%2Fproject` — GitLab's URL-encoded project id. */
function gitlabProjectId(source) {
  return encodeURIComponent(source.projectPath);
}

/**
 * Per-tag raw file, GitLab's equivalent of raw.githubusercontent.com. Both the
 * ref and the file path are URL-encoded (GitLab wants `%2F` inside the path
 * segment). Returns 404 for an absent file, so the resolver's "only 404 means
 * absence" rule carries over unchanged.
 */
function gitlabRawFileUrl(source, ref, filePath) {
  if (!ref) throw new Error('GitLab raw file lookups require a ref');
  return `${GITLAB_API}/projects/${gitlabProjectId(source)}/repository/files/`
    + `${encodeURIComponent(filePath)}/raw?ref=${encodeURIComponent(ref)}`;
}

function gitlabPackagesUrl(source) {
  return `${GITLAB_API}/projects/${gitlabProjectId(source)}/packages`
    + '?package_type=generic&per_page=100&order_by=created_at&sort=desc';
}

function gitlabPackageFilesUrl(source, packageId) {
  if (!Number.isSafeInteger(packageId)) throw new Error('GitLab package id must be an integer');
  return `${GITLAB_API}/projects/${gitlabProjectId(source)}/packages/${packageId}/package_files?per_page=100`;
}

function gitlabDownloadUrl(source, packageName, packageVersion, fileName) {
  return `${GITLAB_API}/projects/${gitlabProjectId(source)}/packages/generic/`
    + `${encodeURIComponent(packageName)}/${encodeURIComponent(packageVersion)}/${encodeURIComponent(fileName)}`;
}

/** `v1.54.0` and `1.54.0` both address package version `1.54.0`. */
function packageVersion(tag) {
  return String(tag ?? '').replace(/^v/, '');
}

/** The tag identity we report back for a resolved package version. */
function packageTag(version) {
  return `v${version}`;
}

/**
 * Pick one generic package. With an explicit `tag` the match is exact — a pin
 * never silently slides to another version. Without one, the newest package by
 * `created_at` wins, preferring a stable version on `main` and a pre-release
 * version on any other branch, mirroring `resolve-tag.sh`'s channel choice on
 * GitHub. Falls back to the newest of any kind so a project that only ships
 * one channel still builds.
 */
function selectGitlabPackage(packages, { tag = '', branch = 'main' } = {}) {
  if (!Array.isArray(packages)) throw new Error('Malformed GitLab packages response');
  const generic = packages.filter((p) => p
    && p.package_type === 'generic'
    && (p.status === undefined || p.status === 'default')
    && typeof p.name === 'string' && p.name
    && typeof p.version === 'string' && p.version);
  if (!generic.length) throw new Error('No generic packages published; a GitLab patch source must publish its patches-*.mpp to the generic package registry');
  const newestFirst = [...generic].sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
  if (tag) {
    const wanted = packageVersion(tag);
    const exact = newestFirst.find((p) => p.version === wanted);
    if (!exact) throw new Error(`No GitLab generic package with version ${wanted} (from tag ${tag})`);
    return exact;
  }
  const stable = (p) => !PRERELEASE.test(p.version);
  const preferred = branch === 'main'
    ? newestFirst.find(stable)
    : newestFirst.find((p) => !stable(p));
  return preferred || newestFirst[0];
}

/**
 * Pick the `patches-*.mpp` package file and return its digest.
 *
 * Fails closed on every ambiguity: no matching file, more than one distinct
 * file name, or a missing/malformed `file_sha256`. Re-uploads of the same file
 * name produce several rows; the newest is what the download endpoint serves,
 * so that is the row whose digest we trust.
 */
function selectGitlabMppFile(files) {
  if (!Array.isArray(files)) throw new Error('Malformed GitLab package_files response');
  const matches = files.filter((f) => f && typeof f.file_name === 'string' && MPP_FILE.test(f.file_name));
  if (!matches.length) throw new Error('GitLab package publishes no patches-*.mpp file');
  const names = new Set(matches.map((f) => f.file_name));
  if (names.size !== 1) throw new Error(`Expected exactly one patches-*.mpp file name, got: ${[...names].sort().join(', ')}`);
  const newest = matches.reduce((a, b) => (String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')) > 0 ? b : a));
  if (typeof newest.file_sha256 !== 'string' || !SHA256.test(newest.file_sha256)) {
    throw new Error(`GitLab package file ${newest.file_name} has no SHA-256 (file_sha256); refusing an unverifiable patches bundle`);
  }
  return newest;
}

/**
 * Shape a selected package + file as the release object the metadata resolver
 * already consumes, so GitLab joins the existing GitHub flow instead of
 * becoming a second, unrelated code path. `digest` carries the registry's
 * `file_sha256`, which `deriveMetadata`'s `verifiedAsset` enforces verbatim.
 */
function gitlabBundle(source, pkg, file) {
  const url = gitlabDownloadUrl(source, pkg.name, pkg.version, file.file_name);
  return {
    tag_name: packageTag(pkg.version),
    assets: [{
      name: file.file_name,
      url,
      browser_download_url: url,
      digest: `sha256:${file.file_sha256}`,
      size: file.size,
    }],
  };
}

/**
 * Resolve a GitLab patch source to `{ tag_name, assets: [mpp] }`.
 *
 * `request(url)` is the caller's JSON fetcher (the metadata resolver's, in
 * production) so retries, timeouts, the HTTPS/credential gate and request
 * de-duplication are shared rather than reimplemented.
 */
async function resolveGitlabBundle(source, { tag = '', branch = 'main', request }) {
  if (typeof request !== 'function') throw new Error('resolveGitlabBundle requires a request function');
  const pkg = selectGitlabPackage(await request(gitlabPackagesUrl(source)), { tag, branch });
  const file = selectGitlabMppFile(await request(gitlabPackageFilesUrl(source, pkg.id)));
  return gitlabBundle(source, pkg, file);
}

function codebergReleaseApi(source, tag) {
  return `${CODEBERG}/api/v1/repos/${source.projectPath}/releases${tag ? `/tags/${encodeURIComponent(tag)}` : ''}`;
}

function codebergRawFileUrl(source, tag, file) {
  return `${CODEBERG}/${source.projectPath}/raw/tag/${encodeURIComponent(tag)}/${encodeURIComponent(file)}`;
}

function codebergAsset(source, tag, asset) {
  const url = `${CODEBERG}/${source.projectPath}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`;
  if (asset.browser_download_url !== url) throw new Error(`Unexpected Codeberg asset URL for ${asset.name}`);
  return asset;
}

function codebergChecksum(bytes, name, individual) {
  const text = bytes.toString('utf8');
  const rows = text.split(/\r?\n/).flatMap(line => {
    const match = /^([a-fA-F0-9]{64})[ \t]+\*?(.+)$/.exec(line);
    return match?.[2] === name || match?.[2] === `./${name}` ? [match[1].toLowerCase()] : [];
  });
  if (individual && /^[a-fA-F0-9]{64}$/.test(text.trim())) return text.trim().toLowerCase();
  if (rows.length !== 1) throw new Error(`Expected one SHA-256 checksum for ${name}`);
  return rows[0];
}

async function resolveCodebergRelease(source, { tag, branch = 'main', request }) {
  const usable = r => r && r.draft === false && Array.isArray(r.assets)
    && typeof r.tag_name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+/-]*$/.test(r.tag_name)
    && !r.tag_name.split('/').some(part => !part || part === '.' || part === '..');
  const hasMpp = r => r.assets.some(a => MPP_FILE.test(a?.name));
  let release;
  if (tag) {
    release = await request(codebergReleaseApi(source, tag));
    if (!usable(release) || release.tag_name !== tag) throw new Error(`No published Codeberg release for ${tag}`);
  } else {
    let fallback;
    for (let page = 1; page <= 10; page++) {
      const list = await request(`${codebergReleaseApi(source)}?limit=50&page=${page}`);
      if (!Array.isArray(list)) throw new Error('Malformed Codeberg releases response');
      const candidates = list.filter(r => usable(r) && hasMpp(r));
      fallback ||= candidates[0];
      release = candidates.find(r => (r.prerelease === true || /(?:^|[-.])(?:dev|alpha|beta|rc)(?:[.\d-]|$)/i.test(r.tag_name)) === (branch !== 'main'));
      if (release || list.length < 50) break;
    }
    release ||= fallback;
    if (!release) throw new Error('No Codeberg release with a patches-*.mpp attachment');
  }
  const assets = release.assets.filter(a => MPP_FILE.test(a?.name));
  if (assets.length !== 1) throw new Error('Expected exactly one patches-*.mpp attachment on Codeberg');
  return { release, asset: codebergAsset(source, release.tag_name, assets[0]) };
}

async function resolveCodebergBundle(source, options) {
  const { release, asset } = await resolveCodebergRelease(source, options);
  if (typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
    return { tag_name: release.tag_name, assets: [{ ...asset, url: asset.browser_download_url }] };
  }
  const sidecar = release.assets.find(a => a?.name === `${asset.name}.sha256`);
  const sums = sidecar || release.assets.find(a => a?.name === 'SHA256SUMS.txt' || a?.name === 'SHA256SUMS');
  if (!sums) throw new Error(`Codeberg release ${release.tag_name} is missing a SHA-256 checksum attachment`);
  const bytes = await options.request(codebergAsset(source, release.tag_name, sums).browser_download_url, { binary: true });
  const digest = codebergChecksum(bytes, asset.name, Boolean(sidecar));
  return { tag_name: release.tag_name, assets: [{ ...asset, url: asset.browser_download_url, digest: `sha256:${digest}` }] };
}

function resolvePatchBundle(source, options) {
  if (source.host === 'gitlab') return resolveGitlabBundle(source, options);
  if (source.host === 'codeberg') return resolveCodebergBundle(source, options);
  throw new Error('Bundle resolver requires a GitLab or Codeberg source');
}

async function resolvePatchTag(source, options) {
  if (source.host === 'codeberg') return (await resolveCodebergRelease(source, options)).release.tag_name;
  return (await resolvePatchBundle(source, options)).tag_name;
}

module.exports = {
  GITLAB_API,
  SUPPORTED_HOSTS,
  SOURCE_FORMAT,
  parsePatchSource,
  isGitHubSource,
  gitlabProjectId,
  gitlabRawFileUrl,
  gitlabPackagesUrl,
  gitlabPackageFilesUrl,
  gitlabDownloadUrl,
  packageVersion,
  packageTag,
  selectGitlabPackage,
  selectGitlabMppFile,
  gitlabBundle,
  resolveGitlabBundle,
  codebergReleaseApi,
  codebergRawFileUrl,
  resolvePatchBundle,
  resolvePatchTag,
};
