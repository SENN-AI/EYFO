import sharp from 'sharp';
import { digest } from '../agents/store';
import { AuthorityError, hash, parse } from './command-guard';

type Reason = 'source_changed' | 'source_unreadable' | 'baseline_mismatch' | 'artifact_mismatch' | 'damaged';
type Result = { baseline: string; sha256: string; bytes: Uint8Array };

// One instance per protected version. readSource is service-owned and must read
// the current source, never a path or a fingerprint reported by the CLI.
export class TamperRecovery {
  readonly #original: Buffer;
  readonly #baseline: string;
  readonly #readSource: () => Uint8Array;
  readonly #reasons = new Set<Reason>();
  readonly #images = new Map<string, Buffer>();

  constructor(protectedCopy: Uint8Array, expectedHash: string, readSource: () => Uint8Array) {
    this.#original = Buffer.from(protectedCopy);
    this.#baseline = parse(hash, expectedHash);
    this.#readSource = readSource;
    if (!this.#original.length || digest(this.#original) !== this.#baseline) {
      throw new AuthorityError('invalid_artifact', '受保护版本指纹不符，请选择其他已验证版本');
    }
  }

  compare() {
    let current: string | undefined;
    try {
      current = digest(this.#readSource());
      if (current !== this.#baseline) this.#reasons.add('source_changed');
    } catch {
      this.#reasons.add('source_unreadable');
    }
    return { baseline: this.#baseline, current, paused: !!this.#reasons.size,
      reasons: [...this.#reasons], staged: [...this.#images.keys()] };
  }

  beforeSubmit() {
    const state = this.compare();
    if (state.paused) throw new AuthorityError('paused', '源稿或产物异常，请先比较版本', state.reasons);
  }

  async inspect(result: Result) {
    this.compare();
    if (result?.baseline !== this.#baseline) this.#reasons.add('baseline_mismatch');
    let sha256: string | undefined;
    try {
      if (!(result?.bytes instanceof Uint8Array) || !result.bytes.length || result.bytes.length > 32 * 1024 * 1024) {
        throw new Error('invalid size');
      }
      const bytes = Buffer.from(result.bytes);
      sha256 = digest(bytes);
      if (sha256 !== result.sha256) this.#reasons.add('artifact_mismatch');
      const image = sharp(bytes, { limitInputPixels: 24_000_000, failOn: 'warning' });
      const { format, pages } = await image.metadata();
      if (!['png', 'jpeg', 'webp'].includes(format) || (pages ?? 1) !== 1) throw new Error('invalid format');
      await image.raw().toBuffer();
      this.#images.set(sha256, bytes);
    } catch {
      this.#reasons.add('damaged');
    }
    // Re-read after asynchronous decoding. No implicit resume even if the
    // external process puts the original bytes back.
    return { ...this.compare(), sha256 };
  }

  // Check the private, decoded bytes again at admission and adoption. A
  // detached manual copy or an object that merely claims to be clean is insufficient.
  static assertClean(recovery: TamperRecovery, sha256: string) {
    if (!(recovery && #images in recovery) || !recovery.#images.has(sha256)) {
      throw new AuthorityError('invalid_artifact', '此请求没有已核验的图片');
    }
    TamperRecovery.prototype.compare.call(recovery);
    if (recovery.#reasons.size) throw new AuthorityError('paused', '产物已隔离，请手工比较');
  }

  // No API receives a destination filename or can replace an official pointer.
  // A manual save from quarantine remains explicitly marked for inspection.
  candidate(sha256: string, manual = false) {
    const state = this.compare();
    if (state.paused && manual !== true) throw new AuthorityError('paused', '已暂停自动导入', state.reasons);
    const bytes = this.#images.get(sha256);
    if (!bytes) throw new AuthorityError('invalid_artifact', '无法另存损坏或未知的产物');
    return { kind: 'candidate' as const, sha256, quarantined: state.paused, bytes: Buffer.from(bytes) };
  }

  restoreCopy() {
    return { kind: 'recovered_copy' as const, sha256: this.#baseline, bytes: Buffer.from(this.#original) };
  }
}
