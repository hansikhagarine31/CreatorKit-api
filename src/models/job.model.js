import { Schema, model } from 'mongoose';

export const JOB_TYPES = ['plan', 'repurpose', 'review', 'transcribe', 'analyze'];
export const JOB_STATUSES = ['queued', 'running', 'done', 'failed'];

const jobSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: JOB_TYPES, required: true },
    status: { type: String, enum: JOB_STATUSES, default: 'queued' },
    input: { type: Schema.Types.Mixed, required: true },
    result: { type: Schema.Types.Mixed, default: null },
    // Written by the agents service while it runs: { step, completed: [step, ...] }.
    progress: { type: Schema.Types.Mixed, default: null },
    // Transcribe jobs only: when the temporary audio file was deleted (see jobs/voiceCleanup.js).
    audioDeletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'jobs' },
);

// Lets the agents service pick the oldest queued job.
jobSchema.index({ status: 1, createdAt: 1 });
// Lets the audio cleanup find transcribe jobs whose file is still stored.
jobSchema.index({ type: 1, audioDeletedAt: 1, createdAt: 1 });

export default model('Job', jobSchema);
