# dsh-web-search

Search providers for the DeepSeek Harness web seam (`ctx.web`): Kagi Search, and a
RustXNG → Kagi fallback chain.

[日本語](README.ja.md)

This registers providers on the built-in `web_search` tool instead of running a separate
MCP server, so the model keeps one stable tool and the backend is a deployment choice.

## Providers

| Provider id | Backend | Cost |
| :--- | :--- | :--- |
| `kagi` | Kagi Search API v1 only | $0.012 per search ($12 / 1,000) |
| `chain` | RustXNG first, Kagi on failure or thin results | Kagi only when it falls back |

Both are registered by one package, so switching between them is just a change to
`web.searchProvider`. Installing them as separate packages would collide on the provider id.

## Install

```sh
dsh plugin --profile web add /path/to/dsh-web-search
```

The package declares `dsh.bundle.patch`, so `dsh plugin add` also appends it to
`dsh.profile.bundles`.

Then choose the provider in the profile's own patch layer, which is applied after every
bundle layer:

```yaml
- id: web
  config:
    searchProvider: chain
    fetchProvider: http
```

A patch replaces the row's whole `config`, so `fetchProvider: http` must be restated
(otherwise `web_fetch` fails with `"multiple usable web providers"`).

Set `autoSelect: false` on `dsh-rustxng`, or it rewrites `web.searchProvider` back to
`rustxng` on every start:

```yaml
- id: dsh-rustxng
  config:
    webSearch:
      enabled: true
      autoSelect: false
```

## API key

Get a key at <https://kagi.com/api/keys>. Configuration names only the credential
*reference*; the value lives in the credentials store:

```yaml
# ~/.dsh/.credentials.yaml
version: 1
refs:
  KAGI_SEARCH_API_KEY: <your-key>
```

The environment variable `KAGI_SEARCH_API_KEY` also works, for hosts that mount no
credentials service. The key is resolved on every search, so rotating it needs no restart.

The Kagi MCP OAuth grant (`mcp.kagi.com`) is not the API key and does not stand in for one.

## Chain behaviour

Default order is `rustxng,kagi`.

1. Ask RustXNG (free).
2. On an exception, or fewer than `minResults` sources, move to the next backend.
3. Only a Kagi call is billed.

`minResults` defaults to `1`, so only an empty result set falls through. Raising it to `3`
also retries on Kagi when results are thin, which costs more. `promoteOnError` and
`promoteOnEmpty` disable either trigger.

`totalTimeoutMs` (default 30 s) is one deadline shared by the whole chain, so a slow first
backend cannot consume the budget the fallback needs.

When every backend fails, the error lists what each one said:

```
Every search backend failed.
- rustxng: RustXNG could not be reached: fetch failed (ECONNREFUSED)
- kagi: Kagi answered HTTP 401 (general.no_authorization_provided). Check the KAGI_SEARCH_API_KEY credential.
```

A successful result reports which backend served it:

```js
{ sources: [...], truncated: false,
  meta: { answeredBy: 'kagi', fellBack: true,
          skipped: ['rustxng: RustXNG could not be reached: fetch failed'] } }
```

`meta` is outside the seam's contract, but the seam forwards whatever a provider returns
(`capSources` spreads the result), so it is useful for diagnostics without affecting the model.

## Configuration

Every field is `.volatile()`, so the settings page changes it without a restart and the next
search picks it up.

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `enabled` | `true` | false unregisters both providers |
| `debug` | `false` | Debug logging |
| `kagi.apiKeyEnv` | `KAGI_SEARCH_API_KEY` | Credential reference |
| `kagi.baseUrl` | `https://kagi.com/api/v1` | API base |
| `kagi.timeoutMs` | `20000` | Per-request cap |
| `kagi.safeSearch` | `true` | `filters.safe_search` |
| `kagi.region` | `''` | `filters.region` (`jp`, `us`, …) |
| `rustxng.baseUrl` | `http://127.0.0.1:8888` | Empty removes RustXNG from the chain |
| `rustxng.timeoutMs` | `8000` | Per-request cap |
| `rustxng.language` | `''` | `ja`, `en`, … |
| `rustxng.timeRange` | `''` | `day` / `week` / `month` / `year` |
| `rustxng.safeSearch` | `-1` | -1 keeps the instance default |
| `rustxng.categories` | `[]` | RustXNG categories |
| `chain.order` | `rustxng,kagi` | Backend order |
| `chain.minResults` | `1` | Sources needed to stop the chain |
| `chain.promoteOnError` | `true` | Fall through on an exception |
| `chain.promoteOnEmpty` | `true` | Fall through on too few results |
| `chain.totalTimeoutMs` | `30000` | Deadline for the whole chain |

## Design notes

`available()` returns true only while `web.searchProvider` names that provider. The seam
fails every search with `WEB_PROVIDER_AMBIGUOUS` when no provider is configured and more than
one reports available, and DSH's own DeepSeek providers are always mounted — so an
unconditionally available plugin provider would break search merely by being installed.

A host that does not publish the settings row is treated as "selected", because the settings
service only lists rows whose schema has a volatile field; reading a hidden row as "not
selected" would silently disable the plugin.

The plugin never writes `web.searchProvider`. Provider selection is deployment configuration,
not plugin state, and taking it over fights the user's choice on the Web search settings page.

DSH itself is not patched: this uses `ctx.web.registerSearchProvider()` and ordinary
configuration fields only.

## Tests

```sh
node --test 'tests/**/*.test.js'
```

24 cases covering Kagi and RustXNG normalization, URL deduplication, both error-envelope
shapes, chain fallback and its attribution, and the `available()` gate.

## License

MIT. The RustXNG normalization follows
[`dsh-rustxng`](https://github.com/kgmkm/dsh-rustxng) (MIT).
