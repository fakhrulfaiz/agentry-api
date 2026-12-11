# Model providers over the API (2026-12-08)

`/v1/agents/model-providers` configures the providers the server can call, storing them where DSH's own Models page does: profiles in the `llm-pi-ai` settings section, keys in the harness credential store. Used by Agentry Web's Settings → Models.

- `GET`: configured providers (`id`, `name`, `custom`, `has_key`, `base_url`, `api`, `models`, `error`), the catalog that can be added, the protocols for custom endpoints and `can_configure`. Never a key.
- `POST /{id}` `{ models, api_key?, base_url?, api?, name? }`: add or change. A custom endpoint needs `base_url` and `api`.
- `POST /{id}/discover`: model ids, from the built-in catalog or by asking a custom endpoint.
- `DELETE /{id}`: remove, with a key this API stored (`AGENTRY_LLM_<ID>`); keys set elsewhere are kept.

Writes and discovery need `agentry-admin`.

A model newer than DSH's built-in catalog is accepted. Where the provider's catalog mixes protocols (OpenRouter), the profile is then saved with `api: openai-completions` and the provider's default endpoint, which applies to all of its models.

For an OpenRouter model the catalog lacks, saving reads OpenRouter's public model list and stores its context size, text/image input and thinking levels (only when `high` is one). The output limit stays DSH's default (128,000), because DSH sends a configured one with every request. Re-save a provider to refresh these. Other providers' unknown models keep DSH's defaults (1,000,000 context, no declared image or reasoning support).

## Limits

- Server-wide: every owner uses the same keys. No per-owner keys.
- API keys only; no OAuth sign-in.
- DeepSeek's own provider is a different adapter and is not listed.
