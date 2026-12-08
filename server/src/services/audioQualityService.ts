import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type AudioQualityState = 'AUDIO_VALID' | 'AUDIO_DEGRADED' | 'AUDIO_SILENT' | 'AUDIO_MISSING';

export interface AudioQualityReport {
  filePath: string;
  durationSeconds: number;
  channels: number;
  sampleRate: number;
  meanVolumeDb: number;
  maxVolumeDb: number;
  qualityState: AudioQualityState;
  hasSpeechSignal: boolean;
  warnings: string[];
}

function getFfmpegBinary(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const staticPath = require('ffmpeg-static');
    if (typeof staticPath === 'string' && fs.existsSync(staticPath)) {
      return staticPath;
    }
  } catch {
    // Fall back to system ffmpeg
  }
  return 'ffmpeg';
}

export class AudioQualityService {
  /**
   * Run FFmpeg volumedetect and format inspection on a media file to determine
   * if it contains actual audible sound or pure digital silence.
   */
  public async analyzeAudioQuality(filePath: string): Promise<AudioQualityReport> {
    if (!fs.existsSync(filePath)) {
      return {
        filePath,
        durationSeconds: 0,
        channels: 0,
        sampleRate: 0,
        meanVolumeDb: -99,
        maxVolumeDb: -99,
        qualityState: 'AUDIO_MISSING',
        hasSpeechSignal: false,
        warnings: ['File does not exist on disk'],
      };
    }

    const ffmpegBin = getFfmpegBinary();
    const warnings: string[] = [];

    // Run volumedetect filter via ffmpeg
    const nullSink = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const args = [
      '-nostdin',
      '-y',
      '-i', filePath,
      '-af', 'volumedetect',
      '-f', 'null',
      nullSink,
    ];

    try {
      const { stderr } = await execFileAsync(ffmpegBin, args, { maxBuffer: 16 * 1024 * 1024 });
      const output = stderr || '';

      // Check if audio stream exists
      const hasAudioStream = output.includes('Audio:') || output.includes('Stream #0:1') || output.includes('Stream #0:0');
      if (!hasAudioStream || output.includes('Output file is empty, nothing was encoded')) {
        warnings.push('No audio stream detected in container');
        return {
          filePath,
          durationSeconds: 0,
          channels: 0,
          sampleRate: 0,
          meanVolumeDb: -99,
          maxVolumeDb: -99,
          qualityState: 'AUDIO_MISSING',
          hasSpeechSignal: false,
          warnings,
        };
      }

      // Parse sample rate & channels
      let sampleRate = 48000;
      let channels = 1;
      const srMatch = output.match(/(\d{4,6})\s*Hz/i);
      if (srMatch) sampleRate = parseInt(srMatch[1], 10);
      if (output.includes('stereo')) channels = 2;
      else if (output.includes('mono')) channels = 1;

      // Parse duration
      let durationSeconds = 0;
      const durMatch = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
      if (durMatch) {
        const hours = parseFloat(durMatch[1]);
        const mins = parseFloat(durMatch[2]);
        const secs = parseFloat(durMatch[3]);
        durationSeconds = hours * 3600 + mins * 60 + secs;
      }

      // Parse volume statistics
      let meanVolumeDb = -99;
      let maxVolumeDb = -99;
      const meanMatch = output.match(/mean_volume:\s*(-?[\d.]+)\s*dB/i);
      if (meanMatch) meanVolumeDb = parseFloat(meanMatch[1]);

      const maxMatch = output.match(/max_volume:\s*(-?[\d.]+)\s*dB/i);
      if (maxMatch) maxVolumeDb = parseFloat(maxMatch[1]);

      // Check for premature truncation
      if (output.includes('File ended prematurely')) {
        warnings.push('Recording WebM was truncated before EBML finalization');
      }

      // Decision rules for quality
      // - Pure digital silence typically registers at mean_volume <= -65 dB (often around -89 dB)
      // - Inaudible whisper/dead room: mean_volume between -65 dB and -50 dB
      // - Healthy spoken meeting speech: mean_volume between -35 dB and -15 dB with max_volume > -25 dB
      let qualityState: AudioQualityState = 'AUDIO_VALID';
      let hasSpeechSignal = true;

      if (meanVolumeDb <= -65 || maxVolumeDb <= -50) {
        qualityState = 'AUDIO_SILENT';
        hasSpeechSignal = false;
        warnings.push(`Pure digital silence or noise floor detected (mean: ${meanVolumeDb} dB, peak: ${maxVolumeDb} dB)`);
      } else if (meanVolumeDb <= -50 || maxVolumeDb <= -30) {
        qualityState = 'AUDIO_DEGRADED';
        hasSpeechSignal = true;
        warnings.push(`Low audio volume detected (mean: ${meanVolumeDb} dB, peak: ${maxVolumeDb} dB)`);
      }

      return {
        filePath,
        durationSeconds,
        channels,
        sampleRate,
        meanVolumeDb,
        maxVolumeDb,
        qualityState,
        hasSpeechSignal,
        warnings,
      };
    } catch (err: any) {
      warnings.push(`Audio quality probe failed: ${err.message}`);
      return {
        filePath,
        durationSeconds: 0,
        channels: 0,
        sampleRate: 0,
        meanVolumeDb: -99,
        maxVolumeDb: -99,
        qualityState: 'AUDIO_MISSING',
        hasSpeechSignal: false,
        warnings,
      };
    }
  }
}

export const audioQualityService = new AudioQualityService();
