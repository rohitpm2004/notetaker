import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseService } from '../database.js';
import { DeepSeekSummarizerService } from '../deepseek.js';
import { WhisperTranscriptionService } from '../transcription.js';
import { MeetingArtifact, MeetingSummary, SpeakerMappingRecord, SummaryTemplateType, TranscriptSegment } from '../types.js';
import { createOrUpdateRecordingManifest } from './manifestService.js';
import { audioQualityService } from './audioQualityService.js';
import { eventBus } from './eventBus.js';
import {
  applySpeakerMappingsToMeeting,
  isBotSpeakerName,
  isGenericSpeakerLabel,
  parseCaptionTurns,
  rebuildRawTranscriptFromSegments,
  reconcileSegmentsWithCaptions,
} from './speakerIdentityService.js';

const activeFinalizations = new Set<string>();
const RECLAIMABLE_SOURCES = new Set(['manual-end', 'manual-retry', 'startup-reconcile']);

export function isFinalizationInFlight(meetingId: string): boolean {
  return activeFinalizations.has(meetingId);
}

/**
 * Resolves the highest-fidelity persisted local audio/video file for a meeting,
 * checking live bot recordings, direct uploads, and saved AUDIO artifacts.
 */
export async function findBestLocalAudioForMeeting(
  db: DatabaseService,
  recordingsDir: string,
  meetingId: string
): Promise<string | undefined> {
  const rootDir = process.cwd().endsWith('server') ? path.resolve(process.cwd(), '..') : process.cwd();
  const uploadsDir = path.resolve(rootDir, 'server', 'uploads');
  const candidates = [
    path.join(recordingsDir, `${meetingId}_audio.mp3`),
    path.join(uploadsDir, `${meetingId}.mp3`),
  ];

  const artifacts = await db.getArtifacts(meetingId).catch(() => []);
  for (const art of artifacts) {
    if (art.type === 'AUDIO' && art.objectKey) {
      candidates.push(art.objectKey);
    }
  }

  candidates.push(
    path.join(recordingsDir, `${meetingId}.webm`),
    path.join(uploadsDir, `${meetingId}.webm`)
  );

  for (const p of candidates) {
    if (p && fs.existsSync(p) && fs.statSync(p).size > 1000) {
      return p;
    }
  }
  return undefined;
}

export interface FinalizeInput {
  meetingId: string;
  sourceComponent: string;
  audioFilePath?: string;
  videoUrl?: string;
  audioUrl?: string;
  providedTranscript?: string;
  summaryTemplate?: SummaryTemplateType;
  preserveExistingTranscript?: boolean;
}

export type FinalizeMeetingInput = FinalizeInput;

function formatTimestampMmSs(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatTimestampedTranscriptForSummarizer(segments: TranscriptSegment[]): string {
  return [...segments]
    .sort((a, b) => a.segmentIndex - b.segmentIndex)
    .map(
      (s) =>
        `[${formatTimestampMmSs(s.start)}] [${s.speakerId} | ${s.speakerName || s.speakerId}] ${s.text}`
    )
    .join('\n');
}

export interface FinalizeResult {
  alreadyProcessing: boolean;
  meeting?: MeetingSummary;
}

const CAPTION_CHROME_RE =
  /^(?:closed_caption|Live captions|language|English(?:\s*\([^)]*\))?|format_size|Font size|circle|Font colour|settings|Open caption settings|Live captions are on|summarize_auto_2|Summarise captions|close|Close|Loading\.{0,3}|groups|group|person|chat|more_vert|call_end|Returning to home screen(?:\s+in\s+\d+\s+seconds\.?)?)$/i;

function normalizeCaptionWords(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Reconstructs clean, chronological speaker turns from Google Meet live caption logs,
 * handling rolling DOM snapshots, punctuation/case revisions, and flattened [Speaker] runs.
 */
export function parseCaptionTranscript(rawContent: string): string {
  const trimmed = (rawContent || '').trim();
  if (!trimmed) return '';

  // Also split already-flattened "[Speaker] ... [Speaker] ..." lines back into turns before deduping
  const normalizedInput = trimmed.replace(/\s+(?=\[[^\]\n]{1,50}\]\s+)/g, '\n');

  const lines = normalizedInput
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 0 &&
        !CAPTION_CHROME_RE.test(l) &&
        !/\b(?:has joined|has left the meeting)\s*$/i.test(l) &&
        !/\band\s+\d+\s+others\s*$/i.test(l) &&
        !/\bsays this in chat:/i.test(l)
    );
  if (lines.length === 0) return '';

  interface CaptionTurn {
    speaker?: string;
    text: string;
    words: string[];
  }
  const CHROME_SPEAKER_RE = /^(?:groups|group|person|chat|more_vert|call_end)$/i;
  const turns: CaptionTurn[] = [];
  const knownSpeakers = new Set<string>();
  const seenFullTexts = new Set<string>();
  const anchorTurnIndex = new Map<string, number>();
  const hasBracketedSpeakers = /^\[[^\]]{1,50}\]\s+/m.test(normalizedInput);

  const indexTurn = (idx: number, turn: CaptionTurn) => {
    if (turn.words.length >= 4) {
      seenFullTexts.add(turn.words.join(' '));
      anchorTurnIndex.set(turn.words.slice(0, 5).join(' '), idx);
    }
  };

  const mergeTurn = (incoming: { speaker?: string; text: string }) => {
    if (incoming.speaker && CHROME_SPEAKER_RE.test(incoming.speaker.trim())) return;
    const cleanText = incoming.text.trim();
    if (!cleanText || knownSpeakers.has(cleanText.toLowerCase())) return;
    const currWords = normalizeCaptionWords(cleanText);
    if (currWords.length === 0) return;

    const fullKey = currWords.length >= 4 ? currWords.join(' ') : '';
    if (fullKey && seenFullTexts.has(fullKey)) {
      return;
    }

    const candidateIndices: number[] = [];
    const windowStart = Math.max(0, turns.length - 24);
    for (let i = turns.length - 1; i >= windowStart; i--) {
      candidateIndices.push(i);
    }
    if (currWords.length >= 5) {
      const anchoredIdx = anchorTurnIndex.get(currWords.slice(0, 5).join(' '));
      if (anchoredIdx !== undefined && anchoredIdx < windowStart) {
        candidateIndices.push(anchoredIdx);
      }
    }

    for (const i of candidateIndices) {
      const prev = turns[i];
      const sameSpeaker = (prev.speaker || '').toLowerCase() === (incoming.speaker || '').toLowerCase();
      const prevWords = prev.words;
      if (prevWords.length === 0) continue;

      if (!sameSpeaker) {
        if ((turns.length - i <= 8 || i < windowStart) && currWords.length >= 10 && prevWords.length >= currWords.length) {
          let crossMatch = 0;
          while (crossMatch < currWords.length && prevWords[crossMatch] === currWords[crossMatch]) {
            crossMatch++;
          }
          if (crossMatch >= Math.floor(currWords.length * 0.85)) {
            if (fullKey) seenFullTexts.add(fullKey);
            return;
          }
        }
        continue;
      }

      const isAdjacent = turns.length - i <= 6;
      if (
        prevWords.length >= currWords.length &&
        (currWords.length >= 2 || isAdjacent) &&
        currWords.every((w, idx) => prevWords[idx] === w)
      ) {
        if (fullKey) seenFullTexts.add(fullKey);
        return;
      }

      let sharedPrefix = 0;
      const minLen = Math.min(prevWords.length, currWords.length);
      while (sharedPrefix < minLen && prevWords[sharedPrefix] === currWords[sharedPrefix]) {
        sharedPrefix++;
      }
      const requiredPrefix = prevWords.length <= 2 ? 1 : Math.max(2, Math.floor(prevWords.length * 0.65));
      if (sharedPrefix >= requiredPrefix && currWords.length >= prevWords.length - 1) {
        prev.text = cleanText;
        prev.words = currWords;
        indexTurn(i, prev);
        return;
      }

      if (i >= windowStart) {
        let wordOverlap = 0;
        const maxK = Math.min(30, prevWords.length, currWords.length);
        const firstCurr = currWords[0];
        for (let k = maxK; k >= 3; k--) {
          if (prevWords[prevWords.length - k] !== firstCurr) continue;
          let matched = true;
          for (let j = 1; j < k; j++) {
            if (prevWords[prevWords.length - k + j] !== currWords[j]) {
              matched = false;
              break;
            }
          }
          if (matched) {
            wordOverlap = k;
            break;
          }
        }
        if (wordOverlap >= 3) {
          const rawCurrWords = cleanText.split(/\s+/);
          if (rawCurrWords.length > wordOverlap) {
            prev.text = `${prev.text} ${rawCurrWords.slice(wordOverlap).join(' ')}`.trim();
            prev.words = normalizeCaptionWords(prev.text);
            indexTurn(i, prev);
          }
          return;
        }
      }
    }

    const newIdx = turns.length;
    const newTurn = { speaker: incoming.speaker, text: cleanText, words: currWords };
    turns.push(newTurn);
    indexTurn(newIdx, newTurn);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const bracketMatch = line.match(/^\[([^\]]{1,50})\]\s*(.*)$/);
    if (bracketMatch) {
      const speaker = bracketMatch[1].trim();
      knownSpeakers.add(speaker.toLowerCase());
      mergeTurn({ speaker, text: bracketMatch[2].trim() });
      continue;
    }
    const next = lines[i + 1];
    const looksLikeSpeakerHeader =
      !hasBracketedSpeakers &&
      line.length <= 45 &&
      !/[.!?]/.test(line) &&
      Boolean(next) &&
      !/^\s*\[/.test(line);
    if (looksLikeSpeakerHeader && next) {
      knownSpeakers.add(line.toLowerCase());
      mergeTurn({ speaker: line, text: next });
      i += 1;
    } else {
      mergeTurn({ speaker: turns[turns.length - 1]?.speaker, text: line });
    }
  }

  return turns.map((t) => (t.speaker ? `[${t.speaker}] ${t.text}` : t.text)).join('\n\n');
}

/**
 * Converts a cleaned "[Speaker] utterance" transcript into structured TranscriptSegment rows
 * so closed-caption fallbacks still populate Diarized Segments cleanly.
 */
export function parseTranscriptToSegments(transcript: string): TranscriptSegment[] {
  const cleaned = parseCaptionTranscript(transcript);
  if (!cleaned) return [];

  const blocks = cleaned.split(/\n\n+/).map((b) => b.trim()).filter(Boolean);
  const speakerIds = new Map<string, string>();
  const segments: TranscriptSegment[] = [];

  for (const block of blocks) {
    const match = block.match(/^\[([^\]]{1,60})\]\s*([\s\S]+)$/);
    const speakerName = match ? match[1].trim() : 'Speaker';
    const text = (match ? match[2] : block).trim();
    if (!text) continue;

    const key = speakerName.toLowerCase();
    if (!speakerIds.has(key)) {
      speakerIds.set(key, `speaker_${String(speakerIds.size + 1).padStart(2, '0')}`);
    }
    const idx = segments.length;
    segments.push({
      segmentIndex: idx,
      start: idx * 5,
      end: idx * 5 + 5,
      speakerId: speakerIds.get(key)!,
      speakerName,
      text,
      confidence: 1,
      isPartial: false,
    });
  }

  return segments;
}

export async function finalizeMeeting(
  db: DatabaseService,
  transcriptionService: WhisperTranscriptionService,
  summarizer: DeepSeekSummarizerService,
  input: FinalizeInput
): Promise<FinalizeResult> {
  if (activeFinalizations.has(input.meetingId)) {
    return { alreadyProcessing: true };
  }
  activeFinalizations.add(input.meetingId);

  try {
    const claimed = await db.claimProcessingLock(input.meetingId, input.sourceComponent, {
      allowReclaimStale: true,
      staleAfterMinutes: RECLAIMABLE_SOURCES.has(input.sourceComponent) ? 0 : 3,
      allowCompleted: input.sourceComponent === 'manual-retry',
    });
    if (!claimed) {
      return { alreadyProcessing: true };
    }

    const existing = await db.getMeetingById(input.meetingId);
    if (!existing) {
      throw new Error(`Meeting ${input.meetingId} not found`);
    }
    const existingSession = await db.getSessionById(input.meetingId);
    const derivedAudioUrl =
      input.audioUrl ??
      existing.audioUrl ??
      (input.audioFilePath
        ? input.audioFilePath.includes(`${path.sep}uploads${path.sep}`)
          ? `/api/media/uploads/${path.basename(input.audioFilePath)}`
          : input.audioFilePath.endsWith('_audio.mp3')
            ? `/api/media/recordings/${path.basename(input.audioFilePath)}`
            : undefined
        : undefined);
    // 1. Persist media artifact metadata if audio file is present
    if (input.audioFilePath && fs.existsSync(input.audioFilePath)) {
      const stats = fs.statSync(input.audioFilePath);
      const checksum = crypto
        .createHash('sha256')
        .update(fs.readFileSync(input.audioFilePath))
        .digest('hex');
      const artifact: MeetingArtifact = {
        id: `art_${input.meetingId}_audio`,
        meetingId: input.meetingId,
        type: 'AUDIO',
        storageProvider: 'LOCAL',
        objectKey: input.audioFilePath,
        mimeType: path.extname(input.audioFilePath) === '.mp3' ? 'audio/mpeg' : 'audio/webm',
        fileSizeBytes: stats.size,
        checksumSha256: checksum,
        uploadStatus: 'COMPLETED',
        createdAt: new Date().toISOString(),
      };
      await db.saveArtifact(artifact);
    }

    // Generate/update durable recording manifest
    await createOrUpdateRecordingManifest(db, {
      meetingId: input.meetingId,
      recordingId: `rec_${input.meetingId}`,
      platform: existing.platform,
      audioFilePath: input.audioFilePath,
      videoFilePath: input.videoUrl ? path.resolve(process.cwd(), '..', 'bot-engine', 'assets', 'recordings', `${input.meetingId}.webm`) : undefined,
      audioUrl: derivedAudioUrl,
      videoUrl: input.videoUrl ?? existing.videoUrl,
      durationSeconds: 0,
    }).catch(() => {});

    // 1.5 Check for ground-truth closed captions saved by the bot
    const rootDir = process.cwd().endsWith('server') ? path.resolve(process.cwd(), '..') : process.cwd();
    const captionFilePath = path.resolve(rootDir, 'bot-engine', 'assets', 'recordings', `${input.meetingId}_captions.txt`);
    let groundTruthCaptions = '';
    if (fs.existsSync(captionFilePath)) {
      try {
        groundTruthCaptions = parseCaptionTranscript(fs.readFileSync(captionFilePath, 'utf8'));
      } catch {}
    }

    let participants = await db.getParticipants(input.meetingId);
    if (participants.filter((p) => !p.isBot).length === 0 && groundTruthCaptions) {
      const seenCaptionSpeakers = new Set<string>();
      const joinedAt = existingSession?.actualJoinAt || existing.createdAt || new Date().toISOString();
      for (const turn of parseCaptionTurns(groundTruthCaptions)) {
        const key = turn.speaker.toLowerCase();
        if (seenCaptionSpeakers.has(key) || isBotSpeakerName(turn.speaker) || isGenericSpeakerLabel(turn.speaker)) {
          continue;
        }
        seenCaptionSpeakers.add(key);
        await db.recordParticipantEvent({
          meetingId: input.meetingId,
          displayName: turn.speaker,
          eventType: 'JOINED',
          occurredAt: joinedAt,
          source: 'LIVE_CAPTIONS',
        });
      }
      if (seenCaptionSpeakers.size > 0) {
        participants = await db.getParticipants(input.meetingId);
      }
    }

    // 1.6 Quality Gate: Inspect audio with audioQualityService
    let isAudioSilent = false;
    let audioReport: any = null;
    if (input.audioFilePath && fs.existsSync(input.audioFilePath)) {
      audioReport = await audioQualityService.analyzeAudioQuality(input.audioFilePath);
      if (audioReport.qualityState === 'AUDIO_SILENT') {
        isAudioSilent = true;
      }
    }

    // 2. Transcribe + diarize only when needed; preserve existing segments/manual speaker mappings on retry
    let segments: TranscriptSegment[] = await db.getTranscriptSegments(input.meetingId);
    let speakerMappings: SpeakerMappingRecord[] = await db.getSpeakerMappings(input.meetingId);
    const existingRaw = (existing.rawTranscript || '').trim();
    const shouldPreserve = Boolean(
      input.preserveExistingTranscript && (segments.length > 0 || existingRaw.length >= 10)
    );
    let transcript = (
      shouldPreserve
        ? existingRaw || input.providedTranscript || groundTruthCaptions
        : groundTruthCaptions || input.providedTranscript || existingRaw
    ).trim();

    if (!shouldPreserve && input.audioFilePath && fs.existsSync(input.audioFilePath)) {
      try {
        const result = await transcriptionService.transcribeWithSegments(input.audioFilePath);
        const whisperText = result.text.trim();
        const strippedWhisper = whisperText
          .replace(/\[Speaker[^\]]*\]/gi, '')
          .replace(/(?:thank you\.?|thanks for watching\.?|bye\.?)/gi, '')
          .trim();
        const isWhisperEmpty =
          whisperText.toLowerCase().includes('no discernible speech was detected') ||
          strippedWhisper.length < 15;

        if (whisperText && !isWhisperEmpty) {
          const reconciled = reconcileSegmentsWithCaptions(result.segments, groundTruthCaptions, participants);
          segments = reconciled.segments;
          speakerMappings = reconciled.mappings;
          transcript = segments.length > 0 ? rebuildRawTranscriptFromSegments(segments) : whisperText;
          if (segments.length > 0) {
            await db.saveTranscriptSegments(input.meetingId, segments);
          }
          if (speakerMappings.length > 0) {
            speakerMappings = await db.replaceSpeakerMappings(input.meetingId, speakerMappings);
          }
        } else if (groundTruthCaptions && !existingRaw) {
          transcript = groundTruthCaptions;
        }
      } catch (err: any) {
        console.warn('Transcription warning (will check for fallback):', err.message);
        if (groundTruthCaptions && !existingRaw) {
          transcript = groundTruthCaptions;
        }
      }
    }

    if (segments.length === 0 && transcript && transcript.length >= 10) {
      const parsedSegments = parseTranscriptToSegments(transcript);
      if (parsedSegments.length > 0) {
        const reconciled = reconcileSegmentsWithCaptions(parsedSegments, groundTruthCaptions, participants);
        segments = reconciled.segments;
        if (speakerMappings.length === 0 && reconciled.mappings.length > 0) {
          speakerMappings = await db.replaceSpeakerMappings(input.meetingId, reconciled.mappings);
        }
        await db.saveTranscriptSegments(input.meetingId, segments);
      }
    } else if (shouldPreserve && segments.length > 0 && !transcript) {
      transcript = rebuildRawTranscriptFromSegments(segments);
    }

    participants = await db.getParticipants(input.meetingId);
    const nonBotParticipants = participants.filter((p) => !p.isBot);

    // 2.5 Handle cases where no one joined or no audible speech occurred
    // If we have real transcript text from ground-truth closed captions or whisper, we NEVER discard it as silent!
    if ((isAudioSilent && (!transcript || transcript.length < 20)) || (!transcript || transcript.length < 10)) {
      const isAlone = nonBotParticipants.length === 0;
      let summaryText = '';
      let topicTitle = '';

      if (isAlone) {
        summaryText = 'No other participants joined this meeting call. The bot remained in the meeting session, but no attendees arrived. No discussions, decisions, or action items occurred.';
        topicTitle = 'Attendance: No Attendees Joined';
      } else {
        summaryText = `Participants were connected to the meeting session, but no audible speech was detected on the audio track (digital silence detected: ${audioReport?.meanVolumeDb || -90} dBFS). No substantive topics or action items were discussed.`;
        topicTitle = 'Audio Status: No Discernible Speech';
      }

      const emptySummary = {
        companyName: existing.companyName || 'Session Concluded',
        meetingType: 'INTERNAL_SYNC',
        executiveSummary: summaryText,
        keyDecisions: [],
        actionItems: [],
        risksAndChallenges: [],
        discussionTopics: [
          {
            topic: topicTitle,
            details: [summaryText],
          },
        ],
      };

      const completedRecord: MeetingSummary = {
        ...existing,
        status: 'COMPLETED',
        lifecycleState: 'COMPLETED',
        rawTranscript: transcript || summaryText,
        structuredSummary: emptySummary as any,
        transcriptSegments: segments,
        participants,
        audioUrl: derivedAudioUrl,
        videoUrl: input.videoUrl ?? existing.videoUrl,
        audioQualityState: isAudioSilent ? 'AUDIO_SILENT' : 'AUDIO_VALID',
        audioQualityReason: summaryText,
      };

      await db.saveMeeting(completedRecord);
      await db.transitionMeetingState(input.meetingId, 'COMPLETED', 'FINALIZATION_COMPLETED', input.sourceComponent, {
        actualCompletedAt: new Date().toISOString(),
      }).catch(() => {});
      await db.releaseBotIdentityLeaseBySession(input.meetingId).catch(() => {});
      if (existingSession?.orgId) {
        eventBus.publish({
          type: 'INTELLIGENCE_READY',
          meetingId: input.meetingId,
          orgId: existingSession.orgId,
          state: 'COMPLETED',
          message: 'Meeting finalized and summarized.',
          timestamp: new Date().toISOString(),
        });
      }

      return { alreadyProcessing: false, meeting: completedRecord };
    }

    const selectedTemplate = input.summaryTemplate ?? existing.summaryTemplate;

    // Save intermediate transcript before AI summarization so retry does not re-run Whisper
    const intermediate: MeetingSummary = {
      ...existing,
      status: 'PROCESSING',
      lifecycleState: 'PROCESSING',
      rawTranscript: transcript,
      speakerMappings,
      summaryTemplate: selectedTemplate,
      audioUrl: derivedAudioUrl,
      videoUrl: input.videoUrl ?? existing.videoUrl,
      ...(audioReport?.qualityState ? { audioQualityState: audioReport.qualityState } : {}),
    };
    await db.saveMeeting(intermediate);

    const durationSeconds =
      segments.length > 0 ? Math.round(segments[segments.length - 1].end) : existing.durationSeconds;

    const summarizerTranscript =
      segments.length > 0 ? formatTimestampedTranscriptForSummarizer(segments) : transcript;

    // 3. Summarize & validate intelligence with Zod
    const structuredSummary = await summarizer.summarizeMeeting(existing.meetingTitle, summarizerTranscript, {
      meetingId: existing.id,
      platform: existing.platform,
      participants,
      segments,
      durationSeconds,
      template: selectedTemplate,
      captionReference: groundTruthCaptions && groundTruthCaptions !== transcript ? groundTruthCaptions : undefined,
    });

    const baseCompleted: MeetingSummary = {
      ...intermediate,
      status: 'COMPLETED',
      lifecycleState: 'COMPLETED',
      durationSeconds,
      companyName: structuredSummary.companyName || existing.companyName,
      structuredSummary,
      transcriptSegments: segments,
      participants,
      speakerMappings,
      summaryTemplate: selectedTemplate,
    };

    const { meeting: completed } = applySpeakerMappingsToMeeting(baseCompleted, segments, speakerMappings);
    if (completed.structuredSummary?.actionItems?.length) {
      completed.structuredSummary.actionItems.forEach((item, idx) => {
        if (!item.id) {
          item.id = `${input.meetingId}_ai_${idx}`.slice(0, 96);
        }
      });
    }
    await db.syncActionItemsFromSummary(input.meetingId, completed.structuredSummary);
    await db.saveMeeting(completed);
    await db.transitionMeetingState(input.meetingId, 'COMPLETED', 'FINALIZATION_COMPLETED', input.sourceComponent, {
      actualCompletedAt: new Date().toISOString(),
    });
    await db.releaseBotIdentityLeaseBySession(input.meetingId).catch(() => {});
    if (existingSession?.orgId) {
      eventBus.publish({
        type: 'INTELLIGENCE_READY',
        meetingId: input.meetingId,
        orgId: existingSession.orgId,
        state: 'COMPLETED',
        message: 'Meeting transcribed and summarized.',
        timestamp: new Date().toISOString(),
      });
    }

    return { alreadyProcessing: false, meeting: completed };
  } catch (err: any) {
    await db.transitionMeetingState(
      input.meetingId,
      'FAILED',
      'FINALIZATION_FAILED',
      input.sourceComponent,
      {
        errorCode: 'PROCESSING_ERROR',
        errorMessage: err.message,
      }
    ).catch(() => {});
    await db.releaseBotIdentityLeaseBySession(input.meetingId).catch(() => {});
    throw err;
  } finally {
    activeFinalizations.delete(input.meetingId);
  }
}

/**
 * Reconciles meetings left in PROCESSING after a server crash or restart.
 * Re-runs finalization if audio/captions/transcript exist; otherwise fails cleanly and releases leases.
 */
export async function reconcileInterruptedProcessingMeetings(
  db: DatabaseService,
  transcriptionService: WhisperTranscriptionService,
  summarizer: DeepSeekSummarizerService,
  recordingsDir: string
): Promise<number> {
  const sessions = await db.getAllSessions();
  const stuck = sessions.filter((s) => s.state === 'PROCESSING' && !activeFinalizations.has(s.id));
  let recovered = 0;

  for (const s of stuck) {
    try {
      const audioFilePath = await findBestLocalAudioForMeeting(db, recordingsDir, s.id);
      const existing = await db.getMeetingById(s.id);
      const webmPath = path.join(recordingsDir, `${s.id}.webm`);
      const capPath = path.join(recordingsDir, `${s.id}_captions.txt`);
      const hasCaptions = fs.existsSync(capPath) && fs.statSync(capPath).size > 20;
      const hasTranscript = Boolean(existing?.rawTranscript && existing.rawTranscript.trim().length > 10);

      if (audioFilePath || hasCaptions || hasTranscript) {
        await finalizeMeeting(db, transcriptionService, summarizer, {
          meetingId: s.id,
          sourceComponent: 'startup-reconcile',
          audioFilePath,
          audioUrl: existing?.audioUrl,
          videoUrl: fs.existsSync(webmPath) ? `/api/media/recordings/${s.id}.webm` : existing?.videoUrl,
          providedTranscript: existing?.rawTranscript,
        });
        recovered++;
      } else {
        await db.transitionMeetingState(s.id, 'FAILED', 'STARTUP_ORPHAN_PROCESSING', 'startup-reconcile', {
          errorCode: 'PROCESSING_INTERRUPTED',
          errorMessage: 'Processing was interrupted by a server restart before audio or transcript was saved.',
        }).catch(() => {});
        await db.releaseBotIdentityLeaseBySession(s.id).catch(() => {});
      }
    } catch (err: any) {
      console.warn(`[RECONCILE] Failed to recover interrupted meeting ${s.id}:`, err?.message || err);
    }
  }
  return recovered;
}
