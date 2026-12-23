# Adeptus Astra

A simple 40K-themed discord bot that relays to LLM servers.

`/astropath prompt:<text>` streams a completion from a llama.cpp server, shows
live telemetry while it runs, then replaces the telemetry with the answer.

## Setup

Requires Node.js 22.9 or later and pnpm.

```bash
pnpm install
cp .env.example .env   # then fill in the blanks
pnpm start
```

| Variable                       | Default    | Notes                                                                             |
| ------------------------------ | ---------- | --------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`                | required   | Bot token                                                                         |
| `DISCORD_GUILD_ID`             | required   | Guild in which the command is registered                                          |
| `LLAMA_URL`                    | required   | Base URL; a trailing `/` or `/v1` is accepted                                     |
| `LLAMA_MODEL`                  | required   | Model identifier                                                                  |
| `LLAMA_API_KEY`                | none       | Sent as a bearer token                                                            |
| `LLAMA_MAX_TOKENS`             | `8192`     | Generation budget, reasoning included. The old name `LLAMA_MAX_TOKEN` still works |
| `LLAMA_TEMPERATURE`            | `0.7`      | 0 to 2                                                                            |
| `LLAMA_TIMEOUT_MS`             | `600000`   | Whole-request deadline, at most `840000`                                          |
| `ASTROPATH_RELAY_NAME`         | `MAJESTIC` | Shown in telemetry                                                                |
| `ASTROPATH_UPDATE_INTERVAL_MS` | `3000`     | 1000 to 60000                                                                     |

Settings are validated at startup. The deadline is capped at 14 minutes because
Discord interaction tokens expire after 15, and the answer still has to be
delivered.

## Behavior

- One transmission runs at a time. Others are told `ASTROPATHIC CHOIR OCCUPIED`.
- Token counts and rates come from the server and include reasoning tokens.
  They read `unavailable` until the server reports them. The bar shows how much
  of the token budget is spent, not how complete the answer is.
- `SIGNAL` and `ANSWER` are the times to the first token of any kind and to the
  first token of the answer.
- Reasoning text is discarded on arrival: never shown, stored or logged.
- Answers over 2000 characters are attached as `transmission.md`.
- If a transmission is cut short, the partial answer is delivered with a warning.
  This includes a stream that ends without `[DONE]`.
- Failed requests are never retried.
- `SIGINT` and `SIGTERM` cancel the active transmission, report that in Discord,
  and exit within about 10 seconds.

| Message                                  | Meaning                                       |
| ---------------------------------------- | --------------------------------------------- |
| `ASTROPATH COMMUNICATIONS RELAY OFFLINE` | Server unreachable or still loading its model |
| `ASTROPATHIC CONTACT LOST`               | Deadline exceeded                             |
| `ASTROPATH TRANSMISSION INCOMPLETE`      | Token budget exhausted                        |
| `ASTROPATH TRANSMISSION CORRUPTED`       | Any other failure, with the reason            |

Logs are one `[ASTROPATH] event key=value` line per event. They contain no
prompts, answers or credentials.

## Development

```bash
pnpm check            # lint, type check and tests; needs no network services
pnpm qualify --mock   # measure streaming overhead against a local mock relay
pnpm qualify          # compare blocking and streaming on LLAMA_URL
```

`pnpm qualify` simulates Discord and sends nothing to it.

- `src/inference/` holds the SSE parser, HTTP client and response accumulator.
  It does not depend on Discord.
- `src/discord/` holds the command, telemetry and final messages.

Streaming was verified against llama.cpp build `b13002-e339c7d31`.

## Limitations

- There is no separate stall timeout: a silent connection is held until the
  deadline, or 5 minutes without any bytes if that is sooner.
- If Discord rejects the final edit, the answer is lost and `delivery_failed`
  is logged.
