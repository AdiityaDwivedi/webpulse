import { describe, expect, it } from 'vitest';
import { NetworkState } from '@webpulse/shared';

describe('@webpulse/client smoke check', () => {
  it('resolves shared workspace schemas', () => {
    expect(NetworkState.options).toEqual([
      'HEALTHY',
      'PREDICTED_DEGRADATION',
      'OFFLINE_FIRST',
    ]);
  });
});
