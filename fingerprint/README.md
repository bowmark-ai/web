# @bowmark/fingerprint

An optional add-on for [`@bowmark/web`](https://www.npmjs.com/package/@bowmark/web).

With `egress: "local"`, a Bowmark run sends its web requests from your own machine.
Some sites refuse any client whose TLS handshake does not look like a browser's. This
add-on gives those requests a Chrome TLS fingerprint. Without it, `@bowmark/web` uses
plain Node, and a request that needs the fingerprint either falls back to Bowmark's
connection (`egress: "local-first"`) or fails with a message telling you to install
this package (`egress: "local"`).

Results report which client served the run: `localClient: "fingerprint"` or
`localClient: "node-fetch"`.

## Install

```sh
npm i @bowmark/web @bowmark/fingerprint
```

Nothing else to configure. `@bowmark/web` finds it on its own.

This package is released together with `@bowmark/web`, at the same version number. Keep the
two on the same version.

`@bowmark/web` checks every address before a request goes out, and refuses private and
loopback ones. With this add-on, each HTTPS request is tunnelled through a small proxy that
`@bowmark/web` runs on `127.0.0.1` inside your own process, so the connection goes only to
the address that was checked. The TLS handshake still runs end to end, so the site sees the
Chrome fingerprint unchanged. `fingerprintFetch(url, { proxy })` takes any HTTP proxy URL the
same way.

```ts
import { run } from "@bowmark/web";

const res = await run("return await bowmark.read.page('https://example.com')", {
  egress: "local",
});
console.log(res.localClient); // "fingerprint"
```

It is a native module with prebuilt binaries for macOS, Linux (glibc and musl) and
Windows, on x64 and arm64. It needs Node 20 or later; `egress: "local"` itself needs
Node 22 or later.

## Bundling with esbuild: mark it external

A native module cannot be bundled into a JavaScript file. Mark this package external,
and ship `node_modules` beside the bundle. esbuild does not follow an external import,
so its own native dependency stays out of the bundle too:

```sh
esbuild app.ts --bundle --platform=node --external:@bowmark/fingerprint
```

Or in a build script:

```js
await esbuild.build({
  entryPoints: ["app.ts"],
  bundle: true,
  platform: "node",
  external: ["@bowmark/fingerprint"],
});
```

`@bowmark/web` loads this package with a dynamic `import()` inside a `try`, so a bundle
that leaves it out still runs: it uses plain Node instead.

## AWS Lambda on arm64, built on a Mac

npm installs the binary for the machine running `npm install`. A zip built on a Mac
therefore carries a macOS binary, and Lambda cannot load it. Install for Lambda's
platform instead.

Option 1, from the Mac, asking npm for Linux arm64:

```sh
npm install --os=linux --cpu=arm64
```

Lambda's Node runtimes use glibc, so the `linux-arm64-gnu` binary is the one that loads.
Then zip the folder, `node_modules` included, and deploy it to a function whose
architecture is `arm64`.

Option 2, inside a Linux container of the same architecture:

```sh
docker run --rm --platform linux/arm64 -v "$PWD":/app -w /app node:22 npm ci
```

For an x64 function, use `--cpu=x64` or `--platform linux/amd64` instead.

## License

MIT. It depends on a third-party library under the Apache License 2.0; see `NOTICE`
and `THIRD_PARTY_NOTICES.md`.
