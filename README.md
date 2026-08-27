# viddown-api

Small Express service that downloads YouTube/TikTok media via `yt-dlp` and upstream APIs.

## Endpoints

- `GET /` — health check
- `GET /info?url=<url>` — title/author/thumbnail via noembed
- `GET /youtube?url=<url>&quality=<q>&format=<f>` — `format`: `mp4` or one of `mp3,m4a,ogg,flac,wav,aiff,opus`; `quality`: `144..2160` for video, `64..320` for audio
- `GET /tiktok?url=<tiktok url>&format=mp4|mp3`

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Listen port |
| `ALLOWED_ORIGINS` | `*` | Comma separated CORS allowlist. Set this in production. |
| `API_KEY` | unset | When set, `/youtube` and `/tiktok` require `x-api-key: <key>` (or `Authorization: Bearer <key>`) |
| `RATE_LIMIT_MAX` | `30` | Requests per IP per minute |
| `YT_COOKIES` | unset | Netscape cookie jar contents passed to `yt-dlp` |
