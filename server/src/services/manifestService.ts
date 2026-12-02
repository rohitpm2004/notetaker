import * as crypto from 'crypto';
import * as fs from 'fs';
import { DatabaseService } from '../database.js';
import { MeetingArtifact } from '../types.js';

export interface RecordingSegmentMetadata {
  segmentIndex: number;
  filename: string;
  fileSizeBytes: number;
  durationSeconds: number;
  checksumSha256: string;
  uploadStatus: 'COMPLETED' | 'PENDING' | 'FAILED';
  hasAudio: boolean;
  hasVideo: boolean;
  createdAt: string;
}

export interface MeetingRecordingManifest {
  meetingId: string;
  recordingId: string;
  platform: string;
  recordingState: 'COMPLETE' | 'PARTIAL' | 'MISSING_AUDIO' | 'MISSING_VIDEO' | 'UPLOAD_PENDING' | 'FAILED';
  hasAudio: boolean;
  hasVideo: boolean;
  totalDurationSeconds: number;
  totalFileSizeBytes: number;
  checksumSha256: string;
  storageProvider: 'LOCAL' | 'S3' | 'AZURE';
  primaryAudioUrl?: string;
  primaryVideoUrl?: string;
  segments: RecordingSegmentMetadata[];
  createdAt: string;
  updatedAt: string;
}

export function computeFileSha256(filePath: string): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    const buffer = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buffer).digest('hex');
  } catch {
    return '';
  }
}

export async function createOrUpdateRecordingManifest(
  db: DatabaseService,
  params: {
    meetingId: string;
    recordingId: string;
    platform: string;
    audioFilePath?: string;
    videoFilePath?: string;
    audioUrl?: string;
    videoUrl?: string;
    durationSeconds?: number;
    storageProvider?: 'LOCAL' | 'S3' | 'AZURE';
  }
): Promise<MeetingRecordingManifest> {
  const {
    meetingId,
    recordingId,
    platform,
    audioFilePath,
    videoFilePath,
    audioUrl,
    videoUrl,
    durationSeconds = 0,
    storageProvider = 'LOCAL',
  } = params;

  let totalSize = 0;
  let hasAudio = false;
  let hasVideo = false;
  let primaryChecksum = '';

  const segments: RecordingSegmentMetadata[] = [];

  if (videoFilePath && fs.existsSync(videoFilePath)) {
    const stat = fs.statSync(videoFilePath);
    const checksum = computeFileSha256(videoFilePath);
    totalSize += stat.size;
    hasVideo = stat.size > 1000;
    primaryChecksum = checksum;
    segments.push({
      segmentIndex: 0,
      filename: videoFilePath,
      fileSizeBytes: stat.size,
      durationSeconds,
      checksumSha256: checksum,
      uploadStatus: 'COMPLETED',
      hasAudio: true, // WebM tab capture contains both audio and video
      hasVideo: true,
      createdAt: new Date().toISOString(),
    });
  }

  if (audioFilePath && fs.existsSync(audioFilePath)) {
    const stat = fs.statSync(audioFilePath);
    const checksum = computeFileSha256(audioFilePath);
    totalSize += stat.size;
    hasAudio = stat.size > 1000;
    if (!primaryChecksum) primaryChecksum = checksum;
    segments.push({
      segmentIndex: segments.length,
      filename: audioFilePath,
      fileSizeBytes: stat.size,
      durationSeconds,
      checksumSha256: checksum,
      uploadStatus: 'COMPLETED',
      hasAudio: true,
      hasVideo: false,
      createdAt: new Date().toISOString(),
    });
  }

  // Determine recording health state
  let recordingState: MeetingRecordingManifest['recordingState'] = 'COMPLETE';
  if (!hasAudio && !hasVideo) {
    recordingState = 'FAILED';
  } else if (!hasAudio) {
    recordingState = 'MISSING_AUDIO';
  } else if (!hasVideo) {
    recordingState = 'PARTIAL';
  }

  const now = new Date().toISOString();
  const manifest: MeetingRecordingManifest = {
    meetingId,
    recordingId,
    platform,
    recordingState,
    hasAudio,
    hasVideo,
    totalDurationSeconds: durationSeconds,
    totalFileSizeBytes: totalSize,
    checksumSha256: primaryChecksum,
    storageProvider,
    primaryAudioUrl: audioUrl,
    primaryVideoUrl: videoUrl,
    segments,
    createdAt: now,
    updatedAt: now,
  };

  // Persist as a formal MeetingArtifact in database
  const artifact: MeetingArtifact = {
    id: `manifest_${meetingId}`,
    meetingId,
    type: 'RECORDING_MANIFEST',
    storageProvider,
    objectKey: `manifests/${meetingId}.json`,
    mimeType: 'application/json',
    fileSizeBytes: Buffer.byteLength(JSON.stringify(manifest), 'utf8'),
    durationSeconds,
    checksumSha256: crypto.createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
    uploadStatus: 'COMPLETED',
    metadata: manifest as unknown as Record<string, unknown>,
    createdAt: now,
  };

  await db.saveArtifact(artifact);
  return manifest;
}
