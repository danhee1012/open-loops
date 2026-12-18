import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { LIMITS, ID_PATTERN } from './constants.js';
import { ValidationError } from './store.js';

const TYPE_BY_EXTENSION = Object.freeze({
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'],
  html: ['html', 'htm'],
  markdown: ['md', 'markdown'],
  diff: ['diff', 'patch'],
  text: [
    'txt', 'js', 'ts', 'jsx', 'tsx', 'json', 'css', 'py', 'sh', 'yml', 'yaml', 'toml',
    'rs', 'go', 'java', 'c', 'h', 'cpp', 'sql', 'log', 'csv', 'xml',
  ],
});

const STORED_NAME_PATTERN = /^\d+-[A-Za-z0-9._-]+$/;
const UNSAFE_NAME_CHARS = /[^A-Za-z0-9._-]/g;
const URL_PATTERN = /^https?:\/\//i;

const artifactDir = (root, id) => path.join(root, 'artifacts', id);

export function detectType(name) {
  const extension = path.extname(name).slice(1).toLowerCase();
  const match = Object.entries(TYPE_BY_EXTENSION).find(([, extensions]) => extensions.includes(extension));
  return match ? match[0] : 'file';
}

export function parseArtifactArg(value) {
  return URL_PATTERN.test(value) ? { kind: 'url', value } : { kind: 'path', value };
}

export function parseTextArtifactArg(value) {
  const separator = value.indexOf('=');
  if (separator <= 0) {
    throw new ValidationError('A text artifact is written as name=text, for example change.diff=...');
  }
  return { kind: 'text', name: value.slice(0, separator), value: value.slice(separator + 1) };
}

function storedName(index, name) {
  return `${index}-${path.basename(name).replace(UNSAFE_NAME_CHARS, '_')}`;
}

function checkSize(bytes, label) {
  if (bytes > LIMITS.artifactBytes) {
    const megabytes = LIMITS.artifactBytes / (1024 * 1024);
    throw new ValidationError(`Artifact ${label} is larger than ${megabytes} MB.`);
  }
}

async function statSource(source) {
  try {
    return await fs.stat(source);
  } catch (error) {
    throw new ValidationError(`Artifact not found: ${source} (${error.code ?? error.message})`);
  }
}

async function snapshotPath(dir, index, spec, cwd) {
  const source = path.resolve(cwd, spec.value);
  const stats = await statSource(source);
  if (stats.isDirectory()) throw new ValidationError(`Artifact ${source} is a directory; attach a file.`);
  checkSize(stats.size, source);
  const name = path.basename(source);
  const file = storedName(index, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.copyFile(source, path.join(dir, file));
  return { name, type: detectType(name), file };
}

async function snapshotText(dir, index, spec) {
  checkSize(Buffer.byteLength(spec.value), spec.name);
  const file = storedName(index, spec.name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, file), spec.value);
  return { name: spec.name, type: detectType(spec.name), file };
}

function snapshotOne(dir, index, spec, cwd) {
  if (spec.kind === 'url') return { name: spec.value, type: 'link', url: spec.value };
  if (spec.kind === 'text') return snapshotText(dir, index, spec);
  return snapshotPath(dir, index, spec, cwd);
}

/** Copies every artifact into the store. On any failure nothing is left behind. */
export async function snapshotArtifacts(root, id, specs, cwd) {
  if (!ID_PATTERN.test(id)) throw new ValidationError('Item id must be six lowercase letters or digits.');
  if (specs.length > LIMITS.artifacts) {
    throw new ValidationError(`${specs.length} artifacts given; attach ${LIMITS.artifacts} or fewer.`);
  }
  const dir = artifactDir(root, id);
  try {
    const artifacts = [];
    for (const [index, spec] of specs.entries()) {
      artifacts.push(await snapshotOne(dir, index, spec, cwd));
    }
    return artifacts;
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Returns the absolute path of a stored artifact, or null for anything outside the item's folder. */
export function resolveArtifact(root, id, file) {
  if (!ID_PATTERN.test(String(id)) || !STORED_NAME_PATTERN.test(String(file))) return null;
  const dir = artifactDir(root, id);
  const resolved = path.resolve(dir, file);
  if (!resolved.startsWith(dir + path.sep) || !existsSync(resolved)) return null;
  return resolved;
}

export async function removeArtifacts(root, id) {
  if (!ID_PATTERN.test(String(id))) return;
  await fs.rm(artifactDir(root, id), { recursive: true, force: true });
}
