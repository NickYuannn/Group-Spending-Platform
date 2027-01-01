import { createHmac, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { cleanImportUrl, type LinkImportResult } from '../shared/linkImport.js';
import { extractLinkMetadata } from './linkMetadata.js';

const sourceSchema = z.object({
  host: z.string().max(253).refine(host => cleanImportUrl('https://' + host)?.hostname === host),
  pathPrefix: z.string().max(256).regex(/^\/(?:[A-Za-z0-9_-]+\/)+$/),
  kind: z.enum(['product', 'booking']),
  merchant: z.string().trim().min(1).max(100),
  permissionReference: z.string().trim().min(1).max(500),
}).strict();
type Source = z.infer<typeof sourceSchema>;
type Address = { address: string; family: number };
type Resolve = (host: string) => Promise<Address[]>;
type ReadHtml = (url: URL, address: Address, signal: AbortSignal) => Promise<string>;
const maxBytes = 1_500_000;
const windowMs = 60_000;

export async function loadLinkImport(path: string | undefined, secret: string) {
  if (!path) return new LinkImportService([], secret);
  const sources = sourceSchema.array().max(20).parse(JSON.parse(await readFile(path, 'utf8')));
  const scopes = new Set(sources.map(source => source.host + source.pathPrefix));
  if (scopes.size !== sources.length) throw new Error('Link import sources must have distinct host and path scopes');
  return new LinkImportService(sources, secret);
}

function matchesScope(url: URL, source: Source) {
  return url.hostname === source.host && url.pathname.startsWith(source.pathPrefix)
    && /^\/[A-Za-z0-9_./~-]+$/.test(url.pathname);
}

export function isPublicImportAddress(entry: Address): boolean {
  if (isIP(entry.address) !== entry.family || entry.address.includes('%') || !ipaddr.isValid(entry.address)) return false;
  const parsed = ipaddr.parse(entry.address);
  if (parsed.kind() === 'ipv4') return entry.family === 4 && parsed.range() === 'unicast';
  // Allow only globally routable unicast, including no IPv4-mapped or transition addresses.
  return entry.family === 6 && parsed.range() === 'unicast'
    && (parsed as ipaddr.IPv6).match(ipaddr.IPv6.parse('2000::'), 3);
}

class BlockedPage extends Error {}

export function readPinnedHtml(url: URL, address: Address, signal: AbortSignal, send = request): Promise<string> {
  return new Promise((resolve, reject) => {
    // Keep URL hostname for Host and TLS verification. The socket uses only the vetted address.
    const options: import('node:https').RequestOptions & { autoSelectFamily: boolean } = {
      agent: false,
      autoSelectFamily: false,
      family: address.family,
      lookup: (_host, _options, callback) => callback(null, address.address, address.family),
      rejectUnauthorized: true,
      signal,
      headers: { accept: 'text/html', 'accept-encoding': 'identity', 'user-agent': 'GroupSpendingLinkImport/1.0' },
    };
    const req = send(url, options, async response => {
      try {
        const contentType = response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
        const encoding = response.headers['content-encoding']?.toLowerCase();
        if (response.statusCode !== 200 || contentType !== 'text/html' || (encoding && encoding !== 'identity')
          || Number(response.headers['content-length']) > maxBytes) throw new BlockedPage();
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > maxBytes) throw new BlockedPage();
          chunks.push(chunk);
        }
        resolve(Buffer.concat(chunks, size).toString('utf8'));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.once('error', reject);
    req.end();
  });
}

const proofSchema = z.object({
  actor: z.string(),
  url: z.string(),
  sourceUrl: z.string(),
  observedAt: z.iso.datetime(),
  kind: sourceSchema.shape.kind,
}).strict();
type Proof = z.infer<typeof proofSchema>;

export class LinkImportService {
  private active = 0;
  private global = 0;
  private readonly users = new Map<string, number>();
  private readonly ips = new Map<string, number>();
  private resetAt = 0;

  constructor(
    private readonly sources: readonly Source[] = [],
    private readonly secret = '',
    private readonly resolve: Resolve = host => lookup(host, { all: true }),
    private readonly readHtml: ReadHtml = readPinnedHtml,
    private readonly timeoutMs = 4000,
    private readonly now = () => Date.now(),
  ) {}

  private sourceFor(url: URL) {
    return this.sources.reduce<Source | undefined>((best, source) =>
      matchesScope(url, source) && (!best || source.pathPrefix.length > best.pathPrefix.length) ? source : best, undefined);
  }

  isBooking(input: string | null): boolean {
    const url = input && cleanImportUrl(input);
    return !!url && this.sourceFor(url)?.kind === 'booking';
  }

  private signature(payload: string) {
    return createHmac('sha256', this.secret).update('group-spending-link-import/v1\0').update(payload).digest();
  }

  verifyProof(proof: string, actor: string, url: string): Proof | null {
    if (!this.secret) return null;
    const [payload, signature, extra] = proof.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    const signatureBytes = Buffer.from(signature, 'base64url');
    const expected = this.signature(payload);
    if (signatureBytes.length !== expected.length || !timingSafeEqual(signatureBytes, expected)) return null;
    try {
      const data = proofSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
      const age = this.now() - Date.parse(data.observedAt);
      return data.actor === actor && data.url === url && age >= 0 && age <= 86_400_000 ? data : null;
    } catch { return null; }
  }

  async import(input: string, actor: string, ip: string): Promise<LinkImportResult> {
    const url = cleanImportUrl(input);
    if (!url) return { status: 'invalid' };
    const source = this.sourceFor(url);
    if (!source || !this.secret) return { status: 'unsupported' };
    if (url.search) return source.kind === 'booking' ? { status: 'unsupported', kind: 'booking' } : { status: 'unsupported' };
    const now = this.now();
    if (now >= this.resetAt) {
      this.resetAt = now + windowMs;
      this.global = 0;
      this.users.clear();
      this.ips.clear();
    }
    const userCount = this.users.get(actor) ?? 0;
    const ipCount = this.ips.get(ip) ?? 0;
    const bookingContext = source.kind === 'booking' ? { kind: 'booking' as const } : {};
    if (this.active >= 4 || this.global >= 60 || userCount >= 6 || ipCount >= 20) return { status: 'rate_limited', ...bookingContext };
    this.global++;
    this.users.set(actor, userCount + 1);
    this.ips.set(ip, ipCount + 1);
    this.active++;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const addresses = Promise.resolve().then(() => this.resolve(url.hostname));
    let dnsSettled = false;
    const release = () => { this.active--; };
    void addresses.then(() => { dnsSettled = true; }, () => { dnsSettled = true; });
    try {
      const extracted = await Promise.race([
        (async () => {
          const resolved = await addresses;
          controller.signal.throwIfAborted();
          if (!resolved.length || resolved.some(address => !isPublicImportAddress(address))) throw new BlockedPage();
          const html = await this.readHtml(url, resolved[0], controller.signal);
          if (Buffer.byteLength(html) > maxBytes) throw new BlockedPage();
          return extractLinkMetadata(html, url, source.kind, source.merchant, new Date(this.now()).toISOString(), candidate => !candidate.search && this.sourceFor(candidate) === source);
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error('Import timed out')); }, this.timeoutMs);
        }),
      ]);
      const observation = { ...extracted, url: url.href };
      const payload = Buffer.from(JSON.stringify({ actor, url: observation.url, sourceUrl: observation.sourceUrl, observedAt: observation.observedAt, kind: observation.kind })).toString('base64url');
      const proof = payload + '.' + this.signature(payload).toString('base64url');
      return { status: observation.title && observation.priceCents !== undefined ? 'ok' : 'partial', observation, proof };
    } catch (error) {
      return { status: controller.signal.aborted ? 'timeout' : error instanceof BlockedPage ? 'blocked' : 'unavailable', ...bookingContext };
    } finally {
      clearTimeout(timer);
      if (dnsSettled) release();
      else void addresses.then(release, release);
    }
  }
}
