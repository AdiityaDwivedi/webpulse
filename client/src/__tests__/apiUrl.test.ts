import { describe, expect, it } from 'vitest';
import {
  getApiBaseUrl,
  resolveApiFetchInput,
  resolveApiUrl,
} from '../network/apiUrl';

describe('apiUrl helpers', () => {
  it('defaults to same-origin relative /api paths when VITE_API_URL is unset or blank', () => {
    expect(getApiBaseUrl('')).toBe('');
    expect(getApiBaseUrl('   ')).toBe('');
    expect(resolveApiUrl('/api/notes', '')).toBe('/api/notes');
    expect(resolveApiUrl('api/health', '')).toBe('/api/health');
    expect(resolveApiUrl('/api/notes')).toBe('/api/notes');
  });

  it('resolves against VITE_API_URL origin without trailing slashes or double /api segments', () => {
    expect(getApiBaseUrl('https://webpulse.vercel.app/')).toBe(
      'https://webpulse.vercel.app',
    );
    expect(resolveApiUrl('/api/notes?limit=100', 'https://webpulse.vercel.app')).toBe(
      'https://webpulse.vercel.app/api/notes?limit=100',
    );
    expect(resolveApiUrl('/api/notes?limit=100', 'https://webpulse.vercel.app/api/')).toBe(
      'https://webpulse.vercel.app/api/notes?limit=100',
    );
    expect(resolveApiUrl('/api', 'https://webpulse.vercel.app/api')).toBe(
      'https://webpulse.vercel.app/api',
    );
  });

  it('preserves absolute URLs and non-API static assets cleanly', () => {
    expect(
      resolveApiUrl('https://cdn.example.com/custom.mp4', 'https://webpulse.vercel.app'),
    ).toBe('https://cdn.example.com/custom.mp4');
    expect(resolveApiFetchInput('/sw.js', 'https://webpulse.vercel.app')).toBe('/sw.js');
    expect(resolveApiFetchInput('/demo.mp4', 'https://webpulse.vercel.app')).toBe(
      '/demo.mp4',
    );
    expect(resolveApiFetchInput('/api/health', 'https://webpulse.vercel.app')).toBe(
      'https://webpulse.vercel.app/api/health',
    );
  });
});
