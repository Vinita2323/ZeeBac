import { describe, it, expect } from 'vitest';
import { lookupPincode, officeToArea } from './pincodeLookup.util.js';
import { parseGoogleResults } from '../services/googleGeocode.service.js';

describe('lookupPincode', () => {
  it.each([
    ['Vijay Nagar, Indore', 22.7533, 75.8937, '452010'],
    ['Annapurna Road, Indore', 22.7, 75.84, '452009'],
    ['Connaught Place, Delhi', 28.6315, 77.2167, '110001'],
    ['Andheri West, Mumbai', 19.1364, 72.8296, '400053'],
    ['Salt Lake, Kolkata', 22.5735, 88.4331, '700091'],
    ['T Nagar, Chennai', 13.0418, 80.2341, '600017'],
    ['Srinagar', 34.0715, 74.809, '190001'],
    ['Port Blair', 11.6683, 92.7378, '744101'],
    ['rural Sehore', 23.4, 77.1, '466651'],
  ])('%s', async (_name, lat, lng, pincode) => {
    expect((await lookupPincode(lat, lng)).pincode).toBe(pincode);
  });

  it('returns null outside India', async () => {
    expect(await lookupPincode(51.5, -0.12)).toBeNull();
  });
});

it('turns post office names into area names', () => {
  expect(officeToArea('Vijay Nagar S.O')).toBe('Vijay Nagar');
  expect(officeToArea('Indore G.P.O.')).toBe('Indore');
  expect(officeToArea('Azad Nagar S.O (Mumbai)')).toBe('Azad Nagar');
});

it('parses a Google result down to house level', () => {
  const c = (long_name, ...types) => ({ long_name, types });
  const parsed = parseGoogleResults([
    { types: ['plus_code'], address_components: [c('QV3V+8F', 'plus_code')] },
    {
      types: ['premise'],
      formatted_address: '12, Scheme 54, Vijay Nagar, Indore, Madhya Pradesh 452010, India',
      address_components: [
        c('12', 'premise'), c('Scheme 54', 'sublocality_level_2', 'sublocality'),
        c('Vijay Nagar', 'sublocality_level_1', 'sublocality'), c('Indore', 'locality'),
        c('Madhya Pradesh', 'administrative_area_level_1'), c('India', 'country'), c('452010', 'postal_code'),
      ],
    },
  ]);
  expect(parsed).toMatchObject({
    fullAddress: '12, Scheme 54, Vijay Nagar', area: 'Vijay Nagar', city: 'Indore', pincode: '452010',
  });
  expect(parseGoogleResults([])).toBeNull();
});
