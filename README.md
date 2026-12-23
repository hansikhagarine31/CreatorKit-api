# CreatorKit API

Node.js + Express + Mongoose API for CreatorKit, an AI content studio that turns one idea or
transcript into a week of posts, scripts, hooks, captions and a content calendar.

It handles accounts (JWT), profiles and brand voice, the content calendar, analytics logs,
uploads, and content jobs. The API never runs the AI agents itself: `POST /jobs` stores a job
in MongoDB, [CreatorKit-agents](https://github.com/hansikhagarine31/CreatorKit-agents) picks it
up and writes the result back, and the client polls `GET /jobs/:id`. The web client is
[CreatorKit-web](https://github.com/hansikhagarine31/CreatorKit-web).

Routes: `/health`, `/auth`, `/me`, `/profile`, `/jobs`, `/calendar`, `/uploads`, `/videos`, `/analytics`.

## Setup

Requires Node.js 22 or later and a MongoDB database (MongoDB Atlas, or a local MongoDB).

```sh
npm install
cp .env.example .env   # then set MONGODB_URI and JWT_SECRET
```

For Atlas, add your current IP address under Security → Network Access, or the connection
is closed.

## Environment variables

Set in `.env` (see `.env.example`). Never commit `.env`.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `MONGODB_URI` | yes | | MongoDB connection string. Use the same database as the agents service. |
| `JWT_SECRET` | yes | | Secret for signing login tokens. Use a long random string. |
| `JWT_EXPIRES_IN` | | `7d` | Login token lifetime. |
| `NODE_ENV` | | `development` | |
| `PORT` | | `4000` | Port the API listens on. |
| `REQUIRE_INVITE` | | `true` | `POST /auth/register` needs a valid `inviteCode`. Set `false` to allow open sign-up. |
| `CONSENT_VERSION` | | `1` | Version of the terms stored on the user, with `consentAt`, when they register. Change it when the terms change. |
| `CORS_ORIGIN` | | `http://localhost:5173` | Comma-separated browser origins allowed to call the API. `*` is not accepted. Requests without an `Origin` header (curl, mobile app) are always served. |
| `S3_BUCKET` | | (empty) | With a bucket set, uploads go straight to S3 with a presigned URL; the bucket needs a CORS rule allowing `PUT` from the web origin. Empty: files are stored in `LOCAL_UPLOAD_DIR`. |
| `AWS_REGION` | | `us-east-1` | Region of the S3 bucket. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | | | AWS credentials for S3, if not provided by the environment. |
| `REDIS_URL` | | (empty) | Optional Redis, e.g. `redis://localhost:6379`. Enables the `jobs:<type>` lists and per-user rate limits on `POST /jobs`. Unset or unreachable: one warning is logged and the API runs without them. |
| `RATE_LIMIT_JOBS_PER_MINUTE` | | `5` | Max `POST /jobs` per user per minute (needs Redis). Over the limit: 429 with `Retry-After`. |
| `RATE_LIMIT_JOBS_PER_DAY` | | `30` | Max `POST /jobs` per user per day (needs Redis). |
| `MAX_VIDEO_MB` | | `100` | Largest video, in MB (S3 enforces it in the presigned POST; the local endpoint streams with the same limit). |
| `MAX_VIDEO_SECONDS` | | `90` | Longest video, in seconds, as reported by the browser. |
| `VIDEO_TTL_DAYS` | | `7` | Days a video and its thumbnail are kept before they are deleted. |
| `MAX_VIDEOS_PER_USER` | | `5` | Videos a user can hold at once (pending ones count). |
| `LOCAL_UPLOAD_DIR` | | `../local-storage` | Folder for uploads when `S3_BUCKET` is empty. The default is a `local-storage` folder next to this repo's folder; the agents service must read the same folder, so set the same absolute path in both if the repos are not cloned side by side. |

## Pilot access

Registration takes `email`, `password`, `consent` (must be `true`) and, while `REQUIRE_INVITE` is on,
an `inviteCode`. Unknown, inactive or used-up codes get a 403 with a message saying which. Each
sign-up uses one code use atomically, so a code never goes past its `maxUses`.

Create a code (it prints 8 characters; stored in the `inviteCodes` collection, which uses the
`MONGODB_URI` from `.env`):

```sh
npm run invite:create -- --uses 5 --note "batch 1"
```

To switch a code off, set `active` to `false` on its document.

Account data, for the signed-in user:

- `GET /me/export` returns their data as JSON (profile, brand voice with its `contentStyle`, jobs,
  posts, calendar entries, analytics logs, videos, and `voiceClips`: the metadata of the voice
  recordings sent for transcription, without the audio). It reads only MongoDB, not the uploaded files, and never includes the
  password hash.
- `DELETE /me` with `{ "password": "..." }` deletes the account, all of those records, the uploaded
  files (S3 or local) and the Redis counters, and returns 204. A wrong password is a 403 and
  deletes nothing. The password is never logged. Tokens issued before the deletion stop working
  (401).

## Brand voice and voice transcription

`PUT /profile/voice` takes `tone`, `samplePhrases`, `wordsToAvoid` and `contentStyle`, one of
`english` (default), `hinglish`, `tenglish`, `hindi_script` or `telugu_script`; anything else is a
400. Like the other fields, an omitted `contentStyle` goes back to `english`. The voice, with
`contentStyle`, is copied into the `input.voice` of every plan, repurpose and review job. It is
left out only when nothing is set and the style is `english`.

`POST /voice/transcribe` (token required) takes `multipart/form-data` with an `audio` file of at
most 5 MB and a `style` field: `roman`, `native` or `english`. Allowed types: `audio/webm`,
`audio/mp4`, `audio/ogg`, `audio/wav` (the first bytes must match the type; a larger file is a 413).
The clip is stored at `uploads/<userId>/voice/<id>.<ext>` (S3 or the local folder, like other
uploads), and the API creates a job of type `transcribe` with input `{ audioKey, style }`, pushes its
id to the Redis list `jobs:transcribe`, and returns it with 201. Read it with `GET /jobs/:id`. With
Redis, 20 requests an hour per user, then 429.

The audio is temporary. The agents service sets the job's status, so the API sweeps every
5 minutes: it deletes the clip of a transcribe job that is `done` or `failed`, or older than 1 hour
(the job and its result stay). With the local folder it also removes voice files older than 1 hour
that no job uses; on S3 it does not list the bucket for those. `DELETE /me` removes a user's voice
files with their other uploads.

## Video upload

Short videos (`video/mp4` or `video/quicktime`) with a JPEG thumbnail, kept for `VIDEO_TTL_DAYS`.
They use the same storage as other uploads: S3 when `S3_BUCKET` is set, otherwise
`LOCAL_UPLOAD_DIR`. Everything needs a token except the signed media URLs.

1. `POST /videos/upload-url` with `{ "contentType", "sizeBytes", "durationSeconds", "thumbnailType": "image/jpeg" }`.
   `durationSeconds` is a number or `null` (the browser could not read it). A request over the size
   or duration limit, or with another type, is a 400 with a message; a user already holding
   `MAX_VIDEOS_PER_USER` videos gets 409. With Redis, 10 requests an hour per user, then 429.
   It creates a `pending` video and returns `{ video, upload, thumbnail }`.
2. Send the files. On S3, `upload` and `thumbnail` are presigned POSTs (valid 5 minutes): send
   `multipart/form-data` to `url` with every entry of `fields` first and the file as the last field
   `file`. S3 itself enforces the key, the exact `Content-Type`, and the size (1 byte to
   `MAX_VIDEO_MB`; thumbnails up to 500 KB). Without S3 the same shape points at the API: `PUT` the raw
   file to `url` (`/videos/:id/file`, `/videos/:id/thumbnail`) with the token and the exact
   `Content-Type`; the same limits apply.
3. `POST /videos/:id/complete` checks the stored object (a HEAD on S3) against the limits and sets
   the video `ready`. A missing file is a 400 and the video stays pending; an oversize one is
   deleted and answered with 413. A missing or oversize thumbnail only means no thumbnail.
4. `GET /videos` lists your videos with short-lived `playbackUrl` and `thumbnailUrl` (15 minutes;
   presigned GET URLs on S3, signed `/videos/media` URLs locally). `DELETE /videos/:id` removes the
   files and the record. Other users' videos are always a 404.

Bucket setup for S3: a CORS rule allowing `POST` from the web origin (with `ETag` exposed if you
read it); the API's credentials need `s3:PutObject` (for presigning), `s3:GetObject`,
`s3:DeleteObject`, and `s3:ListBucket` (only `DELETE /me` lists, to delete a user's files).

Expiry: the API deletes the files and record of expired videos when it starts and every 6 hours
(for S3 as well as the local folder), and with the local folder also removes video files that have no
record. A Mongo TTL index on `expiresAt` removes any record left a day after it expired.
`DELETE /me` removes a user's videos and thumbnails with the rest of their files.

## Reach Score (step 7)

`POST /jobs` with `{ "type": "analyze", "videoId": "...", "caption": "..." }` queues an analysis
of one of the caller's ready, unexpired videos (`caption` is optional, up to 2,200 characters).
The job input snapshots the video's storage key, length and size, the niche and goal, and the
brand voice. Asking again for the same video and caption returns the queued, running or
finished analysis with status 200 and `"reused": true` instead of a new job, to save Gemini
tokens; send `"fresh": true` to analyse again. The result holds `reachScore` and one entry per
signal with its `score`, `reason` and `fix`.

## Redis (optional)

Redis adds two things: after `POST /jobs` saves a job in MongoDB, its id is pushed to the list
`jobs:<type>` (`plan`, `repurpose`, `review`, `transcribe`), and each user is limited to 5 jobs a minute and
30 a day, `POST /videos/upload-url` to 10 an hour, and `POST /voice/transcribe` to 20 an hour. `POST /auth/register` and `POST /auth/login` are each limited to 10 requests per
15 minutes per IP address (behind a proxy, set Express "trust proxy" so the client IP is used). MongoDB
stays the source of truth. Without Redis there is no limiting and no lists.

```sh
docker compose up -d redis     # redis:7-alpine on 127.0.0.1:6379, 100 MB, allkeys-lru
# then in .env:
# REDIS_URL=redis://localhost:6379
docker compose down            # stop it
```

`GET /health` reports `redis`: `up`, `down` or `disabled` (no `REDIS_URL`).

## Run

```sh
npm run dev            # http://localhost:4000, restarts on code changes (not on .env changes)
npm start              # without file watching
curl http://localhost:4000/health
```

## Test and lint

```sh
npm test               # node:test + supertest; uses an in-memory MongoDB (mongodb-memory-server)
npm run lint           # ESLint
```
