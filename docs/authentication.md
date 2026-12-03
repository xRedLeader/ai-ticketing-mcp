# Authentication and client setup

## Trusted local stdio

Run `npm run build`. Supply `DATABASE_URL` and `ACTOR_ID`, then launch `node dist/cli.js stdio` from an MCP client. Logs use stderr; stdout contains protocol messages only. This mode is for a trusted operator: possession of database credentials is not an isolation boundary between agents.

Create a local owner with `node dist/cli.js actor --issuer local --subject owner --name Owner --kind human --admin`. Save the returned identifier as `ACTOR_ID`. Use the CLI `call` command to create projects and grant memberships. Local operator commands deliberately bypass OAuth; restrict access to the host and its database credentials.

## Shared remote MCP

The HTTP resource is `${PUBLIC_URL}/mcp`. Tokens must match the configured issuer and audience, be unexpired, have a registered subject, and include `ticketing:read`. Mutations additionally need `ticketing:write`. Project roles are checked independently of OAuth scopes.

The server exposes RFC 9728 resource metadata at `/.well-known/oauth-protected-resource/mcp` and advertises the authorization server in authentication challenges. It accepts signed JWT access tokens using RS256, PS256, or ES256 and caches signing keys through `jose`. Opaque access tokens require a custom authenticator; they are not silently accepted.

### Connect Google Antigravity

Use a personal ticketing account and a project role granted by the operator. The operator must first [enable the Antigravity callback](production-https.md#antigravity-callback). Merge the example into the client's `mcp_config.json` and replace `serverUrl` with the hosted MCP endpoint.

```json
{
  "mcpServers": {
    "ai-ticketing": {
      "serverUrl": "https://tickets.example.com/mcp",
      "oauth": { "clientId": "ai-ticketing-cli" }
    }
  }
}
```

Select **Authenticate** for the server and sign in through the browser. Change a temporary password there. If Antigravity asks for an authorization code, enter it in its authentication panel. Once connected, call `project_list` and `project_get` to verify the expected project and role. [Google Antigravity MCP documentation](https://antigravity.google/docs/cli/mcp/)

Keep `serverUrl` at `/mcp` for both planning and execution. Contributors can create tickets in their assigned projects through `profile_tool`. Supply `{"name":"planner"}` to list planning tools, then `{"name":"planner.tickets_create"}` to inspect the input schema. Call the same name with `args` to create the tickets. The same connection and OAuth token work for all three calls. [On-demand tools](mcp.md#capability-profiles)

Antigravity CLI requests `ticketing:read ticketing:write offline_access`. The optional `offline_access` scope lets the client refresh after browser logout. The ticketing server checks project membership on each call.

If Google displays **No authorization code found** and Keycloak reports `invalid_scope`, have the operator verify that the live `ai-ticketing-cli` client has `offline_access` assigned as **Optional**. Then start a fresh **Authenticate** attempt and enter the new code in that same prompt.

If sign-in succeeds and MCP `initialize` returns **401 Unauthorized**, use Keycloak's client scope evaluation for that user. Verify that the access token's `iss` and `aud` match the configured issuer and MCP resource, and that `sub` matches the user's registered ticketing subject. If `sub` is missing, follow the [subject mapper instructions](production-https.md#antigravity-callback) and authenticate again to obtain a fresh token.

## Included Keycloak setup

Start the `auth` Compose profile. Sign in to the administration console with `admin` and the generated `KEYCLOAK_ADMIN_PASSWORD` from your private `.env`, then select the `ticketing` realm.

1. Create human users and set their initial credentials through Keycloak.
2. For an agent, use the confidential `ai-ticketing-agent` client or create a separate service-account client for each independent identity. Read its secret in the administration console; no reusable client secret is committed in the realm template.
3. Locate the user's or service account's immutable Keycloak user ID. Register it with `actor --issuer http://localhost:8080/realms/ticketing --subject USER_ID --name NAME --kind human|agent` through the trusted operator CLI.
4. Create a project as a registered system administrator. Independent review requires `reviewer_actor_id` for a registered identity; creation grants it verifier access. Use `member_set` to grant other identities a project role. Humans marked as verifiers can approve human-policy tickets. Agent identities cannot become humans by sending a claim in a tool request.

The built-in public client `ai-ticketing-cli` requires PKCE for authorization-code flow and also enables device authorization. Configure MCP clients to use that client ID and register their exact callback URLs in Keycloak. Loopback redirect examples are included; adjust them to match the client's documented callback. For a client requiring dynamic registration, configure Keycloak registration policy explicitly or use a compatible existing provider. Anonymous client registration is not enabled by this project.

The token endpoint is `/realms/ticketing/protocol/openid-connect/token`. Machine clients use `client_credentials` with scopes `ticketing:read ticketing:write`. Human clients use authorization code with PKCE or device authorization; never use a human password grant in an MCP client.

For a manually acquired access token, keep it in an environment variable and run:

```sh
node dist/cli.js call --url http://localhost:3000/mcp --token-env ACCESS_TOKEN --operation project_list --input '{}'
```

Use `--input-file` for larger payloads and reviews. The CLI invokes the same authenticated MCP tools; it does not grant extra review privileges.

## Existing providers

Set `OAUTH_ISSUER`, `OAUTH_AUDIENCE`, and `PUBLIC_URL`. The server reads OpenID discovery unless `OAUTH_JWKS_URL` is explicitly configured. Use HTTPS for issuer and signing-key URLs. Development can use literal HTTP loopback addresses, and the base Compose file enables a separate exception for its exact local Keycloak issuer and internal signing-key URL. The production override disables that exception. Configure the provider to issue the two scopes and the exact audience. Register issuer/subject identities and project grants as above.

## Production HTTPS

Follow the [production HTTPS runbook](production-https.md) for the included Caddy and Keycloak deployment. It includes a secret-safe preflight, exact issuer/audience setup for new and existing realms, DNS/firewall checks, SDK smoke checks, and certificate renewal/recovery. TLS terminates at Caddy; individual MCP tools remain transport-independent.
