import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseService } from '../database.js';
import { DeepSeekSummarizerService } from '../deepseek.js';
import { WhisperTranscriptionService } from '../transcription.js';
import { MeetingArtifact, MeetingSummary, TranscriptSegment } from '../types.js';
import { createOrUpdateRecordingManifest } from './manifestService.js';
import { audioQualityService } from './audioQualityService.js';

export interface FinalizeInput {
  meetingId: string;
  sourceComponent: string;
  audioFilePath?: string;
  videoUrl?: string;
  audioUrl?: string;
  providedTranscript?: string;
}

export interface FinalizeResult {
  alreadyProcessing: boolean;
  meeting?: MeetingSummary;
}

export async function finalizeMeeting(
  db: DatabaseService,
  transcriptionService: WhisperTranscriptionService,
  summarizer: DeepSeekSummarizerService,
  input: FinalizeInput
): Promise<FinalizeResult> {
  const claimed = await db.claimProcessingLock(input.meetingId, input.sourceComponent);
  if (!claimed) {
    return { alreadyProcessing: true };
  }

  const existing = await db.getMeetingById(input.meetingId);
  if (!existing) {
    throw new Error(`Meeting ${input.meetingId} not found`);
  }

  try {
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
      audioUrl: input.audioUrl ?? existing.audioUrl,
      videoUrl: input.videoUrl ?? existing.videoUrl,
      durationSeconds: 0,
    }).catch(() => {});

    // 1.5 Check for ground-truth closed captions saved by the bot
    const rootDir = process.cwd().endsWith('server') ? path.resolve(process.cwd(), '..') : process.cwd();
    const captionFilePath = path.resolve(rootDir, 'bot-engine', 'assets', 'recordings', `${input.meetingId}_captions.txt`);
    let groundTruthCaptions = '';
    if (fs.existsSync(captionFilePath)) {
      try {
        const rawContent = fs.readFileSync(captionFilePath, 'utf8').trim();
        const blocks = rawContent.split(/\n\n+/);
        const turns: Array<{ speaker: string; text: string }> = [];
        for (const block of blocks) {
          const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const cleanLines = lines.filter(
            (l) =>
              !/^(language|English\s*\(.*\)|English|format_size|Font size|circle|Font colour|settings|Open caption settings|Live captions are on)$/i.test(l) &&
              !/\b(?:has joined|has left the meeting)\s*$/i.test(l)
          );
          if (cleanLines.length === 0) continue;

          // Google Meet blocks typically put speaker name on line 0 and spoken text on remaining lines
          let speaker = 'Speaker';
          let spoken = cleanLines.join(' ');
          if (cleanLines.length >= 2 && cleanLines[0].length <= 45 && !/[.!?]/.test(cleanLines[0])) {
            speaker = cleanLines[0];
            spoken = cleanLines.slice(1).join(' ');
          }
          if (!spoken) continue;

          const prev = turns[turns.length - 1];
          if (prev && prev.speaker === speaker) {
            const normPrev = prev.text.toLowerCase();
            const normNext = spoken.toLowerCase();
            // Skip identical or shorter snapshot; replace cumulative prefix expansion cleanly
            if (normPrev === normNext || normPrev.startsWith(normNext)) continue;
            if (normNext.startsWith(normPrev.slice(0, Math.min(20, normPrev.length)))) {
              prev.text = spoken;
              continue;
            }
          }
          turns.push({ speaker, text: spoken });
        }
        if (turns.length > 0) {
          groundTruthCaptions = turns.map((t) => `[${t.speaker}] ${t.text}`).join('\n\n');
        }
      } catch {}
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

    // 2. Transcribe + diarize if we have an audio file and no sufficient transcript yet
    let transcript = (groundTruthCaptions || input.providedTranscript || existing.rawTranscript || '').trim();
    let segments: TranscriptSegment[] = await db.getTranscriptSegments(input.meetingId);

    if (input.audioFilePath && fs.existsSync(input.audioFilePath)) {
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
          transcript = whisperText;
          segments = result.segments;
          if (segments.length > 0) {
            await db.saveTranscriptSegments(input.meetingId, segments);
          }
        } else if (groundTruthCaptions) {
          transcript = groundTruthCaptions;
        }
      } catch (err: any) {
        console.warn('Transcription warning (will check for fallback):', err.message);
        if (groundTruthCaptions) {
          transcript = groundTruthCaptions;
        }
      }
    }

    const participants = await db.getParticipants(input.meetingId);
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
        audioUrl: input.audioUrl ?? existing.audioUrl,
        videoUrl: input.videoUrl ?? existing.videoUrl,
        audioQualityState: isAudioSilent ? 'AUDIO_SILENT' : 'AUDIO_VALID',
        audioQualityReason: summaryText,
      };

      await db.saveMeeting(completedRecord);
      await db.transitionMeetingState(input.meetingId, 'COMPLETED', 'FINALIZATION_COMPLETED', input.sourceComponent, {
        actualCompletedAt: new Date().toISOString(),
      }).catch(() => {});

      return { alreadyProcessing: false, meeting: completedRecord };
    }

    // Save intermediate transcript before AI summarization so retry does not re-run Whisper
    const intermediate: MeetingSummary = {
      ...existing,
      status: 'PROCESSING',
      lifecycleState: 'PROCESSING',
      rawTranscript: transcript,
      audioUrl: input.audioUrl ?? existing.audioUrl,
      videoUrl: input.videoUrl ?? existing.videoUrl,
    };
    await db.saveMeeting(intermediate);

    // 3. Summarize & validate intelligence with Zod
    const structuredSummary = await summarizer.summarizeMeeting(existing.meetingTitle, transcript, {
      meetingId: existing.id,
      platform: existing.platform,
      participants,
      segments,
    });

    const completed: MeetingSummary = {
      ...intermediate,
      status: 'COMPLETED',
      lifecycleState: 'COMPLETED',
      companyName: structuredSummary.companyName || existing.companyName,
      structuredSummary,
      transcriptSegments: segments,
      participants,
    };

    await db.saveMeeting(completed);
    await db.transitionMeetingState(input.meetingId, 'COMPLETED', 'FINALIZATION_COMPLETED', input.sourceComponent, {
      actualCompletedAt: new Date().toISOString(),
    });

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
    throw err;
  }
}
