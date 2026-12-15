import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, posix, relative, resolve } from 'node:path';

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function isOutside(root, path) {
  const rel = relative(root, path);
  return isAbsolute(rel) || rel === '..' || rel.startsWith('../');
}

export function checkEntry(root, entry) {
  if (!/^[\w.-]+(?:\/[\w.-]+)*\.(?:mjs|js)$/u.test(entry) || posix.normalize(entry) !== entry || entry.startsWith('../')) {
    throw new Error('Supply an explicit relative .mjs or ESM .js entry inside the application.');
  }
  const path = resolve(root, entry);
  if (!lstatSync(path).isFile() || isOutside(root, realpathSync(path))) throw new Error('The application entry must be an in-tree regular file.');
}

function describe(root, path, rel, stat) {
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(path);
    if (isAbsolute(target) || isOutside(root, realpathSync(path))) throw new Error(`Non-portable application symlink: ${rel}`);
    return [rel, 'link', target];
  }
  if (stat.isDirectory()) return [rel, 'directory'];
  if (!stat.isFile() || stat.mode & 0o7000) throw new Error(`Unsupported application file: ${rel}`);
  return [rel, 'file', stat.mode & 0o111, sha256(readFileSync(path))];
}

export function inventory(root, dir = root) {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      if (/^(?:\.git|\.env(?:\..*)?|\.npmrc|\.redemeine-.*)$/u.test(name)) throw new Error(`Prohibited application input: ${name}`);
      const path = resolve(dir, name);
      const stat = lstatSync(path);
      const record = describe(root, path, relative(root, path), stat);
      return stat.isDirectory() ? [record, ...inventory(root, path)] : [record];
    });
}

export function dependencyNotices(root, files) {
  return files.flatMap(([file, kind]) => {
    if (kind !== 'file' || !/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/u.test(file)) return [];
    const dir = posix.dirname(file);
    const { name, version, license } = JSON.parse(readFileSync(resolve(root, file), 'utf8'));
    const notices = readdirSync(resolve(root, dir))
      .sort()
      .filter((name) => /^(license|licence|notice|copying)([._-]|$)/iu.test(name));
    return [{ name, version, license: license ?? null, directory: `/app/${dir}`, notices }];
  });
}
