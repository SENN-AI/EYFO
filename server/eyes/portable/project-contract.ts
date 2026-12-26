import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { DOMParser, onWarningStopParsing, type Element as XmlElement } from '@xmldom/xmldom';
import sharp from 'sharp';
import { z } from 'zod';
import { designSchema, hash, id } from './font-guard';
import { check, distinctPaths, fileName, PortableError, projectRoot, readProjectFile } from './path-guard';

const name = z.string().min(1).max(512);
const fileRef = z.strictObject({ path: name, sha256: hash });
const asset = fileRef.extend({ assetId: id, originalName: name });
const template = z.strictObject({
  templateId: id, templateVersion: z.int().positive(), slots: z.array(id),
  feedback: z.boolean(), aspectRatio: z.number().positive(),
});
const version = z.strictObject({
  versionId: id, operationId: id, preview: fileRef, design: fileRef, template,
  layout: z.strictObject({
    mainStroke: z.number().nonnegative(), secondaryStroke: z.number().nonnegative(),
    gap: z.number().nonnegative(), radius: z.number().nonnegative(),
  }),
});
const manifest = z.strictObject({
  schemaVersion: z.literal(1), projectId: id, currentVersionId: id,
  board: z.strictObject({
    boardId: id, name, selectedVersionId: id,
    nodes: z.array(z.strictObject({
      nodeId: id, versionId: id, locked: z.boolean(), x: z.number(), y: z.number(),
    })),
  }),
  assets: z.array(asset), versions: z.array(version).min(1),
  history: z.array(z.strictObject({
    runId: id, status: z.enum(['adopted', 'retained', 'failed', 'canceled']), versionId: id.optional(),
  })),
});
export type Manifest = z.infer<typeof manifest>;
export type FileRef = z.infer<typeof fileRef>;
export const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

const sensitiveKey = /token|password|secret|credential|authorization|apikey|accesskey|cookie|session|clipath|executable|account|private|caselibrary|globalpref|preferencesbackup|request|payload|prompt|headers|command|argv|endpoint|^body$|^env$|^prototype$|^proto$|^constructor$/i;
const secret = /(?:bearer|basic)\s+\S+|(?:token|password|secret|api[ _-]?key|cookie|authorization|request[ _-]?body|private[ _-]?(?:case[ _-]?)?library|global[ _-]?preferences|cli[ _-]?path|credentials?|prompt|payload|headers|session[ _-]?id)["']?\s*[:=]|(?:sk-|gh[pousr]_|github_pat_|AKIA|AIza)[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN .*PRIVATE KEY/i;

function scanString(value: string) {
  const normalized = value.normalize('NFKC');
  // Free text is inert copy, never an envelope for serialized objects or
  // arrays. Reject path starts even inside punctuation and Unicode brackets.
  const structure = /[{\[]\s*(?:["'{\[]|true\b|false\b|null\b|-?\d+\s*,)|["'][^"'\r\n]+["']\s*:/;
  const localPath = /\\|(?:^|[^a-zA-Z0-9])\/|[a-z]:\/|\/(?:bin|sbin|usr|etc|var|opt|tmp|Users|home|root|Applications|Library|System|Volumes)\/|(?:file|https?|data):|%2f|%5c|[\x00-\x08\x0b\x0c\x0e-\x1f]/iu;
  check(!secret.test(normalized) && !structure.test(normalized) && !localPath.test(normalized), 'private_data');
}

function scan(value: unknown, inspect = scanString, depth = 0) {
  check(depth < 64, 'invalid_document');
  if (typeof value === 'string') inspect(value);
  if (!value || typeof value !== 'object') return;
  check(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype, 'invalid_document');
  for (const [key, child] of Object.entries(value)) {
    inspect(key);
    check(!sensitiveKey.test(key.normalize('NFKC').replace(/[^a-z0-9]/gi, '')), 'private_data');
    scan(child, inspect, depth + 1);
  }
}

// JSON.parse keeps the last duplicate key, which would hide earlier private values.
function parseDocument(bytes: Buffer, inspect = scanString) {
  check(bytes.length <= 16 << 20, 'file_too_large');
  try {
    const raw = new TextDecoder('utf8', { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(raw);
    const objects: Set<string>[] = [];
    for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
      if (token === '{') objects.push(new Set());
      else if (token === '}') objects.pop();
      else if (token.endsWith(':')) {
        const key = JSON.parse(token.slice(0, -1));
        const keys = objects.at(-1);
        check(keys && !keys.has(key), 'duplicate_key');
        keys.add(key);
      }
    }
    scan(value, inspect);
    return value;
  } catch (error) {
    if (error instanceof PortableError) throw error;
    throw new PortableError('invalid_document');
  }
}

const unique = (ids: string[]) => check(new Set(ids).size === ids.length, 'duplicate_id');
export const filesOf = (m: Manifest) => [...m.assets, ...m.versions.flatMap(v => [v.preview, v.design])];

function validate(value: unknown) {
  const parsed = manifest.safeParse(value);
  check(parsed.success, 'invalid_manifest');
  const m = parsed.data;
  const versions = new Set(m.versions.map(v => v.versionId));
  unique(m.assets.map(a => a.assetId));
  unique(m.versions.map(v => v.versionId));
  unique(m.versions.map(v => v.operationId));
  unique(m.history.map(h => h.runId));
  unique(m.board.nodes.map(n => n.nodeId));
  check(versions.has(m.currentVersionId) && versions.has(m.board.selectedVersionId) &&
    m.board.nodes.every(n => versions.has(n.versionId)) &&
    m.history.every(h => !h.versionId || versions.has(h.versionId)), 'unknown_version');
  distinctPaths(filesOf(m).map(f => f.path));
  for (const a of m.assets) {
    check(a.path === fileName('asset', a.assetId) && !a.originalName.includes('/'), 'asset_name_mismatch');
  }
  for (const v of m.versions) {
    unique(v.template.slots);
    check(v.preview.path === fileName('preview', v.versionId) &&
      v.design.path === fileName('design', v.versionId), 'version_name_mismatch');
  }
  return m;
}

export function serializeManifest(value: unknown) {
  scan(value);
  const clean = validate(value);
  scan(clean);
  const bytes = Buffer.from(JSON.stringify(clean));
  check(bytes.length <= 16 << 20, 'file_too_large');
  return bytes;
}

const future = z.object({
  schemaVersion: z.int().gt(1), projectId: id, currentVersionId: id,
  versions: z.array(z.object({ versionId: id, preview: fileRef })),
});

export function loadManifest(bytes: Buffer) {
  const value = parseDocument(bytes);
  const header = z.object({ schemaVersion: z.int().gt(1) }).safeParse(value);
  if (header.success) {
    const readOnly = { offline: true, readOnly: true, schemaVersion: header.data.schemaVersion } as const;
    const next = future.safeParse(value);
    if (next.success) {
      const { currentVersionId, versions, projectId } = next.data;
      const matches = versions.filter(v => v.versionId === currentVersionId);
      const distinct = new Set(versions.map(v => v.versionId)).size === versions.length;
      if (distinct && matches.length === 1 && matches[0].preview.path === fileName('preview', currentVersionId)) {
        return { ...readOnly, projectId, currentVersionId, preview: matches[0].preview } as const;
      }
    }
    return { ...readOnly, code: 'read_only_no_preview' } as const;
  }
  check(value && typeof value === 'object' && !Array.isArray(value), 'invalid_manifest');
  const { pendingTasks, externalInstructions, unsettledRuns, ...rest } = value as Record<string, unknown>;
  const stripped = [pendingTasks, externalInstructions, unsettledRuns].some(v => v !== undefined);
  return { offline: true, readOnly: false, manifest: validate(rest), stripped } as const;
}

const c2paUuid = Buffer.from('6332706100110010800000aa00389b71', 'hex');

function checkC2paKey(key: string) {
  check(!sensitiveKey.test(key.normalize('NFKC').replace(/[^a-z0-9]/gi, '')), 'private_data');
}

const privatePath = /(?:file:|[a-z]:(?:\\|\/(?!\/))|\\\\[\w.-]+\\|~\/|\/(?:Users|home|root|private|var|tmp|etc|Volumes|Applications|Library|System)\/)/i;
const absolutePath = /(?:^|[\s"'(])\/(?!\/)/;

// Only the path of a parsed web URL is exempt from local-path matching.
// Never resolve the host or load a linked resource.
function checkWebUri(raw: string) {
  try {
    const url = new URL(raw);
    const decoded = decodeURIComponent(raw).normalize('NFKC');
    check(url.hostname && !url.username && !url.password && !/file:/i.test(decoded) && !secret.test(decoded), 'private_data');
    for (const [key, value] of url.searchParams) {
      checkC2paKey(key);
      check(!secret.test(value) && !privatePath.test(value) && !absolutePath.test(value), 'private_data');
    }
    const fragment = decodeURIComponent(url.hash.slice(1));
    check(!privatePath.test(fragment) && !absolutePath.test(fragment), 'private_data');
  } catch { throw new PortableError('private_data'); }
}

function checkWebLinks(text: string, structured: boolean) {
  // A second authority must never be parsed as part of the first URL's path.
  const parts = text.split(/(?=https?:\/\/)/i);
  if (structured && parts.length === 1 && /^https?:\/\/\S+$/i.test(text)) checkWebUri(text);
  return parts.map(part => {
    const token = part.match(/^https?:\/\/[^\s<>"\\\x00-\x1f]+/i)?.[0];
    if (!token) return part;
    const boundary = token.search(/[“”‘’「」『』《》【】、。,()]/);
    // Commas and parentheses can also occur inside userinfo or paths. Check
    // the wider interpretation if splitting could hide credentials or a query.
    if (boundary >= 0 && /[@?&%]/.test(token.slice(boundary))) checkWebUri(token);
    let end = boundary < 0 ? token.length : boundary;
    // Keep internal apostrophes and leave all surrounding prose for path checks.
    while (end > 0 && /['.!?;:]/.test(token[end - 1])) end--;
    checkWebUri(token.slice(0, end));
    return ' ' + part.slice(end);
  }).join('');
}

// Provenance may contain public URIs and self#jumbf links. Apply the project
// secret rules without treating those links as local paths or canvas copy.
function scanC2paText(value: string, structured = true) {
  const text = value.normalize('NFKC').replace(/\\\//g, '/');
  const outside = checkWebLinks(text, structured);
  check(!secret.test(text) && !privatePath.test(outside) && !(structured && absolutePath.test(outside)), 'private_data');
  for (const [, key] of text.matchAll(/\b([\w.-]{1,128})["']?\s*[:=]/g)) {
    checkC2paKey(key);
  }
}

function scanC2paXml(payload: Buffer) {
  function visit(element: XmlElement, depth: number) {
    check(depth < 64, 'private_metadata');
    checkC2paKey(element.localName ?? element.nodeName);
    for (let i = 0; i < element.attributes.length; i++) {
      const attribute = element.attributes.item(i)!;
      checkC2paKey(attribute.localName ?? attribute.nodeName);
      scanC2paText(attribute.value);
    }
    for (let child = element.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1) visit(child as XmlElement, depth + 1);
      else if (child.nodeValue) scanC2paText(child.nodeValue);
    }
  }
  try {
    const text = new TextDecoder('utf8', { fatal: true }).decode(payload);
    check(!/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text), 'private_data');
    const parser = new DOMParser({ onError: onWarningStopParsing });
    const doc = parser.parseFromString(text, 'application/xml');
    check(doc.documentElement && !doc.doctype, 'private_data');
    visit(doc.documentElement, 0);
    // A comment or CDATA boundary must not split a secret into harmless pieces.
    scanC2paText(doc.documentElement.textContent ?? '');
  } catch {
    // Parser diagnostics can include the private source. Never propagate them.
    throw new PortableError('private_data');
  }
}

function scanC2paChildren(data: Buffer, depth = 0) {
  check(depth < 32, 'private_metadata');
  let offset = 0;
  while (offset < data.length) {
    const remaining = data.length - offset;
    // Some stores carry a plain text tail after the description.
    if (remaining < 8 || data[offset] !== 0) {
      scanC2paText(data.toString('utf8', offset));
      return;
    }
    const length = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    const header = length === 1 ? 16 : 8;
    check(remaining >= header, 'private_metadata');
    const size = length === 1 ? Number(data.readBigUInt64BE(offset + 8)) : length || remaining;
    check(size >= header && size <= remaining, 'private_metadata');
    const payload = data.subarray(offset + header, offset + size);
    if (type === 'jumb') scanC2paChildren(payload, depth + 1);
    else {
      scanC2paText(payload.toString('utf8'), false);
      if (type === 'xml ') scanC2paXml(payload);
      // Decode escaped keys/values and reject duplicate keys as in project JSON.
      if (type === 'json') parseDocument(payload, scanC2paText);
    }
    offset += size;
  }
}

// Standard C2PA Content Credentials (PNG caBX chunk, JUMBF superbox).
// Accept at most one bounded C2PA manifest store box on non-preview raster
// assets while continuing to reject forged/arbitrary chunks and private data.
function checkC2paBox(data: Buffer) {
  check(data.length >= 40 && data.length <= 256 * 1024, 'private_metadata');
  const boxLength = data.readUInt32BE(0);
  check((boxLength === data.length || boxLength === 0) && data.toString('latin1', 4, 8) === 'jumb', 'private_metadata');
  const descLength = data.readUInt32BE(8);
  check(descLength >= 25 && 8 + descLength <= data.length && data.toString('latin1', 12, 16) === 'jumd', 'private_metadata');
  check(data.subarray(16, 32).equals(c2paUuid), 'private_metadata');
  scanC2paChildren(data.subarray(8));
}

// Raster assets stay byte-identical. Reject private metadata, extra payloads
// after the image and unsupported containers instead of silently rewriting them.
function checkEnvelope(bytes: Buffer, format: string, preview: boolean) {
  if (format === 'png') {
    let offset = 8;
    let provenance: { start: number; end: number } | undefined;
    const allowed = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'gAMA', 'pHYs', 'cHRM', 'bKGD', 'sBIT']);
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const type = bytes.toString('latin1', offset + 4, offset + 8);
      check(offset + 12 + length <= bytes.length, 'invalid_image');
      if (type === 'caBX') {
        check(!preview && !provenance, 'private_metadata');
        provenance = { start: offset + 8, end: offset + 8 + length };
        checkC2paBox(bytes.subarray(provenance.start, provenance.end));
      } else {
        check(allowed.has(type), 'private_metadata');
      }
      offset += 12 + length;
      if (type === 'IEND') {
        check(offset === bytes.length, 'unexpected_payload');
        return provenance;
      }
    }
    throw new PortableError('invalid_image');
  }
  if (format === 'webp') {
    check(bytes.readUInt32LE(4) + 8 === bytes.length, 'unexpected_payload');
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const chunk = bytes.toString('latin1', offset, offset + 4);
      check(['VP8 ', 'VP8L', 'VP8X', 'ALPH'].includes(chunk), 'private_metadata');
      const size = bytes.readUInt32LE(offset + 4);
      offset += 8 + size + (size % 2);
    }
    check(offset === bytes.length, 'unexpected_payload');
    return;
  }
  check(format === 'jpeg' && bytes.indexOf(Buffer.from([0xff, 0xd9])) === bytes.length - 2, 'unexpected_payload');
  // EXIF/XMP, comments, APP2–APP13 and private APP15 blocks are not portable.
  check(!/\xff[\xe1-\xed\xef\xfe]/.test(bytes.toString('latin1')), 'private_metadata');
}

async function verifyRaster(bytes: Buffer, preview: boolean) {
  try {
    const magic = bytes.subarray(0, 12).toString('hex');
    check(/^(ffd8ff|89504e470d0a1a0a|52494646.{8}57454250)/.test(magic), 'invalid_image');
    const image = sharp(bytes, { limitInputPixels: 48_000_000, failOn: 'warning' });
    const meta = await image.metadata();
    check((preview ? meta.format === 'png' : ['png', 'jpeg', 'webp'].includes(meta.format ?? '')) &&
      (meta.pages ?? 1) === 1, 'invalid_image');
    const provenance = checkEnvelope(bytes, meta.format!, preview);
    check(!meta.exif && !meta.xmp && !meta.iptc && !meta.comments?.length, 'private_metadata');
    // The checked caBX payload has URI context. Keep the raw guard on every
    // other byte, including the PNG chunk header and CRC.
    const parts = provenance ? [bytes.subarray(0, provenance.start), bytes.subarray(provenance.end)] : [bytes];
    for (const part of parts) {
      check(!/\/Users\/|[a-z]:\\\w+\\|Bearer [a-z0-9_-]{5,}|(?:api_key|access_token|password|authorization)\s*[:=]/i.test(part.toString('latin1')), 'private_data');
    }
    await image.resize(1, 1).raw().toBuffer();
  } catch (error) {
    if (error instanceof PortableError) throw error;
    throw new PortableError('invalid_image');
  }
}

// Generated PNGs are original assets. Keep legitimate C2PA provenance intact.
export async function verifyCandidatePng(bytes: Buffer) {
  check(bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', 'invalid_image');
  await verifyRaster(bytes, false);
}

export async function verifyFile(m: Manifest, ref: FileRef, bytes: Buffer) {
  check(bytes.length <= 128 << 20, 'file_too_large');
  check(digest(bytes) === ref.sha256, 'fingerprint_mismatch');
  if (!ref.path.endsWith('.json')) return verifyRaster(bytes, ref.path.endsWith('.png'));
  const parsed = designSchema.safeParse(parseDocument(bytes));
  check(parsed.success, 'invalid_design');
  const d = parsed.data;
  const v = m.versions.find(v => v.design.path === ref.path);
  check(v && v.template.templateId === d.templateRef.templateId &&
    v.template.templateVersion === d.templateRef.templateVersion &&
    d.templateRef.bindings.every(b => v.template.slots.includes(b.slotId)), 'template_mismatch');
  unique(d.provenance.assets.map(a => a.assetId));
  check(d.provenance.assets.every(a => m.assets.some(b => b.assetId === a.assetId && b.sha256 === a.sha256)) &&
    d.layers.every(l => !('assetId' in l) || d.provenance.assets.some(a => a.assetId === l.assetId)), 'asset_mismatch');
}

// The portable directory is deliberately flat. Any extra entry, including a
// subdirectory, quarantines the whole extra subtree without following links.
export async function directoryEntries(base: string) {
  const entries = await readdir(await projectRoot(base));
  distinctPaths(entries);
  return entries;
}

export async function openPortableProject(root: string) {
  const base = await projectRoot(root);
  const bytes = await readProjectFile(base, 'manifest.json');
  const opened = loadManifest(bytes);
  const entries = await directoryEntries(base);
  const issues = new Set<string>();
  if (opened.readOnly) {
    if ('code' in opened) return { ...opened, issues: ['newer_schema', opened.code] };
    const preview = await readProjectFile(base, opened.preview.path);
    check(digest(preview) === opened.preview.sha256, 'fingerprint_mismatch');
    await verifyRaster(preview, true);
    return { ...opened, previewBytes: preview, issues: ['newer_schema'] };
  }
  const m = opened.manifest;
  const allowed = new Set(['manifest.json', ...filesOf(m).map(f => f.path)]);
  if (entries.some(name => !allowed.has(name))) issues.add('unexpected_entry');
  if (opened.stripped) issues.add('stripped_tasks');
  const missingAssets: string[] = [];
  for (const ref of filesOf(m)) {
    if ('assetId' in ref && typeof ref.assetId === 'string' && !entries.includes(ref.path)) {
      missingAssets.push(ref.assetId);
      issues.add('relocate_asset');
      continue;
    }
    await verifyFile(m, ref, await readProjectFile(base, ref.path));
  }
  return { ...opened, issues: [...issues], missingAssets, manifestHash: digest(bytes) };
}

export async function exportPortableProject(root: string) {
  const project = await openPortableProject(root);
  check(!project.readOnly, 'read_only_schema');
  check(!project.issues.length, project.issues[0]);
  return serializeManifest(project.manifest);
}
