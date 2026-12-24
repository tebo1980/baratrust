import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSignInUrlWithRedirect,
  resolveSignInFallbackUrl,
  sanitizeBridgeSignInRedirectUrl,
} from '../src/lib/bridge/auth-redirect';

test('Phase 3F.1: Sign-in fallback URL uses /merchant/redeem in staging and /dashboard in production', () => {
  assert.equal(resolveSignInFallbackUrl(true), '/merchant/redeem');
  assert.equal(resolveSignInFallbackUrl(false), '/dashboard');
});

test('Phase 3F.1: Relative Bridge routes preserve exact path and query params across sign-in', () => {
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/merchant/redeem', { isStaging: true }),
    '/merchant/redeem'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/merchant/dashboard?campaignId=abc', { isStaging: true }),
    '/merchant/dashboard?campaignId=abc'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/internal/bridge', { isStaging: true }),
    '/internal/bridge'
  );
});

test('Phase 3F.1: Same-origin absolute Clerk middleware redirect_url normalizes safely to relative path', () => {
  const origin = 'https://baratrust-git-staging-bridge-pilot-tebo1980-9298s-projects.vercel.app';
  assert.equal(
    sanitizeBridgeSignInRedirectUrl(`${origin}/merchant/redeem`, {
      isStaging: true,
      currentOrigin: origin,
    }),
    '/merchant/redeem'
  );
});

test('Phase 3F.1: Open-redirect attempts and cross-origin URLs are strictly rejected', () => {
  const origin = 'https://baratrust-git-staging-bridge-pilot-tebo1980-9298s-projects.vercel.app';
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('https://evil.example.com/merchant/redeem', {
      isStaging: true,
      currentOrigin: origin,
    }),
    '/merchant/redeem'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('//evil.example.com/merchant/redeem', { isStaging: true }),
    '/merchant/redeem'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('javascript:alert(1)', { isStaging: true }),
    '/merchant/redeem'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('https://evil.example.com/dashboard', {
      isStaging: false,
      currentOrigin: 'https://www.baratrust.com',
    }),
    '/dashboard'
  );
});

test('Phase 3F.1: Staging mode never redirects into 503-isolated non-Bridge routes or /sign-in loops', () => {
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/dashboard', { isStaging: true }),
    '/merchant/redeem'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/', { isStaging: true }),
    '/merchant/redeem'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/sign-in?redirect_url=/merchant/redeem', { isStaging: true }),
    '/merchant/redeem'
  );
  assert.equal(
    sanitizeBridgeSignInRedirectUrl('/dashboard', { isStaging: false }),
    '/dashboard'
  );
});

test('Phase 3F.1: buildSignInUrlWithRedirect encodes safe internal target paths', () => {
  assert.equal(
    buildSignInUrlWithRedirect('/merchant/redeem'),
    '/sign-in?redirect_url=%2Fmerchant%2Fredeem'
  );
  assert.equal(
    buildSignInUrlWithRedirect('//evil.example.com'),
    '/sign-in?redirect_url=%2Fmerchant%2Fredeem'
  );
});
