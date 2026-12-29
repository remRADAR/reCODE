# reCODE Founder Authentication — Single Access Code

## Login experience

The workstation opens with one founder access-code field. There is no username, password account, public registration, guest mode, or OAuth flow.

The code is submitted to `POST /api/founder/login`. The server validates it, then derives a separate session-signing key with HKDF and issues an eight-hour HttpOnly session cookie. The access code and derived signing key never enter the browser bundle. Sessions are checked by `GET /api/founder/me` and ended by `POST /api/founder/logout`.

Login is rate-limited per source IP and rejects mismatched browser Origin headers. HTTPS uses a Secure `__Host-` cookie; local HTTP development uses a separate local cookie. The founder identity defaults to `remradar-founder`; `RECODE_OWNER_ID` is an optional server-side override.

## Required private Render environment variable

| Variable | Purpose |
|---|---|
| `RECODE_ACCESS_CODE` | High-entropy founder access code; minimum 32 characters |

Generate a code locally:

```sh
openssl rand -base64 48
```

Copy the generated value directly into Render's private environment setting named `RECODE_ACCESS_CODE`. Keep it in a password manager. Do not send it in chat, commit it to GitHub, place it in frontend configuration, or prefix it with `EXPO_PUBLIC_`.

Optional:
- `RECODE_OWNER_ID` — stable founder identity override; defaults to `remradar-founder`.
- `RECODE_OWNER_NAME` — display name.
- `RECODE_OWNER_EMAIL` — display email.

RADARMatrix credentials remain separate server-side secrets:
- `RADARMATRIX_API_BASE`
- `RADARMATRIX_API_KEY`

The Matrix API key is not the reCODE login code and must never be exposed to the browser.

## Security behavior

- The access code must contain at least 32 characters.
- Code comparison uses fixed-length SHA-256 digests and constant-time comparison.
- The session key is derived server-side using HKDF with a distinct context.
- Sessions are eight hours, HttpOnly, SameSite=Strict, and Secure on HTTPS.
- Login throttling and session revocation are currently process-local; durable shared storage is required before multi-instance production.
- Missing access-code configuration fails closed. No guest or public registration path exists.
