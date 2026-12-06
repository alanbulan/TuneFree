import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { propertyConfig } from '../../../__tests__/propertyConfig';
import { CookieJar } from '../cookieJar';

const label = fc.array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'), { minLength: 1, maxLength: 16 })
  .map(chars => chars.join(''));

it('rejects parent cookies at ICANN, private, wildcard and unknown public suffixes', () => {
  fc.assert(fc.property(label, fc.constantFrom('com', 'co.uk', 'github.io', 'pages.dev', 'b.ck', 'unknown'),
    (tenant, suffix) => {
      const jar = new CookieJar();
      jar.store(`https://${tenant}.${suffix}/`, [`secret=fixture; Domain=${suffix}`]);
      expect(jar.size()).toBe(0);
      expect(jar.headerFor(`https://other.${suffix}/`)).toBe('');
    }), propertyConfig);
});

it('handles ASCII IDN suffixes and rejects URL-like or malformed Domain attributes', () => {
  const jar = new CookieJar();
  jar.store('https://tenant.xn--55qx5d.cn/', ['secret=x; Domain=xn--55qx5d.cn']);
  expect(jar.size()).toBe(0);
  jar.store('https://child.xn--fsqu00a.com.cn/', ['session=x; Domain=.XN--FSQU00A.COM.CN']);
  expect(jar.headerFor('https://sibling.xn--fsqu00a.com.cn/')).toBe('session=x');
  for (const domain of ['https://example.com', 'example.com:443', 'user@example.com', '..example.com', 'com.']) {
    const malformed = new CookieJar();
    malformed.store('https://example.com/', [`secret=x; Domain=${domain}`]);
    expect(malformed.size()).toBe(0);
  }
  const ipv6 = new CookieJar();
  ipv6.store('http://[::1]/', ['session=x; Domain=[::1]']);
  expect(ipv6.headerFor('http://[::1]/')).toBe('session=x');
  expect(ipv6.headerFor('http://[::2]/')).toBe('');
});

it('allows registrable parent domains and PSL exceptions while preserving tenant isolation', () => {
  fc.assert(fc.property(label, fc.constantFrom('example.com', 'example.co.uk', 'tenant.github.io', 'www.ck'),
    (child, parent) => {
      const jar = new CookieJar();
      jar.store(`https://${child}.${parent}/`, [`session=ok; Domain=.${parent}`]);
      expect(jar.headerFor(`https://sibling.${parent}/`)).toBe('session=ok');
      expect(jar.headerFor('https://other.github.io/')).toBe('');
    }), propertyConfig);
});

it('an exact public-suffix or IP cookie remains host-only', () => {
  for (const host of ['com', 'co.uk', 'github.io', 'localhost', '127.0.0.1']) {
    const jar = new CookieJar();
    jar.store(`http://${host}/`, [`session=ok; Domain=${host}`]);
    expect(jar.headerFor(`http://${host}/`)).toBe('session=ok');
    expect(jar.headerFor(`http://child.${host}/`)).toBe('');
  }
});
