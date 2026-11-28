export interface IpLookupResult {
  ip: string;
  query: string;
  type?: 'IPv4' | 'IPv6';
  resolvedIps?: string[];
  city: string | null;
  region: string | null;
  regionCode: string | null;
  country: string | null;
  countryCode: string | null;
  continent: string | null;
  postal: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  asn: number | null;
  org: string | null;
  isp: string | null;
  hostname?: string | null;
  isSelf?: boolean;
  source: string;
}

export interface LookupErrorResponse {
  error: string;
  query?: string;
}
