# API

This service exposes the cooperative-credit API. Generation credits are assigned to cooperative members; this API is not an external certificate marketplace and does not claim I-REC/ESG certification.

## Authentication

### Supported login flows

- **Wallet session**: the client requests a nonce for the wallet address, signs the nonce with the wallet, and exchanges the signature for a session token. The session is bound to the wallet address and the cooperative membership used at login.
- **Email session**: the client requests a login code for an email address, submits the code, and receives a session token. Email sessions are bound to the verified email address and its cooperative membership.

Session tokens are sent as `Authorization: Bearer <token>`. Tokens expire after the configured session lifetime. A session can be revoked explicitly by logging out or by an administrator revoking the session; revoked or expired tokens are rejected with `401` and must not be reused. Clients should treat `401` as a signal to start a new login flow rather than retrying the same token.

### Public client configuration vs. server-only secrets

Every example below separates public client configuration from server-only secrets:

- **Public client configuration** (safe to expose in browser/mobile builds): API base URL, wallet chain/network identifier, and the public login endpoints. Example: `API_BASE_URL=https://api.example.test`.
- **Server-only secrets** (never ship to clients or commit): session signing secret, email provider credentials, database URL, and wallet RPC credentials. Example: `SESSION_SECRET=<server-only>`.

Do not place server-only secrets in client environment files, request bodies, or documentation examples. Use placeholders such as `<server-only>` in examples.

## Authorization

Roles are scoped to a cooperative. A user may hold different roles in different cooperatives; authorization checks must use the cooperative context of the request.

| Action | Member | Cooperative manager | Administrator |
| --- | --- | --- | --- |
| View own profile and cooperative membership | Yes | Yes | Yes |
| View cooperative generation credits | Yes | Yes | Yes |
| Assign generation credits to cooperative members | No | Yes | Yes |
| Invite or remove cooperative members | No | Yes | Yes |
| Revoke another user's session | No | No | Yes |
| Manage cooperative settings | No | Yes | Yes |

Requests outside the caller's role or cooperative scope return `403`. Requests without a valid session return `401`.

## Error semantics

Error responses use a stable `code` plus a human-readable `message`. Clients should branch on `code`, not on message text.

Common responses:

```json
{
  "error": {
    "code": "AUTH_SESSION_EXPIRED",
    "message": "The session has expired. Start a new login flow."
  }
}
```

```json
{
  "error": {
    "code": "AUTH_SESSION_REVOKED",
    "message": "The session was revoked. Start a new login flow."
  }
}
```

```json
{
  "error": {
    "code": "AUTH_INVALID_CREDENTIALS",
    "message": "The wallet signature or email login code is invalid."
  }
}
```

```json
{
  "error": {
    "code": "FORBIDDEN_ROLE",
    "message": "The current role cannot perform this action in this cooperative."
  }
}
```

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "The requested resource does not exist in this cooperative."
  }
}
```

Recovery guidance:

- `AUTH_SESSION_EXPIRED` / `AUTH_SESSION_REVOKED`: discard the token and restart the wallet or email login flow.
- `AUTH_INVALID_CREDENTIALS`: request a fresh nonce or login code and retry once; do not loop.
- `FORBIDDEN_ROLE`: verify the cooperative context and role; do not retry with the same credentials.
- `NOT_FOUND`: verify the resource identifier and cooperative scope.

## Validation

Check request and response examples against the OpenAPI specification in this repository. From a clean checkout, start the API using the documented local development setup, then exercise the login, authorization, and error examples above against the running service.
