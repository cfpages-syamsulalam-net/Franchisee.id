import { isReservedListingSlug, isValidListingSlug } from '../src/lib/listing-slug-rules.mjs';

export const TECHNICAL_HTML_PATHS = Object.freeze([
  '404.html',
  'login/index.html',
  'register/index.html',
  'daftar/index.html',
  'dashboard/index.html',
  'profil/index.html',
  'sso-callback/index.html',
  'customer-cabinet/index.html',
  'pengaturan/hapus-akun/index.html',
]);
const technicalPathSet = new Set(TECHNICAL_HTML_PATHS);
const ROUTE_SEGMENT_RE = /^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/;

export function isTechnicalHtmlPath(relPath) {
  return technicalPathSet.has(relPath);
}

export function isValidRouteSegment(segment) {
  return typeof segment === 'string'
    && segment.length > 0
    && segment.length <= 200
    && segment !== '.'
    && segment !== '..'
    && ROUTE_SEGMENT_RE.test(segment)
    && !/%(?:2e|2f|5c)/i.test(segment);
}

function hasControl(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function assertValidRoute(route, label) {
  if (typeof route !== 'string' || route.length === 0 || route.length > 512 || hasControl(route) || route.includes('\\') || route.includes('?') || route.includes('#') || !route.startsWith('/')) {
    throw new Error(`${label}: invalid route`);
  }
  if (route === '/') return route;
  const trailing = route.endsWith('/');
  const inner = route.slice(1, trailing ? -1 : undefined);
  if (inner === '') throw new Error(`${label}: invalid route`);
  for (const segment of inner.split('/')) {
    if (!isValidRouteSegment(segment)) throw new Error(`${label}: invalid route segment`);
  }
  return route;
}

export function routeKey(route, label = 'route') {
  const valid = assertValidRoute(route, label);
  if (valid === '/') return '/';
  return valid.endsWith('/') ? valid.slice(0, -1) : valid;
}

function validateArtifactPath(relPath, label) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 512) throw new Error(`${label}: invalid path`);
  if (hasControl(relPath) || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('?') || relPath.includes('#') || relPath.includes(':')) {
    throw new Error(`${label}: invalid path`);
  }
  if (!relPath.endsWith('.html')) throw new Error(`${label}: path is not an HTML file`);
  const segments = relPath.split('/');
  const last = segments[segments.length - 1];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment || segment === '.' || segment === '..') throw new Error(`${label}: traversal or malformed segment`);
    if (/%(?:2e|2f|5c)/i.test(segment)) throw new Error(`${label}: encoded traversal segment`);
    if (!ROUTE_SEGMENT_RE.test(segment)) throw new Error(`${label}: invalid route segment`);
    const listingFile = segments.length === 2 && segments[0] === 'peluang-usaha' && index === 1 && last !== 'index.html';
    if (segment.length > (listingFile ? 205 : 200)) throw new Error(`${label}: path segment is too long`);
  }
  if (segments.length === 2 && segments[0] === 'peluang-usaha' && last !== 'index.html') {
    const slug = last.slice(0, -'.html'.length);
    if (!isValidListingSlug(slug)) {
      if (isReservedListingSlug(slug)) throw new Error(`${label}: reserved listing slug is not a detail path`);
      throw new Error(`${label}: invalid listing slug`);
    }
  } else if (segments.length === 3 && segments[0] === 'peluang-usaha' && last === 'index.html') {
    const maybeSlug = segments[1];
    if (!['kategori', 'kota', 'modal'].includes(maybeSlug) && !isValidListingSlug(maybeSlug)) {
      if (isReservedListingSlug(maybeSlug)) throw new Error(`${label}: reserved listing slug is not a detail path`);
      throw new Error(`${label}: invalid listing slug`);
    }
  }
}

function deriveRoute(relPath) {
  if (relPath === 'index.html') return '/';
  if (relPath === '404.html') return '/404.html';
  if (relPath.endsWith('/index.html')) return `/${relPath.slice(0, -'index.html'.length)}`;
  return `/${relPath.slice(0, -'.html'.length)}`;
}

export function artifactForRoute(route, label = 'route') {
  const valid = assertValidRoute(route, label);
  if (valid === '/') return 'index.html';
  if (valid === '/404.html') return '404.html';
  const trailing = valid.endsWith('/');
  const raw = valid.slice(1, trailing ? -1 : undefined);
  if (trailing) return `${raw}/index.html`;
  if (raw.endsWith('.html')) return raw;
  return `${raw}.html`;
}

function classifyArtifact(relPath, key) {
  if (isTechnicalHtmlPath(relPath)) return 'technical';
  if (key === '/peluang-usaha') return 'directory';
  if (key === '/peluang-usaha/kategori') return 'category-index';
  if (key === '/peluang-usaha/kota') return 'city-index';
  if (key === '/peluang-usaha/modal') return 'capital-index';
  const segments = relPath.split('/');
  if (segments[0] === 'peluang-usaha') {
    if (segments.length === 2 && segments[1] !== 'index.html') return 'detail';
    if (segments.length === 3 && segments[2] === 'index.html' && !['kategori', 'kota', 'modal'].includes(segments[1])) return 'detail';
    if (segments[1] === 'kategori') return 'category';
    if (segments[1] === 'kota') return 'city';
    if (segments[1] === 'modal') return 'capital';
  }
  return 'page';
}

export function parseArtifact(relPath, label = 'page history path') {
  validateArtifactPath(relPath, label);
  const route = deriveRoute(relPath);
  assertValidRoute(route, label);
  if (artifactForRoute(route, label) !== relPath) throw new Error(`${label}: path does not round-trip through its route`);
  const key = routeKey(route, label);
  return { path: relPath, route, key, kind: classifyArtifact(relPath, key) };
}
