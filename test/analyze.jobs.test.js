import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { Types } from 'mongoose';
import app from '../src/app.js';
import { Job, Video } from '../src/models/index.js';
import { startTestDB, clearTestDB, stopTestDB } from './helpers/db.js';
import { setRedisForTests } from '../src/config/redis.js';

process.env.JWT_SECRET = 'test-secret';
setRedisForTests(null);

const DAY_MS = 24 * 60 * 60 * 1000;

async function registerUser(email) {
  const res = await request(app)
    .post('/auth/register')
    .send({ email, password: 'correct-horse', consent: true })
    .expect(201);
  const auth = `Bearer ${res.body.token}`;
  await request(app)
    .put('/profile')
    .set('Authorization', auth)
    .send({ niche: 'Dance', goal: 'Reach new viewers', platforms: ['instagram'] })
    .expect(200);
  return { auth, userId: res.body.user.id };
}

function makeVideo(userId, overrides = {}) {
  const _id = new Types.ObjectId();
  return Video.create({
    _id,
    userId,
    key: `uploads/${userId}/videos/${_id}.mp4`,
    contentType: 'video/mp4',
    sizeBytes: 5_000_000,
    durationSeconds: 14,
    status: 'ready',
    expiresAt: new Date(Date.now() + 7 * DAY_MS),
    ...overrides,
  });
}

let alice;
const analyze = (body, auth = alice.auth) =>
  request(app).post('/jobs').set('Authorization', auth).send({ type: 'analyze', ...body });

before(startTestDB);
after(stopTestDB);
beforeEach(async () => {
  await clearTestDB();
  alice = await registerUser('alice@example.com');
});

describe('POST /jobs type analyze', () => {
  test('queues an analysis that snapshots the video, profile and caption', async () => {
    const video = await makeVideo(alice.userId);
    const res = await analyze({ videoId: video.id, caption: '  Send this to your dance partner  ' });

    assert.equal(res.status, 201);
    assert.equal(res.body.job.type, 'analyze');
    assert.equal(res.body.job.status, 'queued');
    assert.deepEqual(res.body.job.input, {
      videoId: video.id,
      video: { key: video.key, contentType: 'video/mp4', durationSeconds: 14, sizeBytes: 5_000_000 },
      niche: 'Dance',
      goal: 'Reach new viewers',
      caption: 'Send this to your dance partner',
    });
  });

  test('rejects a bad or missing video id', async () => {
    assert.equal((await analyze({})).status, 400);
    assert.equal((await analyze({ videoId: 'nope' })).status, 400);
    assert.equal((await analyze({ videoId: String(new Types.ObjectId()) })).status, 404);
  });

  test("another user's video looks missing", async () => {
    const bob = await registerUser('bob@example.com');
    const video = await makeVideo(bob.userId);
    assert.equal((await analyze({ videoId: video.id })).status, 404);
  });

  test('refuses videos still uploading or already expired', async () => {
    const pending = await makeVideo(alice.userId, { status: 'pending' });
    const res = await analyze({ videoId: pending.id });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /finished uploading/);

    const expired = await makeVideo(alice.userId, { expiresAt: new Date(Date.now() - 1000) });
    assert.equal((await analyze({ videoId: expired.id })).status, 404);
  });

  test('limits the caption to 2200 characters', async () => {
    const video = await makeVideo(alice.userId);
    assert.equal((await analyze({ videoId: video.id, caption: 'x'.repeat(2201) })).status, 400);
  });

  test('returns the existing analysis for the same video and caption', async () => {
    const video = await makeVideo(alice.userId);
    const first = await analyze({ videoId: video.id, caption: 'hi' });
    const again = await analyze({ videoId: video.id, caption: 'hi' });

    assert.equal(again.status, 200);
    assert.equal(again.body.reused, true);
    assert.equal(again.body.job.id, first.body.job.id);
    assert.equal(await Job.countDocuments({ type: 'analyze' }), 1);
  });

  test('a new caption, a failed run or fresh: true makes a new analysis', async () => {
    const video = await makeVideo(alice.userId);
    const first = await analyze({ videoId: video.id, caption: 'hi' });

    assert.equal((await analyze({ videoId: video.id, caption: 'other' })).status, 201);
    assert.equal((await analyze({ videoId: video.id, caption: 'hi', fresh: true })).status, 201);

    await Job.updateMany({}, { status: 'failed' });
    const retry = await analyze({ videoId: video.id, caption: 'hi' });
    assert.equal(retry.status, 201);
    assert.notEqual(retry.body.job.id, first.body.job.id);
  });
});
