# IP Lookup

IP Lookup shows geographic and network information for any IPv4 address, IPv6 address, or domain name on an interactive vector map. It also serves a JSON REST API for command-line tools such as `curl`.

## Features

- **Zero-cost vector maps**: Uses [MapLibre GL JS](https://maplibre.org/) and [OpenFreeMap](https://openfreemap.org/) vector tiles with no API key required.
- **Instant visitor lookup**: On Cloudflare Workers, visitor IP geolocation reads directly from `request.cf` with no upstream API call.
- **Domain and IP resolution**: Resolves domain names over DNS-over-HTTPS (A and AAAA records) and lets you click any resolved IP.
- **Dual-stack IPv4/IPv6 & DNS leak test**: Detects both your IPv4 and IPv6 addresses and probes your active DNS resolvers (including EDNS Client Subnet exposure) using free HTTPS endpoints.
- **CLI and REST API**: Supports `curl` on `/` and `/<ip-or-domain>`, plus `/api/lookup/<target>`.
- **Hybrid deployment**: Runs on Cloudflare Workers (with edge caching and REST API) and also builds as a pure static site for GitHub Pages.
- **Responsive UI**: Supports light and dark themes, structured detail and JSON views, shareable URLs, draggable mobile sheet, and `/` keyboard search.

## Tech Stack

- React 19, TypeScript, Vite, Tailwind CSS v4
- MapLibre GL JS + OpenFreeMap vector tiles
- Cloudflare Workers (Static Assets + Edge API)

## Local Development

Install dependencies:

```bash
npm install
```

Start the local development server (runs the Vite frontend and the Cloudflare Worker together):

```bash
npm run dev
```

Run type checking and build:

```bash
npm run typecheck
npm run build
```

## REST API

When deployed on Cloudflare Workers, query the API directly from a terminal:

```bash
# Look up your current IP
curl https://<your-worker-host>/

# Look up a specific IP or domain
curl https://<your-worker-host>/1.1.1.1
curl https://<your-worker-host>/github.com

# Explicit JSON endpoint (always returns JSON, including in browsers)
curl https://<your-worker-host>/api/lookup/8.8.8.8
```

## Deployment

### Cloudflare Workers (Recommended — Free Tier)

1. Authenticate Wrangler locally:
   ```bash
   npx wrangler login
   ```
2. Build and deploy:
   ```bash
   npm run deploy
   ```
3. *(Optional)* Add an `IPINFO_TOKEN` secret for higher upstream lookup limits:
   ```bash
   npx wrangler secret put IPINFO_TOKEN
   ```
4. *(Optional)* Attach a custom domain from the Cloudflare Dashboard under **Workers & Pages -> Settings -> Domains & Routes**.

### GitHub Pages (Pure Static Fallback)

Pushing to `master` automatically builds and deploys the static bundle via [.github/workflows/pages.yml](.github/workflows/pages.yml) once **Settings -> Pages -> Source** is set to **GitHub Actions**.

To build the static bundle locally without the Worker runtime:

```bash
npm run build:static
```

When `/api/lookup` is not available, the client automatically queries HTTPS IP geolocation APIs and DNS-over-HTTPS directly.

## Credits

- **Maps & Tiles**: [MapLibre GL JS](https://maplibre.org/) and [OpenFreeMap](https://openfreemap.org/) (data from [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors).
- **IP Geolocation, DNS & Diagnostics**: Cloudflare Workers edge geolocation, [ipwho.is](https://ipwho.is/), [ip-api.com](https://ip-api.com/) (also used for EDNS DNS leak checks), [FreeIPAPI](https://freeipapi.com/), [ipify](https://www.ipify.org/), [bash.ws](https://bash.ws/), and Cloudflare DNS-over-HTTPS.
- **Design & Inspiration**:
  - Map marker silhouette originally inspired by Kelly Walker on [The Noun Project](https://thenounproject.com/).
  - JSON key accent color is 紅 (*kurenai*, `#CB1B45`) from [Nippon Colors](https://nipponcolors.com/#kurenai).
  - Original 2013 layout inspired by [@lae](https://github.com/lae) ([Mastodon](https://kirakiratter.com/@lae), formerly `@sleepingkyoto`).

## License

MIT License — see [LICENSE](LICENSE).
