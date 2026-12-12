import {
  persistMeetingEdit,
  saveMinutes,
  listMinutes,
  TextConflict,
  saveSegment,
  updateSegmentText,
  deleteSegment,
  listSegments,
  exportMeetingArchive,
  storeRecordingDuration,
  listRecordings,
  listMeetings,
  saveRecording,
  saveMeeting,
  deleteMeeting,
  saveAudioChunk,
  getRecordingBlob,
  setMeetingDbNamespace,
} from '../src/client/db/meetingDb';
import 'fake-indexeddb/auto';
import { it, expect, vi } from 'vitest';
import {
  MAX_MANIFEST_BYTES,
  checkManifestSize,
  buildMeetingArchive,
  readMeetingArchive,
} from '../src/client/services/meetingArchive';
import { transcribeAudio } from '../src/client/services/fileTranscription';
import { defaults } from '../src/client/services/settings';
import { buildTranscriptExport } from '../src/client/services/exporter';
import { getDb, closeDb, resetDbForTesting } from '../src/server/db';
import {
  buildUsageCsv,
  upsertModelPricing,
  listModelPricing,
  deleteModelPricing,
  completeUsageSession,
  recordUsageEvent,
  queryUsageReport,
} from '../src/server/usage';
import { createUser } from '../src/server/auth';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('an exported workspace can be read back', async () => {
  const data = {
    meetings: Array.from({ length: 128 }, (_, id) => ({
      id: String(id),
      title: 'QA',
      createdAt: id,
      notes: 'a'.repeat(262144),
      mode: '一般會議',
    })),
    recordings: [],
    segments: [],
    minutes: [],
    audioChunks: [],
  };
  const exported = buildMeetingArchive(data);
  expect(exported.size).toBeGreaterThan(32 * 1024 * 1024);
  expect((await readMeetingArchive(exported)).meetings.length).toBe(128);
});
it('a small long audio file can resume even when the splitting strategy changes', async () => {
  vi.stubGlobal(
    'AudioContext',
    class {
      async decodeAudioData() {
        return { duration: 1250 };
      }
      async close() {}
    },
  );
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      destination = {};
      createBufferSource() {
        return { buffer: null, connect() {}, start() {} };
      }
      async startRendering() {
        return {
          getChannelData() {
            return new Float32Array(1);
          },
        };
      }
    },
  );
  const file = new File(['placeholder'], 'test.m4a', { type: 'audio/mp4' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ text: 'QA' })),
  );
  let total = 0;
  const options = {
    recording: { id: 'file', meetingId: 'm', mimeType: file.type, createdAt: 1, completed: true },
    settings: defaults,
    languageHints: [],
    signal: new AbortController().signal,
    onPartStart: (_index: number, count: number) => {
      total = count;
    },
    onPartComplete: () => {},
  };
  try {
    const first = transcribeAudio(file, options);
    const result = await first.next();
    expect(result.value?.index).toBe(1);
    await first.return(undefined);
    expect(total).toBe(3);
    const retry = transcribeAudio(
      file,
      { ...options, settings: { ...defaults, sttProvider: 'gemini' } },
      1,
    );
    const remaining: number[] = [];
    for await (const part of retry) remaining.push(part.index);
    expect(remaining).toEqual([2, 3]);
  } finally {
    vi.unstubAllGlobals();
  }
});
it('subtitle cue offsets include a preceding recording without speech', () => {
  const { content } = buildTranscriptExport(
    'srt',
    [
      {
        id: 's',
        meetingId: 'm',
        recordingId: 'b',
        startedAtMs: 0,
        isFinal: true,
        track: 'mic',
        speakerLabel: '我方',
        text: 'test',
      },
    ],
    'QA',
    [
      { id: 'a', durationSeconds: 60 },
      { id: 'b', durationSeconds: 60 },
    ],
  );
  expect(content.split('\n')[1].slice(0, 12)).toBe('00:01:00,000');
});
it('does not silently undo a price deletion on startup', () => {
  const folder = mkdtempSync(join(tmpdir(), 'qa-db-'));
  try {
    resetDbForTesting(join(folder, 'test.sqlite'));
    const rate = listModelPricing().find((r) => r.model === 'gpt-5-mini')!;
    expect(deleteModelPricing('openai', 'gpt-5-mini')).toBe(true);
    expect(listModelPricing().some((r) => r.model === 'gpt-5-mini')).toBe(false);
    closeDb();
    getDb();
    expect(listModelPricing().some((r) => r.model === 'gpt-5-mini')).toBe(false);
    upsertModelPricing({ ...rate, inputPer1M: 123 });
    closeDb();
    expect(listModelPricing().find((r) => r.model === 'gpt-5-mini')?.inputPer1M).toBe(123);
  } finally {
    closeDb();
    rmSync(folder, { recursive: true, force: true });
    resetDbForTesting();
  }
});
it('does not include paused time when filtering the same recording by key source', () => {
  resetDbForTesting();
  const user = createUser({ username: 'demo', displayName: 'QA', password: 'password123' });
  const t = new Date(2026, 9, 20, 10, 0, 0).getTime();
  const common = { userId: user.id, meetingId: 'm', meetingTitle: 'QA', usageSessionId: 's' };
  recordUsageEvent({
    ...common,
    operation: 'live_stt',
    provider: 'openai',
    model: 'gpt-live-transcribe',
    keySource: 'server_env',
    startedAt: t,
    endedAt: t + 60000,
  });
  recordUsageEvent({
    ...common,
    operation: 'translation',
    provider: 'openai',
    model: 'gpt-5-mini',
    keySource: 'server_env',
    startedAt: t + 18000,
    endedAt: t + 29000,
  });
  completeUsageSession({
    ...common,
    kind: 'recording',
    startedAt: t,
    endedAt: t + 60000,
    durationSeconds: 40,
    activeIntervals: [
      [t, t + 20000],
      [t + 40000, t + 60000],
    ],
  });
  const all = queryUsageReport({ userId: user.id, keySource: 'all' }).totals.durationSeconds;
  const only = queryUsageReport({ userId: user.id, keySource: 'server_env' }).totals
    .durationSeconds;
  expect(all).toBe(40);
  expect(only).toBe(all);
});
it('does not restore a recording or keep writing chunks after deletion in a different tab', async () => {
  setMeetingDbNamespace('qa');
  const m = { id: 'm', title: 'QA', mode: '一般會議', notes: '', createdAt: 1 };
  const r = { id: 'r', meetingId: m.id, createdAt: 1, mimeType: 'audio/webm', completed: false };
  await saveMeeting(m);
  await saveRecording(r);
  await saveAudioChunk('r', 0, new Blob(['test']));
  await deleteMeeting(m.id);
  await expect(saveAudioChunk('r', 1, new Blob(['tail']))).rejects.toThrow();
  await expect(saveRecording({ ...r, completed: true })).rejects.toThrow();
  await storeRecordingDuration(r.id, 10);
  const stored = {
    meetings: (await listMeetings()).length,
    recordings: (await listRecordings(m.id)).length,
    bytes: (await getRecordingBlob(r)).size,
  };
  expect(stored).toEqual({ meetings: 0, recordings: 0, bytes: 0 });
});

it('allows the exact archive byte limit but rejects larger manifests', () => {
  expect(() => checkManifestSize(MAX_MANIFEST_BYTES)).not.toThrow();
  expect(() => checkManifestSize(MAX_MANIFEST_BYTES + 1)).toThrow('128 MiB');
});
it('merges distinct changes but rejects conflicting edits and edits after deletion', async () => {
  setMeetingDbNamespace(crypto.randomUUID());
  const base = { id: 'entry', createdAt: 1, mode: '一般會議', notes: 'old', title: 'Title' };
  await persistMeetingEdit(base);
  await persistMeetingEdit({ ...base, notes: 'first' }, base);
  expect(await persistMeetingEdit({ ...base, title: 'updated' }, base)).toMatchObject({
    notes: 'first',
    title: 'updated',
  });
  await expect(persistMeetingEdit({ ...base, notes: 'second' }, base)).rejects.toThrow('conflict');
  expect(await listMeetings()).toEqual([{ ...base, notes: 'first', title: 'updated' }]);
  await deleteMeeting(base.id);
  await expect(persistMeetingEdit({ ...base, notes: 'third' }, base)).rejects.toThrow('deleted');
  expect(await listMeetings()).toEqual([]);
});

it('retains a cross-midnight recording even if all model requests ended the day before', () => {
  resetDbForTesting();
  const user = createUser({ username: 'tester', displayName: 'Tester', password: 'password123' });
  const start = new Date(2026, 9, 20, 23, 59).getTime();
  const common = {
    userId: user.id,
    meetingId: 'm',
    meetingTitle: 'Meeting',
    usageSessionId: 's',
    startedAt: start,
  };
  recordUsageEvent({
    ...common,
    endedAt: start + 10000,
    operation: 'translation',
    provider: 'openai',
    model: 'gpt-5-mini',
    keySource: 'byok',
    textInputTokens: 3,
  });
  completeUsageSession({
    ...common,
    kind: 'recording',
    endedAt: start + 120000,
    durationSeconds: 120,
  });
  completeUsageSession({
    ...common,
    meetingId: 'local',
    usageSessionId: 'local',
    kind: 'recording',
    endedAt: start + 90000,
    durationSeconds: 90,
  });
  const filters = {
    userId: user.id,
    fromDate: '2026-10-21',
    toDate: '2026-10-21',
    includeLocalSessions: true,
  };
  expect(queryUsageReport(filters).totals).toMatchObject({ durationSeconds: 90, totalTokens: 0 });
  expect(queryUsageReport({ ...filters, keySource: 'byok' }).totals.durationSeconds).toBe(60);
  for (const mode of ['detail', 'account'] as const) {
    expect(buildUsageCsv(queryUsageReport({ ...filters, search: 'Meeting' }), mode)).toEqual(
      buildUsageCsv(queryUsageReport(filters), mode),
    );
  }
  expect(queryUsageReport({ ...filters, search: 'Meeting' }).totals).toEqual(
    queryUsageReport(filters).totals,
  );
  expect(
    queryUsageReport({ ...filters, search: 'Meeting', keySource: 'byok' }).totals.durationSeconds,
  ).toBe(60);
  expect(
    queryUsageReport({ ...filters, fromDate: '2026-10-22', toDate: '2026-10-22' }).dailyMeetings,
  ).toEqual([]);
});

it('isolates invalid saved meetings and refuses an unusable workspace backup', async () => {
  setMeetingDbNamespace(crypto.randomUUID());
  const valid = { id: 'ok', title: 'QA', notes: '', mode: '一般會議', createdAt: 1 };
  await saveMeeting(valid);
  await saveMeeting({ ...valid, id: 'bad', mode: 'unknown' });
  const skipped = vi.fn();
  expect(await listMeetings(skipped)).toEqual([valid]);
  expect(skipped).toHaveBeenCalledWith(1);
  await expect(exportMeetingArchive()).rejects.toThrow('部分會議格式不符');
  expect(
    (await readMeetingArchive(await exportMeetingArchive({ meetingId: 'ok' }))).meetings,
  ).toEqual([valid]);
});
it('checks the original minutes and segment in the same transaction as edits', async () => {
  setMeetingDbNamespace(crypto.randomUUID());
  const meetingId = 'meeting';
  await saveMeeting({ id: meetingId, createdAt: 1, title: 'QA', notes: '', mode: '一般會議' });
  const minutes = {
    id: 'v',
    meetingId,
    createdAt: 2,
    action: 'polish',
    style: 'standard',
    targetLanguage: 'English',
    markdownContent: 'old',
  } as const;
  await saveMinutes(minutes);
  const results = await Promise.allSettled(
    ['one', 'two'].map((markdownContent) => saveMinutes({ ...minutes, markdownContent }, 'old')),
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(TextConflict);
  const [saved] = await listMinutes(meetingId);
  await saveMinutes(saved, 'old');
  await expect(saveMinutes(minutes)).rejects.toThrow(TextConflict);
  const segment = {
    id: 's',
    meetingId,
    text: 'start',
    track: 'mic',
    speakerLabel: 'A',
    startedAtMs: 0,
    isFinal: true,
  } as const;
  await saveSegment(segment);
  await updateSegmentText('s', 'one', segment);
  await expect(updateSegmentText('s', 'two', segment)).rejects.toThrow(TextConflict);
  await expect(
    updateSegmentText('s', 'two', { meetingId: 'different', text: 'one' }),
  ).rejects.toThrow(TextConflict);
  expect(await listSegments(meetingId)).toMatchObject([{ text: 'one' }]);
  await deleteSegment('s');
  await expect(updateSegmentText('s', 'third', segment)).rejects.toThrow(TextConflict);
  expect(await listSegments(meetingId)).toEqual([]);
});
it.each(['srt', 'vtt'] as const)(
  'keeps estimated cues within known recording bounds for %s',
  (format) => {
    const common = { meetingId: 'm', track: 'mic', speakerLabel: 'A', isFinal: true } as const;
    const { content } = buildTranscriptExport(
      format,
      [
        { ...common, id: 's1', recordingId: 'a', startedAtMs: 59900, text: 'a'.repeat(90) },
        { ...common, id: 's2', recordingId: 'b', startedAtMs: 0, text: 'b' },
      ],
      'QA',
      [
        { id: 'a', durationSeconds: 60 },
        { id: 'b', durationSeconds: 60 },
      ],
    );
    expect(
      content
        .replaceAll(',', '.')
        .split('\n')
        .filter((line) => line.includes('-->')),
    ).toEqual(['00:00:59.900 --> 00:01:00.000', '00:01:00.000 --> 00:01:01.000']);
  },
);
it('keeps full session duration for a title match and clips only a subset of models', () => {
  resetDbForTesting();
  const user = createUser({ username: 'qa-user', displayName: 'Tester', password: 'password123' });
  const start = new Date(2026, 9, 20, 10).getTime();
  const common = { userId: user.id, meetingId: 'm', meetingTitle: 'Review', usageSessionId: 's' };
  const event = {
    ...common,
    startedAt: start + 10000,
    endedAt: start + 12000,
    operation: 'translation',
    provider: 'openai',
    keySource: 'server_env',
    model: 'gpt-5-mini',
    textInputTokens: 10,
  } as const;
  recordUsageEvent(event);
  completeUsageSession({
    ...common,
    kind: 'recording',
    startedAt: start,
    endedAt: start + 60000,
    durationSeconds: 60,
    activeIntervals: [[start, start + 60000]],
  });
  const query = (search: string) =>
    queryUsageReport({ userId: user.id, search, keySource: 'server_env' }).totals;
  expect(query('Review')).toEqual(query(''));
  expect(query('Review').durationSeconds).toBe(60);
  recordUsageEvent({
    ...event,
    model: 'another',
    startedAt: start + 20000,
    endedAt: start + 23000,
  });
  expect(query('Review').durationSeconds).toBe(60);
  expect(query('gpt-5-mini').durationSeconds).toBe(2);
});

it.each(['srt', 'vtt'] as const)('keeps consecutive short recordings aligned in %s', (format) => {
  const recordings = ['a', 'silent', 'b', 'c'].map((id) => ({ id, durationSeconds: 0.25 }));
  const segments = ['a', 'b', 'c'].map((id) => ({
    id,
    meetingId: 'm',
    recordingId: id,
    track: 'mic' as const,
    speakerLabel: 'A',
    startedAtMs: 0,
    endedAtMs: id === 'b' ? 120 : undefined,
    text: id,
    isFinal: true,
  }));
  const { content } = buildTranscriptExport(format, segments, 'QA', recordings);
  expect(
    content
      .replaceAll(',', '.')
      .split('\n')
      .filter((line) => line.includes('-->')),
  ).toEqual([
    '00:00:00.000 --> 00:00:00.250',
    '00:00:00.500 --> 00:00:00.620',
    '00:00:00.750 --> 00:00:01.000',
  ]);
});
