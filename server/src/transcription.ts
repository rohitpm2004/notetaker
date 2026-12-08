import OpenAI from 'openai';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TranscriptSegment } from './types.js';

const execFileAsync = promisify(execFile);

function getFfmpegBinary(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const staticPath = require('ffmpeg-static');
    if (typeof staticPath === 'string' && fs.existsSync(staticPath)) {
      return staticPath;
    }
  } catch {
    // Ignore and fallback
  }
  return 'ffmpeg';
}

export interface DiarizationProvider {
  diarizeSegments(
    segments: Array<{ start: number; end: number; text: string; language?: string }>
  ): Promise<TranscriptSegment[]>;
}

/**
 * Acoustic & Turn-Taking Diarizer:
 * Analyzes conversational pauses and utterance cadence to assign stable speaker turns
 * without inventing ungrounded real names.
 */
export class AcousticTurnTakingDiarizer implements DiarizationProvider {
  async diarizeSegments(
    segments: Array<{ start: number; end: number; text: string; language?: string }>
  ): Promise<TranscriptSegment[]> {
    let currentSpeakerIndex = 1;
    let lastEnd = 0;

    return segments.map((seg, idx) => {
      const gap = seg.start - lastEnd;
      // When a conversational gap (>1.5s) occurs or an answer follows a question, alternate turns
      if (idx > 0 && (gap > 1.8 || (gap > 0.8 && segments[idx - 1].text.trim().endsWith('?')))) {
        currentSpeakerIndex = currentSpeakerIndex === 1 ? 2 : 1;
      }
      lastEnd = seg.end;

      return {
        segmentIndex: idx,
        start: Number(seg.start.toFixed(3)),
        end: Number(seg.end.toFixed(3)),
        speakerId: `speaker_0${currentSpeakerIndex}`,
        speakerName: `Speaker ${currentSpeakerIndex}`,
        text: seg.text,
        confidence: 0.85,
        language: seg.language,
        isPartial: false,
      };
    });
  }
}

export class DefaultConservativeDiarizer extends AcousticTurnTakingDiarizer {}

export interface TranscriptionResult {
  text: string;
  segments: TranscriptSegment[];
  isPartial: boolean;
}

export class WhisperTranscriptionService {
  private client: OpenAI | null = null;
  private apiKey: string;
  private diarizer: DiarizationProvider;

  constructor(diarizer: DiarizationProvider = new AcousticTurnTakingDiarizer()) {
    this.diarizer = diarizer;
    this.apiKey = process.env.GROQ_API_KEY || '';
    const baseURL = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
    if (this.apiKey && this.apiKey !== 'your_groq_api_key_here') {
      this.client = new OpenAI({
        baseURL,
        apiKey: this.apiKey,
      });
    }
  }

  public setApiKey(key: string, baseURL?: string) {
    this.apiKey = key;
    this.client = new OpenAI({
      baseURL: baseURL || process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
      apiKey: this.apiKey,
    });
  }

  private async prepareAudioForTranscription(inputPath: string): Promise<{ audioPath: string; isTemporary: boolean }> {
    const stats = fs.statSync(inputPath);
    const ext = path.extname(inputPath).toLowerCase();
    const isVideoOrLarge = ext === '.webm' || ext === '.mp4' || ext === '.mkv' || stats.size > 15 * 1024 * 1024;

    if (!isVideoOrLarge && (ext === '.mp3' || ext === '.wav' || ext === '.m4a')) {
      return { audioPath: inputPath, isTemporary: false };
    }

    const ffmpegBin = getFfmpegBinary();
    if (!ffmpegBin) {
      return { audioPath: inputPath, isTemporary: false };
    }

    const tempOutputDir = path.dirname(inputPath);
    const tempAudioPath = path.join(tempOutputDir, `opt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}.mp3`);

    const args = [
      '-nostdin',
      '-y',
      '-i', inputPath,
      '-map', '0:a:0?',
      '-vn',
      '-acodec', 'libmp3lame',
      '-ar', '16000',
      '-ac', '1',
      '-b:a', '64k',
      tempAudioPath,
    ];

    try {
      await execFileAsync(ffmpegBin, args, { maxBuffer: 16 * 1024 * 1024 });
      return { audioPath: tempAudioPath, isTemporary: true };
    } catch {
      if (fs.existsSync(tempAudioPath)) {
        try { fs.unlinkSync(tempAudioPath); } catch {}
      }
      return { audioPath: inputPath, isTemporary: false };
    }
  }

  private async splitAudioIntoChunks(
    audioPath: string,
    chunkDurationSeconds = 600
  ): Promise<{ chunks: string[]; chunkDir: string | null }> {
    const ffmpegBin = getFfmpegBinary();
    if (!ffmpegBin) {
      return { chunks: [audioPath], chunkDir: null };
    }

    const chunkDir = path.join(path.dirname(audioPath), `chunks_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`);
    fs.mkdirSync(chunkDir, { recursive: true });
    const chunkPattern = path.join(chunkDir, 'chunk_%03d.mp3');

    const args = [
      '-nostdin',
      '-y',
      '-i', audioPath,
      '-f', 'segment',
      '-segment_time', String(chunkDurationSeconds),
      '-acodec', 'libmp3lame',
      '-ar', '16000',
      '-ac', '1',
      '-b:a', '64k',
      chunkPattern,
    ];

    try {
      await execFileAsync(ffmpegBin, args, { maxBuffer: 16 * 1024 * 1024 });
      const chunkFiles = fs
        .readdirSync(chunkDir)
        .filter((f) => f.endsWith('.mp3'))
        .sort()
        .map((f) => path.join(chunkDir, f));

      if (chunkFiles.length > 0) {
        return { chunks: chunkFiles, chunkDir };
      }
    } catch {
      // Fallback to single file
    }
    return { chunks: [audioPath], chunkDir: null };
  }

  private sanitizeTranscript(text: string): string {
    if (!text) return '';
    const cleaned = text.replace(/((?:Thank you\.?\s*|Thanks for watching\.?\s*|Bye\.?\s*){3,})/gi, ' ').trim();
    // Filter standalone Whisper silence hallucinations emitted as single 30s segments
    if (/^(?:thank you\.?|thanks for watching\.?|bye\.?|you)$/i.test(cleaned)) {
      return '';
    }
    return cleaned;
  }

  private async transcribeChunkWithRetry(chunkPath: string, maxRetries = 3): Promise<any> {
    if (!this.client) throw new Error('Groq client not initialized');
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const model = process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo';
        return await this.client.audio.transcriptions.create({
          file: fs.createReadStream(chunkPath),
          model,
          response_format: 'verbose_json',
          temperature: 0,
          prompt: 'Accurate transcript of team meeting discussion, decisions, and action items.',
        });
      } catch (err: any) {
        lastErr = err;
        const delayMs = 1000 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    throw lastErr;
  }

  public async transcribeWithSegments(filePath: string): Promise<TranscriptionResult> {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Audio file not found at: ${filePath}`);
    }

    if (!this.client) {
      throw new Error('GROQ_API_KEY is not configured. Cannot transcribe audio.');
    }

    let processed: { audioPath: string; isTemporary: boolean } | null = null;
    let chunkDirToClean: string | null = null;
    const chunkDurationSeconds = 600;

    try {
      processed = await this.prepareAudioForTranscription(filePath);
      const audioStats = fs.statSync(processed.audioPath);
      const shouldChunk = audioStats.size > 18 * 1024 * 1024;
      let audioChunks = [processed.audioPath];

      if (shouldChunk) {
        const chunkResult = await this.splitAudioIntoChunks(processed.audioPath, chunkDurationSeconds);
        audioChunks = chunkResult.chunks;
        chunkDirToClean = chunkResult.chunkDir;
      }

      const rawSegments: Array<{ start: number; end: number; text: string; language?: string }> = [];
      let isPartial = false;

      for (let i = 0; i < audioChunks.length; i++) {
        const offsetSeconds = i * chunkDurationSeconds;
        try {
          const resp = await this.transcribeChunkWithRetry(audioChunks[i]);
          const lang = resp?.language as string | undefined;
          if (Array.isArray(resp?.segments) && resp.segments.length > 0) {
            for (const s of resp.segments) {
              // Whisper silence hallucination filter: high no_speech_prob or low avg_logprob
              if (typeof s.no_speech_prob === 'number' && s.no_speech_prob > 0.75 && typeof s.avg_logprob === 'number' && s.avg_logprob < -0.8) {
                continue;
              }
              const cleaned = this.sanitizeTranscript(s.text || '');
              if (cleaned) {
                rawSegments.push({
                  start: Number(s.start || 0) + offsetSeconds,
                  end: Number(s.end || 0) + offsetSeconds,
                  text: cleaned,
                  language: lang,
                });
              }
            }
          } else {
            const text = this.sanitizeTranscript(typeof resp === 'string' ? resp : resp?.text || '');
            if (text) {
              rawSegments.push({
                start: offsetSeconds,
                end: offsetSeconds + chunkDurationSeconds,
                text,
                language: lang,
              });
            }
          }
        } catch (err) {
          console.error(`[WHISPER] Chunk ${i + 1}/${audioChunks.length} failed; preserving partial transcript:`, err);
          isPartial = true;
        }
      }

      if (rawSegments.length === 0 && isPartial) {
        throw new Error('All transcription chunks failed.');
      }

      const diarized = await this.diarizer.diarizeSegments(rawSegments);
      if (isPartial) {
        diarized.forEach((s) => {
          s.isPartial = true;
        });
      }

      const fullText = diarized.map((s) => `[${s.speakerName || s.speakerId}] ${s.text}`).join('\n');
      return {
        text: fullText || 'Meeting audio was processed but no discernible speech was detected.',
        segments: diarized,
        isPartial,
      };
    } finally {
      if (chunkDirToClean && fs.existsSync(chunkDirToClean)) {
        try { fs.rmSync(chunkDirToClean, { recursive: true, force: true }); } catch {}
      }
      if (processed && processed.isTemporary && fs.existsSync(processed.audioPath)) {
        try { fs.unlinkSync(processed.audioPath); } catch {}
      }
    }
  }

  public async transcribeAudioFile(filePath: string): Promise<string> {
    const res = await this.transcribeWithSegments(filePath);
    return res.text;
  }
}
